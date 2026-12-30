"""Settings, read from environment variables."""

import os
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Settings:
    shop_url: str
    control_api_url: str
    jaeger_url: str
    interval_seconds: float
    # After a first failure, look again sooner to find out whether it was a blip.
    retry_seconds: float
    checks_file: Path


def load_settings(env=os.environ) -> Settings:
    interval = float(env.get("CHECK_INTERVAL_SECONDS", "60"))
    if interval < 5:
        raise ValueError("CHECK_INTERVAL_SECONDS must be at least 5")
    return Settings(
        shop_url=env["SHOP_URL"].rstrip("/"),
        control_api_url=env["CONTROL_API_URL"].rstrip("/"),
        jaeger_url=env["JAEGER_URL"].rstrip("/"),
        interval_seconds=interval,
        retry_seconds=min(10, interval),
        checks_file=Path(__file__).parent.parent / "checks" / "demo-shop.json",
    )
