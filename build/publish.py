"""Publish prepared files together, keeping previous copies if a replacement fails."""

import filecmp
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile


def publish(pairs, workspace):
    staged = []
    committed = []
    backups = {}
    try:
        for source, target in pairs:
            target.parent.mkdir(parents=True, exist_ok=True)
            fd, name = tempfile.mkstemp(dir=target.parent, prefix=".release-", suffix=".tmp")
            os.close(fd)
            tmp = Path(name)
            staged.append((tmp, target))
            shutil.copyfile(source, tmp)
            os.chmod(tmp, 0o644)
        # OS locks are released even when a build process exits unexpectedly.
        with (workspace / ".publish.lock").open("a+b") as lock:
            if os.name == "nt":
                import msvcrt

                if lock.tell() == 0:
                    lock.write(b"\0")
                    lock.flush()
                lock.seek(0)
                msvcrt.locking(lock.fileno(), msvcrt.LK_LOCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
            try:
                for tmp, target in staged:
                    if target.exists():
                        backup = tmp.with_suffix(".prior")
                        try:
                            os.link(target, backup)
                        except OSError:
                            shutil.copyfile(target, backup)
                        backups[target] = backup
                    os.replace(tmp, target)
                    committed.append(target)
                for source, target in pairs:
                    if not filecmp.cmp(source, target, shallow=False):
                        raise OSError("Published bytes differ for " + str(target))
            except BaseException:
                for target in reversed(committed):
                    if target in backups:
                        os.replace(backups.pop(target), target)
                    else:
                        target.unlink(missing_ok=True)
                raise
    finally:
        for tmp, _ in staged:
            tmp.unlink(missing_ok=True)
        for backup in backups.values():
            backup.unlink(missing_ok=True)


if __name__ == "__main__":
    pairs = [(Path(source), Path(target)) for source, target in json.load(sys.stdin)]
    workspace = Path("out/release")
    workspace.mkdir(parents=True, exist_ok=True)
    publish(pairs, workspace)
