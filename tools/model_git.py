"""Keep per-file Git rules synchronized with the model catalog and local weight files."""

from pathlib import Path
import argparse
import json
import os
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


def ignored_rules(directory=DIRECTORY):
    catalog = json.loads((directory / "catalog.json").read_bytes())
    sizes = {row["filename"]: row["bytes"] for row in catalog}
    pairs = directory / "litert.json"
    if pairs.exists():
        sizes.update(
            {row["filename"]: row["bytes"] for row in json.loads(pairs.read_bytes())}
        )
    for path in directory.rglob("*"):
        if (
            path.is_file()
            and not path.is_symlink()
            and path.name not in METADATA
            and not path.name.endswith(".part")
        ):
            sizes[path.relative_to(directory).as_posix()] = path.stat().st_size

    def literal(name):
        return "".join("\\" + c if c in "\\*?[]!# " else c for c in name)

    lines = [
        "# Model weights default to local until their individual byte sizes are checked.",
        "*",
        "!*/",
        *["!/" + literal(n) for n in sorted(METADATA)],
    ]
    for name, size in sorted(sizes.items()):
        if "\n" in name or "\r" in name:
            continue
        lines.append(("!/" if size <= GIT_LIMIT else "/") + literal(name))
    lines.append("*.part")
    return "\n".join([BEGIN, *lines, END]) + "\n"


def check_index():
    if subprocess.run(
        ["git", "rev-parse", "--is-inside-work-tree"], cwd=ROOT, capture_output=True
    ).returncode:
        return
    relative = DIRECTORY.relative_to(ROOT).as_posix()
    entries = subprocess.check_output(
        ["git", "ls-files", "--stage", "-z", "--", relative], cwd=ROOT
    )
    blobs = []
    for line in entries.split(b"\0"):
        if line:
            meta, name = line.split(b"\t", 1)
            if meta.startswith(b"100") and Path(name.decode()).name not in METADATA:
                blobs.append((meta.split()[1], name.decode()))
    if not blobs:
        return
    sizes = subprocess.check_output(
        ["git", "cat-file", "--batch-check=%(objectsize)"],
        cwd=ROOT,
        input=b"\n".join(oid for oid, _ in blobs) + b"\n",
    ).splitlines()
    large = [name for (_, name), size in zip(blobs, sizes) if int(size) > GIT_LIMIT]
    if large:
        raise ValueError(
            "Git index contains oversized model files: " + ", ".join(large)
        )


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
