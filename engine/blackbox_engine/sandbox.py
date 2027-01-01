"""Builds, tests and removes one temporary copy of the app."""

import asyncio
import json
import logging
import re
import secrets
import shutil
import tempfile
from pathlib import Path

import httpx

from . import docker_tools, stubs, workspace
from .checks import run_checks
from .compose import RELAY, RELAY_PORT, Limits, sandbox_file
from .outcome import Outcome, Unclear

log = logging.getLogger(__name__)
FOLDER = Path(tempfile.gettempdir()) / "blackbox-sandboxes"
MIN_FREE_GB = 5
MAX_LOG = 15_000
TESTS = "own-tests"
TESTS_DOCKERFILE = """\
FROM node:22-alpine
WORKDIR /app/service
COPY service/package.json service/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . /app
CMD ["sleep", "infinity"]
"""
# How Jest and Node's test runner print a test that failed, or a file that could not run.
FAILED_TEST = re.compile(r"^\s*[✕✖●] (.+?)(?: \(\d[\d.]* ?m?s\))?\s*$", re.MULTILINE)
NETWORK_PROBLEM = re.compile(
    r"i/o timeout|TLS handshake|no such host|EAI_AGAIN|ECONNRESET|ETIMEDOUT|ENOTFOUND"
    r"|failed to resolve|toomanyrequests|Cannot connect to the Docker daemon|no space left",
    re.IGNORECASE,
)


class Sandboxes:
    def __init__(self, client, app: dict, checks: dict, limits: Limits | None = None,
                 at_once: int = 1):
        self.client = client
        self.app = app
        self.checks = checks
        self.limits = limits or Limits()
        self.recordings: dict[tuple[str, str], list[dict]] = {}
        self.recording = asyncio.Lock()
        # Shared by experiments and repairs, so together they stay within the setting.
        self.places = asyncio.Semaphore(at_once)

    async def run(self, label: str, base: str, source: bytes,
                  patches: list[tuple[int, bytes]], services: list[str]) -> Outcome:
        """Tests a version plus some changes. `services` empty means the entire app."""
        return await self.answer(self.checked(label, base, source, patches, services))

    async def own_tests(self, label: str, source: bytes, patches, service: str,
                        command: list[str], database: dict) -> Outcome:
        """Runs the tests that the app itself has for one service."""
        async def limited():
            async with asyncio.timeout(self.limits.seconds):
                return await self.tested(label, source, patches, service, command, database)
        return await self.answer(limited())

    async def answer(self, work) -> Outcome:
        try:
            async with self.places:
                return await work
        except Unclear as problem:
            return problem.as_outcome()
        except TimeoutError:
            summary = f"not finished within {self.limits.seconds:g} seconds"
            return Outcome("unclear", summary, retryable=True)

    def check_disk(self) -> None:
        free = shutil.disk_usage(tempfile.gettempdir()).free / 1024**3
        if free < MIN_FREE_GB:
            raise Unclear(f"only {free:.1f} GB of disk space is left", retryable=True)

    async def checked(self, label, base, source, patches, services) -> Outcome:
        self.check_disk()
        replaced = {}
        if services:
            for name, stub in self.app["stubs"].items():
                if name not in services:
                    replaced[name] = await self.recorded(label, base, source, name, stub)
        # The time limit is per sandbox, so making a recording has its own.
        async with asyncio.timeout(self.limits.seconds):
            return await self.test(label, source, patches, replaced)

    async def tested(self, label, source, patches, service, command, database) -> Outcome:
        self.check_disk()
        async with Sandbox(self, f"{label}-tests") as box:
            await box.prepare(source, patches)
            tests = own_tests_service(
                box.root / service, box.folder / "own-tests", self.app["composeVariables"], database
            )
            await box.start(None, keep={database["service"], TESTS}, stand_ins={TESTS: tests})
            failed = []
            for _ in range(2):  # like the checks, a real failure repeats
                code, output = await box.execute(TESTS, command)
                log = output[-MAX_LOG:]
                if code == 0:
                    return Outcome("passed", f"{service}'s own tests passed", log=log)
                failed.append(frozenset(FAILED_TEST.findall(output)))
            await box.check_health({}, log)
            both = failed[0] & failed[1]
            if not both:
                raise Unclear(f"{service}'s own tests failed differently each time",
                              retryable=True, log=log)
            summary = f"{service}'s own tests failed: {', '.join(sorted(both))}"
            return Outcome("failed", summary, "own-tests", log=log, failed_tests=both)

    async def test(self, label, source, patches, replaced) -> Outcome:
        async with Sandbox(self, label) as box:
            await box.prepare(source, patches)
            stand_ins = {
                name: stubs.stub_service(
                    mappings, self.app["stubs"][name]["port"], box.folder / "stubs" / name)
                for name, mappings in replaced.items()
            }
            await box.start(self.app["entry"], stand_ins=stand_ins)
            notes = [stubs.describe(name, mappings) for name, mappings in replaced.items()]

            first = await run_checks(self.checks, box.url)
            # A slow moment on this computer can look like a failure. A real one repeats.
            second = first if first.result == "PASS" else await run_checks(self.checks, box.url)
            details = "\n".join([*notes, await box.logs()])[-MAX_LOG:]
            await box.check_health(replaced, details)
            if "INCONCLUSIVE" in (first.result, second.result):
                raise Unclear("the app could not be reached", retryable=True, log=details)
            if first.result == "PASS":
                return Outcome("passed", "all checks passed", log=details)
            if first.failure != second.failure:
                again = second.failure.summary if second.failure else "all checks passed"
                raise Unclear(f"two tries differed: {first.failure.summary}; then {again}",
                              retryable=True, log=details)
            return Outcome("failed", first.failure.summary, first.failure.fingerprint, log=details)

    async def recorded(self, label, base, source, name, stub) -> list[dict]:
        """How the good version of a service answers, and how long it takes."""
        async with self.recording:
            if (base, name) not in self.recordings:
                async with (
                    asyncio.timeout(self.limits.seconds),
                    Sandbox(self, f"{label}-{name}") as box,
                ):
                    await box.prepare(source, [])
                    await box.start({"service": name, "port": stub["port"]}, keep={name})
                    try:
                        answers = await stubs.record(stub["requests"], box.url)
                    except (httpx.HTTPError, ValueError) as err:
                        raise Unclear(f"could not record a stand-in for {name}: {err}",
                                      retryable=True) from err
                    self.recordings[base, name] = answers
            return self.recordings[base, name]


def own_tests_service(service: Path, folder: Path, variables: dict, database: dict) -> dict:
    """A container with one service's code, its tests and all its packages.

    It uses the database's network, because the tests look for the database on 127.0.0.1.
    """
    # A separate copy, because the service's own .dockerignore leaves out the tests.
    ignore = shutil.ignore_patterns(".dockerignore", "node_modules")
    shutil.copytree(service, folder / "service", ignore=ignore)
    settings = {**variables, "POSTGRES_PORT": database["port"]}
    text = "".join(f"{name}={value}\n" for name, value in settings.items())
    (folder / ".env").write_text(text, encoding="utf-8")
    (folder / "Dockerfile").write_text(TESTS_DOCKERFILE, encoding="utf-8")
    return {
        "build": {"context": str(folder)},
        "network_mode": f"service:{database['service']}",
        "depends_on": {database["service"]: {"condition": "service_healthy"}},
        "init": True,
        "mem_limit": 1024**3,
    }


class Sandbox:
    """Use with `async with`. Leaving the block removes everything, whatever happened."""

    def __init__(self, owner: Sandboxes, label: str):
        self.owner = owner
        self.name = f"blackbox-{label}-{secrets.token_hex(3)}"
        self.folder = FOLDER / self.name
        self.root = self.folder / "source" / owner.app["folder"]
        self.url = None

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        # Shielded, so that stopping the worker does not also stop the clean-up.
        await asyncio.shield(asyncio.to_thread(self.remove))

    def remove(self):
        docker_tools.remove(self.owner.client, self.name)
        shutil.rmtree(self.folder, ignore_errors=True)

    async def prepare(self, source: bytes, patches):
        await asyncio.to_thread(workspace.create, self.folder / "source", source, patches)

    async def start(self, entry: dict | None, keep=None, stand_ins=None):
        app = self.owner.app
        config = json.loads(await self.compose(
            "could not read the Compose file", self.root, "config", "--format", "json",
            variables=app["composeVariables"],
        ))
        keep = keep if keep is not None else set(config["services"])
        file = sandbox_file(config, self.name, self.root, entry, self.owner.limits,
                            app["environment"], keep, stand_ins)
        (self.folder / "sandbox.json").write_text(json.dumps(file), encoding="utf-8")
        here = ("-f", "sandbox.json")
        await self.compose("the build failed", self.folder, *here, "--progress", "plain", "build")
        await self.compose("the app did not start", self.folder, *here,
                           "up", "--detach", "--wait", "--no-build", "--quiet-pull")
        if entry:
            self.url = await asyncio.to_thread(self.find_url)

    async def execute(self, service: str, command: list[str]) -> tuple[int, str]:
        def go():
            code, output = self.containers()[service].exec_run(command)
            return code, output.decode(errors="replace")
        return await asyncio.to_thread(go)

    async def compose(self, problem: str, folder: Path, *args, variables=None) -> str:
        try:
            return await docker_tools.compose(folder, *args, variables=variables)
        except docker_tools.ComposeFailed as err:
            details = f"{await self.logs()}\n{err.output}"[-MAX_LOG:]
            # A broken app stays broken. A network or slow-start problem may go away.
            temporary = bool(NETWORK_PROBLEM.search(err.output)) or "is unhealthy" in err.output
            raise Unclear(problem, retryable=temporary, log=details) from err

    def containers(self) -> dict:
        found = docker_tools.leftovers(self.owner.client, self.name)["containers"]
        return {c.labels["com.docker.compose.service"]: c for c in found}

    def find_url(self) -> str:
        port = self.containers()[RELAY].ports[f"{RELAY_PORT}/tcp"][0]["HostPort"]
        return f"http://127.0.0.1:{port}"

    async def logs(self) -> str:
        def read():
            return "\n".join(
                f"--- {name}\n{c.logs(tail=15).decode(errors='replace').strip()[-3000:]}"
                for name, c in sorted(self.containers().items()) if name != RELAY
            )
        return await asyncio.to_thread(read)

    async def check_health(self, stand_ins, details: str):
        """Finds problems that BlackBox caused itself, which say nothing about the app."""
        def look():
            for name, c in self.containers().items():
                if c.attrs["State"]["OOMKilled"]:
                    raise Unclear(f"{name} ran out of the sandbox's memory", log=details)
                if name in stand_ins:
                    port = self.owner.app["stubs"][name]["port"]
                    address = f"http://127.0.0.1:{port}/__admin/requests/unmatched"
                    code, out = c.exec_run(["wget", "-q", "-O", "-", address])
                    if code != 0 or json.loads(out)["requests"]:
                        raise Unclear(f"the stand-in for {name} got a request it does not know;"
                                      " test the entire app", log=details)
        await asyncio.to_thread(look)