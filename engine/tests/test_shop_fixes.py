"""Hand-written fixes for the planted failure, tested with the real shop."""

import asyncio
import json
from pathlib import Path

import pytest
from test_shop_sandbox import REPO, broken_shop

from blackbox_engine import docker_tools
from blackbox_engine.fixes import Edit, make_fix
from blackbox_engine.sandbox import Sandboxes
from blackbox_engine.trial import Trials
from blackbox_engine.worker import APP_FILE, CHECKS_FILE

pytestmark = pytest.mark.docker
RULES = json.loads((REPO / "engine" / "repairs" / "demo-shop.json").read_text("utf-8"))


@pytest.fixture(scope="module")
def shop(tmp_path_factory):
    patches = ("3-shorter-payment-timeout", "6-fraud-check")
    return broken_shop(tmp_path_factory.mktemp("shop"), *patches)


@pytest.fixture(scope="module")
def trials():
    app, checks = (json.loads(Path(f).read_text("utf-8")) for f in (APP_FILE, CHECKS_FILE))
    return Trials(Sandboxes(docker_tools.connect(), app, checks), RULES)


def attempt(trials, shop, *edits):
    fix = make_fix(shop, "demo-shop", list(edits), RULES)
    return asyncio.run(trials.run("test-fix", "bad", shop, fix, {"order", "payment"}))


def test_a_good_fix_passes_every_stage(trials, shop):
    edit = Edit("order/config.env", "PAYMENT_TIMEOUT_MS=2000", "PAYMENT_TIMEOUT_MS=10000")
    verdict = attempt(trials, shop, edit)
    assert verdict.result == "PASS", verdict
    assert [s.name for s in verdict.stages] == [
        "alone, order's own tests", "alone", "with its neighbours", "entire app",
    ]  # fmt: skip


def test_a_timeout_that_is_still_too_short_fails_in_the_smallest_group(trials, shop):
    """Only works if the stand-in for Payment is as slow as the broken version."""
    edit = Edit("order/config.env", "PAYMENT_TIMEOUT_MS=2000", "PAYMENT_TIMEOUT_MS=2500")
    verdict = attempt(trials, shop, edit)
    assert verdict.result == "FAIL"
    assert verdict.summary == "alone: checkout / place order: 504 payment_timeout"


def test_a_fix_that_hides_the_error_fails_the_apps_own_tests(trials, shop):
    """Calls a payment approved although nobody knows whether it was."""
    edit = Edit("order/src/clients.js", "    } catch (err) {\n      const error = isTimeout(err)",
                "    } catch (err) {\n      if (isTimeout(err)) return 'approved';\n"
                "      const error = isTimeout(err)")  # fmt: skip
    verdict = attempt(trials, shop, edit)
    assert verdict.result == "FAIL"
    assert verdict.summary == "alone, order's own tests: order's own tests failed"
    assert "reports a payment that takes too long" in verdict.stages[0].outcome.log
