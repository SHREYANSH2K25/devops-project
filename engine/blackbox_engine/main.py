"""Starts the engine: monitoring in the background, plus a health address."""

import asyncio
import contextlib
import logging
from contextlib import asynccontextmanager

from fastapi import FastAPI, Response

from .monitor import Monitor
from .settings import load_settings

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
logging.getLogger("httpx").setLevel(logging.WARNING)


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.monitoring = asyncio.create_task(Monitor(load_settings()).run_forever())
    yield
    app.state.monitoring.cancel()
    with contextlib.suppress(asyncio.CancelledError):
        await app.state.monitoring


app = FastAPI(lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)


@app.get("/health")
async def health(response: Response):
    if app.state.monitoring.done():
        response.status_code = 503
        return {"status": "monitoring has stopped"}
    return {"status": "ok"}
