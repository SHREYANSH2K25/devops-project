import asyncio
import json

import httpx
import pytest

from blackbox_engine import monitor as module
from blackbox_engine.checks import RunResult
from blackbox_engine.fingerprint import Failure
from blackbox_engine.settings import load_settings

ENV = {"SHOP_URL": "http://shop/", "CONTROL_API_URL": "http://api", "JAEGER_URL": "http://jaeger"}
FAILURE = Failure("demo-shop", "checkout", "place order", "status", 504, "payment_timeout")


def run_once(monkeypatch, run, reply):
    """Runs one round with a chosen check result while Jaeger is switched off."""
    sent = []

    async def fake_checks(*_):
        return run

    async def no_trace(*_):
        return None

    def handle(request):
        sent.append(json.loads(request.content))
        return httpx.Response(201, json=reply)

    monkeypatch.setattr(module, "run_checks", fake_checks)
    monkeypatch.setattr(module, "fetch_trace", no_trace)

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
            return await module.Monitor(load_settings(ENV)).run_once(client)

    return asyncio.run(go()), sent[0]


def test_reports_a_failure_without_a_trace_and_looks_again_soon(monkeypatch):
    run = RunResult("FAIL", "2026-01-01T00:00:00+00:00", 2100, "abc", FAILURE)
    pause, report = run_once(monkeypatch, run, {"result": "FAIL", "incidentId": None})
    assert pause == 10
    assert report["trace"] is None
    assert report["failure"] == {"fingerprint": FAILURE.fingerprint, "summary": FAILURE.summary}


def test_returns_to_the_normal_pace_once_there_is_an_incident(monkeypatch):
    run = RunResult("FAIL", "2026-01-01T00:00:00+00:00", 2100, "abc", FAILURE)
    pause, _ = run_once(monkeypatch, run, {"result": "FAIL", "incidentId": 7})
    assert pause == 60


def test_one_bad_round_does_not_end_monitoring(monkeypatch):
    rounds = []

    async def broken_round(self, client):
        rounds.append(1)
        raise httpx.ConnectError("control API is off")

    async def no_sleep(_):
        if len(rounds) == 3:
            raise asyncio.CancelledError

    monkeypatch.setattr(module.Monitor, "run_once", broken_round)
    monkeypatch.setattr(module.asyncio, "sleep", no_sleep)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(module.Monitor(load_settings(ENV)).run_forever())
    assert len(rounds) == 3


def test_refuses_a_too_short_interval():
    with pytest.raises(ValueError):
        load_settings({**ENV, "CHECK_INTERVAL_SECONDS": "1"})
