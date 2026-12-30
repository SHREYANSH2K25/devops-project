"""Stubs: small stand-ins for services that no chosen change touches.

The replies and their delays are copied from the real service. A stand-in that is faster
than the service it replaces could hide the failure we are looking for.
"""

import json
import statistics
import time
from pathlib import Path

import httpx

WIREMOCK_IMAGE = "wiremock/wiremock:3.13.2-alpine"
SAMPLES = 3


def fill(value, n: int):
    """Puts a number where the app file says {n}."""
    if isinstance(value, dict):
        return {k: fill(v, n) for k, v in value.items()}
    if value == "{n}":
        return n
    return value.replace("{n}", str(n)) if isinstance(value, str) else value


async def record(requests: list[dict], base_url: str, transport=None) -> list[dict]:
    """Sends the requests to the real service and turns the answers into WireMock mappings."""
    # One round is not measured, because a service is slower just after it starts.
    rounds = []
    async with httpx.AsyncClient(base_url=base_url, timeout=30, transport=transport) as client:
        for n in range(1, SAMPLES + 2):
            answers = []
            for request in requests:
                start = time.perf_counter()  # monotonic() has steps of 16 ms on Windows
                response = await client.request(
                    request.get("method", "GET"),
                    fill(request["path"], n),
                    json=fill(request.get("body"), n),
                )
                answers.append((response, round((time.perf_counter() - start) * 1000)))
                if not response.is_success:
                    raise ValueError(f"{request['path']} answered {response.status_code}")
            rounds.append(answers)
    return [
        mapping(request, rounds[-1][i][0], round(statistics.median(r[i][1] for r in rounds[1:])))
        for i, request in enumerate(requests)
    ]


def mapping(request: dict, response: httpx.Response, delay_ms: int) -> dict:
    body, copy = response.json(), request.get("copy", {})
    text = json.dumps({**body, **copy} if copy else body)
    for value in copy.values():  # numbers must stay numbers, so no quotes around them
        text = text.replace(json.dumps(value), value)
    matcher = {
        "method": request.get("method", "GET"),
        "urlPathPattern": request["path"].replace("{n}", "[0-9]+"),
    }
    if "body" in request:
        # Any other difference in the body gets no answer, and the result is then unclear.
        expected = json.dumps(request["body"]).replace('"{n}"', '"${json-unit.any-number}"')
        matcher["bodyPatterns"] = [{"equalToJson": expected}]
    reply = {
        "status": response.status_code,
        "headers": {"Content-Type": "application/json; charset=utf-8"},
        "body": text,
        "fixedDelayMilliseconds": delay_ms,
    }
    if copy:
        reply["transformers"] = ["response-template"]
    return {"request": matcher, "response": reply}


def stub_service(mappings: list[dict], port: int, folder: Path) -> dict:
    """The Compose settings of a stand-in. The mappings are written to `folder`."""
    folder.mkdir(parents=True)
    (folder / "mappings.json").write_text(json.dumps({"mappings": mappings}), encoding="utf-8")
    return {
        "image": WIREMOCK_IMAGE,
        "command": ["--port", str(port), "--disable-banner"],
        "volumes": [
            {"type": "bind", "source": str(folder), "target": "/home/wiremock/mappings",
             "read_only": True},
        ],
        "healthcheck": {
            "test": ["CMD", "wget", "-q", "-O", "/dev/null",
                     f"http://127.0.0.1:{port}/__admin/mappings"],
            "interval": "2s", "timeout": "5s", "retries": 40,
        },
        "mem_limit": 256 * 1024**2,
    }  # fmt: skip


def describe(service: str, mappings: list[dict]) -> str:
    parts = [
        f"{m['request']['method']} {m['request']['urlPathPattern']}"
        f" {m['response']['fixedDelayMilliseconds']} ms"
        for m in mappings
    ]
    return f"stand-in for {service}: " + ", ".join(parts)