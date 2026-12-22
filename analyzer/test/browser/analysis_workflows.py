"""Measure offline user workflows and record capability failures as separate outcomes."""

import argparse
import hashlib
import json
import subprocess
import tempfile
import shutil
from pathlib import Path
from time import perf_counter
from playwright.sync_api import sync_playwright
from analysis_qos import MODES
from jitter_workflow import configure_accelerator
from recording import ROOT, standalone_path, standalone_url
from release_dom import selector
from event_files import empty_task, observe_empty_task
from workflows import report_file
from workbench_storage import model_row, modalclose


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--virtual-display", action="store_true")
    parser.add_argument("--gpu-match", default="nvidia")
    args = parser.parse_args()
    report = {"modes": {}, "errors": [], "requests": []}
    fixture = next((ROOT / "testing/fixtures").glob("*.mp4"))
    with tempfile.TemporaryDirectory() as td, sync_playwright() as pw:
        static = Path(td) / "Still_20010203120000.mp4"
        subprocess.run(
            [
                "ffmpeg",
                "-nostdin",
                "-v",
                "error",
                "-f",
                "lavfi",
                "-i",
                "color=c=gray:s=160x96:r=10:d=1",
                "-an",
                "-c:v",
                "libx264",
                "-pix_fmt",
                "yuv420p",
                str(static),
            ],
            check=True,
        )
        flags = ["--enable-features=Vulkan"]
        if args.virtual_display:
            flags += [
                "--enable-unsafe-webgpu",
                "--use-angle=vulkan",
                "--disable-vulkan-surface",
                "--ignore-gpu-blocklist",
            ]
        browser = pw.chromium.launch(
            executable_path="/usr/bin/microsoft-edge",
            headless=False,
            args=flags,
            ignore_default_args=[
                "--enable-unsafe-swiftshader",
                "--disable-field-trial-config",
            ],
        )
        try:
            ctx = browser.new_context(offline=True, accept_downloads=True)
            page = ctx.new_page()
            page.set_default_timeout(30000)
            ctx.on(
                "request",
                lambda r: (
                    report["requests"].append(r.url)
                    if r.url.startswith(("http:", "https:"))
                    else None
                ),
            )
            page.on("pageerror", lambda e: report["errors"].append(str(e)))
            t = perf_counter()
            page.goto(standalone_url() + "?profile=1")
            page.get_by_role("tab", name="数据包").wait_for()
            report["openMs"] = (perf_counter() - t) * 1000
            report["browser"] = browser.version
            with standalone_path().open("rb") as f:
                report["releaseSha256"] = hashlib.file_digest(f, "sha256").hexdigest()
            t = perf_counter()
            page.get_by_role("button", name="模型", exact=True).click()
            page.locator(selector(".model-row")).first.wait_for()
            report["catalogVisibleMs"] = (perf_counter() - t) * 1000
            page.keyboard.press("Escape")
            page.get_by_role("dialog").wait_for(state="hidden")
            t = perf_counter()
            page.get_by_label("选择本地录像").set_input_files(str(fixture))
            page.get_by_text("索引就绪", exact=False).first.wait_for()
            report["importIndexMs"] = (perf_counter() - t) * 1000
            page.get_by_role("tab", name="区域与参数").click()
            page.get_by_role("button", name="居中添加").click()
            for mode in MODES:
                configure_accelerator(page, mode, args.gpu_match)
                box = page.locator(selector(".task-box"))
                previous = box.get_attribute("data-task-id")
                t = perf_counter()
                page.get_by_role("button", name="开始运动侦测").click()
                page.wait_for_function(
                    """([s,id])=>{const n=document.querySelector(s);return n?.dataset.taskId &&
                    n.dataset.taskId!==id && ['done','failed'].includes(n.dataset.status);}""",
                    arg=[selector(".task-box"), previous],
                    timeout=120000,
                )
                row = {
                    "elapsedMs": (perf_counter() - t) * 1000,
                    "status": box.get_attribute("data-status"),
                }
                if row["status"] == "done":
                    page.get_by_role("tab", name="事件", exact=True).click()
                    t = perf_counter()
                    temp = Path(td) / "results.html"
                    doc = report_file(page, save_as=temp)
                    row["htmlMs"] = (perf_counter() - t) * 1000
                    assert not doc["errors"] and doc["events"]
                    row.update(
                        events=len(doc["events"]),
                        intervals=[
                            (e["start"], e["end"], e["inferenceSource"])
                            for e in doc["events"]
                        ],
                        backends=doc["backends"],
                        work=doc["resources"]["workByDevice"],
                        stageMs=doc["resources"]["stageTimes"],
                    )
                    t = perf_counter()
                    page.get_by_label("导入事件 HTML、JSON 或 CSV").set_input_files(
                        str(temp)
                    )
                    page.get_by_text("已导入", exact=False).first.wait_for()
                    row["resultImportMs"] = (perf_counter() - t) * 1000
                    page.get_by_role("tab", name="区域与参数").click()
                else:
                    row["reason"] = box.locator("h3").inner_text()
                    raise AssertionError((mode, row["reason"]))
                report["modes"][mode] = row
                print(mode, row["status"], round(row["elapsedMs"]), flush=True)
            # Exercise the complete ordinary detector and tracker on a validated GPU model.
            configure_accelerator(page, "仅 GPU 模式", args.gpu_match)
            models = Path(td) / "models"
            models.mkdir()
            for ext in ("onnx", "tflite"):
                shutil.copyfile(
                    ROOT / ("components/analysis/detection/models/nanodet." + ext),
                    models / ("detector." + ext),
                )
            t = perf_counter()
            page.get_by_role("button", name="模型", exact=True).click()
            page.get_by_label("选择只读模型文件夹").set_input_files(str(models))
            card = model_row(page, "NanoDet-Plus 416")
            card.get_by_role("button", name="启用", exact=True).click()
            card.get_by_role("button", name="使用中").wait_for(timeout=90000)
            model_ms = (perf_counter() - t) * 1000
            modalclose(page)
            configure_accelerator(page, "仅 GPU 模式", args.gpu_match)
            page.get_by_role("tab", name="区域与参数").click()
            previous = page.locator(selector(".task-box")).get_attribute("data-task-id")
            page.get_by_role("button", name="开始运动侦测").click()
            page.wait_for_function(
                """([s,id])=>{const n=document.querySelector(s);return n?.dataset.taskId &&
                n.dataset.taskId!==id && ['done','failed'].includes(n.dataset.status);}""",
                arg=[selector(".task-box"), previous],
                timeout=120000,
            )
            page.get_by_role("tab", name="事件", exact=True).click()
            model_doc = report_file(page)
            report["pairedModel"] = {
                "scanAndEnableMs": model_ms,
                "backends": model_doc["backends"],
                "model": model_doc["snapshot"]["model"]["id"],
                "events": len(model_doc["events"]),
                "errors": model_doc["errors"],
                "gpuTrackingMs": model_doc["resources"]["stageTimes"].get(
                    "gpuTrackingWallMs", 0
                ),
                "affinity": model_doc["resources"].get("deviceAffinity"),
            }
            assert not model_doc["errors"] and any(
                "WebGPU" in b for b in model_doc["backends"]["inference"]
            ), report["pairedModel"]
            assert (
                model_doc["events"]
                and report["pairedModel"]["gpuTrackingMs"] > 0
                and report["pairedModel"]["affinity"] == "gpu"
            ), report["pairedModel"]
            report["stages"] = page.evaluate(
                "performance.getEntriesByType('measure').filter(e=>e.name.startsWith('desk.')).map(e=>[e.name,e.duration])"
            )
            check = ctx.new_page()
            check.goto(standalone_url())
            check.get_by_label("选择本地录像").set_input_files(str(static))
            check.get_by_text("索引就绪", exact=False).first.wait_for()
            check.get_by_role("tab", name="区域与参数").click()
            clear = check.get_by_role("button", name="清空区域")
            if clear.is_enabled():
                clear.click()
            check.get_by_role("button", name="居中添加").click()
            configure_accelerator(check, "仅 GPU 模式", args.gpu_match)
            observe_empty_task(check)
            check.get_by_role("button", name="开始运动侦测").click()
            check.wait_for_function(
                "['done','failed'].includes(document.querySelector('[data-task-id]')?.dataset.status)"
            )
            check.get_by_role("tab", name="事件", exact=True).click()
            doc = empty_task(check)
            report["constantFrames"] = {
                "backends": doc["backends"],
                "errors": doc["errors"],
                "events": len(doc["events"]),
            }
            assert (
                not doc["errors"]
                and not doc["events"]
                and any("WebGPU" in b for b in doc["backends"]["motion"])
            ), report["constantFrames"]
        finally:
            browser.close()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    reference = report["modes"]["仅 CPU 模式"]["intervals"]
    assert all(row["intervals"] == reference for row in report["modes"].values()), (
        report["modes"]
    )
    assert report["modes"]["仅 GPU 模式"]["stageMs"]["gpuTrackingWallMs"] > 0
    assert not report["errors"] and not report["requests"], report


if __name__ == "__main__":
    main()
