"""Prepare the project-relative npm tarballs used by local builds and Pages runners."""

import argparse
import base64
import hashlib
import json
import os
import re
import shutil
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from http.client import IncompleteRead
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import urlopen

ROOT = Path(__file__).resolve().parents[1]


@dataclass(frozen=True)
class Archive:
    name: str
    relative: Path
    url: str
    digest: bytes


def read_json(path):
    return json.loads(path.read_bytes())


def save_lock(path, original, lock):
    updated = (json.dumps(lock, ensure_ascii=False, indent=2) + "\n").encode()
    if updated == original:
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as tmp:
        pending = Path(tmp.name)
    try:
        pending.write_bytes(updated)
        pending.chmod(path.stat().st_mode & 0o777)
        if path.read_bytes() != original:
            raise ValueError("The npm lock changed during archive mapping")
        os.replace(pending, path)
    finally:
        pending.unlink(missing_ok=True)


def archive_index(rewrite=False):
    project = read_json(ROOT / "package.json")
    lock_path = ROOT / "package-lock.json"
    original = lock_path.read_bytes()
    lock = json.loads(original)
    packages = lock["packages"]
    for group in (
        "dependencies",
        "devDependencies",
        "optionalDependencies",
        "peerDependencies",
    ):
        if project.get(group, {}) != packages[""].get(group, {}):
            raise ValueError(
                f"{group} differs between package.json and package-lock.json"
            )
    vendor = ROOT / "third_party"
    catalog = read_json(vendor / "npm.json")
    archives = {}
    for location, package in packages.items():
        if not location:
            continue
        name = package.get("name") or location.rsplit("node_modules/", 1)[-1]
        descriptor = catalog[name]
        if not re.fullmatch(r"[\w.+-]+/source\.json", descriptor) or descriptor.split(
            "/"
        )[0] in (".", ".."):
            raise ValueError(f"Invalid source path for {name}")
        source = read_json(vendor / descriptor)
        if (source["name"], source["version"], source["integrity"]) != (
            name,
            package["version"],
            package["integrity"],
        ):
            raise ValueError(f"Source record and npm lock disagree for {name}")
        url = urlsplit(source["url"])
        filename = url.path.rsplit("/", 1)[-1]
        if (
            url.scheme != "https"
            or not url.hostname
            or url.username is not None
            or url.password is not None
            or url.query
            or url.fragment
            or not re.fullmatch(r"[\w.+-]+\.tgz", filename)
        ):
            raise ValueError(f"Invalid pinned npm tarball URL for {name}")
        algorithm, encoded = source["integrity"].split("-", 1)
        digest = base64.b64decode(encoded, validate=True)
        if algorithm != "sha512" or len(digest) != 64:
            raise ValueError(f"Invalid SHA-512 for {name}")
        relative = (
            Path("third_party") / Path(descriptor).parent / "distfiles" / filename
        )
        locator = "file:" + relative.as_posix()
        if rewrite and package["resolved"] == source["url"]:
            package["resolved"] = locator
        if package["resolved"] != locator:
            raise ValueError(f"Unexpected archive path for {name}, expected {locator}")
        archives[name] = Archive(name, relative, source["url"], digest)
    if archives.keys() != catalog.keys():
        raise ValueError(
            "The npm lock and the source catalog contain different packages"
        )
    if rewrite:
        save_lock(lock_path, original, lock)
    return archives.values()


def matches(path, digest):
    try:
        with path.open("rb") as stream:
            return hashlib.file_digest(stream, "sha512").digest() == digest
    except FileNotFoundError:
        return False


def prepare(archive, offline):
    destination = ROOT / archive.relative
    if matches(destination, archive.digest):
        return False
    if offline:
        raise ValueError(f"Missing or invalid archive: {archive.relative}")
    destination.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=destination.parent, delete=False) as tmp:
        temporary = Path(tmp.name)
    try:
        for attempt in range(3):
            try:
                with (
                    urlopen(archive.url, timeout=90) as response,
                    temporary.open("wb") as stream,
                ):
                    shutil.copyfileobj(response, stream, length=1024 * 1024)
                break
            except (URLError, TimeoutError, ConnectionError, IncompleteRead) as error:
                permanent = (
                    isinstance(error, HTTPError)
                    and 400 <= error.code < 500
                    and error.code != 429
                )
                if permanent or attempt == 2:
                    raise RuntimeError(
                        f"Failed to retrieve {archive.name}: {error}"
                    ) from error
                time.sleep(2**attempt)
        if not matches(temporary, archive.digest):
            raise ValueError(f"Downloaded SHA-512 differs for {archive.name}")
        os.replace(temporary, destination)
    finally:
        temporary.unlink(missing_ok=True)
    return True


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        "--offline", action="store_true", help="verify all archives without downloading"
    )
    mode.add_argument(
        "--rewrite-lock",
        action="store_true",
        help="map registered npm URLs to file: paths",
    )
    parser.add_argument("--pages", action="store_true", help="skip the optional local demuxer")
    args = parser.parse_args()
    archives = archive_index(args.rewrite_lock)
    if args.pages:
        archives = [a for a in archives if not a.name.startswith("@libmedia/")]
    if args.rewrite_lock:
        print(f"Mapped {len(archives)} npm packages to project-relative archives.")
        return
    with ThreadPoolExecutor(max_workers=8) as pool:
        restored = sum(
            pool.map(lambda archive: prepare(archive, args.offline), archives)
        )
    print(f"Verified {len(archives)} npm archives, downloaded {restored}.")


if __name__ == "__main__":
    main()
