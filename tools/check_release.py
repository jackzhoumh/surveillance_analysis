"""Audit maintained sources and prepared model files, or verify a complete protected release."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
IGNORED = {
    ".git",
    ".agents",
    ".aws",
    ".codex",
    "node_modules",
    "out",
    "dist",
    "data",
    "__pycache__",
}
PATTERNS = [
    rb'/(?:home|Users)/[^/\s"\']+/',
    rb"[A-Za-z]:[\\/]Users[\\/][^\\/]+[\\/]",
    rb"-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----",
    rb"(?i)(?:X-Amz-Signature|X-Goog-Signature|access_token|api_key)=[A-Za-z0-9_-]{16,}",
]


def private_tokens():
    tokens = []
    for source in (ROOT / "data").glob("*"):
        if not source.is_file() or source.name.startswith(".") or len(source.name) <= 8:
            continue
        tokens.append(source.name.encode())
        for stamp in re.findall(r"(?<!\d)20\d{12}(?!\d)", source.name):
            display = re.sub(r"^(....)(..)(..)(..)(..)(..)$", r"\1-\2-\3 \4:\5:\6", stamp)
            tokens.extend([stamp.encode(), display.encode()])
    specified = os.getenv("SURVEILLANCE_TEST_VIDEO")
    if specified:
        tokens.append(Path(specified).name.encode())
    return tokens


def check_models():
    folder = ROOT / "components/analysis/detection/models"
    registered = json.loads((folder / "catalog.json").read_bytes())
    if len(registered) < 10 or len({m["id"] for m in registered}) != len(registered):
        raise ValueError("Expected unique recommended models")
    if len({m["filename"] for m in registered}) != len(registered):
        raise ValueError("Expected unique recommended model filenames")
    if registered[0]["bytes"] != min(m["bytes"] for m in registered):
        raise ValueError("Built-in must be smallest")
    for model in registered:
        file = folder / model["filename"]
        if not file.exists() and model is not registered[0]:
            continue
        with file.open("rb") as stream:
            if (
                file.stat().st_size != model["bytes"]
                or hashlib.file_digest(stream, "sha256").hexdigest() != model["digest"]
            ):
                raise ValueError("Invalid prepared model: " + model["id"])


def run():
    tokens = private_tokens()
    errors = []
    checked = 0
    for parent, dirs, files in os.walk(ROOT):
        dirs[:] = [name for name in dirs if name not in IGNORED]
        if Path(parent).parent == ROOT / "third_party" and "distfiles" in dirs:
            dirs.remove("distfiles")  # npm archives are verified against their SHA-512 before use.
        for name in files:
            path = Path(parent) / name
            if (
                path.is_symlink()
                or path == ROOT / "index.html"
                or (
                    path.parent == ROOT / "components/analysis/detection/models"
                    and path.suffix == ".part"
                )
            ):
                continue
            data = path.read_bytes()
            checked += 1
            if any(re.search(p, data) for p in PATTERNS) or any(t in data for t in tokens):
                errors.append(str(path.relative_to(ROOT)))
    check_models()
    from model_git import DIRECTORY, records, sync
    from prepare_models import verify

    for row in records(DIRECTORY).values():
        if row["filename"].endswith(".tflite"):
            verify(row, check_only=True)
    sync(check=True)
    if errors:
        raise ValueError("Private information found in " + ", ".join(errors))
    return {"checked_source_items": checked, "private_matches": 0}


if __name__ == "__main__":
    if sys.argv[1:] == ["--sources"]:
        print(json.dumps(run(), indent=2))
    else:
        raise SystemExit(
            subprocess.run(["node", "build/audit-release.mjs", *sys.argv[1:]], cwd=ROOT).returncode
        )
