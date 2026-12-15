"""Run physical-device benchmarks sequentially and retain each capture and exit status."""

import argparse
import json
import os
from pathlib import Path
import hashlib
import shutil
import tempfile
import subprocess
import sys
from recording import ROOT


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--recording", type=Path, required=True)
    ap.add_argument("--gpu-match", default="nvidia")
    ap.add_argument(
        "--out", type=Path, default=ROOT / "out/verification/analysis-acceptance"
    )
    args = ap.parse_args()
    args.out.mkdir(parents=True, exist_ok=True)
    physical = [
        "--virtual-display",
        "--physical",
        "--require-gpu",
        "--gpu-match",
        args.gpu_match,
        "--recording",
        str(args.recording.resolve()),
        "--warmup",
        "--require-speed",
        "--repeats",
        "5",
    ]
    play = [
        "--virtual-display",
        "--gpu-match",
        args.gpu_match,
        "--recording",
        str(args.recording.resolve()),
    ]
    cases = [
        ("kernels", "device_costs.py", ["--virtual-display", "--clahe"]),
        (
            "quantized",
            "device_costs.py",
            [
                "--virtual-display",
                "--quantized",
                "--recording",
                str(args.recording.resolve()),
            ],
        ),
        ("transfer", "device_costs.py", ["--virtual-display"]),
        ("numerical", "jitter_parity.py", ["--virtual-display"]),
        (
            "input-stress",
            "analysis_qos.py",
            [
                *play,
                "--copies",
                "4",
                "--cpu-limit",
                "4",
                "--rates",
                "0.5",
                "1",
                "8",
                "32",
                "--interaction-rounds",
                "8",
                "--window-ms",
                "5000",
            ],
        ),
        (
            "workflows",
            "analysis_workflows.py",
            ["--virtual-display", "--gpu-match", args.gpu_match],
        ),
        ("ordinary", "ordinary_parity.py", ["--gpu-match", args.gpu_match]),
        ("shards", "shards.py", ["--recording", str(args.recording.resolve())]),
        (
            "balance",
            "analysis_balance.py",
            [
                "--recording",
                str(args.recording.resolve()),
                "--gpu-match",
                args.gpu_match,
            ],
        ),
        ("dense", "jitter_workflow.py", [*physical, "--frames", "180"]),
        (
            "sparse",
            "jitter_workflow.py",
            [*physical, "--full", "--interval", "300", "--one-case"],
        ),
        ("foreground", "analysis_qos.py", [*play, "--window-ms", "5000"]),
        (
            "saturation",
            "analysis_qos.py",
            [
                *play,
                "--copies",
                "4",
                "--cpu-limit",
                "4",
                "--rates",
                "0.5",
                "1",
                "8",
                "32",
                "--window-ms",
                "5000",
            ],
        ),
        (
            "single-core",
            "analysis_qos.py",
            [
                *play,
                "--windows",
                "3",
                "--cores",
                "1",
                "--rates",
                "1",
                "32",
                "--modes",
                "仅 CPU 模式",
                "--window-ms",
                "5000",
            ],
        ),
    ]
    cases.append(
        ("resources", "resources.py", ["--recording", str(args.recording.resolve())])
    )
    directory_copy = tempfile.TemporaryDirectory()
    release = Path(directory_copy.name) / "surveillance_analysis.html"
    shutil.copyfile(ROOT / "dist/surveillance_analysis.html", release)
    with release.open("rb") as f:
        identity = hashlib.file_digest(f, "sha256").hexdigest()
    (args.out / "release.sha256").write_text(identity + "\n")
    env = {**os.environ, "SURVEILLANCE_TEST_HTML": str(release)}
    results = {}
    directory = Path(__file__).resolve().parent
    for name, script, options in cases:
        dest = args.out / (name + ".json")
        cmd = [sys.executable, "-B", str(directory / script), *options]
        if name != "numerical":
            cmd += ["--out", str(dest)]
        print("Running", name, flush=True)
        with (args.out / (name + ".log")).open("w") as output:
            proc = subprocess.run(
                cmd, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT, env=env
            )
        if name == "numerical" and proc.returncode == 0:
            lines = (args.out / (name + ".log")).read_text().splitlines()
            dest.write_text(json.dumps(json.loads(lines[-1]), indent=2) + "\n")
        results[name] = proc.returncode
        (args.out / "status.json").write_text(json.dumps(results, indent=2) + "\n")
        print(name, proc.returncode, flush=True)
    directory_copy.cleanup()
    raise SystemExit(int(any(results.values())))


if __name__ == "__main__":
    main()
