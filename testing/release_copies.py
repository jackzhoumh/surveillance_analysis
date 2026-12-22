"""Test the real audit's alias failures and publishing rollback without touching the release."""

from pathlib import Path
import tempfile
import subprocess
from unittest import mock
import sys

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "build"))
from publish import publish


def main():
    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp)
        dist = d / "dist"
        dist.mkdir()
        for p in [d / "index.html", dist / "surveillance_analysis.html"]:
            p.write_bytes(b"sample")

        def fails(message):
            result = subprocess.run(
                ["node", str(ROOT / "build/audit-release.mjs")], cwd=d, capture_output=True
            )
            assert result.returncode and message in result.stderr.decode(), result.stderr.decode()[
                -400:
            ]

        fails("dist 发布入口不完整")
        (dist / "index.html").write_bytes(b"different")
        fails("发布副本不一致")
        (dist / "index.html").write_bytes(b"sample")
        (dist / "extra.html").touch()
        fails("dist 发布入口不完整")
        first = d / "index.html"
        second = dist / "index.html"
        source = d / "new"
        source.write_bytes(b"new")
        import os

        replace = os.replace

        def fail_second(a, b):
            if Path(b) == second and Path(a).suffix == ".tmp":
                raise OSError("test interruption")
            replace(a, b)

        with mock.patch("publish.os.replace", side_effect=fail_second):
            try:
                publish([(source, first), (source, second)], d)
            except OSError:
                pass
            else:
                raise AssertionError("interruption was not reported")
        assert first.read_bytes() == second.read_bytes() == b"sample"
        assert not list(d.rglob(".release-*.tmp")) and not list(d.rglob(".release-*.prior"))
    print(
        "Missing, altered and extra outputs rejected; interrupted publication restored original bytes."
    )


if __name__ == "__main__":
    main()
