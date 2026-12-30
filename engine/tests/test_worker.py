import asyncio
import json
import os

import httpx
import pytest

from blackbox_engine import docker_tools, stubs
from blackbox_engine.outcome import Outcome
from blackbox_engine.worker import ExperimentRunner


class Api:
    """A pretend control API that remembers what the worker reported."""

    def __init__(self, start_status=200):
        self.start_status = start_status
        self.finished = None

    def handle(self, request):
        path = request.url.path
        if path.endswith("/start"):
            changes = [{"number": 3}, {"number": 6}]
            body = {"id": 1, "base": "abc", "changes": changes, "services": [], "checksHash": "h"}
            return httpx.Response(self.start_status, json=body)
        if path.endswith("/finish"):
            self.finished = json.loads(request.content)
            return httpx.Response(200, json={})
        return httpx.Response(200, content=path.encode())


class Boxes:
    def __init__(self, result):
        self.result = result
        self.calls = []

    async def run(self, *args):
        self.calls.append(args)
        if isinstance(self.result, Exception):
            raise self.result
        return self.result


def handle(api, boxes, expected_hash="h"):
    async def go():
        transport = httpx.MockTransport(api.handle)
        async with httpx.AsyncClient(transport=transport, base_url="http://api") as client:
            await ExperimentRunner(client, boxes, expected_hash).handle(1)

    asyncio.run(go())


def test_runs_the_changes_and_reports_the_result():
    api, boxes = Api(), Boxes(Outcome("failed", "504", "fp_1", log="a\0b"))
    handle(api, boxes)
    patches = [(3, b"/changes/3/patch"), (6, b"/changes/6/patch")]
    assert boxes.calls == [("1", "abc", b"/commits/abc/source", patches, [])]
    assert api.finished["outcome"] == "failed" and api.finished["fingerprint"] == "fp_1"
    assert api.finished["log"] == "ab"


def test_a_finished_experiment_starts_nothing():
    api, boxes = Api(start_status=409), Boxes(None)
    handle(api, boxes)
    assert boxes.calls == [] and api.finished is None


def test_blackbox_problems_are_never_a_failure_of_the_app():
    api = Api()
    handle(api, Boxes(RuntimeError("Docker stopped")))
    assert (api.finished["outcome"], api.finished["retryable"]) == ("unclear", True)

    boxes = Boxes(Outcome("passed", "ok"))
    handle(api, boxes, expected_hash="other")
    assert api.finished["outcome"] == "unclear" and boxes.calls == []


REQUEST = {
    "method": "POST",
    "path": "/payments",
    "body": {"orderId": "{n}", "amountPaise": 5},
    "copy": {"orderId": "{{jsonPath request.body '$.orderId'}}"},
}


def record_from(service):
    return asyncio.run(stubs.record([REQUEST], "http://real", httpx.MockTransport(service)))


def test_a_stand_in_copies_the_answer_and_the_delay():
    async def service(request):
        await asyncio.sleep(0.2)
        order = json.loads(request.content)["orderId"]
        return httpx.Response(201, json={"id": 9, "orderId": order, "status": "approved"})

    [mapping] = record_from(service)
    reply = mapping["response"]
    assert reply["status"] == 201 and 190 <= reply["fixedDelayMilliseconds"] < 1000
    assert "\"orderId\": {{jsonPath request.body '$.orderId'}}" in reply["body"]
    assert "any-number" in mapping["request"]["bodyPatterns"][0]["equalToJson"]


def test_a_broken_service_is_not_recorded():
    with pytest.raises(ValueError, match="answered 500"):
        record_from(lambda request: httpx.Response(500))


@pytest.mark.skipif(os.name != "nt", reason="only Windows finds the wrong file")
def test_a_file_named_docker_that_is_no_program_is_not_used(tmp_path, monkeypatch):
    fake, real = tmp_path / "fake", tmp_path / "real"
    for folder, name in ((fake, "docker"), (real, "docker.exe")):
        folder.mkdir()
        (folder / name).touch()
    monkeypatch.setenv("PATH", f"{fake}{os.pathsep}{real}")
    assert docker_tools.docker_program().lower() == str(real / "docker.exe").lower()
