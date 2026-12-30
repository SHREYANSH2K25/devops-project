import asyncio
import json
from pathlib import Path

import httpx
import pytest

from blackbox_engine.checks import load_checks, run_checks

DEFINITION = load_checks(Path(__file__).parent.parent / "checks" / "demo-shop.json")


class Shop:
    """A pretend shop. `break_with` replaces the reply to one path."""

    def __init__(self):
        self.next_id = 0
        self.broken = {}
        self.trace_headers = []

    def handle(self, request: httpx.Request) -> httpx.Response:
        self.trace_headers.append(request.headers["traceparent"])
        path = request.url.path
        for prefix, reply in self.broken.items():
            if path.startswith(prefix):
                if isinstance(reply, Exception):
                    raise reply
                return reply(self)
        if path == "/api/orders":
            self.next_id += 1
            return httpx.Response(
                201, json={"id": self.next_id, "status": "paid", "totalPaise": 69700}
            )
        if path.startswith("/api/orders/"):
            return httpx.Response(200, json={"id": self.next_id, "status": "paid"})
        if path.startswith("/api/payments/"):
            assert path.endswith(f"/{self.next_id}")
            return httpx.Response(200, json={"status": "approved", "amountPaise": 69700})
        return httpx.Response(200, json=[])


@pytest.fixture
def shop():
    return Shop()


def run(shop):
    return asyncio.run(run_checks(DEFINITION, "http://shop", httpx.MockTransport(shop.handle)))


def error(status, code):
    def reply(shop):
        shop.next_id += 1
        details = {"orderId": shop.next_id}
        body = {"error": {"code": code, "message": "x", "details": details}}
        return httpx.Response(status, json=body)

    return reply


def test_passes_and_uses_one_trace_per_check(shop):
    result = run(shop)
    assert result.result == "PASS"
    assert result.failure is None
    trace_ids = [h.split("-")[1] for h in shop.trace_headers]
    assert len(set(trace_ids[:2])) == 1 and len(set(trace_ids[2:])) == 1
    assert trace_ids[0] != trace_ids[2] == result.trace_id


def test_same_failure_has_the_same_fingerprint_despite_new_ids(shop):
    shop.broken["/api/orders"] = error(504, "payment_timeout")
    first, second = run(shop), run(shop)
    assert first.result == "FAIL"
    assert first.failure.summary == "checkout / place order: 504 payment_timeout"
    assert first.trace_id != second.trace_id
    assert first.failure.fingerprint == second.failure.fingerprint


def test_different_failures_have_different_fingerprints(shop):
    replies = {
        "timeout": error(504, "payment_timeout"),
        "unavailable": error(502, "payment_unavailable"),
        "html page": lambda _: httpx.Response(502, text="<html>502</html>"),
        "wrong total": lambda _: httpx.Response(
            201, json={"id": 1, "status": "paid", "totalPaise": 1}
        ),
        "wrong status": lambda _: httpx.Response(
            201, json={"id": 1, "status": "pending", "totalPaise": 69700}
        ),
        "no id": lambda _: httpx.Response(201, json={"status": "paid", "totalPaise": 69700}),
        "not json": lambda _: httpx.Response(201, text="hello"),
        "slow": httpx.ReadTimeout("slow"),
        "dropped": httpx.ReadError("dropped"),
    }
    prints = {}
    for name, reply in replies.items():
        shop.broken["/api/orders"] = reply
        result = run(shop)
        assert result.result == "FAIL", name
        prints[name] = result.failure.fingerprint
    assert len(set(prints.values())) == len(replies)


def test_stops_at_the_first_failure(shop):
    shop.broken["/api/"] = error(500, "internal_error")
    result = run(shop)
    assert result.failure.summary == "browse / list users: 500 internal_error"
    assert len(shop.trace_headers) == 1


@pytest.mark.parametrize("problem", [httpx.ConnectError("x"), httpx.ConnectTimeout("x")])
def test_unreachable_app_is_inconclusive_not_a_failure(shop, problem):
    shop.broken["/api/orders"] = problem
    result = run(shop)
    assert result.result == "INCONCLUSIVE"
    assert result.failure is None


def test_check_file_is_valid():
    assert json.dumps(DEFINITION)
    for check in DEFINITION["checks"]:
        assert check["steps"] and all(s["expect"]["status"] for s in check["steps"])
