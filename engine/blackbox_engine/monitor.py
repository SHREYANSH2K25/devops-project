"""Tests the live app again and again, and reports every result to the control API."""

import asyncio
import logging

import httpx

from .checks import RunResult, load_checks, run_checks
from .settings import Settings
from .traces import fetch_trace

log = logging.getLogger("engine")


def to_report(run: RunResult, trace: dict | None) -> dict:
    report = {
        "result": run.result,
        "startedAt": run.started_at,
        "durationMs": run.duration_ms,
        "reason": run.reason,
        "trace": {"id": run.trace_id, **trace} if trace else None,
        "failure": None,
    }
    if run.failure:
        report["failure"] = {
            "fingerprint": run.failure.fingerprint,
            "summary": run.failure.summary,
        }
    return report


class Monitor:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.definition = load_checks(settings.checks_file)

    async def run_once(self, client: httpx.AsyncClient) -> float:
        """Runs the checks, reports the result, and returns the seconds until the next run."""
        s = self.settings
        run = await run_checks(self.definition, s.shop_url)
        trace = None
        if run.result != "INCONCLUSIVE":
            trace = await fetch_trace(client, s.jaeger_url, run.trace_id)

        response = await client.post(
            f"{s.control_api_url}/test-runs", json=to_report(run, trace), timeout=10
        )
        response.raise_for_status()
        saved = response.json()
        log.info(
            "%s %s incident=%s",
            saved["result"],
            run.failure.summary if run.failure else run.reason or "",
            saved["incidentId"],
        )
        unconfirmed = saved["result"] == "FAIL" and saved["incidentId"] is None
        return s.retry_seconds if unconfirmed else s.interval_seconds

    async def run_forever(self):
        async with httpx.AsyncClient() as client:
            while True:
                try:
                    pause = await self.run_once(client)
                except Exception:  # one bad round must not end monitoring
                    log.exception("this round could not be completed")
                    pause = self.settings.interval_seconds
                await asyncio.sleep(pause)
