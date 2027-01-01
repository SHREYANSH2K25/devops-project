"""Repairs an incident: collects suggested fixes, tests them and picks the smallest that works.

Tests decide. An author, usually an AI, only suggests edits and never learns more than
what is in its `Task`.
"""

import asyncio
import base64
import logging
from contextlib import asynccontextmanager
from dataclasses import dataclass, field
from typing import Protocol

import httpx

from .fixes import Edit, Fix, Refused, make_fix, read_files
from .trial import Trials, Verdict

log = logging.getLogger("blackbox.repair")
MAX_LOG = 4000


class NoSuggestion(Exception):
    """This author has no answer this time. Others may."""


class Stopped(Exception):
    """No AI can be asked any more, so the repair ends. The message is shown to the user."""


class SpendingLimit(Stopped):
    """The next AI call could cost more than allowed."""


@dataclass(frozen=True)
class Task:
    """Everything an author gets to see."""

    failure: str
    guilty: list[dict]  # number, service, type, message and patch
    files: dict[str, bytes]
    # Earlier attempts in this repair and why they were not good enough.
    earlier: list[dict] = field(default_factory=list)


@dataclass(frozen=True)
class Suggestion:
    edits: list[Edit]
    explanation: str


class Author(Protocol):
    name: str

    async def suggest(self, task: Task, wallet: "Wallet") -> Suggestion: ...


class Wallet:
    """Asks the control API before every paid call, because that is where the limit is kept."""

    def __init__(self, api: httpx.AsyncClient, repair: int):
        self.api = api
        self.repair = repair

    @asynccontextmanager
    async def call(self, purpose: str, model: str, max_cost_micro_usd: int):
        """Yields a dict. Put `costMicroUsd` and `usage` in it when the call is over.

        If that never happens, the highest possible price stays counted.
        """
        body = {"purpose": purpose, "model": model, "maxCostMicroUsd": max_cost_micro_usd}
        reply = await self.api.post(f"/repairs/{self.repair}/ai-calls", json=body)
        if reply.status_code == 402:
            raise SpendingLimit(reply.json()["error"]["message"])
        number, receipt = reply.raise_for_status().json()["id"], {}
        try:
            yield receipt
        finally:
            if receipt:
                reply = await self.api.post(f"/ai-calls/{number}/finish", json=receipt)
                reply.raise_for_status()


@dataclass(frozen=True)
class Limits:
    rounds: int = 5
    seconds: float = 90 * 60


class Repairer:
    """Takes one repair from the queue and carries it out."""

    def __init__(self, api: httpx.AsyncClient, trials: Trials, authors: list[Author],
                 limits: Limits | None = None):
        self.api = api
        self.trials = trials
        self.authors = authors
        self.limits = limits or Limits()
        self.folder = trials.sandboxes.app["folder"]

    async def handle(self, number: int) -> None:
        reply = await self.api.post(f"/repairs/{number}/start")
        if reply.status_code in (404, 409):  # already finished, or no longer known
            log.info("Repair %s: nothing to do", number)
            return
        repair = reply.raise_for_status().json()
        try:
            async with asyncio.timeout(self.limits.seconds):
                answer = await self.repair(repair)
        except Stopped as reason:
            answer = {"outcome": "stopped", "summary": str(reason)}
        except TimeoutError:
            summary = f"the limit of {self.limits.seconds / 60:g} minutes was reached"
            answer = {"outcome": "stopped", "summary": summary}
        (await self.api.post(f"/repairs/{number}/finish", json=answer)).raise_for_status()
        log.info("Repair %s: %s, %s", number, answer["outcome"], answer["summary"])

    async def repair(self, repair: dict) -> dict:
        source = await self.download(f"/commits/{repair['broken']}/source")
        incident = (await self.get(f"/incidents/{repair['incidentId']}")).json()
        guilty = [
            {**change, "patch": (await self.get(f"/changes/{change['number']}/patch")).text}
            for change in incident["changesSinceLastPass"] if change["number"] in repair["guilty"]
        ]  # fmt: skip
        files = read_files(source, self.folder)
        saved = repair["fixes"]  # from before a crash; an AI is never paid twice for one answer
        for number in range(1, self.limits.rounds + 1):
            earlier = [f for f in saved if f["round"] < number]
            task = Task(incident["summary"], guilty, files, [await self.lesson(f) for f in earlier])
            here = [f for f in saved if f["round"] == number]
            here, stopped = await self.collect(repair["id"], number, task, source, here)
            winner = await self.test(repair, source, guilty, here, earlier)
            if winner:
                by = f"fix {winner['id']} by {winner['author']} in round {number}"
                summary = f"{by}: {winner['lines']} changed lines in {', '.join(winner['files'])}"
                return {"outcome": "fix_found", "summary": summary, "fixId": winner["id"]}
            if stopped:
                raise stopped
            saved = [*earlier, *here]
        return {"outcome": "no_fix", "summary": f"no fix passed in {self.limits.rounds} rounds"}

    async def collect(self, repair: int, number: int, task: Task, source: bytes, saved: list):
        """Asks every author that has not answered in this round yet, all at the same time."""
        wallet = Wallet(self.api, repair)
        done = {f["author"] for f in saved}
        waiting = [a for a in self.authors if a.name not in done]
        answers = await asyncio.gather(
            *(self.ask(a, task, wallet, source) for a in waiting), return_exceptions=True
        )
        found, problem = list(saved), None
        # Save what was paid for before looking at what went wrong.
        for author, answer in zip(waiting, answers, strict=True):
            if isinstance(answer, BaseException):
                # Being stopped is expected. Anything else must not be hidden by it.
                if problem is None or isinstance(problem, Stopped):
                    problem = answer
                continue
            body = {"round": number, "author": author.name, **answer}
            reply = await self.api.post(f"/repairs/{repair}/fixes", json=body)
            found.append(reply.raise_for_status().json())
        if problem and not isinstance(problem, Stopped):
            raise problem
        return found, problem

    async def ask(self, author: Author, task: Task, wallet: Wallet, source: bytes) -> dict:
        nothing = {"patch": None, "files": [], "lines": 0}
        try:
            suggestion = await author.suggest(task, wallet)
        except NoSuggestion as err:
            return {**nothing, "explanation": "", "refused": f"no suggestion: {err}"[:2000]}
        # Neither PostgreSQL nor JSON in UTF-8 can hold everything an AI can write.
        explanation = suggestion.explanation.replace("\0", "").encode("utf-8", "replace").decode()
        explanation = explanation[:5000]
        try:
            rules = self.trials.rules
            fix = await asyncio.to_thread(make_fix, source, self.folder, suggestion.edits, rules)
        except Refused as err:
            return {**nothing, "explanation": explanation, "refused": str(err)[:2000]}
        return {
            "patch": base64.b64encode(fix.patch).decode(), "files": list(fix.files),
            "lines": fix.lines, "explanation": explanation,
        }  # fmt: skip

    async def test(self, repair: dict, source: bytes, guilty: list, fixes: list, earlier: list):
        """Smallest first, so the first one that passes is the smallest one that passes."""
        known = {}
        for fix in [*earlier, *fixes]:
            if fix["result"] in ("PASS", "FAIL"):
                known[await self.patch(fix)] = fix
        winner = next((f for f in fixes if f["result"] == "PASS"), None)
        for fix in sorted(fixes, key=lambda f: (f["lines"], f["id"])):
            if fix["result"]:
                continue
            if winner:
                body = {"result": "NOT_NEEDED", "summary": "a smaller fix passed", "stages": []}
            else:
                patch = await self.patch(fix)
                if same := known.get(patch):
                    summary = f"same as fix {same['id']}: {same['summary']}"[:2000]
                    body = {"result": same["result"], "summary": summary, "stages": []}
                else:
                    body = report(await self.trial(repair, source, guilty, fix, patch))
            reply = await self.api.post(f"/fixes/{fix['id']}/finish", json=body)
            fix.update(reply.raise_for_status().json())
            if fix["result"] in ("PASS", "FAIL"):
                known[await self.patch(fix)] = fix
            if fix["result"] == "PASS":
                winner = fix
            log.info("Repair %s: fix %s by %s: %s, %s", repair["id"], fix["id"], fix["author"],
                     fix["result"], fix["summary"])  # fmt: skip
        return winner

    async def trial(self, repair, source, guilty, fix, patch) -> Verdict:
        services = tuple(sorted({path.split("/")[0] for path in fix["files"]}))
        ready = Fix(patch, tuple(fix["files"]), services, fix["lines"])
        label, near = f"fix{fix['id']}", {c["service"] for c in guilty}
        for _ in range(2):  # a time limit or Docker problem may be gone the second time
            verdict = await self.trials.run(label, repair["broken"], source, ready, near)
            if verdict.result != "INCONCLUSIVE" or not verdict.stages[-1].outcome.retryable:
                break
        return verdict

    async def lesson(self, fix: dict) -> dict:
        """What the next round may learn from an attempt."""
        keep = ("author", "explanation", "files", "result", "summary")
        failed = [s for s in fix["stages"] if s["outcome"] == "failed"]
        patch = None if fix["result"] == "REFUSED" else (await self.patch(fix)).decode()
        log = failed[-1]["log"] if failed else None
        return {**{k: fix[k] for k in keep}, "patch": patch, "log": log}

    async def get(self, path: str) -> httpx.Response:
        return (await self.api.get(path)).raise_for_status()

    async def download(self, path: str) -> bytes:
        return (await self.get(path)).content

    async def patch(self, fix: dict) -> bytes:
        return await self.download(f"/fixes/{fix['id']}/patch")


def report(verdict: Verdict) -> dict:
    return {
        "result": verdict.result,
        "summary": verdict.summary[:2000],
        "stages": [
            {
                "name": s.name, "outcome": s.outcome.outcome, "summary": s.outcome.summary[:2000],
                "seconds": s.seconds,
                "log": (s.outcome.log or "").replace("\0", "")[-MAX_LOG:] or None,
            }
            for s in verdict.stages
        ],
    }  # fmt: skip
