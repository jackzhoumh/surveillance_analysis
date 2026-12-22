"""Check actual Git behavior without changing the user's index or global configuration."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import model_git


def main():
    with tempfile.TemporaryDirectory() as d:
        temp = Path(d)
        repo = temp / "repo"
        repo.mkdir()
        global_ignore = temp / "global-ignore"
        global_ignore.write_text("*.html\n")

        def git(*args, check=True):
            return subprocess.run(
                ["git", "-c", "core.excludesFile=" + str(global_ignore), *args],
                cwd=repo,
                capture_output=True,
                check=check,
            )

        git("init", "--quiet")
        for parent, dirs, files in os.walk(ROOT):
            dirs[:] = [
                x
                for x in dirs
                if x
                not in {
                    ".git",
                    ".agents",
                    ".aws",
                    ".codex",
                    "out",
                    "dist",
                    "node_modules",
                    "__pycache__",
                }
            ]
            if ".gitignore" in files:
                target = repo / Path(parent).relative_to(ROOT)
                target.mkdir(exist_ok=True, parents=True)
                shutil.copyfile(Path(parent) / ".gitignore", target / ".gitignore")
        rel = Path("components/analysis/detection/models")
        model = repo / rel
        shutil.copyfile(ROOT / rel / "catalog.json", model / "catalog.json")
        pairs = json.loads((ROOT / rel / "litert.json").read_bytes())
        for pair in pairs:
            if not pair.get("source"):
                continue
            record = next(m for m in json.loads((model / "catalog.json").read_bytes())
                          if m["id"] == pair["id"])
            assert model_git.companion_url(record, pair) == pair["source"]
            for changes in ({"id": "other"}, {"license": "AGPL-3.0"},
                            {"revision": "wrong"}, {"filename": "wrong.tflite"}):
                assert model_git.companion_url(record, {**pair, **changes}) is None
            for url in (pair["source"].replace("/main/", "/tmp/"), pair["source"] + "?other"):
                (model / "litert.json").write_text(json.dumps([{**pair, "source": url}]))
                try:
                    model_git.records(model)
                except ValueError as exc:
                    assert "Unapproved project conversion" in str(exc)
                else:
                    raise AssertionError("Unexpected model URL accepted: " + url)
        (model / "litert.json").write_text("[]")
        for name, size in [
            ("equal.onnx", 90_000_000),
            ("large.onnx", 90_000_001),
            ("part1.data", 60_000_000),
            ("part2.data", 60_000_000),
        ]:
            with (model / name).open("wb") as f:
                f.truncate(size)
        catalog = json.loads((model / "catalog.json").read_text())
        for name in ("equal.onnx", "large.onnx"):
            file = model / name
            with file.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            catalog.append(dict(id=name, filename=name, bytes=file.stat().st_size,
                                license="Apache-2.0", digest=digest))
        (model / "catalog.json").write_text(json.dumps(catalog))
        (model / ".gitignore").write_text(model_git.ignored_rules(model))
        tracked = [
            "index.html",
            str(rel / "equal.onnx"),
            str(rel / "catalog.json"),
            "build/shell.html",
            "analyzer/test/browser/timeline.html",
            "deploy/pages/manifest.json",
            "docs/BUILD.md",
            "docs/features/README.md",
            "docs/help/zh-CN.json",
            "docs/help/en-US.json",
            "third_party/ffmpeg/source.json",
            "third_party/onnxruntime/native.json",
            "testing/fixtures/box.onnx",
        ]
        for name in tracked:
            p = repo / name
            p.parent.mkdir(parents=True, exist_ok=True)
            p.touch(exist_ok=True)
        # The product's generated and source HTML must survive a user's global HTML exclusion.
        for name in tracked:
            assert git("check-ignore", "--no-index", name, check=False).returncode == 1, name
        for name in [
            "dist/index.html",
            "dist/surveillance_analysis.html",
            "out/portable-stage/dom-names.json",
            "artifacts/report.json",
            "output/temp.bin",
            ".playwright-cli/session.json",
            ".vscode/settings.json",
            "tsconfig.tsbuildinfo",
            "data/private.mp4",
            str(rel / "large.onnx"),
            str(rel / "part1.data"),
            str(rel / "part2.data"),
            str(rel / "yolo11n.onnx"),
            str(rel / "unlisted.onnx"),
            str(rel / "yolov10x.onnx"),
            "analyzer/workers/test.worker-log.jsonl",
            "analyzer/workers/live.telemetry-dump.jsonl",
            "analyzer/test/browser/debug.png",
            "analyzer/test/browser/trace.trace.zip",
            "components/results/events-sample.csv",
            "media/playlist/camera.playlist-debug.json",
            "media/decoders/native/codec.debug.wasm",
            "deploy/pages/index.html",
            "tools/pages/test.staging.html",
            "docs/help/index.tmp.json",
            "docs/preview.tmp.html",
            "testing/fixtures/reference_excerpt.mp4",
            "third_party/acorn/distfiles/acorn.tgz",
            "third_party/acorn/src/index.js",
            "third_party/ffmpeg/build/codec.o",
            "third_party/onnxruntime/build/ort.wasm",
            "third_party/onnxruntime/model.part",
        ]:
            assert git("check-ignore", "--no-index", name, check=False).returncode == 0, name
        git("add", "index.html")
        assert git("ls-files", "index.html").stdout.strip() == b"index.html"
        model_git.ROOT, model_git.DIRECTORY = repo, model
        git("add", str(rel / "equal.onnx"))
        model_git.check_index()
        for name in ("yolo11n.onnx", "unlisted.onnx", "nanodet-int8.onnx"):
            (model / name).write_bytes(b"wrong contents")
            git("add", "-f", str(rel / name))
            try:
                model_git.check_index()
            except ValueError as error:
                assert name in str(error)
            else:
                raise AssertionError("Unapproved staged model was accepted")
        git("add", "-f", str(rel / "large.onnx"))
        try:
            model_git.check_index()
        except ValueError as error:
            assert "large.onnx" in str(error)
        else:
            raise AssertionError("Oversized staged file was accepted")
    print("Module ignores, root and dist, per-file boundaries, and staged blobs passed.")


if __name__ == "__main__":
    main()
