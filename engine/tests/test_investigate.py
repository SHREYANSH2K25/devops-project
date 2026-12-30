import asyncio
import json

import httpx

from blackbox_engine.investigate import Investigator, Limits, Scope, scopes

STAND_INS = {"user", "payment"}


def change(number, service, **more):
    return {
        "number": number, "service": service, "commit": f"c{number}",
        "effect": "added", "replayable": True, **more,
    }  # fmt: skip


def incident(changes, seen=("order", "payment", "user")):
    trace = {"services": list(seen)} if seen else None
    return {
        "id": 1, "changesSinceLastPass": changes,
        "firstFailedRun": {"trace": trace}, "lastGoodRun": {"trace": trace},
    }  # fmt: skip


SHOP = [
    change(1, "web"), change(2, "order"), change(3, "order"), change(4, "payment"),
    change(5, "web"), change(6, "payment"), change(7, "order"), change(8, "payment"),
]  # fmt: skip


class Api:
    """A pretend control API. `rule` answers like a sandbox would."""

    def __init__(self, incident, rule):
        self.incident, self.rule = incident, rule
        self.asked, self.answer, self.saved = [], None, {}

    def handle(self, request):
        path, body = request.url.path, json.loads(request.content or "null")
        if path.endswith("/start"):
            return httpx.Response(200, json={"incidentId": 1, "checksHash": "h"})
        if path.startswith("/incidents/"):
            return httpx.Response(200, json=self.incident)
        if path.endswith("/finish"):
            self.answer = body
            return httpx.Response(200, json={})
        if path.startswith("/investigations/"):
            self.asked.append((tuple(body["changes"]), tuple(body["services"]), body["purpose"]))
            number = len(self.asked)
            result = self.rule(set(body["changes"]), body["services"])
            self.saved[number] = {
                "id": number, "status": "finished", "retryable": result == "retry",
                "result": "INCONCLUSIVE" if result == "retry" else result,
            }  # fmt: skip
            return httpx.Response(200, json={"id": number, "status": "queued"})
        assert request.url.params["incident"] == "1"
        return httpx.Response(200, json=self.saved[int(path.split("/")[-1])])


def investigate(case, rule, limits=None, at_once=1, expected_hash="h"):
    api = Api(case, rule)

    async def go():
        transport = httpx.MockTransport(api.handle)
        async with httpx.AsyncClient(transport=transport, base_url="http://api") as client:
            investigator = Investigator(client, STAND_INS, expected_hash, at_once, limits, pause=0)
            await investigator.handle(7)

    asyncio.run(go())
    return api


def pair(changes, services):
    return "FAIL" if {3, 6} <= changes else "PASS"


def test_starts_small_and_widens_to_the_entire_app():
    assert scopes(SHOP, incident(SHOP), STAND_INS) == [
        Scope("small group", (2, 3, 4, 6, 7, 8), ("order", "payment")),
        Scope("entire app, changes near the failure", (2, 3, 4, 6, 7, 8)),
        Scope("entire app, all changes", tuple(range(1, 9))),
    ]


def test_does_not_narrow_without_a_reason():
    every = Scope("entire app, all changes", (1, 2))
    shared = [change(1, "shared"), change(2, "order")]
    assert scopes(shared, incident(shared), STAND_INS) == [every]
    no_trace = [change(1, "order"), change(2, "web")]
    assert scopes(no_trace, incident(no_trace, seen=None), STAND_INS)[0].suspects == (1, 2)
    all_changed = [change(1, "user"), change(2, "payment")]
    assert scopes(all_changed, incident(all_changed), STAND_INS) == [every]


def test_finds_the_pair_in_the_small_group_and_confirms_it():
    for at_once in (1, 3):
        api = investigate(incident(SHOP), pair, at_once=at_once)
        assert api.answer["outcome"] == "found"
        assert api.answer["report"]["guilty"] == [3, 6]
        assert [r["number"] for r in api.answer["report"]["ruledOut"]] == [1, 5]
        assert api.asked[0] == ((), ("order", "payment"), "the good version")
        assert api.asked[-1] == ((3, 6), (), "confirm in the entire app")
        assert all(services == ("order", "payment") for _, services, _ in api.asked[:-1])
        assert len(set(api.asked)) == len(api.asked)


def test_widens_when_the_cause_is_outside_the_small_group():
    def rule(changes, services):
        return "FAIL" if {1, 6} <= changes and not services else "PASS"

    api = investigate(incident(SHOP), rule)
    assert api.answer["outcome"] == "found" and api.answer["report"]["guilty"] == [1, 6]


def test_a_cause_that_the_entire_app_does_not_confirm_is_not_the_cause():
    def rule(changes, services):
        # The small group blames change 2. The entire app says 3 and 6.
        return ("FAIL" if 2 in changes else "PASS") if services else pair(changes, services)

    api = investigate(incident(SHOP), rule)
    assert api.answer["outcome"] == "found" and api.answer["report"]["guilty"] == [3, 6]


def test_no_cause_without_reproducing_the_failure():
    for rule, words in [
        (lambda c, s: "PASS", "all suspects together gave PASS"),
        (lambda c, s: "FAIL", "the good version itself gave FAIL"),
        (lambda c, s: "INCONCLUSIVE" if c else "PASS", "all suspects together gave INCONCLUSIVE"),
    ]:
        api = investigate(incident(SHOP), rule)
        assert api.answer["outcome"] == "not_reproduced" and words in api.answer["summary"]
        assert api.answer["report"]["guilty"] == []
        assert not any(purpose == "search" for *_, purpose in api.asked)


def test_a_temporary_problem_is_tried_once_more():
    tries = []

    def rule(changes, services):
        tries.append(changes)
        return "retry" if len(tries) == 1 else pair(changes, services)

    api = investigate(incident(SHOP), rule)
    assert tries[:2] == [set(), set()] and api.answer["report"]["guilty"] == [3, 6]


def test_stops_at_the_limits_and_says_what_it_knows():
    api = investigate(incident(SHOP), pair, Limits(experiments=4))
    assert len(api.asked) == 4
    assert api.answer["outcome"] == "not_proven"
    assert "limit of 4 experiments" in api.answer["summary"]
    assert {3, 6} <= set(api.answer["report"]["guilty"])

    api = investigate(incident(SHOP), pair, Limits(seconds=0))
    assert api.answer["outcome"] == "not_proven" and "minutes" in api.answer["summary"]


def test_says_which_changes_it_cannot_test():
    changes = [
        change(2, "order", effect="removed"), change(3, "order"),
        change(4, "payment", replayable=False), change(6, "payment"),
    ]  # fmt: skip
    api = investigate(incident(changes), pair)
    assert api.answer["report"]["guilty"] == [3, 6]
    assert [r["number"] for r in api.answer["report"]["ruledOut"]] == [2, 4]

    api = investigate(incident(changes[:1]), pair)
    assert api.answer["outcome"] == "not_reproduced" and api.asked == []


def test_does_nothing_with_other_check_files():
    api = investigate(incident(SHOP), pair, expected_hash="other")
    assert api.asked == [] and api.answer["outcome"] == "not_reproduced"
