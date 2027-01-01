"""The real Claude package, talking to a pretend API. Nothing here costs money."""

import asyncio
import json
from contextlib import asynccontextmanager
from pathlib import Path

import anthropic
import httpx2
import pytest

from blackbox_engine.claude_fixer import ClaudeFixer
from blackbox_engine.fixes import Edit
from blackbox_engine.repair import NoSuggestion, Stopped, Task

RULES = json.loads((Path(__file__).parent.parent / "repairs" / "demo-shop.json").read_text("utf-8"))
TASK = Task(
    "504 payment_timeout",
    [{"number": 24, "service": "order", "patch": "-10000\n+2000"}],
    {
        "order/config.env": b"PAYMENT_TIMEOUT_MS=2000\n",
        "order/test/orders.test.js": b"test();\n",
        "order/package-lock.json": b"LOCK",
        "order/src/.env": b"HIDDEN",
        ".env.example": b"HIDDEN",
        "scenarios/3-shorter-payment-timeout.patch": b"ANSWER",
    },
    [{"author": "fixer", "summary": "alone: 504", "patch": "+2500"}],
)
EDIT = {"path": "order/config.env", "old": "=2000", "new": "=10000"}


class Wallet:
    def __init__(self):
        self.calls = []

    @asynccontextmanager
    async def call(self, purpose, model, highest):
        receipt = {}
        self.calls.append((purpose, model, highest, receipt))
        yield receipt


def sse(*events):
    return "".join(f"event: {e['type']}\ndata: {json.dumps(e)}\n\n" for e in events)


def answer(text, stop="end_turn"):
    message = {
        "id": "msg_1", "type": "message", "role": "assistant", "model": "claude-opus-5-6",
        "content": [], "stop_reason": None, "stop_sequence": None,
        "usage": {"input_tokens": 1000, "output_tokens": 1},
    }  # fmt: skip
    return sse(
        {"type": "message_start", "message": message},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": stop, "stop_sequence": None},
         "usage": {"output_tokens": 500}},
        {"type": "message_stop"},
    )  # fmt: skip


def suggest(body, status=200, count_status=200, key="test-key"):
    """Returns the suggestion or error, the wallet and the requests that were sent."""
    sent, wallet = [], Wallet()

    def handle(request):
        sent.append(json.loads(request.content))
        if request.url.path.endswith("/count_tokens"):
            error = {"type": "error", "error": {"type": "x", "message": "bad sign-in"}}
            return httpx2.Response(
                count_status, json={"input_tokens": 1000} if count_status == 200 else error
            )
        kind = "text/event-stream" if status == 200 else "application/json"
        return httpx2.Response(status, text=body, headers={"content-type": kind})

    def connect():
        http = anthropic.DefaultAsyncHttpxClient(transport=httpx2.MockTransport(handle))
        return anthropic.AsyncAnthropic(
            api_key=key, base_url="https://claude.test", http_client=http, max_retries=0
        )

    try:
        return asyncio.run(ClaudeFixer(connect, RULES).suggest(TASK, wallet)), wallet, sent
    except (NoSuggestion, Stopped) as err:
        return err, wallet, sent


def test_turns_the_answer_into_edits_and_records_the_real_price():
    body = answer(json.dumps({"explanation": "too short", "edits": [EDIT]}))
    suggestion, wallet, _ = suggest(body)
    assert suggestion.edits == [Edit("order/config.env", "=2000", "=10000")]
    assert suggestion.explanation == "too short"
    [(purpose, model, highest, receipt)] = wallet.calls
    assert (purpose, model) == ("fixer", "claude-opus-5-6")
    assert highest == 1100 * 4 + 16_000 * 20
    assert receipt["costMicroUsd"] == 1000 * 4 + 500 * 20
    assert receipt["usage"] == {"inputTokens": 1000, "outputTokens": 500}


def test_sends_only_what_a_fix_needs_and_gives_claude_no_tools():
    _, _, sent = suggest(answer('{"explanation": "", "edits": []}'))
    request = sent[-1]
    assert "tools" not in request and request["max_tokens"] == 16_000
    content = json.loads(request["messages"][0]["content"])
    assert sorted(content["files"]) == ["order/config.env", "order/test/orders.test.js"]
    assert content["earlierFixesThatWereNotGoodEnough"][0]["patch"] == "+2500"
    everything = json.dumps(request)
    assert not any(word in everything for word in ("HIDDEN", "LOCK", "ANSWER"))


@pytest.mark.parametrize(("body", "words"), [
    (answer("", "refusal"), "refusal"),
    (answer('{"explanation": "a', "max_tokens"), "max_tokens"),
    (answer('{"explanation": "a"', "schema_enforcement_failed"), "schema_enforcement_failed"),
    (answer("not json"), "could not be read"),
    (answer('{"explanation": "no idea", "edits": []}'), "no idea"),
])  # fmt: skip
def test_without_a_usable_answer_there_is_no_suggestion_but_it_is_paid(body, words):
    error, wallet, _ = suggest(body)
    assert isinstance(error, NoSuggestion) and words in str(error)
    assert wallet.calls[0][3]["costMicroUsd"] > 0


def test_a_wrong_sign_in_stops_before_money_is_set_aside():
    error, wallet, _ = suggest("", count_status=401)
    assert isinstance(error, Stopped) and "bad sign-in" in str(error)
    assert wallet.calls == []


def test_a_missing_or_damaged_sign_in(monkeypatch, tmp_path):
    for name in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_PROFILE"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.delenv("ANTHROPIC_CONFIG_DIR", raising=False)
    for name in ("APPDATA", "HOME", "USERPROFILE"):  # where a sign-in would be
        monkeypatch.setenv(name, str(tmp_path))
    error, wallet, sent = suggest("", key=None)
    assert isinstance(error, Stopped) and "no sign-in" in str(error)

    monkeypatch.setenv("ANTHROPIC_CONFIG_DIR", str(tmp_path / "gone"))
    error, _, _ = suggest("", key=None)
    assert isinstance(error, Stopped) and "could not be used" in str(error)
    assert wallet.calls == [] and sent == []


def test_a_refused_request_is_free_but_a_broken_answer_is_not():
    overloaded = {"type": "error", "error": {"type": "overloaded_error", "message": "busy"}}
    error, wallet, _ = suggest(json.dumps(overloaded), status=529)
    assert isinstance(error, Stopped) and wallet.calls[0][3]["costMicroUsd"] == 0

    # The stream had started, so nobody knows the price. The highest one stays counted.
    begun = answer("x").split("event: message_delta")[0]
    error, wallet, _ = suggest(begun + sse(overloaded))
    assert isinstance(error, Stopped) and wallet.calls[0][3] == {}
