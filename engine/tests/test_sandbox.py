"""Runs real sandboxes with a very small app. Docker Desktop must be running."""

import asyncio
import secrets

import pytest
from test_compose import tar_of

from blackbox_engine import docker_tools
from blackbox_engine.compose import Limits
from blackbox_engine.sandbox import Sandbox, Sandboxes

pytestmark = pytest.mark.docker

WAIT = "test: [CMD, nc, -z, 127.0.0.1, '80']\n      interval: 1s\n      retries: 20"
COMPOSE = f"""
services:
  web:
    build: ./web
    ports: ["127.0.0.1:8080:80"]
    volumes: ["data:/data"]
    healthcheck:
      {WAIT}
volumes:
  data:
"""
DOCKERFILE = ["FROM nginx:1.28-alpine", "COPY site.conf /etc/nginx/conf.d/default.conf"]
SITE = ["server { listen 80; location / {", "return 200;", "} }"]


def text(lines):
    return "".join(f"{line}\n" for line in lines).encode()


SOURCE = tar_of(
    {
        "tiny/compose.yaml": COMPOSE.encode(),
        "tiny/web/Dockerfile": text(DOCKERFILE),
        "tiny/web/site.conf": text(SITE),
    }
)
APP = {
    "folder": "tiny",
    "entry": {"service": "web", "port": 80},
    "composeVariables": {},
    "environment": {},
    "stubs": {},
}
STEP = {"name": "open", "path": "/", "expect": {"status": 200}}
CHECKS = {"app": "tiny", "checks": [{"name": "page", "steps": [STEP]}]}


@pytest.fixture(scope="module")
def client():
    return docker_tools.connect()


def reply(status):
    hunk = f"@@ -1,3 +1,3 @@\n {SITE[0]}\n-return 200;\n+return {status};\n {SITE[2]}\n"
    return 1, f"--- a/tiny/web/site.conf\n+++ b/tiny/web/site.conf\n{hunk}".encode()


def run(client, patches=(), source=SOURCE, limits=None):
    label = f"test-{secrets.token_hex(3)}"
    boxes = Sandboxes(client, APP, CHECKS, limits)
    outcome = asyncio.run(boxes.run(label, "base", source, list(patches), []))
    names = {c.name for c in client.containers.list(all=True)}
    assert not any(label in name for name in names), "a container was left behind"
    return outcome


def test_a_working_app_passes(client):
    outcome = run(client)
    assert (outcome.outcome, outcome.fingerprint) == ("passed", None)


def test_different_failures_have_different_fingerprints(client):
    first, second = run(client, [reply(504)]), run(client, [reply(500)])
    assert first.outcome == second.outcome == "failed"
    assert "504" in first.summary
    assert first.fingerprint != second.fingerprint


def test_a_broken_build_is_unclear_and_final(client):
    hunk = f"@@ -1,2 +1,2 @@\n-{DOCKERFILE[0]}\n+{DOCKERFILE[0]} AS\n {DOCKERFILE[1]}\n"
    broken = f"--- a/tiny/web/Dockerfile\n+++ b/tiny/web/Dockerfile\n{hunk}".encode()
    outcome = run(client, [(1, broken)])
    assert (outcome.outcome, outcome.retryable) == ("unclear", False)
    assert outcome.summary == "the build failed" and outcome.log


def test_a_time_limit_is_unclear_and_leaves_nothing(client):
    outcome = run(client, limits=Limits(seconds=2))
    assert (outcome.outcome, outcome.retryable) == ("unclear", True)
    assert "2 seconds" in outcome.summary


def test_a_sandbox_is_sealed_off_limited_and_fully_removed(client):
    boxes = Sandboxes(client, APP, CHECKS)

    async def go():
        async with Sandbox(boxes, "test-sealed") as box:
            await box.prepare(SOURCE, [])
            await box.start(APP["entry"])
            found = docker_tools.leftovers(client, box.name)
            assert {kind: len(items) for kind, items in found.items()} == {
                "containers": 2, "networks": 2, "volumes": 1, "images": 1,
            }  # fmt: skip
            web = box.containers()["web"]
            for address in ("http://1.1.1.1", "http://host.docker.internal:4000/health/live"):
                code, _ = web.exec_run(["wget", "-q", "-T", "3", "-O", "/dev/null", address])
                assert code != 0, f"the app could reach {address}"
            assert web.attrs["HostConfig"]["Memory"] < 1024**3
            assert web.attrs["HostConfig"]["NanoCpus"] == 1_000_000_000
            return box

    box = asyncio.run(go())
    assert not any(docker_tools.leftovers(client, box.name).values())
    assert not box.folder.exists()


def test_clean_up_removes_only_labelled_things(client):
    name = f"blackbox-test-{secrets.token_hex(3)}"
    labels = {"blackbox": "true", "blackbox.sandbox": name}
    others = {c.id for c in client.containers.list(all=True)}
    ours = client.containers.create("nginx:1.28-alpine", labels=labels)
    bystander = client.containers.create("nginx:1.28-alpine", labels={"blackbox": "false"})
    try:
        client.volumes.create(name, labels=labels)
        assert docker_tools.remove(client, name) == 2
        left = {c.id for c in client.containers.list(all=True)}
        assert ours.id not in left and bystander.id in left and others <= left
    finally:
        bystander.remove(force=True)
