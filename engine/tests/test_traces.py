import asyncio

import httpx

from blackbox_engine.traces import fetch_trace


def span(process, name, start, duration, error=False):
    tags = [{"key": "error", "value": True}] if error else []
    return {
        "processID": process, "operationName": name,
        "startTime": start, "duration": duration, "tags": tags,
    }


PROCESSES = {"p1": {"serviceName": "order"}, "p2": {"serviceName": "payment"}}
ORDER = span("p1", "POST /orders", 1_000_000, 2_010_000, error=True)
PAYMENT = span("p2", "POST /payments", 1_005_000, 3_002_000)


def fetch(replies):
    replies = iter(replies)

    def handle(request):
        reply = next(replies)
        if isinstance(reply, Exception):
            raise reply
        if reply is None:
            return httpx.Response(404, json={"data": None})
        return httpx.Response(200, json={"data": [{"spans": reply, "processes": PROCESSES}]})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
            return await fetch_trace(client, "http://jaeger", "abc", tries=6, pause=0)

    return asyncio.run(go())


def test_waits_for_the_slow_service_and_summarizes():
    both = [PAYMENT, ORDER]
    summary = fetch([None, [ORDER], [ORDER], both, both, both])
    assert summary["services"] == ["order", "payment"]
    assert summary["spans"] == [
        {"service": "order", "operation": "POST /orders",
         "startMs": 0, "durationMs": 2010, "error": True},
        {"service": "payment", "operation": "POST /payments",
         "startMs": 5, "durationMs": 3002, "error": False},
    ]


def test_missing_trace_or_jaeger_gives_none():
    assert fetch([None] * 6) is None
    assert fetch([httpx.ConnectError("off")]) is None
