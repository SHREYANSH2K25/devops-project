"""Takes experiments, investigations and repairs from the queue and runs them.

Start with: python -m blackbox_engine.worker

It runs directly on this computer and not in a container, because it has to start
containers itself.
"""

import asyncio
import contextlib
import hashlib
import json
import logging
import os
import shutil
import socket
import time
from pathlib import Path

import anthropic
import httpx
from bullmq import Worker

from . import docker_tools
from .claude_fixer import ClaudeFixer
from .investigate import Investigator
from .outcome import Outcome
from .repair import Repairer
from .sandbox import FOLDER, Sandboxes
from .trial import Trials

log = logging.getLogger("blackbox.worker")
ENGINE = Path(__file__).parent.parent
CHECKS_FILE = ENGINE / "checks" / "demo-shop.json"
APP_FILE = ENGINE / "apps" / "demo-shop.json"
REPAIRS_FILE = ENGINE / "repairs" / "demo-shop.json"
ENV_FILE = ENGINE.parent / "deploy" / ".env"
LOCK_PORT = 4790


def read_env_file(path: Path) -> dict[str, str]:
    if not path.exists():
        raise SystemExit("deploy/.env is missing. Copy deploy/.env.example first.")
    lines = (line.strip() for line in path.read_text(encoding="utf-8").splitlines())
    pairs = (line.split("=", 1) for line in lines if "=" in line and not line.startswith("#"))
    return {name.strip(): value.strip() for name, value in pairs}


def checks_hash() -> str:
    """Results are reused only while these files stay the same."""
    return hashlib.sha256(CHECKS_FILE.read_bytes() + APP_FILE.read_bytes()).hexdigest()


class ExperimentRunner:
    def __init__(self, api: httpx.AsyncClient, sandboxes, expected_hash: str):
        self.api = api
        self.sandboxes = sandboxes
        self.expected_hash = expected_hash

    async def handle(self, experiment_id: int) -> None:
        reply = await self.api.post(f"/experiments/{experiment_id}/start")
        if reply.status_code in (404, 409):  # already finished, or no longer known
            log.info("Experiment %s: nothing to do", experiment_id)
            return
        reply.raise_for_status()
        experiment = reply.json()
        numbers = [c["number"] for c in experiment["changes"]]
        log.info("Experiment %s: good version + changes %s", experiment_id, numbers or "none")

        start = time.monotonic()
        outcome = await self.run(experiment, numbers)
        duration_ms = round((time.monotonic() - start) * 1000)
        reply = await self.api.post(
            f"/experiments/{experiment_id}/finish",
            json={
                "outcome": outcome.outcome,
                "fingerprint": outcome.fingerprint,
                "summary": outcome.summary[:2000],
                "retryable": outcome.retryable,
                "durationMs": duration_ms,
                # PostgreSQL text cannot hold a zero byte.
                "log": outcome.log.replace("\0", "") if outcome.log else None,
            },
        )
        reply.raise_for_status()
        log.info(
            "Experiment %s: %s, %s (%.0f s)",
            experiment_id, outcome.outcome, outcome.summary, duration_ms / 1000,
        )  # fmt: skip

    async def run(self, experiment: dict, numbers: list[int]) -> Outcome:
        if experiment["checksHash"] != self.expected_hash:
            return Outcome("unclear", "the check files changed; restart the worker", retryable=True)
        source = await self.download(f"/commits/{experiment['base']}/source")
        patches = [(n, await self.download(f"/changes/{n}/patch")) for n in numbers]
        try:
            return await self.sandboxes.run(
                str(experiment["id"]), experiment["base"], source, patches, experiment["services"]
            )
        except Exception as err:  # a problem in BlackBox or Docker says nothing about the app
            log.exception("Experiment %s stopped", experiment["id"])
            summary = f"BlackBox problem: {type(err).__name__}: {err}"[:500]
            return Outcome("unclear", summary, retryable=True)

    async def download(self, path: str) -> bytes:
        reply = await self.api.get(path)
        reply.raise_for_status()
        return reply.content


def only_one_worker() -> socket.socket:
    """A second worker would remove the first one's sandboxes when it starts."""
    lock = socket.socket()
    if hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
        lock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
    try:
        lock.bind(("127.0.0.1", LOCK_PORT))
    except OSError:
        raise SystemExit("Another BlackBox worker is already running.") from None
    lock.listen(1)
    return lock


def clean_up(client) -> None:
    removed = docker_tools.remove(client)
    shutil.rmtree(FOLDER, ignore_errors=True)
    if removed:
        log.info("Removed %s leftovers of earlier sandboxes", removed)


def start_worker(name: str, handler, options: dict) -> Worker:
    async def process(job, token):
        await handler.handle(job.data["id"])

    worker = Worker(name, process, options)
    worker.on("failed", lambda job, err: log.error("Job failed: %s", err))
    worker.on("error", lambda err, *_: log.error("Queue problem: %s", err))
    return worker


async def serve(client) -> None:
    env = {**read_env_file(ENV_FILE), **os.environ}
    app = json.loads(APP_FILE.read_text(encoding="utf-8"))
    at_once = int(env.get("SANDBOXES_AT_ONCE", "1"))
    sandboxes = Sandboxes(
        client,
        app,
        json.loads(CHECKS_FILE.read_text(encoding="utf-8")),
        at_once=at_once,
    )
    api_url = f"http://127.0.0.1:{env.get('API_PORT', '4000')}"
    rules = json.loads(REPAIRS_FILE.read_text(encoding="utf-8"))

    def connect_to_claude():
        # Without a key in deploy/.env, the package looks for a sign-in by `ant auth login`.
        return anthropic.AsyncAnthropic(api_key=env.get("ANTHROPIC_API_KEY") or None)

    fixers = [ClaudeFixer(connect_to_claude, rules)]
    async with httpx.AsyncClient(base_url=api_url, timeout=60) as api:
        jobs = {
            "experiments": (ExperimentRunner(api, sandboxes, checks_hash()), at_once),
            # Mostly waits for its experiments, so it needs no place among them.
            "investigations": (Investigator(api, set(app["stubs"]), checks_hash(), at_once), 1),
            "repairs": (Repairer(api, Trials(sandboxes, rules), fixers), 1),
        }
        options = {
            "connection": {"host": "127.0.0.1", "port": int(env.get("REDIS_PORT", "6380"))},
            # The control API itself counts how often a job stopped the worker.
            "maxStalledCount": 10,
        }
        workers = [
            start_worker(name, handler, {**options, "concurrency": concurrency})
            for name, (handler, concurrency) in jobs.items()
        ]
        log.info("Waiting for work. Press Ctrl+C to stop.")
        try:
            await asyncio.Event().wait()
        finally:
            for worker in workers:
                await worker.close(force=True)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    for name in ("httpx", "httpx2"):  # the second belongs to the Claude package
        logging.getLogger(name).setLevel(logging.WARNING)
    lock = only_one_worker()
    client = docker_tools.connect()
    clean_up(client)  # in case the last worker was killed
    try:
        with contextlib.suppress(KeyboardInterrupt):
            asyncio.run(serve(client))
    finally:
        clean_up(client)
        lock.close()


if __name__ == "__main__":
    main()
