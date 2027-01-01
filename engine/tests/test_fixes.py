import json
from pathlib import Path

import pytest
from test_compose import tar_of

from blackbox_engine import workspace
from blackbox_engine.fixes import Edit, Refused, make_fix

RULES = json.loads((Path(__file__).parent.parent / "repairs" / "demo-shop.json").read_text("utf-8"))
FILES = {
    "shop/order/src/app.js": b"const a = 1;\nconst b = 1;\n",
    "shop/order/config.env": b"PAYMENT_TIMEOUT_MS=2000\n",
    "shop/order/migrations/0002_create-orders.sql": b"-- Up Migration\n",
    "shop/order/test/app.test.js": b"test();\n",
    "shop/order/package.json": b'{"jest": {}}\n',
    "shop/order/Dockerfile": b"FROM node\n",
    "shop/compose.yaml": b"services: {}\n",
}
SOURCE = tar_of(FILES)
TIMEOUT = Edit("order/config.env", "=2000", "=10000")


def fix(*edits):
    return make_fix(SOURCE, "shop", list(edits), RULES)


def refuses(words, *edits):
    with pytest.raises(Refused, match=words):
        fix(*edits)


def test_makes_a_patch_that_fits_on_the_broken_version(tmp_path):
    migration = Edit("order/migrations/0003_add-index.sql", "", "-- Up Migration\nSELECT 1;\n")
    result = fix(TIMEOUT, migration, Edit("order/src/new.js", "", "x\n"))
    assert result.services == ("order",) and len(result.files) == 3
    assert result.lines == 5
    workspace.create(tmp_path / "copy", SOURCE, [(0, result.patch)])
    order = tmp_path / "copy" / "shop" / "order"
    assert (order / "config.env").read_bytes() == b"PAYMENT_TIMEOUT_MS=10000\n"
    assert (order / "migrations" / "0003_add-index.sql").exists()
    assert (order / "src" / "new.js").read_bytes() == b"x\n"


def test_several_edits_of_one_file_build_on_each_other():
    path = "order/src/app.js"
    result = fix(Edit(path, "a = 1", "a = 2"), Edit(path, "a = 2", "a = 3"))
    assert b"+const a = 3;" in result.patch and result.lines == 2


@pytest.mark.parametrize("path", [
    "order/test/app.test.js", "order/src/app.test.js", "order/src/test/helper.js",
    "order/Test/app.js", "order/src/__tests__/a.js",
])  # fmt: skip
def test_never_touches_tests(path):
    refuses("must not change tests", Edit(path, "", "x"))


@pytest.mark.parametrize("path", [
    "order/package.json", "order/Dockerfile", "order/package-lock.json", "tests/run.js",
    "scenarios/run.js", "postgres/init/01.sql", "order/.env", "order/.dockerignore",
])  # fmt: skip
def test_only_touches_listed_files(path):
    refuses("must not change|not a normal path", Edit(path, "", "x"))


@pytest.mark.parametrize("path", [
    "../control-api/src/a.js", "order/src/../../x.js", "/etc/passwd", "C:/x.js",
    "order\\src\\a.js", "order/src/./a.js", "order/src/a.js\n", "order/src//a.js", "compose.yaml",
    "order/src/.git/config", "",
])  # fmt: skip
def test_never_leaves_the_app(path):
    refuses("not a normal path", Edit(path, "", "x"))


def test_migrations_are_only_added():
    refuses("existing migration", Edit("order/migrations/0002_create-orders.sql", "Up", "Down"))
    refuses("higher than 0002", Edit("order/migrations/0001_early.sql", "", "x"))
    refuses("higher than 0002", Edit("order/migrations/0002_other.sql", "", "x"))


def test_refuses_edits_that_are_unclear_or_too_large():
    refuses("0 times", Edit("order/src/app.js", "missing", "x"))
    refuses("2 times", Edit("order/src/app.js", "= 1", "= 2"))
    refuses("already exists", Edit("order/src/app.js", "", "x"))
    refuses("does not exist", Edit("order/src/other.js", "a", "b"))
    refuses("changes nothing", Edit("order/src/app.js", "a = 1", "a = 1"))
    refuses("changes nothing")
    refuses("upper and lower case", Edit("order/src/App.js", "", "x"))
    refuses("6 files", *(Edit(f"order/src/n{i}.js", "", "x\n") for i in range(6)))
    refuses("200 lines", Edit("order/src/long.js", "", "x\n" * 200))
    refuses("30000 bytes", Edit("order/src/wide.js", "", "x" * 40000))
    refuses("text file", Edit("order/src/zero.js", "", "a\0b"))


@pytest.mark.parametrize("path", [
    "order/src/app.test.js.", "order/test./app.js", "order/src./a.js",
])  # fmt: skip
def test_windows_cannot_turn_a_name_into_another_one(path):
    """Windows drops a dot at the end, so "app.test.js." would become a test."""
    refuses("not a normal path", Edit(path, "", "x"))


def test_folder_names_must_match_exactly():
    refuses("must not change", Edit("order/SRC/new.js", "", "x"))


def test_refuses_odd_answers_instead_of_crashing():
    refuses("text file", Edit("order/src/half.js", "", "half an emoji: \ud83d"))
    refuses("not a normal path", Edit(f"order/src/{'a' * 300}.js", "", "x"))
    refuses("cannot be written", Edit("order/src/app.js/inside.js", "", "x"))
