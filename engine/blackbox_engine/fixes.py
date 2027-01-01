"""Turns suggested edits into a patch, and refuses edits that a fix must never make.

These rules are plain code on purpose. An AI can be talked into something; this cannot.
"""

import io
import re
import tarfile
import tempfile
from dataclasses import dataclass
from pathlib import Path

from . import workspace

# Only plain names, so there is no "..", drive letter, backslash or hidden file. No dot at the
# end either: Windows drops it, so "a.test.js." would become the test "a.test.js".
NAME = r"[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_-])?"
MAX_PATH = 200


class Refused(Exception):
    """The fix breaks a rule. The message is shown to the AI that wrote it."""


@dataclass(frozen=True)
class Edit:
    """Replaces `old` with `new`. An empty `old` makes a new file."""

    path: str  # inside the app's folder, such as "order/src/app.js"
    old: str
    new: str


@dataclass(frozen=True)
class Fix:
    patch: bytes
    files: tuple[str, ...]
    services: tuple[str, ...]
    lines: int  # added plus removed


def read_files(source: bytes, folder: str) -> dict[str, bytes]:
    """The app's normal files. Links are left out, so nobody can edit through one."""
    files = {}
    with tarfile.open(fileobj=io.BytesIO(source)) as tar:
        for item in tar:
            if item.isfile() and item.name.startswith(f"{folder}/"):
                files[item.name.removeprefix(f"{folder}/")] = tar.extractfile(item).read()
    return files


def matches(patterns: list[str], path: str, flags: int = 0) -> bool:
    return any(re.fullmatch(p, path, flags) for p in patterns)


def check_path(path: str, is_new: bool, existing: dict[str, bytes], rules: dict) -> None:
    if len(path) > MAX_PATH or not re.fullmatch(f"({NAME}/)+{NAME}", path):
        raise Refused(f"{path[:MAX_PATH]!r} is not a normal path inside the app")
    if matches(rules["neverEdit"], path, re.IGNORECASE):
        raise Refused(f"{path} is a test, and a fix must not change tests")
    if matches(rules["mayAdd"], path):
        if not is_new:
            raise Refused(f"{path} is an existing migration; add a new one instead")
        check_migration_number(path, existing)
    elif not matches(rules["mayEdit"], path):
        raise Refused(f"a fix must not change {path}")
    # Windows would treat these as the same file, Git would not.
    twin = next((p for p in existing if p.lower() == path.lower() and p != path), None)
    if twin:
        raise Refused(f"{path} differs only in upper and lower case from {twin}")


def check_migration_number(path: str, existing: dict[str, bytes]) -> None:
    folder, name = path.rsplit("/", 1)
    others = [p.rsplit("/", 1)[1][:4] for p in existing if p.startswith(f"{folder}/")]
    if others and name[:4] <= max(others):
        raise Refused(f"{path} needs a number higher than {max(others)}")


def apply_edits(edits: list[Edit], existing: dict[str, bytes], rules: dict) -> dict[str, bytes]:
    """Returns the new content of every file that changed."""
    changed: dict[str, bytes] = {}
    for edit in edits:
        before = changed.get(edit.path, existing.get(edit.path))
        check_path(edit.path, edit.path not in existing, existing, rules)
        if edit.old == "":
            if before is not None:
                raise Refused(f"{edit.path} already exists; name the text to replace")
            text = edit.new
        else:
            if before is None:
                raise Refused(f"{edit.path} does not exist")
            try:
                text = before.decode("utf-8")
            except UnicodeDecodeError:
                raise Refused(f"{edit.path} is not a text file") from None
            found = text.count(edit.old)
            if found != 1:
                raise Refused(f"the text to replace occurs {found} times in {edit.path}, not once")
            text = text.replace(edit.old, edit.new)
        try:
            content = text.encode("utf-8")
        except UnicodeEncodeError:  # half a character, which JSON can contain
            content = b"\0"
        if b"\0" in content:
            raise Refused(f"{edit.path} would no longer be a text file")
        changed[edit.path] = content
    changed = {p: c for p, c in changed.items() if c != existing.get(p)}
    if not changed:
        raise Refused("the fix changes nothing")
    if len(changed) > rules["maxFiles"]:
        raise Refused(f"the fix changes {len(changed)} files; {rules['maxFiles']} is the limit")
    return changed


def make_fix(source: bytes, folder: str, edits: list[Edit], rules: dict) -> Fix:
    """`source` is a tar file of the broken version. Raises Refused if a rule is broken."""
    changed = apply_edits(edits, read_files(source, folder), rules)
    with tempfile.TemporaryDirectory(prefix="blackbox-fix-") as temp:
        root = Path(temp) / "source"
        workspace.create(root, source, [])
        workspace.git(root, "init", "--quiet")
        workspace.git(root, "add", "--all", "--force")
        for path, content in changed.items():
            target = root / folder / path
            if not target.resolve().is_relative_to(root.resolve()):
                raise Refused(f"{path} leads outside the app")
            try:
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes(content)
            except OSError:  # such as a folder that is really a file
                raise Refused(f"{path} cannot be written") from None
        # Compares the files with what was added above. New files count too.
        workspace.git(root, "add", "--intent-to-add", "--all", "--force")
        diff = ("diff", "--no-renames", "--no-color", "--no-ext-diff")
        patch = workspace.git(root, *diff, "--binary", "--full-index")
        counts = workspace.git(root, *diff, "--numstat").decode().splitlines()
    lines = sum(int(n) for row in counts for n in row.split("\t")[:2])
    if lines > rules["maxLines"]:
        raise Refused(f"the fix changes {lines} lines; {rules['maxLines']} is the limit")
    if len(patch) > rules["maxPatchBytes"]:  # few lines, but very long ones
        raise Refused(f"the fix is too large; {rules['maxPatchBytes']} bytes is the limit")
    files = tuple(sorted(changed))
    return Fix(patch, files, tuple(sorted({f.split("/")[0] for f in files})), lines)
