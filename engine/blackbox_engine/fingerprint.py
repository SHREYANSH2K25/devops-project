"""A short code for how a check failed, so that repeats can be grouped."""

import hashlib
import json
from dataclasses import asdict, dataclass


@dataclass(frozen=True)
class Failure:
    """Holds only facts that are the same every time this failure happens.

    IDs, times and message texts are left out on purpose. They change between runs,
    and the same failure would then look like many different ones.
    """

    app: str
    check: str
    step: str
    kind: str  # "status", "body", "slow" or "connection"
    status: int | None = None
    code: str | None = None
    fields: tuple[str, ...] = ()

    @property
    def fingerprint(self) -> str:
        text = json.dumps(asdict(self), sort_keys=True)
        return "fp_" + hashlib.sha256(text.encode()).hexdigest()[:16]

    @property
    def summary(self) -> str:
        what = {
            "status": f"{self.status} {self.code or 'without an error code'}",
            "body": f"wrong value in {', '.join(self.fields)}",
            "slow": "no answer within the time limit",
            "connection": "the connection was dropped",
        }[self.kind]
        return f"{self.check} / {self.step}: {what}"
