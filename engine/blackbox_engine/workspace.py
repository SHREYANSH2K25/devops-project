"""Makes a temporary copy of the app: the good version plus the chosen changes."""

import io
import os
import subprocess
import tarfile
from pathlib import Path

from .outcome import Unclear


def create(folder: Path, source: bytes, patches: list[tuple[int, bytes]]) -> None:
    """Unpacks the good version into `folder`, then applies the patches in the given order."""
    folder.mkdir(parents=True)
    with tarfile.open(fileobj=io.BytesIO(source)) as tar:
        tar.extractall(folder, filter="data")  # refuses files that would land outside
    for number, patch in patches:
        apply_patch(folder, number, patch)


def apply_patch(folder: Path, number: int, patch: bytes) -> None:
    env = {
        **os.environ,
        # The user's own Git settings, such as line endings, must not affect the result.
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": os.devnull,
        # Never treat this folder as part of a repository further up.
        "GIT_CEILING_DIRECTORIES": str(folder.parent),
    }
    done = subprocess.run(
        ["git", "apply", "--whitespace=nowarn", "-"],
        cwd=folder, env=env, input=patch, capture_output=True, timeout=60,
    )
    if done.returncode != 0:
        # The same patches always clash, so trying again would not help.
        log = done.stderr.decode(errors="replace")
        raise Unclear(f"change {number} does not fit on this combination", log=log)