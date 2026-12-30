"""Runs Docker Compose, and removes what sandboxes leave behind."""

import asyncio
import contextlib
import os
import shutil
import subprocess
import time

import docker
from docker.errors import APIError, NotFound

from .compose import LABEL, NAME_LABEL

# Compose reads variables from the environment, so it gets only these and never the rest.
PASSED_ON = (
    "PATH", "PATHEXT", "SYSTEMROOT", "SYSTEMDRIVE", "COMSPEC", "HOME", "USERPROFILE",
    "LOCALAPPDATA", "APPDATA", "PROGRAMDATA", "PROGRAMFILES", "TEMP", "TMP",
    "DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG",
)  # fmt: skip


class ComposeFailed(Exception):
    def __init__(self, output: str):
        super().__init__("docker compose failed")
        self.output = output


def docker_program() -> str:
    """On Windows only docker.exe will do: some computers also have a file named `docker`
    that cannot be started, and Windows may find that one first."""
    name = "docker.exe" if os.name == "nt" else "docker"
    return shutil.which(name) or name


async def compose(folder, *args: str, variables: dict | None = None) -> str:
    """Runs `docker compose` and returns what it printed. Cancelling it stops the command."""
    env = {k: v for k, v in os.environ.items() if k.upper() in PASSED_ON}
    process = await asyncio.create_subprocess_exec(
        docker_program(), "compose", *args,
        cwd=folder, env={**env, **(variables or {})},
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    )  # fmt: skip
    try:
        out, err = await process.communicate()
    except asyncio.CancelledError:
        await stop_process(process)
        raise
    if process.returncode != 0:
        raise ComposeFailed((err or out).decode(errors="replace"))
    return out.decode(errors="replace")


async def stop_process(process) -> None:
    """On Windows, stopping `docker` alone would leave its helper programs running."""
    if process.returncode is None:
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(process.pid)], capture_output=True)
        else:
            process.kill()
    with contextlib.suppress(ProcessLookupError):
        await process.wait()


def connect() -> docker.DockerClient:
    return docker.from_env(timeout=60)


def leftovers(client, name: str | None = None) -> dict[str, list]:
    """Everything that belongs to one sandbox, or to all of them. The label decides."""
    labels = [f"{LABEL}=true"] + ([f"{NAME_LABEL}={name}"] if name else [NAME_LABEL])
    filters = {"label": labels}
    return {
        "containers": client.containers.list(all=True, filters=filters, ignore_removed=True),
        "networks": client.networks.list(filters=filters),
        "volumes": client.volumes.list(filters=filters),
        "images": client.images.list(filters=filters),
    }


def remove(client, name: str | None = None) -> int:
    """Removes one sandbox, or all of them. Returns how many things were removed."""
    removed = 0
    for attempt in range(5):
        found = leftovers(client, name)
        if not any(found.values()):
            return removed
        if attempt:  # something was still in use, or arrived late
            time.sleep(attempt)
        for container in found["containers"]:
            removed += attempt_removal(container.remove, force=True, v=True)
        for network in found["networks"]:
            removed += attempt_removal(network.remove)
        for volume in found["volumes"]:
            removed += attempt_removal(volume.remove, force=True)
        for image in found["images"]:
            removed += attempt_removal(client.images.remove, image.id, force=True)
    left = {kind: len(items) for kind, items in leftovers(client, name).items() if items}
    if left:
        raise RuntimeError(f"could not remove everything a sandbox left behind: {left}")
    return removed


def attempt_removal(action, *args, **kwargs) -> int:
    try:
        action(*args, **kwargs)
        return 1
    except NotFound:
        return 0  # already gone
    except APIError:
        return 0  # tried again by the caller, which reports what stays