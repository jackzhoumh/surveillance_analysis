"""Exercise paired models, forced ORT, task snapshots and bounded workers from the offline HTML."""

import argparse
import json
import os
import shutil
import tempfile
from pathlib import Path
from time import monotonic
from playwright.sync_api import sync_playwright
from hardware import FLAGS
from jitter_workflow import configure_accelerator
from recording import ROOT
from workbench_storage import model_row, modalclose, advanced, accept
from workflows import option, report_file


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--software", action="store_true")
    parser.add_argument("--fused-only", action="store_true")
    args = parser.parse_args()
    folder = ROOT / "components/analysis/detection/models"
    result = {}
    errors = []
    requests = []
    with tempfile.TemporaryDirectory() as temporary, sync_playwright() as pw:
        base = Path(temporary)
        standalone = base / "web" / "index.html"
        standalone.parent.mkdir()
        shutil.copyfile(ROOT / "index.html", standalone)
        models = base / "models"
        models.mkdir()
        for ext in ["onnx", "tflite"]:
            shutil.copyfile(folder / ("nanodet." + ext), models / ("detector." + ext))
        exe = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
        flags = (
            [
                "--enable-unsafe-webgpu",
                "--use-angle=swiftshader",
                "--enable-unsafe-swiftshader",
            ]
            if args.software
            else FLAGS
        )
        browser = pw.chromium.launch(
            executable_path=str(exe),
            args=flags,
            env={
                **os.environ,
                "__NV_PRIME_RENDER_OFFLOAD": "1",
                "__GLX_VENDOR_LIBRARY_NAME": "nvidia",
            },
        )
        ctx = browser.new_context(offline=True, accept_downloads=True)
        page = ctx.new_page()
        page.set_default_timeout(18000)
        page.on("pageerror", lambda e: errors.append(str(e)))
        if args.fused_only:
            page.on(
                "console",
                lambda m: (
                    print("worker", m.text[:300], flush=True)
                    if m.type in ("warning", "error")
                    else None
                ),
            )
        ctx.on(
            "request",
            lambda r: (
                requests.append(r.url.split(":", 1)[0])
                if r.url.startswith(("http:", "https:"))
                or r.url.startswith("file:")
                and r.url != standalone.as_uri()
                else None
            ),
        )
        page.goto(standalone.as_uri())
        page.get_by_role("tab", name="数据包").wait_for()
        page.get_by_label("选择本地录像").set_input_files(
            str(ROOT / "out/verification/positive-motion.mp4")
        )
        page.get_by_text("索引就绪", exact=False).first.wait_for()
        page.get_by_role("tab", name="区域与参数").click()
        page.get_by_role("button", name="居中添加").click()
        for name, val in [
            ("左边距", 0),
            ("上边距", 0),
            ("区域宽度", 100),
            ("区域高度", 100),
            ("灵敏度（0–100）", 100),
            ("最小确认时长（秒）", 0),
        ]:
            field = page.get_by_label(name, exact=True)
            field.fill(str(val))
            field.press("Tab")
        page.get_by_role("button", name="模型", exact=True).click()
        page.get_by_label("选择只读模型文件夹").set_input_files(str(models))
        row = model_row(page, "NanoDet-Plus 416")
        row.get_by_role("button", name="启用", exact=True).click()
        row.get_by_role("button", name="使用中").wait_for(timeout=60000)
        modalclose(page)
        # Hybrid scheduling can select CPU on short clips. Select the backend used by
        # this regression explicitly; "auto" refers to LiteRT selection.
        configure_accelerator(page, "混合运行模式" if args.software else "仅 GPU 模式")

        def configure(disable=False, threads=0, memory=0, cpu=False):
            advanced(page)
            sw = page.get_by_role("checkbox", name="禁用 LiteRT（强制使用 ORT Web）")
            sw.set_checked(disable)
            if cpu:
                mode = page.get_by_role("combobox", name="分析模式")
                option(page, page.locator(".ant-select").filter(has=mode), "仅 CPU 模式")
            for name, v in [
                ("CPU 数上限（逻辑核）", threads),
                ("批量分析内存预算", memory),
            ]:
                f = page.get_by_label(name, exact=True)
                f.fill(str(v))
                f.press("Tab")
            accept(page)

        def run(name, toggle=False):
            page.get_by_role("tab", name="区域与参数").click()
            start = monotonic()
            page.get_by_role("button", name="开始运动侦测").click()
            if toggle:
                configure(disable=True)

            try:
                page.get_by_text("分析完成", exact=True).or_(
                    page.get_by_text("分析结束，部分文件未完成", exact=True)
                ).wait_for(timeout=150000 if args.software else 45000)
            except Exception:
                from release_dom import selector

                print(
                    "task state",
                    page.locator(selector(".task-box")).inner_text(),
                    errors,
                    flush=True,
                )
                raise
            if page.get_by_text("分析结束，部分文件未完成", exact=True).is_visible():
                from release_dom import selector

                page.locator(selector(".task-box details summary")).click()
                print(
                    "failed batch",
                    page.locator(selector(".task-box details")).inner_text(),
                    flush=True,
                )
            dt = monotonic() - start
            page.get_by_role("tab", name="事件", exact=True).click()
            doc = report_file(page)
            assert not doc["errors"], doc["errors"]
            assert doc["snapshot"]["model"]["liteRt"]["digest"]
            assert "liteBytes" not in doc["snapshot"]["model"]
            assert doc["events"], name
            rec = {
                "seconds": round(dt, 3),
                "backends": doc["backends"],
                "disableLiteRt": doc["snapshot"]["params"]["disableLiteRt"],
                "reason": doc["resources"]["gpuDiagnostics"]["inference"].get(
                    "liteRtReason"
                ),
                "events": [(e["start"], e["end"]) for e in doc["events"]],
                "classes": sorted(
                    {v["label"] for e in doc["events"] for v in e["targets"]}
                ),
                "peakThreads": doc["resources"]["peakThreads"],
                "peakRamBytes": doc["resources"]["telemetry"]["peakRamBytes"],
                "peakVramBytes": doc["resources"]["telemetry"]["peakVramBytes"],
            }
            result[name] = rec
            print(name, rec, flush=True)
            return rec

        if args.fused_only:
            configure(threads=1, memory=512)
            print(run("oneWorker"))
            ctx.close()
            browser.close()
            return
        auto = run("auto")
        if args.software:
            assert auto["reason"] == "software_adapter" and not any(
                "LiteRT" in b for b in auto["backends"]["inference"]
            )
        else:
            assert (
                auto["backends"]["inference"] == ["WebGPU / LiteRT"]
                and not auto["disableLiteRt"]
            ), auto
            snapshot = run("changeDuringBatch", True)
            assert not snapshot["disableLiteRt"] and snapshot["backends"][
                "inference"
            ] == ["WebGPU / LiteRT"]
            force = run("forced")
            assert (
                force["disableLiteRt"]
                and force["reason"] == "disabled"
                and any(
                    "WebGPU" in b and "ORT" in b for b in force["backends"]["inference"]
                )
            )
            configure(threads=1, memory=512)
            fused = run("oneWorker")
            assert (
                fused["peakThreads"] == 1
                and "WebGPU / LiteRT" in fused["backends"]["inference"]
            )
            configure(disable=True, threads=1, memory=384, cpu=True)
            cpu = run("cpu")
            assert all("CPU" in b for b in cpu["backends"]["inference"])
            assert cpu["events"] == auto["events"] and cpu["classes"] == auto["classes"]
            page.reload()
            advanced(page)
            assert page.get_by_role(
                "checkbox", name="禁用 LiteRT（强制使用 ORT Web）"
            ).is_checked()
            accept(page)
        assert not requests and not errors, (requests, errors)
        result.update(externalRequests=len(requests), pageErrors=errors)
        ctx.close()
        browser.close()
    name = "litert-software.json" if args.software else "litert-workflow.json"
    (ROOT / "out/verification" / name).write_text(
        json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    )


if __name__ == "__main__":
    main()
