"""Finds the smallest group of changes that still causes the failure.

This file knows nothing about Docker or the API. It gets a function `test` that answers
"PASS", "FAIL" or "INCONCLUSIVE" for a group of change numbers. Before a search starts,
the caller must have seen that no changes at all PASS and that all suspects together FAIL.
"""

import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass

Group = tuple[int, ...]


@dataclass(frozen=True)
class Cause:
    guilty: Group
    # Guilty changes that could not be tested without: leaving one out was INCONCLUSIVE.
    unsure: Group = ()


class Search:
    def __init__(self, test: Callable[[Group], Awaitable[str]], at_once: int = 1):
        self.test = test
        self.at_once = at_once
        self.known: dict[Group, str] = {}
        # The smallest group seen to FAIL, in case the search has to stop early.
        self.smallest: Group | None = None

    async def result(self, group: Group) -> str:
        if group not in self.known:
            self.known[group] = await self.test(group)
            failed = self.known[group] == "FAIL"
            if failed and (self.smallest is None or len(group) < len(self.smallest)):
                self.smallest = group
        return self.known[group]

    async def first_failing(self, groups: list[Group]) -> Group | None:
        """Tests as many groups together as allowed. Only a FAIL counts."""
        for i in range(0, len(groups), self.at_once):
            batch = groups[i : i + self.at_once]
            try:
                async with asyncio.TaskGroup() as tasks:
                    running = [tasks.create_task(self.result(g)) for g in batch]
            except ExceptionGroup as problems:  # the caller expects the plain error
                raise problems.exceptions[0] from None
            for group, task in zip(batch, running, strict=True):
                if task.result() == "FAIL":
                    return group
        return None

    async def bisect(self, suspects: Group) -> Group:
        """Halves a plain line of commits until it finds the one that starts the failure.

        That commit may need an earlier one to do harm, so the answer is everything up to
        and including it, or the commit alone if that is enough. Same idea as `git bisect`.
        """
        good, bad = 0, len(suspects)  # how many of the commits are included
        while bad - good > 1:
            middle = (good + bad) // 2
            result = await self.result(suspects[:middle])
            if result == "INCONCLUSIVE":
                return suspects[:bad]  # cannot tell which half, so leave it to minimize
            good, bad = (good, middle) if result == "FAIL" else (middle, bad)
        alone = suspects[bad - 1 : bad]
        return alone if await self.result(alone) == "FAIL" else suspects[:bad]

    async def minimize(self, suspects: Group) -> Cause:
        """Delta debugging (Zeller's ddmin): cut into parts, keep whatever still fails."""
        parts = 2
        while len(suspects) > 1:
            pieces = split(suspects, parts)
            piece = await self.first_failing(pieces)
            if piece:
                suspects, parts = piece, 2
                continue
            # With two parts, leaving one out is the same as testing the other.
            rests = [without(suspects, p) for p in pieces] if parts > 2 else []
            rest = await self.first_failing(rests)
            if rest:
                suspects, parts = rest, max(parts - 1, 2)
            elif parts < len(suspects):
                parts = min(parts * 2, len(suspects))
            else:
                break
        # Here leaving out any single change did not FAIL. Was it a PASS, or no answer?
        unsure = [
            c for c in suspects
            if len(suspects) > 1 and self.known[without(suspects, (c,))] == "INCONCLUSIVE"
        ]  # fmt: skip
        return Cause(suspects, tuple(unsure))

    async def find(self, suspects: Group, one_per_commit: bool) -> Cause:
        if one_per_commit and len(suspects) > 2:
            suspects = await self.bisect(suspects)
        return await self.minimize(suspects)


def split(group: Group, parts: int) -> list[Group]:
    """Nearly equal parts, in order."""
    edges = [round(i * len(group) / parts) for i in range(parts + 1)]
    return [group[a:b] for a, b in zip(edges, edges[1:], strict=False)]


def without(group: Group, removed: Group) -> Group:
    return tuple(c for c in group if c not in removed)
