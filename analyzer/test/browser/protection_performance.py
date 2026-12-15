"""Compare equally protected releases under alternating cold-browser trials."""

import argparse
import json
import math
import secrets
import statistics
import subprocess
import tempfile
import time
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT, launch
from protection import ready


def millis(start):
    return round((time.perf_counter() - start) * 1000, 1)


def trial(pw, source, password):
    browser = launch(pw)
    c = browser.new_context(offline=True)
    p = c.new_page()
    p.add_init_script("""{const W=Worker;window.Worker=class extends W{constructor(...args){super(...args);
      this.addEventListener('message',e=>{if(e.data?.type==='ready'&&e.data.backend&&!window.firstInference)
        window.firstInference=performance.now();});}}}""")
    start = time.perf_counter()
    p.goto(source.as_uri(), wait_until="commit")
    password_field = p.get_by_label("启动密码", exact=True)
    password_field.wait_for()
    gate = millis(start)
    password_field.fill(password)
    begin = time.perf_counter()
    p.get_by_role("button", name="解锁工作台").click()
    ready(p)
    unlock_ms = millis(begin)
    begin = time.perf_counter()
    p.get_by_label("选择本地录像").set_input_files(
        str(next((ROOT / "testing/fixtures").glob("*.mp4")))
    )
    p.wait_for_function("document.querySelector('canvas[aria-label=录像画面]')?.dataset.pts==='0'")
    frame = millis(begin)
    p.get_by_text("索引就绪", exact=False).first.wait_for()
    p.get_by_role("tab", name="区域与参数").click()
    p.get_by_role("button", name="居中添加").click()
    p.get_by_role("button", name="开始运动侦测").evaluate(
        "el=>{window.batchStart=performance.now();el.click()}"
    )
    p.wait_for_function("window.firstInference>window.batchStart")
    first = p.evaluate("firstInference-batchStart")
    p.get_by_text("分析完成", exact=True).wait_for()
    c.close()
    browser.close()
    return {
        "navigation_to_password_ms": gate,
        "submit_to_workbench_ms": unlock_ms,
        "file_to_first_frame_ms": frame,
        "batch_to_first_model_run_ms": round(first, 1),
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--trials", type=int, default=7)
    trials = parser.parse_args().trials
    assert trials > 0
    modes = ["gzip", "mixed", "xz"]
    report = {"trials": trials, "variants": {}}
    with tempfile.TemporaryDirectory() as tmp, sync_playwright() as pw:
        temp = Path(tmp)
        password = secrets.token_urlsafe(24)
        sources = {}
        for mode in modes:
            sources[mode] = temp / (mode + ".html")
            subprocess.run(
                [
                    "node",
                    "build/release.mjs",
                    "--password-stdin",
                    "--compression",
                    mode,
                    "--output",
                    str(sources[mode]),
                ],
                cwd=ROOT,
                input=password.encode(),
                check=True,
                stdout=subprocess.DEVNULL,
            )
            report["variants"][mode] = {"bytes": sources[mode].stat().st_size, "runs": []}
        for i in range(trials):
            for mode in modes[i % 3 :] + modes[: i % 3]:
                report["variants"][mode]["runs"].append(trial(pw, sources[mode], password))
            print("cold trials", i + 1, flush=True)
        for sample in report["variants"].values():
            sample["summary"] = {}
            for metric in sample["runs"][0]:
                values = sorted(r[metric] for r in sample["runs"])
                sample["summary"][metric] = {
                    "median": round(statistics.median(values), 1),
                    "p95": values[math.ceil(0.95 * len(values)) - 1],
                }
    (ROOT / "out/verification/protected-compression.json").write_text(
        json.dumps(report, indent=2) + "\n"
    )
    print(json.dumps({k: v["summary"] for k, v in report["variants"].items()}))


if __name__ == "__main__":
    main()
