"""Finish eight independent real recording entries and measure per-device tail times."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile

from playwright.sync_api import sync_playwright
from analysis_qos import MODES
from jitter_workflow import configure_accelerator, setup_regions, analyze
from recording import standalone_url, standalone_path
from workflows import set_cpu_budget


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--recording", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--gpu-match", default="nvidia")
    args = ap.parse_args()
    with standalone_path().open("rb") as f:
        report = {
            "releaseSha256": hashlib.file_digest(f, "sha256").hexdigest(),
            "modes": {},
        }
    with tempfile.TemporaryDirectory() as td, sync_playwright() as pw:
        directory = Path(td)
        files = [directory / ("Cam%d_20010203175531.mp4" % i) for i in range(8)]
        subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-i",
                str(args.recording),
                "-map",
                "0:v:0",
                "-c:v",
                "copy",
                "-frames:v",
                "180",
                "-avoid_negative_ts",
                "make_zero",
                str(files[0]),
            ],
            check=True,
        )
        for f in files[1:]:
            os.link(files[0], f)
        b = pw.chromium.launch(
            executable_path="/usr/bin/microsoft-edge",
            headless=False,
            args=[
                "--enable-features=Vulkan",
                "--enable-unsafe-webgpu",
                "--use-angle=vulkan",
                "--disable-vulkan-surface",
                "--ignore-gpu-blocklist",
            ],
            ignore_default_args=[
                "--enable-unsafe-swiftshader",
                "--disable-field-trial-config",
            ],
        )
        try:
            ctx = b.new_context(
                offline=True,
                accept_downloads=True,
                viewport={"width": 1440, "height": 900},
            )
            p = ctx.new_page()
            p.goto(standalone_url())
            p.get_by_label("选择本地录像").set_input_files([str(f) for f in files])
            p.get_by_text("索引就绪", exact=False).nth(len(files) - 1).wait_for()
            p.get_by_role("tab", name="区域与参数").click()
            setup_regions(p, (1920, 1080), 1, 96, False)
            set_cpu_budget(p, 4)
            # Isolated runs establish rates for a known workload before mixed/priority allocation.
            for mode in reversed(MODES):
                configure_accelerator(p, mode, args.gpu_match)
                elapsed, doc = analyze(p)
                r = doc["resources"]
                devices = r["workByDevice"]
                assert not doc["errors"] and not doc["partial"]
                assert sum(d["samples"] for d in devices.values()) == 8 * 180
                assert r["peakCpuPermits"] <= 4
                finishes = [d["lastFinishMs"] for d in devices.values()]
                report["modes"][mode] = {
                    "wallSeconds": elapsed,
                    "cpuLimit": r["cpuLimit"],
                    "peakCpuPermits": r["peakCpuPermits"],
                    "workByDevice": devices,
                    "finishSpreadMs": max(finishes) - min(finishes),
                    "events": len(doc["events"]),
                }
                p.get_by_role("tab", name="区域与参数").click()
                print(mode, round(elapsed, 3), list(devices), flush=True)
        finally:
            b.close()
    assert len(report["modes"][MODES[0]]["workByDevice"]) >= 2
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")


if __name__ == "__main__":
    main()
