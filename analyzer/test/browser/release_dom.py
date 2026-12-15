"""Translate source-level CSS selectors used by release-browser tests."""

import json
import re
from functools import lru_cache
from pathlib import Path


@lru_cache
def names():
    path = Path(__file__).resolve().parents[3] / "out/portable-stage/dom-names.json"
    return json.loads(path.read_bytes())


def selector(text):
    return re.sub(r"\.([A-Za-z_][\w-]*)", lambda m: "." + names().get(m[1], m[1]), text)


def browser_js(text):
    return re.sub(
        r"""((?:querySelector(?:All)?|closest|matches)\(\s*)(["'])(.*?)\2""",
        lambda m: m[1] + m[2] + selector(m[3]) + m[2],
        text,
    )
