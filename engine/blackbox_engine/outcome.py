"""What an experiment can end with, and the error that ends it early."""

from dataclasses import dataclass


@dataclass(frozen=True)
class Outcome:
    outcome: str  # "passed", "failed" or "unclear"
    summary: str
    fingerprint: str | None = None
    # True if trying again could give an answer, for example after a time limit.
    retryable: bool = False
    log: str | None = None
    # Names of the app's own tests that failed.
    failed_tests: frozenset[str] = frozenset()


class Unclear(Exception):
    """The experiment could not answer the question. This is never a FAIL."""

    def __init__(self, summary: str, retryable: bool = False, log: str | None = None):
        super().__init__(summary)
        self.retryable = retryable
        self.log = log

    def as_outcome(self) -> Outcome:
        return Outcome("unclear", str(self), retryable=self.retryable, log=self.log)