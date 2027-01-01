"""Turns the app's own Compose file into a limited, isolated copy for one sandbox."""

import re
from dataclasses import dataclass
from pathlib import Path

from .outcome import Unclear

LABEL = "blackbox"
NAME_LABEL = "blackbox.sandbox"
RELAY = "blackbox-relay"
RELAY_IMAGE = "nginx:1.28-alpine"
RELAY_PORT = 8080
RELAY_MEMORY_MB = 32

COPIED = {
    "image", "command", "entrypoint", "environment", "depends_on", "healthcheck", "init",
    "user", "working_dir", "tmpfs", "expose", "stop_grace_period",
}
# A sandbox has its own ports, limits and networks, and must not restart by itself.
REPLACED = {
    "build", "volumes", "ports", "networks", "restart", "mem_limit", "cpus", "pids_limit",
    "extra_hosts", "container_name", "env_file", "labels",
}


@dataclass(frozen=True)
class Limits:
    cpus: float = 2
    memory_mb: int = 1024
    seconds: float = 300


def sandbox_file(app_config: dict, name: str, root: Path, entry: dict | None, limits: Limits,
                 environment: dict | None = None, keep: set[str] | None = None,
                 stubs: dict[str, dict] | None = None) -> dict:
    """Builds the sandbox's Compose file.

    `app_config` is what `docker compose config` printed. `keep` names the services to start,
    and what they depend on is added. `stubs` replaces or adds ready-made services. Without an
    `entry` there is no door into the sandbox.
    """
    stubs = stubs or {}
    services = {**app_config["services"], **stubs}
    wanted = with_dependencies(services, keep if keep is not None else set(services))
    if entry and entry["service"] not in wanted:
        raise Unclear(f"the app has no service called {entry['service']}")

    labels = {LABEL: "true", NAME_LABEL: name}
    volumes = set()
    result = {
        s: services[s] if s in stubs else safe_service(s, services[s], root, volumes, environment)
        for s in sorted(wanted)
    }
    check_volumes(app_config, volumes)

    memory = share_memory(
        {s: int(services[s].get("mem_limit") or 256 * 1024**2) for s in result},
        limits.memory_mb - RELAY_MEMORY_MB,
    )
    if entry:
        result[RELAY] = relay(entry)
        memory[RELAY] = RELAY_MEMORY_MB
    for s, config in result.items():
        config.update(
            labels=labels,
            mem_limit=f"{memory[s]}m",
            memswap_limit=f"{memory[s]}m",
            cpus=round(limits.cpus / len(result), 3),
            pids_limit=200,
            restart="no",
            security_opt=["no-new-privileges:true"],
        )
        if "network_mode" not in config:
            config.setdefault("networks", ["inside"])
        if "build" in config:
            config["build"]["labels"] = labels
    return {
        "name": name,
        "services": result,
        "volumes": {v: {"labels": labels} for v in sorted(volumes)},
        "networks": {
            # "internal" means no way out: not to the internet and not to this computer.
            "inside": {"internal": True, "labels": labels},
            # Only the relay is here. Docker cannot publish a port from an internal network.
            "outside": {
                "labels": labels,
                "driver_opts": {"com.docker.network.bridge.enable_ip_masquerade": "false"},
            },
        },
    }


def with_dependencies(services: dict, names: set[str]) -> set[str]:
    found, waiting = set(), list(names)
    while waiting:
        name = waiting.pop()
        if name in found:
            continue
        if name not in services:
            raise Unclear(f"the app has no service called {name}")
        found.add(name)
        waiting.extend(services[name].get("depends_on") or {})
    return found


def share_memory(asked: dict[str, int], total_mb: int) -> dict[str, int]:
    """Splits the limit in the same proportions as the app's own limits."""
    total = sum(asked.values())
    return {s: max(32, int(total_mb * a / total)) for s, a in asked.items()}


def safe_service(name: str, config: dict, root: Path, volumes: set[str],
                 environment: dict | None) -> dict:
    # Dropping an unknown setting quietly could change the answer, so stop instead.
    unknown = sorted(k for k, v in config.items() if v and k not in COPIED | REPLACED)
    if unknown:
        raise Unclear(f"sandboxes do not support {', '.join(unknown)} (service {name})")
    if set(config.get("networks") or {"default": None}) != {"default"}:
        raise Unclear(f"sandboxes do not support separate networks (service {name})")

    result = {k: v for k, v in config.items() if k in COPIED and v is not None}
    result["environment"] = {**(config.get("environment") or {}), **(environment or {})}
    if build := config.get("build"):
        result["build"] = safe_build(name, build, root)
        result.pop("image", None)  # otherwise the build would overwrite the app's own image
    result["volumes"] = [safe_volume(name, v, root, volumes) for v in config.get("volumes") or []]
    return result


def safe_build(name: str, build: dict, root: Path) -> dict:
    unknown = sorted(set(build) - {"context", "dockerfile", "args", "target"})
    if unknown:
        raise Unclear(f"sandboxes do not support build setting {', '.join(unknown)} ({name})")
    context = Path(build["context"])
    must_be_inside(context, root, name)
    must_be_inside(context / build.get("dockerfile", "Dockerfile"), root, name)
    return dict(build)


def safe_volume(name: str, volume: dict, root: Path, volumes: set[str]) -> dict:
    kind, source = volume["type"], volume.get("source")
    if kind == "volume" and source:
        volumes.add(source)
    elif kind == "bind":
        must_be_inside(Path(source), root, name)
    elif kind != "volume":
        raise Unclear(f"sandboxes do not support {kind} volumes (service {name})")
    return {k: volume[k] for k in ("type", "source", "target", "read_only") if k in volume}


def check_volumes(app_config: dict, used: set[str]) -> None:
    for volume in used:
        # "external" or a driver option could point at data outside the sandbox.
        if set((app_config.get("volumes") or {}).get(volume) or {}) - {"name"}:
            raise Unclear(f"sandboxes do not support the settings of volume {volume}")


def must_be_inside(path: Path, root: Path, name: str) -> None:
    if not path.resolve().is_relative_to(root.resolve()):
        raise Unclear(f"service {name} uses a folder outside the app")


def relay(entry: dict) -> dict:
    """The only door into a sandbox. It passes connections to the app, unchanged."""
    if not re.fullmatch(r"[a-z0-9_-]+", entry["service"]):
        raise ValueError("unexpected service name")
    config = (
        "events {} stream { server { "
        f"listen {RELAY_PORT}; proxy_timeout 60s; "
        f"proxy_pass {entry['service']}:{int(entry['port'])}; "
        "} }"
    )
    start = "printf '%s' \"$$RELAY_CONFIG\" > /etc/nginx/nginx.conf && exec nginx -g 'daemon off;'"
    return {
        "image": RELAY_IMAGE,
        "entrypoint": ["sh", "-c", start],
        "environment": {"RELAY_CONFIG": config},
        "depends_on": {entry["service"]: {"condition": "service_started"}},
        "healthcheck": {
            "test": ["CMD", "nc", "-z", "127.0.0.1", str(RELAY_PORT)],
            "interval": "1s", "timeout": "2s", "retries": 30,
        },
        "networks": ["inside", "outside"],
        "ports": [f"127.0.0.1::{RELAY_PORT}"],
    }