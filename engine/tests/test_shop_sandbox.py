"""The main example, with the real shop. Takes one to two minutes."""

import asyncio
import io
import json
import subprocess
import tarfile
from pathlib import Path

import pytest

from blackbox_engine import docker_tools, workspace
from blackbox_engine.sandbox import Sandboxes
from blackbox_engine.worker import APP_FILE, CHECKS_FILE

pytestmark = pytest.mark.docker
REPO = Path(__file__).parent.parent.parent
SCENARIOS = REPO / "demo-shop" / "scenarios"


def broken_shop(folder, *scenarios, sorted_products=False):
    """The shop from this repository plus planted changes, as a tar file.

    Sorting the products breaks one of Order's own tests, but not the checkout.
    """
    # Without this setting, Git on Windows would change the line endings.
    command = ["git", "-c", "core.autocrlf=false", "archive", "--format=tar", "HEAD", "demo-shop"]
    source = subprocess.run(command, cwd=REPO, capture_output=True, check=True).stdout
    workspace.create(folder / "base", source, [])
    for name in scenarios:
        patch = (SCENARIOS / f"{name}.patch").read_bytes()
        workspace.apply_patch(folder / "base" / "demo-shop", 0, patch)
    if sorted_products:
        file = folder / "base" / "demo-shop" / "order" / "src" / "products.js"
        code = file.read_bytes()
        assert code.count(b"ORDER BY id") == 1
        file.write_bytes(code.replace(b"ORDER BY id", b"ORDER BY name, id"))
    data = io.BytesIO()
    with tarfile.open(fileobj=data, mode="w") as tar:
        tar.add(folder / "base" / "demo-shop", arcname="demo-shop")
    return data.getvalue()


def test_a_stand_in_for_a_slow_payment_service_is_just_as_slow(tmp_path):
    """The good version already has the fraud check, and only Order changes. A stand-in that
    answered at once would let the shorter payment timeout pass."""
    source = broken_shop(tmp_path, "6-fraud-check")
    app = json.loads(APP_FILE.read_text(encoding="utf-8"))
    boxes = Sandboxes(docker_tools.connect(), app, json.loads(CHECKS_FILE.read_text("utf-8")))
    shorter_timeout = (SCENARIOS / "3-shorter-payment-timeout.patch").read_bytes()
    # These patches start inside the shop's folder.
    shorter_timeout = shorter_timeout.replace(b"a/order", b"a/demo-shop/order")
    shorter_timeout = shorter_timeout.replace(b"b/order", b"b/demo-shop/order")
    outcome = asyncio.run(
        boxes.run("test-shop", "base", source, [(3, shorter_timeout)], ["order"])
    )

    [pay, _] = boxes.recordings["base", "payment"]
    assert 3000 <= pay["response"]["fixedDelayMilliseconds"] < 4000
    assert outcome.summary == "checkout / place order: 504 payment_timeout"
