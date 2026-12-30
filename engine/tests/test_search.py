import asyncio
import random

import pytest

from blackbox_engine.search import Cause, Search


def search(suspects, rule, one_per_commit=False, at_once=1):
    """Runs a search against a made-up app. Returns the answer and every group it tested."""
    tested = []

    async def test(group):
        tested.append(group)
        return rule(set(group))

    finder = Search(test, at_once)
    return asyncio.run(finder.find(tuple(suspects), one_per_commit)), tested


def caused_by(*guilty):
    return lambda group: "FAIL" if set(guilty) <= group else "PASS"


@pytest.mark.parametrize("one_per_commit", [False, True])
@pytest.mark.parametrize("guilty", [(1,), (5,), (8,), (3, 6), (1, 8), (7, 8), (2, 4, 7)])
def test_finds_exactly_the_guilty_changes(guilty, one_per_commit):
    cause, _ = search(range(1, 9), caused_by(*guilty), one_per_commit)
    assert cause == Cause(guilty)


def test_finds_random_causes_and_never_tests_a_group_twice():
    pick = random.Random(5)
    for _ in range(500):
        suspects = range(1, pick.randint(1, 25) + 1)
        guilty = sorted(pick.sample(suspects, pick.randint(1, min(4, len(suspects)))))
        cause, tested = search(
            suspects, caused_by(*guilty), pick.random() < 0.5, at_once=pick.randint(1, 4)
        )
        assert cause == Cause(tuple(guilty))
        assert len(tested) == len(set(tested))


def test_halving_is_quick_for_one_bad_commit():
    cause, tested = search(range(1, 65), caused_by(40), one_per_commit=True)
    assert cause == Cause((40,))
    assert len(tested) == 7  # 6 halvings of 64 commits, then the commit alone


def test_inconclusive_is_never_a_failure():
    # Change 4 cannot be applied without change 2, and does harm only with change 6.
    def rule(group):
        if 4 in group and 2 not in group:
            return "INCONCLUSIVE"
        return "FAIL" if {4, 6} <= group else "PASS"

    for one_per_commit in (False, True):
        cause, _ = search(range(1, 9), rule, one_per_commit)
        # Change 2 is reported as "could not be left out", not as proven.
        assert cause == Cause((2, 4, 6), unsure=(2,))


def test_random_clashes_never_lead_to_a_group_that_did_not_fail():
    pick = random.Random(7)
    for _ in range(300):
        guilty = set(pick.sample(range(1, 11), 2))
        needs = [pick.sample(range(1, 11), 2) for _ in range(3)]

        def rule(group, guilty=guilty, needs=needs):
            if any(a in group and b not in group for a, b in needs):
                return "INCONCLUSIVE"
            return "FAIL" if guilty <= group else "PASS"

        cause, _ = search(range(1, 11), rule, pick.random() < 0.5)
        assert rule(set(cause.guilty)) == "FAIL" and guilty <= set(cause.guilty)
        # Whatever is not marked unsure was shown to matter.
        for change in set(cause.guilty) - set(cause.unsure):
            assert len(cause.guilty) == 1 or rule(set(cause.guilty) - {change}) == "PASS"


def test_runs_independent_groups_at_the_same_time():
    running, most = 0, 0

    async def test(group):
        nonlocal running, most
        running += 1
        most = max(most, running)
        await asyncio.sleep(0.001)
        running -= 1
        return "FAIL" if {3, 6} <= set(group) else "PASS"

    cause = asyncio.run(Search(test, at_once=3).find(tuple(range(1, 9)), False))
    assert cause == Cause((3, 6)) and most == 3


@pytest.mark.parametrize("one_per_commit", [True, False])
def test_remembers_the_smallest_failing_group_when_stopped(one_per_commit):
    calls = 0

    async def test(group):
        nonlocal calls
        calls += 1
        if calls > 3:
            raise TimeoutError
        return "FAIL" if 3 in group else "PASS"

    finder = Search(test)
    with pytest.raises(TimeoutError):
        asyncio.run(finder.find(tuple(range(1, 17)), one_per_commit))
    assert finder.smallest == (1, 2, 3, 4)
