"""Keep per-file Git rules synchronized with the model catalog and local weight files."""

from pathlib import Path
import argparse
import hashlib
import json
import os
import re
import tempfile
import subprocess

ROOT = Path(__file__).resolve().parents[1]
DIRECTORY = ROOT / "components/analysis/detection/models"
GIT_LIMIT = 90_000_000
BEGIN = "# BEGIN managed model weights"
END = "# END managed model weights"
METADATA = {
    ".gitignore",
    "LICENSE",
    "YOLO-LICENSE.txt",
    "source.json",
    "catalog.json",
    "litert.json",
    "catalog.ts",
}


def redistributable(row):
    """Limit project-side mirroring and Git tracking, not direct browser requests."""
    return row.get("license") == "Apache-2.0"


def companion_url(model, pair):
    """Only two reviewed FP32 files have public downloads in this repository."""
    if (model["id"] not in {"nanodet", "yolox-s"}
            or model["id"] != pair["id"]
            or model.get("quantization") != "fp32"
            or not redistributable(model) or not redistributable(pair)
            or pair["filename"] != model["id"] + ".tflite"
            or pair["onnx"] != model["digest"]
            or pair.get("revision") != model["revision"]):
        return None
    return ("https://raw.githubusercontent.com/jackzhoumh/surveillance_analysis/"
            "main/components/analysis/detection/models/" + pair["filename"])


def records(directory):
    main = json.loads((directory / "catalog.json").read_bytes())
    by_id = {row["id"]: row for row in main}
    if len(by_id) != len(main):
        raise ValueError("Duplicate model ID")
    path = directory / "litert.json"
    pairs = json.loads(path.read_bytes()) if path.is_file() else []
    for pair in pairs:
        source = by_id[pair["id"]]
        if pair.get("source") and pair["source"] != companion_url(source, pair):
            raise ValueError("Unapproved project conversion: " + pair["id"])
        if (pair["onnx"] != source["digest"]
                or pair["license"] != source["license"]):
            raise ValueError("Inconsistent LiteRT pair: " + pair["id"])
    catalog = {}
    for row in [*main, *pairs]:
        name = row["filename"]
        if (not re.fullmatch(r"[a-zA-Z0-9_-]+\.(onnx|tflite)", name)
                or name in catalog or not 0 < row["bytes"]
                or not re.fullmatch("[0-9a-f]{64}", row["digest"])):
            raise ValueError("Invalid model registration: " + name)
        catalog[name] = row
    return catalog


def allowed(row):
    return redistributable(row) and row["bytes"] <= GIT_LIMIT


def ignored_rules(directory=DIRECTORY):
    # Local files must never add exceptions to the checked-in rules.
    lines = [
        "# Only registered Apache-2.0 weights up to 90,000,000 bytes may enter Git.",
        "*",
        "!*/",
        *["!/" + n for n in sorted(METADATA)],
    ]
    for name, row in sorted(records(directory).items()):
        lines.append(("!/" if allowed(row) else "/") + name)
    return "\n".join([BEGIN, *lines, "*.part", END]) + "\n"


def check_index():
    if subprocess.run(
        ["git", "rev-parse", "--is-inside-work-tree"], cwd=ROOT, capture_output=True
    ).returncode:
        return
    relative = DIRECTORY.relative_to(ROOT).as_posix()
    entries = subprocess.check_output(
        ["git", "ls-files", "--stage", "-z", "--", relative], cwd=ROOT
    )
    catalog = records(DIRECTORY)
    rejected = []
    for line in entries.split(b"\0"):
        if not line:
            continue
        meta, path = line.split(b"\t", 1)
        mode, oid, stage = meta.split()
        name = path.decode().removeprefix(relative + "/")
        if not mode.startswith(b"100") or stage != b"0":
            rejected.append(name)
            continue
        if name in METADATA:
            continue
        row = catalog.get(name)
        if row is None or not allowed(row):
            rejected.append(name)
            continue
        # Check the staged data even if a good file replaced it on disk.
        with subprocess.Popen(
            ["git", "cat-file", "blob", oid.decode()], cwd=ROOT, stdout=subprocess.PIPE
        ) as proc:
            digest = hashlib.file_digest(proc.stdout, "sha256").hexdigest()
        if proc.returncode or digest != row["digest"]:
            rejected.append(name)
    if rejected:
        raise ValueError("Unapproved model files in Git index: " + ", ".join(rejected))


def sync(check=False):
    rules = ignored_rules()
    path = DIRECTORY / ".gitignore"
    existing = path.read_text() if path.is_file() else ""
    if BEGIN in existing or END in existing:
        if (
            existing.count(BEGIN) != 1
            or existing.count(END) != 1
            or existing.index(END) < existing.index(BEGIN)
        ):
            raise ValueError("Invalid managed model rule markers")
        prefix, rest = existing.split(BEGIN)
        _, suffix = rest.split(END)
        desired = prefix + rules.rstrip("\n") + suffix
    elif not existing or existing.startswith("# Model weights default to local"):
        desired = rules
    else:
        desired = existing.rstrip() + "\n\n" + rules
    if check:
        if existing != desired:
            raise ValueError("Run npm run models:git to synchronize model ignore rules")
        check_index()
    elif existing != desired:
        fd, tmp = tempfile.mkstemp(dir=DIRECTORY, suffix=".part")
        try:
            with os.fdopen(fd, "w") as output:
                output.write(desired)
            os.chmod(tmp, 0o644)
            os.replace(tmp, path)
        finally:
            Path(tmp).unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    sync(parser.parse_args().check)
