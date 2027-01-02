"""Raise each `>=` lower bound in pyproject.toml to the version locked in uv.lock."""

import re
import tomllib
from pathlib import Path

SITE = Path(__file__).resolve().parents[1] / "site"
PYPROJECT = SITE / "pyproject.toml"

with (SITE / "uv.lock").open("rb") as f:
    locked = {
        re.sub(r"[-_.]+", "-", p["name"]).lower(): p["version"]
        for p in tomllib.load(f)["package"]
        if "version" in p
    }


def bump(match: re.Match) -> str:
    name = match.group(2)
    version = locked.get(re.sub(r"[-_.]+", "-", name).lower())
    if version is None:
        return match.group(0)
    extras = match.group(3) or ""
    return f"{match.group(1)}{name}{extras}>={version}{match.group(4)}"


text = PYPROJECT.read_text()
new = re.sub(
    r'^(\s*")([A-Za-z0-9][A-Za-z0-9._-]*)(\[[^\]]*\])?>=[^",;]+(",?)',
    bump,
    text,
    flags=re.MULTILINE,
)
PYPROJECT.write_text(new)
