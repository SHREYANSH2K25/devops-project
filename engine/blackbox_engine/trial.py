"""Tests one fix in three stages: alone, with its neighbours, then in the entire app.

The fix goes on top of the broken version. Stand-ins also copy the broken version, because
a stand-in without the slow fraud check would let a useless fix pass.
"""

import time
from dataclasses import dataclass, replace

from .fixes import Fix
from .outcome import Outcome
from .sandbox import Sandboxes


@dataclass(frozen=True)
class Stage:
    name: str
    outcome: Outcome
    seconds: float


@dataclass(frozen=True)
class Verdict:
    result: str  # "PASS", "FAIL" or "INCONCLUSIVE"
    summary: str
    stages: tuple[Stage, ...]


class Trials:
    def __init__(self, sandboxes: Sandboxes, rules: dict):
        self.sandboxes = sandboxes
        self.rules = rules
        # The app's own tests that already failed before any fix, per version and service.
        self.failed_before: dict[tuple[str, str], frozenset[str]] = {}

    async def run(self, label: str, base: str, source: bytes, fix: Fix,
                  guilty_services: set[str]) -> Verdict:
        stages: list[Stage] = []
        for name, is_own_tests, step in self.plan(label, base, source, fix, guilty_services):
            start = time.monotonic()
            outcome = await step()
            stages.append(Stage(name, outcome, round(time.monotonic() - start, 1)))
            if outcome.outcome == "failed":
                return Verdict("FAIL", f"{name}: {outcome.summary}", tuple(stages))
            # Such as tests that hang since the fix.
            if outcome.outcome == "unclear" and is_own_tests:
                return Verdict("INCONCLUSIVE", f"{name}: {outcome.summary}", tuple(stages))
        # Small groups may be unclear, for example if a broken service cannot be copied.
        # The entire app, which comes last, has to pass.
        if outcome.outcome == "passed":
            return Verdict("PASS", "passed every stage", tuple(stages))
        return Verdict("INCONCLUSIVE", f"{name}: {outcome.summary}", tuple(stages))

    def plan(self, label, base, source, fix, guilty_services):
        """The stages in order. A stage that would repeat the one before it is left out.

        The second value tells whether the stage runs the app's own tests.
        """
        for service in fix.services:
            yield (
                f"alone, {service}'s own tests",
                True,
                lambda s=service: self.own_tests(label, base, source, fix, s),
            )
        seen = set()
        real = set(fix.services)
        for name, services in [
            ("alone", real), ("with its neighbours", real | guilty_services), ("entire app", None),
        ]:  # fmt: skip
            can_replace = set(self.sandboxes.app["stubs"])
            replaced = frozenset() if services is None else frozenset(can_replace - services)
            if services is not None and (not replaced or replaced in seen):
                continue
            seen.add(replaced)
            chosen = sorted(services) if services else []
            yield name, False, lambda c=chosen: self.sandboxes.run(
                label, base, source, [(0, fix.patch)], c
            )

    async def own_tests(self, label, base, source, fix, service) -> Outcome:
        command = self.rules["ownTests"][service]
        database = self.rules["database"]
        after = await self.sandboxes.own_tests(
            label, source, [(0, fix.patch)], service, command, database
        )
        if after.outcome != "failed":
            return after
        if (base, service) not in self.failed_before:
            before = await self.sandboxes.own_tests(label, source, [], service, command, database)
            if before.outcome == "unclear":
                return before
            self.failed_before[base, service] = before.failed_tests
        # A test that already failed says nothing about the fix. Every other one still counts.
        old = self.failed_before[base, service]
        if new := after.failed_tests - old:
            return replace(after, summary=f"broke {service}'s own tests: {', '.join(sorted(new))}")
        summary = f"no new failures; already failed before: {', '.join(sorted(old))}"
        return Outcome("passed", summary, log=after.log)
