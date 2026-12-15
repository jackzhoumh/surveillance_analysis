"""Verify runtime logging, duration tracking, GPU->CPU fallback warnings, zero-log steady-state inference, IndexedDB persistence, reset wipe, and JSON/LOG export."""

import argparse
import json
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT, launch, standalone_url
from release_dom import selector
from workflows import option

FIX = ROOT / "testing/fixtures/motion_20010203175531.mp4"


def wait_ready(p):
    p.get_by_role("button", name="导入录像").first.wait_for(timeout=30000)


def download_text(p, button_name):
    with p.expect_download() as dl_info:
        p.get_by_role("button", name=button_name, exact=True).click()
    dl = dl_info.value
    path = dl.path()
    assert path is not None
    return dl.suggested_filename, Path(path).read_text("utf-8")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--url", default=standalone_url())
    parser.add_argument("--screenshots-dir")
    args = parser.parse_args()
    shot_dir = Path(args.screenshots_dir) if args.screenshots_dir else None
    if shot_dir:
        shot_dir.mkdir(parents=True, exist_ok=True)

    errors = []
    external = []
    with sync_playwright() as pw:
        b = launch(pw)
        ctx = b.new_context(
            viewport={"width": 1440, "height": 900},
            accept_downloads=True,
            offline=args.url.startswith("file:"),
        )
        p = ctx.new_page()
        p.on("pageerror", lambda e: errors.append(str(e)))
        ctx.on(
            "request",
            lambda r: external.append(r.url)
            if r.url.startswith(("http:", "https:")) and not r.url.startswith(args.url.rstrip("/") + "/")
            else None,
        )

        # 1. Load offline workbench, import fixture, interact with playback/ROI/params, run batch analysis.
        p.goto(args.url)
        wait_ready(p)

        p.get_by_label("选择本地录像").set_input_files(str(FIX))
        p.get_by_text("索引就绪", exact=False).wait_for(timeout=30000)

        # Playback controls: play/pause, rate switch, exact jump.
        p.get_by_role("button", name="提高倍速").click()
        p.get_by_label("精确跳转时刻").fill("2.5")
        p.get_by_label("精确跳转时刻").press("Enter")
        p.wait_for_function(
            "() => Number(document.querySelector('canvas')?.dataset.pts ?? -1) >= 2.0",
            timeout=15000,
        )

        # Add ROI & adjust parameter.
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()

        # Run batch detection in default Auto GPU mode (in headless Chromium without Vulkan, triggers GPU->CPU fallback warning).
        p.get_by_role("button", name="开始运动侦测").click()
        p.get_by_text("分析完成", exact=True).wait_for(timeout=120000)

        # Verify TaskProgress shows runtime/GPU fallback warning box AND NO top floating alert banner.
        warn_box = p.locator(selector(".task-runtime-warnings"))
        warn_box.wait_for(timeout=10000)
        warn_text = warn_box.inner_text()
        assert "警示" in warn_text, warn_text
        assert p.locator(selector(".alert-stack")).count() == 0, "Runtime warnings must not pop up top floating banner"

        # The compact summary retains the warning count and direct link to the filtered log.
        warning_count = warn_box.get_by_role("listitem").count()
        p.get_by_role("button", name="收起任务详情").click()
        warn_box.get_by_text(f"{warning_count} 条警示", exact=True).wait_for()
        assert not warn_box.get_by_role("listitem").count()
        warn_box.get_by_role("button", name="查看日志").click()
        assert p.get_by_role("tab", name="日志", exact=True).get_attribute("aria-selected") == "true"
        p.locator(selector(".log-warn-callout")).first.wait_for(timeout=10000)
        if shot_dir:
            p.wait_for_timeout(250)
            p.screenshot(path=str(shot_dir / "logs-warnings-light.png"))

        # Switch export scope to "全部日志" and download both JSON and LOG files.
        p.get_by_role("button", name="仅看警示", exact=False).click()
        if shot_dir:
            p.wait_for_timeout(250)
            p.screenshot(path=str(shot_dir / "logs-all-light.png"))
        option(p, p.get_by_label("日志导出范围"), "全部日志")
        json_name, json_raw = download_text(p, "JSON")
        log_name, log_raw = download_text(p, "LOG")
        assert json_name.endswith(".json"), json_name
        assert log_name.endswith(".log"), log_name

        doc = json.loads(json_raw)
        assert doc["schema"] == 1
        assert doc["summary"]["warnings"] >= 1, doc["summary"]
        events = [e["event"] for e in doc["entries"]]
        for required in ("files.add", "files.probed", "files.indexed", "playback.decoder_ready", "playback.rate", "roi.add.center", "task.start", "task.done"):
            assert required in events, f"Missing expected event {required} in {events}"

        # Verify durations are captured on timed operations.
        timed = {e["event"]: e.get("durationMs") for e in doc["entries"] if e.get("durationMs") is not None}
        for timed_ev in ("files.indexed", "playback.decoder_ready", "task.done"):
            assert timed_ev in timed and timed[timed_ev] >= 0, f"Missing durationMs on {timed_ev}: {timed}"

        # Verify zero per-frame normal inference log spam.
        task_entries = [e for e in doc["entries"] if e["category"] == "task"]
        assert len(task_entries) <= 12, f"Unexpectedly high task log count (possible frame spam): {len(task_entries)}"

        # Verify LOG plain-text contains warning summary and Chinese warning lines.
        assert "Runtime 切换 / GPU 回退警示与错误汇总" in log_raw
        assert "警示：" in log_raw
        assert "耗时=" in log_raw

        # 2. Reload page and verify IndexedDB persistence restores log history.
        before_count = doc["summary"]["exported"]
        p.wait_for_timeout(600)
        p.reload()
        wait_ready(p)
        p.get_by_role("tab", name="日志", exact=True).click()
        p.wait_for_function(
            f"() => document.body.innerText.includes('IndexedDB') && document.querySelectorAll('{selector('.log-row')}').length >= 1",
            timeout=10000,
        )
        option(p, p.get_by_label("日志导出范围"), "全部日志")
        _, reloaded_raw = download_text(p, "JSON")
        reloaded = json.loads(reloaded_raw)
        assert reloaded["summary"]["exported"] >= before_count, (reloaded["summary"], before_count)

        # 3. Verify explicit CPU Only setting does NOT trigger a GPU->CPU fallback warning.
        p.get_by_role("button", name="清空日志").click()
        p.get_by_text("暂无运行日志").wait_for(timeout=10000)

        p.get_by_role("button", name="高级配置", exact=True).click()
        dialog = p.get_by_role("dialog")
        option(p, dialog.get_by_label("分析模式"), "仅 CPU 模式")
        dialog.get_by_role("button", name="应用并保存").click()

        p.get_by_label("选择本地录像").set_input_files(str(FIX))
        p.get_by_text("索引就绪", exact=False).wait_for(timeout=30000)
        p.get_by_role("button", name="开始运动侦测").click()
        p.get_by_text("分析完成", exact=True).wait_for(timeout=120000)
        assert p.locator(selector(".task-runtime-warnings")).count() == 0, "Explicit CPU Only must not emit GPU fallback warning"

        # 4. Verify global workbench reset wipes memory AND IndexedDB logs across reload.
        p.get_by_role("button", name="高级配置", exact=True).click()
        p.get_by_role("button", name="一键初始化").click()
        p.get_by_role("button", name="确认初始化").click()
        p.wait_for_timeout(600)
        p.get_by_role("tab", name="日志", exact=True).click()
        option(p, p.get_by_label("日志导出范围"), "全部日志")
        _, immediately_after_reset = download_text(p, "JSON")
        reset_doc = json.loads(immediately_after_reset)
        for stale in ("task.done", "task.start", "files.add", "settings.apply"):
            assert not any(e["event"] == stale for e in reset_doc["entries"]), f"Stale log {stale} survived reset"
        p.reload()
        wait_ready(p)
        p.get_by_role("tab", name="日志", exact=True).click()
        option(p, p.get_by_label("日志导出范围"), "全部日志")
        _, after_reset_raw = download_text(p, "JSON")
        after_reset = json.loads(after_reset_raw)
        for stale in ("task.done", "task.start", "files.add", "settings.apply"):
            assert not any(e["event"] == stale for e in after_reset["entries"]), f"Stale log {stale} survived reload after reset"

        # 5. Verify offline help has the new Logs chapter.
        p.get_by_role("button", name="打开离线帮助").click()
        p.get_by_role("dialog").get_by_text("运行日志与回退警示").first.wait_for(timeout=5000)
        p.keyboard.press("Escape")

        b.close()

    assert not errors, f"Page errors: {errors}"
    assert not external, f"External requests: {external}"
    print(json.dumps({"ok": True, "logged_events": len(events), "warnings": doc["summary"]["warnings"]}, ensure_ascii=False))


if __name__ == "__main__":
    main()
