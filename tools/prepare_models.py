"""Fetch approved weights and verify user-provided models into the project, using verified bounded reads."""

from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import argparse
import hashlib
import http.client
import json
import os
import re
import tempfile
from urllib.error import URLError
from urllib.request import Request, urlopen
from model_git import DIRECTORY, ROOT, records, redistributable, sync

CANDIDATE_FOLDERS = {2: "litert-repaired", 4: "litert-fixed", 6: "litert-storage16"}


def download(model, sink):
    if not redistributable(model):
        raise ValueError("Local file required: " + model["id"])
    expected = model["bytes"]
    offset = 0
    digest = hashlib.sha256()
    failures = 0
    while offset < expected:
        end = min(expected, offset + 8 * 1024 * 1024) - 1
        req = Request(
            model["source"],
            headers={
                "User-Agent": "offline-model-preparation",
                "Range": f"bytes={offset}-{end}",
                "Accept-Encoding": "identity",
            },
        )
        start = offset
        try:
            with urlopen(req, timeout=90) as response:
                if response.status == 206:
                    match = re.fullmatch(
                        r"bytes (\d+)-(\d+)/(\d+)",
                        response.headers.get("Content-Range", ""),
                    )
                    if (
                        not match
                        or int(match[1]) != offset
                        or int(match[3]) != expected
                    ):
                        raise ValueError("Invalid byte range for " + model["id"])
                    stop = int(match[2]) + 1
                elif response.status == 200 and offset == 0:
                    stop = expected
                else:
                    raise ValueError("Model host cannot resume " + model["id"])
                while block := response.read(1024 * 1024):
                    offset += len(block)
                    if offset > min(stop, expected):
                        raise ValueError("Unexpected model size: " + model["id"])
                    sink.write(block)
                    digest.update(block)
            if offset == start:
                raise IOError("Empty model response")
            failures = 0
        except (OSError, URLError, http.client.IncompleteRead):
            failures += 1
            if failures >= 3:
                raise
    if offset != expected or digest.hexdigest() != model["digest"]:
        raise ValueError(f"Model integrity mismatch: {model['id']} ({offset} bytes)")


def verify(model, check_only=False, require_all=False):
    dest = DIRECTORY / model["filename"]
    if dest.is_symlink():
        raise ValueError("Model symlinks are not supported: " + dest.name)
    if (check_only or not redistributable(model)) and not dest.exists():
        if require_all or dest.name == "nanodet-int8.onnx":
            raise ValueError("Missing model: " + dest.name)
        return
    if dest.is_file() and dest.stat().st_size == model["bytes"]:
        with dest.open("rb") as value:
            if hashlib.file_digest(value, "sha256").hexdigest() == model["digest"]:
                return
    if check_only or dest.exists() or not redistributable(model):
        raise ValueError("Unverified local file, refusing to overwrite: " + dest.name)
    fd, tmp = tempfile.mkstemp(dir=DIRECTORY, suffix=".part")
    try:
        with os.fdopen(fd, "wb") as sink:
            download(model, sink)
        os.chmod(tmp, 0o644)
        os.replace(tmp, dest)
    finally:
        Path(tmp).unlink(missing_ok=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--check", action="store_true")
    parser.add_argument("--require-all", action="store_true", help="Require all local variants")
    args = parser.parse_args()
    catalog = records(DIRECTORY)
    models = json.loads((DIRECTORY / "catalog.json").read_bytes())
    with ThreadPoolExecutor(max_workers=3) as pool:
        list(pool.map(lambda m: verify(m, args.check, args.require_all), models))
    pairs = json.loads((DIRECTORY / "litert.json").read_bytes())
    for pair in pairs:
        source = next(m for m in models if m["id"] == pair["id"])
        if pair["onnx"] != source["digest"]:
            raise ValueError("LiteRT pair ONNX digest mismatch: " + pair["id"])
        if (pair.get("source") or args.check or not redistributable(pair)
                or (DIRECTORY / pair["filename"]).exists()):
            verify(pair, args.check, args.require_all)
            continue
        candidate = (
            ROOT
            / "out"
            / CANDIDATE_FOLDERS[pair["recipe"]]
            / pair["id"]
            / (pair["id"] + ".tflite")
        )
        if not candidate.is_file():
            raise ValueError(
                "Prepare the registered TFLite locally using the recipe in docs/BUILD.md: "
                + pair["id"]
            )
        with tempfile.NamedTemporaryFile(
            dir=DIRECTORY, suffix=".part", delete=False
        ) as pending:
            tmp = Path(pending.name)
        try:
            import shutil

            shutil.copyfile(candidate, tmp)
            with tmp.open("rb") as stream:
                if (
                    tmp.stat().st_size != pair["bytes"]
                    or hashlib.file_digest(stream, "sha256").hexdigest()
                    != pair["digest"]
                ):
                    raise ValueError("Converted LiteRT digest mismatch: " + pair["id"])
            tmp.chmod(0o644)
            os.replace(tmp, DIRECTORY / pair["filename"])
        finally:
            tmp.unlink(missing_ok=True)
    sync(check=args.check)
    count = sum((DIRECTORY / name).is_file() for name in catalog)
    print(f"Verified {count}/{len(catalog)} files, {len(catalog)-count} optional files absent")
