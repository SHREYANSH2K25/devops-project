"""Reads one trace from Jaeger and keeps a short summary of it."""

import asyncio
import logging

import httpx

log = logging.getLogger("engine")
MAX_SPANS = 100


def summarize(trace: dict) -> dict:
    processes = trace["processes"]
    spans = sorted(trace["spans"], key=lambda s: s["startTime"])
    start = spans[0]["startTime"]

    def is_error(span):
        return any(t["key"] == "error" and t["value"] in (True, "true") for t in span["tags"])

    return {
        "services": sorted({processes[s["processID"]]["serviceName"] for s in spans}),
        "spans": [
            {
                "service": processes[s["processID"]]["serviceName"],
                "operation": s["operationName"],
                "startMs": round((s["startTime"] - start) / 1000),
                "durationMs": round(s["duration"] / 1000),
                "error": is_error(s),
            }
            for s in spans[:MAX_SPANS]
        ],
    }


async def fetch_trace(client: httpx.AsyncClient, jaeger_url, trace_id, tries=8, pause=1.0):
    """Returns a summary, or None. A missing trace never changes a test result.

    Services send their parts at different times, and a slow one may still be working
    after the caller gave up. So wait until two checks in a row find nothing new.
    """
    latest, unchanged = None, 0
    for _ in range(tries):
        await asyncio.sleep(pause)
        try:
            response = await client.get(f"{jaeger_url}/api/traces/{trace_id}", timeout=5)
            data = response.json().get("data") if response.status_code == 200 else None
            found = data[0] if data and data[0].get("spans") else None
        except (httpx.HTTPError, ValueError) as err:
            log.warning("could not read trace %s: %r", trace_id, err)
            return None
        if found and latest and len(found["spans"]) == len(latest["spans"]):
            unchanged += 1
            if unchanged == 2:
                break
        else:
            unchanged = 0
        latest = found or latest
    return summarize(latest) if latest else None
