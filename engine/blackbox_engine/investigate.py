"""Works out which changes caused an incident. A plain program decides every step.

    narrow -> reproduce (or widen) -> search -> confirm in the entire app
"""

import asyncio
import logging
from dataclasses import dataclass

import httpx

from .search import Cause, Group, Search

log = logging.getLogger("blackbox.investigate")
SHARED = "shared"  # the service name of changes that affect the entire app


@dataclass(frozen=True)
class Limits:
    experiments: int = 40
    seconds: float = 60 * 60


@dataclass(frozen=True)
class Scope:
    """Which changes to look at, and which services run for real. No services: all of them."""

    name: str
    suspects: Group
    services: tuple[str, ...] = ()


class CannotContinue(Exception):
    """The investigation has to stop, and the message says why."""


class LimitReached(Exception):
    """Too many experiments."""


def usable(changes: list[dict]) -> tuple[list[dict], list[dict]]:
    """Splits off the changes that a sandbox cannot add to the good version."""
    good, ruled_out = [], []
    for c in changes:
        if c["effect"] == "removed":
            reason = "was undone, which cannot be tested"
            ruled_out.append({"number": c["number"], "reason": reason})
        elif not c["replayable"]:
            reason = "resolves a merge conflict and cannot be applied alone"
            ruled_out.append({"number": c["number"], "reason": reason})
        else:
            good.append(c)
    return good, ruled_out


def scopes(changes: list[dict], incident: dict, can_replace: set[str]) -> list[Scope]:
    """From small and fast to the entire app. Each next one is used if the last one is not enough.

    `can_replace` holds the services that have a stand-in.
    """
    everything = tuple(c["number"] for c in changes)
    traces = [(incident[run] or {}).get("trace") for run in ("firstFailedRun", "lastGoodRun")]
    near = changes
    if traces[0]:  # without the failed trace there is no telling what took part
        seen = {s for t in traces if t for s in t["services"]} | {SHARED}
        near = [c for c in changes if c["service"] in seen]
    suspects = tuple(c["number"] for c in near)
    changed = {c["service"] for c in near}

    found = []
    if suspects and SHARED not in changed and can_replace - changed:
        found.append(Scope("small group", suspects, tuple(sorted(changed))))
    if suspects and suspects != everything:
        found.append(Scope("entire app, changes near the failure", suspects))
    found.append(Scope("entire app, all changes", everything))
    return found


class Investigation:
    def __init__(self, api: httpx.AsyncClient, number: int, limits: Limits, at_once: int,
                 pause: float = 1.0):
        self.api = api
        self.number = number
        self.limits = limits
        self.at_once = at_once
        self.pause = pause
        self.used = 0
        self.failing: Group = ()  # the smallest group known to FAIL
        self.scope: Scope | None = None

    async def test(self, changes: Group, services: tuple[str, ...], purpose: str) -> str:
        for _ in range(2):  # a time limit or Docker problem may be gone the second time
            if self.used >= self.limits.experiments:
                raise LimitReached(
                    f"the limit of {self.limits.experiments} experiments was reached"
                )
            self.used += 1
            experiment = await self.run(changes, services, purpose)
            if not experiment["retryable"]:
                break
        log.info("Investigation %s: %s, changes %s: %s",
                 self.number, purpose, list(changes) or "none", experiment["result"])
        return experiment["result"]

    async def run(self, changes: Group, services: tuple[str, ...], purpose: str) -> dict:
        reply = await self.api.post(
            f"/investigations/{self.number}/experiments",
            json={"changes": list(changes), "services": list(services), "purpose": purpose},
        )
        if reply.status_code == 422:
            raise CannotContinue(reply.json()["error"]["message"])
        experiment = reply.raise_for_status().json()
        while experiment["status"] != "finished":
            await asyncio.sleep(self.pause)
            # Always ask per incident, because that decides what counts as a FAIL.
            reply = await self.api.get(
                f"/experiments/{experiment['id']}", params={"incident": self.incident_id}
            )
            experiment = reply.raise_for_status().json()
        return experiment

    async def reproduces(self, scope: Scope) -> str | None:
        """Returns what is wrong, or None if the failure appears because of these changes."""
        good = await self.test((), scope.services, "the good version")
        if good != "PASS":
            return f"the good version itself gave {good}"
        together = await self.test(scope.suspects, scope.services, "all suspects")
        if together != "FAIL":
            return f"all suspects together gave {together}"
        return None

    async def investigate(self, incident: dict, can_replace: set[str]) -> dict:
        self.incident_id = incident["id"]
        changes, ruled_out = usable(incident["changesSinceLastPass"])
        cause, outcome = Cause(()), "not_reproduced"
        problem = "no change was deployed since the last good check that can be tested"
        try:
            async with asyncio.timeout(self.limits.seconds):
                for scope in scopes(changes, incident, can_replace) if changes else []:
                    self.scope, self.failing = scope, ()
                    log.info("Investigation %s: %s", self.number, scope.name)
                    problem = await self.reproduces(scope)
                    if problem:
                        continue
                    outcome = "not_proven"
                    cause = await self.search(scope, changes)
                    result = await self.test(cause.guilty, (), "confirm in the entire app")
                    if result == "FAIL":
                        outcome = "found"
                        break
                    problem = f"the cause found in the {scope.name} gave {result} in the entire app"
        except CannotContinue as stop:
            problem = str(stop)
        except LimitReached as stop:
            outcome, problem = "not_proven", str(stop)
        except TimeoutError:
            outcome = "not_proven"
            problem = f"the limit of {self.limits.seconds / 60:g} minutes was reached"

        if outcome != "found":
            cause = Cause(self.failing)
        summary = problem if outcome != "found" else describe(cause)
        if outcome == "not_proven" and cause.guilty:
            summary += f"; smallest failing group so far: {numbers(cause.guilty)}"
        ruled_out += [
            {"number": c["number"], "reason": "not close to the failure"}
            for c in changes if outcome == "found" and c["number"] not in self.scope.suspects
        ]
        return {
            "outcome": outcome,
            "summary": summary,
            "report": {
                "guilty": list(cause.guilty),
                "unsure": list(cause.unsure),
                "ruledOut": ruled_out,
                "services": list(self.scope.services) if self.scope else [],
            },
        }

    async def search(self, scope: Scope, changes: list[dict]) -> Cause:
        async def test(group: Group) -> str:
            return await self.test(group, scope.services, "search")

        finder = Search(test, self.at_once)
        finder.known = {(): "PASS", scope.suspects: "FAIL"}
        finder.smallest = scope.suspects
        commits = [c["commit"] for c in changes if c["number"] in scope.suspects]
        try:
            return await finder.find(scope.suspects, len(set(commits)) == len(commits))
        finally:
            self.failing = finder.smallest


def numbers(group: Group) -> str:
    return " + ".join(str(n) for n in group)


def describe(cause: Cause) -> str:
    many = len(cause.guilty) > 1
    text = f"change{'s' if many else ''} {numbers(cause.guilty)} {'cause' if many else 'causes'}"
    text += " the failure" + (" together" if many else "")
    if cause.unsure:
        text += f"; could not test without {numbers(cause.unsure)}"
    return text


class Investigator:
    """Takes one investigation from the queue, runs it and reports the answer."""

    def __init__(self, api, can_replace: set[str], expected_hash: str, at_once: int = 1,
                 limits: Limits | None = None, pause: float = 1.0):
        self.api = api
        self.can_replace = can_replace
        self.expected_hash = expected_hash
        self.at_once = at_once
        self.limits = limits or Limits()
        self.pause = pause

    async def handle(self, number: int) -> None:
        reply = await self.api.post(f"/investigations/{number}/start")
        if reply.status_code in (404, 409):  # already finished, or no longer known
            log.info("Investigation %s: nothing to do", number)
            return
        investigation = reply.raise_for_status().json()
        if investigation["checksHash"] != self.expected_hash:
            answer = {
                "outcome": "not_reproduced",
                "summary": "the check files changed; restart the worker and investigate again",
                "report": {"guilty": [], "unsure": [], "ruledOut": [], "services": []},
            }
        else:
            reply = await self.api.get(f"/incidents/{investigation['incidentId']}")
            incident = reply.raise_for_status().json()
            work = Investigation(self.api, number, self.limits, self.at_once, self.pause)
            answer = await work.investigate(incident, self.can_replace)
        reply = await self.api.post(f"/investigations/{number}/finish", json=answer)
        reply.raise_for_status()
        log.info("Investigation %s: %s, %s", number, answer["outcome"], answer["summary"])
