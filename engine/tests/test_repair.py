import asyncio
import base64
import json
from pathlib import Path

import httpx
import pytest
from test_compose import tar_of

from blackbox_engine.fixes import Edit
from blackbox_engine.outcome import Outcome
from blackbox_engine.repair import Limits, NoSuggestion, Repairer, Suggestion
from blackbox_engine.trial import Stage, Verdict

RULES = json.loads((Path(__file__).parent.parent / "repairs" / "demo-shop.json").read_text("utf-8"))
SOURCE = tar_of({"demo-shop/order/config.env": b"PAYMENT_TIMEOUT_MS=2000\nLOG=1\n"})


def timeout(value, more=""):
    return [Edit("order/config.env", "MS=2000", f"MS={value}{more}")]


class Api:
    """A pretend control API that remembers a repair, also when the worker starts again."""

    def __init__(self, budget=10):
        self.fixes, self.patches, self.answer = [], {}, None
        self.budget, self.receipts = budget, []

    def handle(self, request):
        path, body = request.url.path, json.loads(request.content or "null")
        parts = path.strip("/").split("/")
        if path.endswith("/start"):
            repair = {"id": 1, "broken": "bad", "incidentId": 2, "guilty": [3], "fixes": self.fixes}
            return httpx.Response(200, json=repair)
        if parts[0] == "incidents":
            changes = [{"number": n, "service": "payment"} for n in (3, 4)]
            return httpx.Response(200, json={"summary": "504", "changesSinceLastPass": changes})
        if path.endswith("/source"):
            return httpx.Response(200, content=SOURCE)
        if parts[0] == "changes":
            return httpx.Response(200, text="guilty patch")
        if path == "/repairs/1/fixes":
            fix = {k: body.get(k) for k in ("round", "author", "explanation", "files", "lines")}
            fix.update(id=len(self.fixes) + 1, stages=[], summary=body.get("refused"),
                       result="REFUSED" if body.get("refused") else None)
            self.patches[fix["id"]] = base64.b64decode(body["patch"] or "")
            self.fixes.append(fix)
            return httpx.Response(201, json=fix)
        if parts[0] == "fixes" and parts[2] == "patch":
            return httpx.Response(200, content=self.patches[int(parts[1])])
        if parts[0] == "fixes":
            fix = self.fixes[int(parts[1]) - 1]
            assert fix["result"] is None
            fix.update(body)
            return httpx.Response(200, json=fix)
        if path.endswith("/ai-calls"):
            if self.budget == 0:
                return httpx.Response(402, json={"error": {"message": "limit of $2.00"}})
            self.budget -= 1
            return httpx.Response(201, json={"id": 9})
        if path == "/ai-calls/9/finish":
            self.receipts.append(body)
            return httpx.Response(204)
        assert path == "/repairs/1/finish"
        self.answer = body
        return httpx.Response(200, json={})


class PretendAi:
    """Gives prepared answers, one per round, and pays for each like a real one."""

    def __init__(self, name, *answers):
        self.name, self.answers, self.tasks = name, list(answers), []

    async def suggest(self, task, wallet):
        self.tasks.append(task)
        async with wallet.call("fixer", "pretend", 100) as receipt:
            receipt.update(costMicroUsd=5, usage={"inputTokens": 1})
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return Suggestion(answer, f"{self.name} explains")


class PretendTrials:
    """A fix passes if its patch sets one of the good values."""

    def __init__(self, *good, broken=()):
        self.good, self.broken, self.rules, self.tested = good, list(broken), RULES, []
        self.sandboxes = type("Boxes", (), {"app": {"folder": "demo-shop"}})

    async def run(self, label, base, source, fix, near):
        assert (base, source, near, fix.services) == ("bad", SOURCE, {"payment"}, ("order",))
        value = fix.patch.decode().split("+PAYMENT_TIMEOUT_MS=")[1].split("\n")[0]
        self.tested.append(value)
        if self.broken:
            raise self.broken.pop(0)
        good = value in self.good
        outcome = Outcome("passed" if good else "failed", "ok" if good else "504", log="end\0 log")
        result = "PASS" if good else "FAIL"
        return Verdict(result, outcome.summary, (Stage("entire app", outcome, 1.0),))


def repair(api, trials, *authors, **limits):
    async def go():
        transport = httpx.MockTransport(api.handle)
        async with httpx.AsyncClient(transport=transport, base_url="http://api") as client:
            await Repairer(client, trials, list(authors), Limits(**limits)).handle(1)

    asyncio.run(go())
    return api


def test_the_smallest_fix_that_passes_wins():
    large = PretendAi("large", timeout(10000, "\nA=1\nB=2"))
    small = PretendAi("small", timeout(9000))
    useless = PretendAi("useless", timeout(2500))
    trials = PretendTrials("10000", "9000")
    api = repair(Api(), trials, large, useless, small)
    assert (api.answer["outcome"], api.answer["fixId"]) == ("fix_found", 3)
    assert [f["result"] for f in api.fixes] == ["NOT_NEEDED", "FAIL", "PASS"]
    assert trials.tested == ["2500", "9000"]
    assert api.receipts[0] == {"costMicroUsd": 5, "usage": {"inputTokens": 1}}


def test_a_later_round_learns_from_the_earlier_ones():
    test_file = [Edit("order/test/a.test.js", "", "x")]
    one = PretendAi("one", timeout(2500), timeout(10000))
    two = PretendAi("two", test_file, timeout(2500))
    trials = PretendTrials("10000")
    api = repair(Api(), trials, one, two)
    assert api.answer["outcome"] == "fix_found" and "round 2" in api.answer["summary"]
    assert one.tasks[0].earlier == [] and one.tasks[0].guilty[0]["patch"] == "guilty patch"
    [failed, refused] = one.tasks[1].earlier
    assert (failed["result"], failed["log"]) == ("FAIL", "end log")
    assert "+PAYMENT_TIMEOUT_MS=2500" in failed["patch"] and refused["patch"] is None
    assert refused["result"] == "REFUSED" and "must not change tests" in refused["summary"]


def test_the_same_patch_is_never_tested_twice():
    one, two = (PretendAi(n, timeout(2500), timeout(2500)) for n in "ab")
    trials = PretendTrials()
    api = repair(Api(), trials, one, two, rounds=2)
    assert api.answer == {"outcome": "no_fix", "summary": "no fix passed in 2 rounds"}
    assert trials.tested == ["2500"]
    assert [f["result"] for f in api.fixes] == ["FAIL"] * 4


def test_out_of_money_still_tests_what_was_paid_for():
    api = repair(Api(budget=1), PretendTrials("9000"),
                 PretendAi("a", timeout(9000)), PretendAi("b", timeout(9000)))  # fmt: skip
    assert api.answer["outcome"] == "fix_found"

    api = repair(Api(budget=1), PretendTrials(), PretendAi("a", timeout(2500), timeout(1)))
    assert api.answer == {"outcome": "stopped", "summary": "limit of $2.00"}


def test_an_author_without_an_answer_does_not_stop_the_others():
    silent = PretendAi("silent", NoSuggestion("declined"))
    api = repair(Api(), PretendTrials("9000"), silent, PretendAi("a", timeout(9000)))
    assert api.answer["outcome"] == "fix_found"
    assert api.fixes[0]["summary"] == "no suggestion: declined"


def test_after_a_crash_no_answer_is_paid_for_twice():
    api, author = Api(), PretendAi("a", timeout(2500), timeout(9000))
    with pytest.raises(OSError):
        repair(api, PretendTrials("9000", broken=[OSError("crash")]), author)
    assert len(author.tasks) == 1 and api.answer is None
    repair(api, PretendTrials("9000"), author)
    assert api.answer["outcome"] == "fix_found" and len(author.tasks) == 2


def test_stops_at_the_time_limit():
    api = repair(Api(), PretendTrials(), PretendAi("a", timeout(1)), seconds=0)
    assert api.answer["outcome"] == "stopped" and "minutes" in api.answer["summary"]


def test_an_unfinished_call_keeps_the_highest_price():
    class Crashing(PretendAi):
        async def suggest(self, task, wallet):
            async with wallet.call("fixer", "pretend", 100):
                raise ConnectionError("lost")

    api = Api()
    with pytest.raises(ConnectionError):
        repair(api, PretendTrials(), Crashing("a"))
    assert api.receipts == [] and api.answer is None


def test_an_odd_explanation_does_not_lose_a_fix_that_was_paid_for():
    author = PretendAi("half an emoji \ud83d", timeout(9000))
    author.name, explanation = "a", author.name

    async def suggest(task, wallet):
        return Suggestion(timeout(9000), explanation)

    author.suggest = suggest
    api = repair(Api(), PretendTrials("9000"), author)
    assert api.answer["outcome"] == "fix_found"
    assert api.fixes[0]["explanation"] == "half an emoji ?"
