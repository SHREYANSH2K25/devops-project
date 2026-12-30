"""Runs the checks in a check file against a running app.

The same file will be used on the live app and, later, on sandboxes, so a result
means the same thing in both places.
"""

import json
import secrets
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path

import httpx

from .fingerprint import Failure

DEFAULT_TIME_LIMIT_SECONDS = 20
MISSING = object()


@dataclass
class RunResult:
    result: str  # PASS, FAIL or INCONCLUSIVE
    started_at: str
    duration_ms: int
    trace_id: str | None  # the failed check, or the last one if all passed
    failure: Failure | None = None
    reason: str | None = None


def load_checks(path: Path) -> dict:
    return json.loads(path.read_text(encoding="utf-8"))


def wrong_fields(expected: dict, actual) -> tuple[str, ...]:
    """Names of the expected fields that are missing or different. Extra fields are fine."""
    if not isinstance(actual, dict):
        return tuple(sorted(expected))
    return tuple(sorted(k for k, v in expected.items() if actual.get(k, MISSING) != v))


def parse_json(response: httpx.Response):
    try:
        return response.json()
    except ValueError:  # for example, nginx's own HTML error page
        return None


def error_code(body) -> str | None:
    error = body.get("error") if isinstance(body, dict) else None
    code = error.get("code") if isinstance(error, dict) else None
    return code if isinstance(code, str) else None


async def run_step(client, step, saved, trace_id) -> dict | None:
    """Returns None if the step passed, or what went wrong."""
    try:
        response = await client.request(
            step.get("method", "GET"),
            step["path"].format(**saved),
            json=step.get("body"),
            timeout=step.get("timeLimitSeconds", DEFAULT_TIME_LIMIT_SECONDS),
            # The W3C trace header. The services continue this trace, so we know its ID.
            headers={"traceparent": f"00-{trace_id}-{secrets.token_hex(8)}-01"},
        )
    except (httpx.ConnectError, httpx.ConnectTimeout):
        raise
    except httpx.TimeoutException:
        return {"kind": "slow"}
    except httpx.TransportError:
        return {"kind": "connection"}

    body = parse_json(response)
    expect = step["expect"]
    if response.status_code != expect["status"]:
        return {"kind": "status", "status": response.status_code, "code": error_code(body)}

    names = {**expect.get("json", {})}
    wrong = set(wrong_fields(names, body))
    for name, field in step.get("save", {}).items():
        if isinstance(body, dict) and field in body:
            saved[name] = body[field]
        else:
            wrong.add(field)
    if wrong:
        return {"kind": "body", "status": response.status_code, "fields": tuple(sorted(wrong))}
    return None


async def run_checks(definition: dict, base_url: str, transport=None) -> RunResult:
    """Runs every check in order and stops at the first failure.

    Stopping matters: one broken service can fail many checks, and that must not
    look like many separate problems.
    """
    started_at = datetime.now(UTC).isoformat()
    start = time.monotonic()
    trace_id = None

    def finish(result, **details):
        duration_ms = round((time.monotonic() - start) * 1000)
        return RunResult(result, started_at, duration_ms, trace_id, **details)

    async with httpx.AsyncClient(base_url=base_url, transport=transport) as client:
        for check in definition["checks"]:
            trace_id = secrets.token_hex(16)
            saved = {}
            for step in check["steps"]:
                try:
                    problem = await run_step(client, step, saved, trace_id)
                except (httpx.ConnectError, httpx.ConnectTimeout):
                    return finish("INCONCLUSIVE", reason="the app could not be reached")
                if problem:
                    failure = Failure(definition["app"], check["name"], step["name"], **problem)
                    return finish("FAIL", failure=failure)
    return finish("PASS")
