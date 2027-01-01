import asyncio

from blackbox_engine.fixes import Fix
from blackbox_engine.outcome import Outcome
from blackbox_engine.sandbox import FAILED_TEST
from blackbox_engine.trial import Trials

PASSED = Outcome("passed", "ok")
FAILED = Outcome("failed", "504", "fp", failed_tests=frozenset({"pays"}))
UNCLEAR = Outcome("unclear", "could not record")
RULES = {"ownTests": {"order": ["o"], "payment": ["p"]}, "database": {}}


class Boxes:
    app = {"stubs": {"user": {}, "payment": {}}}

    def __init__(self, checks=None, tests=None, tests_before=(PASSED,)):
        self.checks, self.tests, self.tests_before = checks or {}, tests, list(tests_before)
        self.calls = []

    async def run(self, label, base, source, patches, services):
        assert patches == [(0, b"patch")]
        self.calls.append(tuple(services))
        return self.checks.get(tuple(services), PASSED)

    async def own_tests(self, label, source, patches, service, command, database):
        self.calls.append(f"{service} {'after' if patches else 'before'}")
        return (self.tests or PASSED) if patches else self.tests_before.pop(0)


def trial(boxes, services=("order",), guilty=("order", "payment")):
    fix = Fix(b"patch", (), services, 1)
    return asyncio.run(Trials(boxes, RULES).run("1", "bad", b"", fix, set(guilty)))


def test_three_stages_from_small_to_the_entire_app():
    boxes = Boxes()
    verdict = trial(boxes)
    assert verdict.result == "PASS"
    assert boxes.calls == ["order after", ("order",), ("order", "payment"), ()]


def test_a_stage_that_repeats_another_is_left_out():
    boxes = Boxes()
    trial(boxes, services=("payment",), guilty=("payment",))
    assert boxes.calls == ["payment after", ("payment",), ()]


def test_the_first_failure_ends_the_trial():
    boxes = Boxes(checks={("order",): FAILED})
    verdict = trial(boxes)
    assert (verdict.result, verdict.summary) == ("FAIL", "alone: 504")
    assert boxes.calls == ["order after", ("order",)]


def test_broken_own_tests_reject_a_fix_only_if_they_passed_before():
    verdict = trial(Boxes(tests=FAILED))
    assert verdict.result == "FAIL" and "broke order's own tests: pays" in verdict.summary
    boxes = Boxes(tests=FAILED, tests_before=[FAILED])
    assert trial(boxes).result == "PASS"
    assert boxes.calls[:2] == ["order after", "order before"]


def test_one_test_that_was_already_broken_does_not_excuse_the_others():
    both = Outcome("failed", "x", failed_tests=frozenset({"lists", "pays"}))
    before = Outcome("failed", "x", failed_tests=frozenset({"lists"}))
    verdict = trial(Boxes(tests=both, tests_before=[before]))
    assert verdict.result == "FAIL" and verdict.summary.endswith("own tests: pays")


def test_unclear_is_never_a_failure_and_never_a_pass():
    assert trial(Boxes(checks={("order",): UNCLEAR})).result == "PASS"
    assert trial(Boxes(checks={(): UNCLEAR})).result == "INCONCLUSIVE"


def test_unclear_own_tests_never_let_a_fix_pass():
    """Such as tests that hang since the fix, or no answer about how they were before it."""
    assert trial(Boxes(tests=UNCLEAR)).result == "INCONCLUSIVE"
    assert trial(Boxes(tests=FAILED, tests_before=[UNCLEAR])).result == "INCONCLUSIVE"


def test_an_unclear_answer_about_the_tests_before_the_fix_is_not_remembered():
    boxes = Boxes(tests=FAILED, tests_before=[UNCLEAR, PASSED])
    trials, fix = Trials(boxes, RULES), Fix(b"patch", (), ("order",), 1)
    results = [asyncio.run(trials.run("1", "bad", b"", fix, set())).result for _ in range(2)]
    assert results == ["INCONCLUSIVE", "FAIL"]


def test_reads_the_names_of_failed_tests():
    jest = "FAIL test/a.test.js\n  ✓ works (3 ms)\n  ✕ pays (1.2 s)\n  ✕ lists (all) things\n"
    assert FAILED_TEST.findall(jest) == ["pays", "lists (all) things"]
    assert FAILED_TEST.findall("  ● Test suite failed to run\n") == ["Test suite failed to run"]
    assert FAILED_TEST.findall("✔ adds (0.5ms)\n✖ removes (1.25ms)\n") == ["removes"]
