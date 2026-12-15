"""End-to-end verification of per-ROI params, small-ROI micro-jitter + outer-halo guard,
nighttime headlight+motion vehicle recall, and JSON/CSV result import with reactive video grey-out."""

import json
import subprocess
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT, launch
from release_dom import browser_js, selector
from workflows import option, report_file

OUT = ROOT / "out/verification/tracking-jitter-import.json"


def make_jitter_movie(tmp: Path) -> Path:
    """128x128 @ 10 fps, 6 s:
    - Small ROI R1 (top-left, px 20..48, 20..48) contains a textured target block (px 24..44).
      - t=0.0..1.0s: still baseline
      - t=1.0..1.8s: external bright bar sweeps across outer halo + R1 (px y=0..64, x=26..42),
        leaving the target untouched afterwards -> MUST BE SUPPRESSED by outer halo occlusion guard!
      - t=1.8..3.0s: still baseline
      - t=3.0..3.8s: target inside R1 impacts & shifts +4 px right (halo stays completely still!)
        and remains permanently shifted +3 px -> MUST EMIT pixel-impact!
    - Large ROI R2 (bottom-right, px 72..120, 72..120) has a brief 0.8s moving square (t=2.0..2.8s),
      filtered out by R2's independent minimum=4.0s override (while global minimum=0.2s).
    """
    w, h = 128, 128
    path = tmp / "Jitter_20010203120000.mp4"
    with subprocess.Popen(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "rawvideo", "-pixel_format", "rgb24",
            "-video_size", f"{w}x{h}", "-framerate", "10", "-i", "-",
            "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p",
            str(path),
        ],
        stdin=subprocess.PIPE,
    ) as proc:
        for f in range(60):
            buf = bytearray([64] * (w * h * 3))
            # Draw textured target block in R1
            shift_x = 0
            if 30 <= f <= 33:
                shift_x = 4 if f % 2 == 0 else 2
            elif f >= 34:
                shift_x = 3
            for y in range(24, 44):
                for ox in range(20):
                    x = 24 + shift_x + ox
                    v = 80 + ((ox * 19 + (y - 24) * 37) % 130)
                    idx = (y * w + x) * 3
                    buf[idx] = v
                    buf[idx + 1] = v
                    buf[idx + 2] = v
            # External occluder bar spanning halo + R1 during t=1.0..1.8s (frames 10..17)
            if 10 <= f <= 17:
                for y in range(0, 66):
                    for x in range(26, 42):
                        idx = (y * w + x) * 3
                        buf[idx] = 235
                        buf[idx + 1] = 235
                        buf[idx + 2] = 235
            # Brief 0.8s motion in R2 during frames 20..27
            if 20 <= f <= 27:
                bx = 78 + (f - 20) * 3
                for y in range(84, 104):
                    for x in range(bx, min(124, bx + 16)):
                        idx = (y * w + x) * 3
                        buf[idx] = 220
                        buf[idx + 1] = 220
                        buf[idx + 2] = 220
            proc.stdin.write(buf)
        proc.stdin.close()
        assert proc.wait() == 0
    return path


def make_night_headlight_movie(tmp: Path) -> Path:
    """160x120 @ 5 fps, 6 s:
    - t=0.0..1.4s: dark street baseline (luma ~45)
    - t=1.4..2.6s: warm-white headlight illumination sweeping across road quadrants
    - t=2.6..3.8s: dark black vehicle body passing across road (luma drops, dark foreground active)
    - t=3.8..6.0s: returns to dark street baseline
    """
    w, h = 160, 120
    path = tmp / "NightRoad_20010203231500.mp4"
    with subprocess.Popen(
        [
            "ffmpeg", "-y", "-v", "error",
            "-f", "rawvideo", "-pixel_format", "rgb24",
            "-video_size", f"{w}x{h}", "-framerate", "5", "-i", "-",
            "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p",
            str(path),
        ],
        stdin=subprocess.PIPE,
    ) as proc:
        for f in range(30):
            buf = bytearray(w * h * 3)
            for y in range(h):
                for x in range(w):
                    base = 42 + ((x * 3 + y * 5) % 10)
                    r, g, b = base, base, base + 2
                    # Headlight beam sweep (frames 7..13)
                    if 7 <= f <= 13:
                        cx = 30 + (f - 7) * 18
                        if abs(x - cx) < 62 and 18 <= y <= 108:
                            boost = 110 if abs(x - cx) < 36 else 65
                            r = min(245, r + boost)
                            g = min(240, g + boost - 4)
                            b = min(225, b + boost - 14)
                    # Dark black car body passing (frames 13..18)
                    if 13 <= f <= 18:
                        car_x = 18 + (f - 13) * 18
                        if car_x <= x <= car_x + 56 and 32 <= y <= 92:
                            r, g, b = 12, 13, 15
                    idx = (y * w + x) * 3
                    buf[idx] = r
                    buf[idx + 1] = g
                    buf[idx + 2] = b
            proc.stdin.write(buf)
        proc.stdin.close()
        assert proc.wait() == 0
    return path


def run_detection(page):
    page.get_by_role("tab", name="区域与参数").click()
    page.get_by_role("button", name="开始运动侦测").click()
    page.get_by_role("heading", name="分析完成", exact=True).wait_for(timeout=60000)
    page.get_by_role("tab", name="事件", exact=True).click()
    return report_file(page)


def main():
    report = {"page_errors": [], "external_requests": []}
    with tempfile.TemporaryDirectory() as td, sync_playwright() as pw:
        tmp = Path(td)
        jitter_vid = make_jitter_movie(tmp)
        night_vid = make_night_headlight_movie(tmp)

        b = launch(pw)
        ctx = b.new_context(offline=True, accept_downloads=True, viewport={"width": 1440, "height": 900})
        p = ctx.new_page()
        p.on("pageerror", lambda e: report["page_errors"].append(str(e)))
        ctx.on(
            "request",
            lambda r: report["external_requests"].append(r.url)
            if r.url.startswith(("http:", "https:"))
            else None,
        )
        p.goto((ROOT / "dist/index.html").resolve().as_uri())
        p.get_by_role("tab", name="数据包").wait_for()

        # ------------------------------------------------------------------
        # Scenario 1: Per-ROI params + small-ROI micro_jitter + halo guard
        # ------------------------------------------------------------------
        p.get_by_label("选择本地录像").set_input_files(str(jitter_vid))
        p.get_by_text("索引就绪", exact=False).first.wait_for()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()
        p.get_by_label("区域名称").fill("抖动小框")
        # Coordinates matching px 20..48 on 128x128 (~15.6%..37.5%)
        for lbl, val in [("左边距", "15.5"), ("上边距", "15.5"), ("区域宽度", "22"), ("区域高度", "22")]:
            inp = p.get_by_label(lbl, exact=True)
            inp.fill(val)
            inp.press("Tab")
        # Open per-ROI params & switch to micro_jitter mode
        p.locator(selector(".roi-params-box summary")).click()
        option(p, p.get_by_label("检测模式", exact=True), "小框像素抖动/碰撞")
        # Verify dashed outer halo guard ring renders on canvas!
        assert p.locator(selector(".roi-halo-box")).count() == 1
        # Add R2 with independent minimum=4.0s override (global minimum=0.2s)
        p.get_by_role("button", name="居中添加").click()
        p.get_by_label("区域名称").fill("长确认框")
        for lbl, val in [("左边距", "56"), ("上边距", "56"), ("区域宽度", "38"), ("区域高度", "38")]:
            inp = p.get_by_label(lbl, exact=True)
            inp.fill(val)
            inp.press("Tab")
        p.locator(selector(".roi-params-box summary")).click()
        r2_min = p.get_by_role("spinbutton", name="长确认框 最小确认时长（秒）")
        r2_min.fill("4")
        r2_min.press("Tab")
        # Set global minimum to 0.2s
        g_min = p.get_by_role("spinbutton", name="最小确认时长（秒）", exact=True)
        g_min.fill("0.2")
        g_min.press("Tab")

        doc1 = run_detection(p)
        r1_evs = [e for e in doc1["events"] if e["roiName"] == "抖动小框"]
        r2_evs = [e for e in doc1["events"] if e["roiName"] == "长确认框"]
        assert len(r1_evs) == 1, f"Expected 1 impact event (occlusion suppressed!), got {r1_evs}"
        assert r1_evs[0]["inferenceSource"] == "pixel-impact", r1_evs[0]
        assert r1_evs[0]["start"] >= 2.5, f"Occlusion at t=1.0..1.8s leaked: {r1_evs[0]}"
        assert r1_evs[0]["jitterMetrics"]["haloGuarded"] is True
        assert r1_evs[0]["jitterMetrics"]["peakShiftPx"] >= 2.0
        assert len(r2_evs) == 0, f"Per-ROI minimum=4s should have filtered R2, got {r2_evs}"
        report["scenario1_jitter_and_per_roi"] = {
            "r1_event": {
                "start": r1_evs[0]["start"],
                "end": r1_evs[0]["end"],
                "source": r1_evs[0]["inferenceSource"],
                "metrics": r1_evs[0]["jitterMetrics"],
            },
            "r2_filtered_count": len(r2_evs),
        }

        # ------------------------------------------------------------------
        # Scenario 2: Nighttime headlight + motion vehicle recall (High Recall vs Balanced)
        # ------------------------------------------------------------------
        p.get_by_role("tab", name="数据包").click()
        p.get_by_role("button", name="清空录像").click()
        p.get_by_label("选择本地录像").set_input_files(str(night_vid))
        p.get_by_text("索引就绪", exact=False).first.wait_for()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="清空区域").click()
        p.get_by_role("button", name="居中添加").click()
        p.get_by_label("区域名称").fill("夜间车道")
        for lbl, val in [("左边距", "5"), ("上边距", "10"), ("区域宽度", "90"), ("区域高度", "80")]:
            inp = p.get_by_label(lbl, exact=True)
            inp.fill(val)
            inp.press("Tab")
        # Filter Motor Vehicle + Red color -> tests A2 high-recall color-uncertain policy!
        p.get_by_role("group", name="运动目标类型", exact=True).get_by_role("checkbox", name="机动车", exact=True).check()
        p.get_by_role("group", name="目标颜色", exact=True).get_by_role("checkbox", name="红", exact=True).check()
        g_min = p.get_by_role("spinbutton", name="最小确认时长（秒）", exact=True)
        g_min.fill("0.5")
        g_min.press("Tab")
        # Default recallMode is high_recall, nightEnhance is auto
        doc_night_high = run_detection(p)
        assert len(doc_night_high["events"]) >= 1, doc_night_high["events"]
        night_ev = doc_night_high["events"][0]
        assert night_ev["inferenceSource"] == "night-light-motion", night_ev
        assert night_ev["targets"][0]["label"] == "car"
        assert night_ev["targets"][0].get("colorUncertain") is True

        # Preview and re-import the actual HTML. Also check older CSV files.
        exported_html = tmp / "exported_events.html"
        report_file(p, save_as=exported_html)
        import csv
        exported_csv = tmp / "legacy.csv"
        with exported_csv.open("w", encoding="utf-8-sig", newline="") as stream:
            writer = csv.writer(stream)
            writer.writerow(["event_id", "file_id", "file_name", "roi", "start_s", "end_s"])
            for e in doc_night_high["events"]:
                writer.writerow([e["id"], e["fileId"], e["fileName"], e["roiName"], e["start"], e["end"]])

        # New tasks use a single recall policy. The original snapshot remains readable on import.
        assert doc_night_high["snapshot"]["params"]["recallMode"] == "high_recall"
        p.get_by_role("tab", name="区域与参数").click()
        assert p.get_by_label("检出召回策略", exact=True).count() == 0
        report["scenario2_night_headlight"] = {
            "high_recall_events": len(doc_night_high["events"]),
            "source": night_ev["inferenceSource"],
        }

        # ------------------------------------------------------------------
        # Scenario 3: Result Import -> Missing Video Grey-Out -> Restore ROIs -> Reactive Un-Grey & Re-Grey
        # ------------------------------------------------------------------
        p.get_by_role("tab", name="数据包").click()
        p.get_by_role("button", name="清空录像").click()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="清空区域").click()
        p.get_by_role("tab", name="事件", exact=True).click()
        p.get_by_role("button", name="清空事件").click()

        # Import exported HTML with 0 loaded videos
        p.get_by_label("导入事件 HTML、JSON 或 CSV").set_input_files(str(exported_html))
        p.locator(selector(".import-status-banner")).wait_for()
        # Events MUST be greyed out with missing-video class, aria-disabled="true", and text badge
        missing_rows = p.locator(selector(".event-row.missing-video"))
        assert missing_rows.count() == len(doc_night_high["events"])
        assert missing_rows.first.get_attribute("aria-disabled") == "true"
        assert missing_rows.first.get_by_text("未加载视频").is_visible()
        # Clicking greyed-out event (aria-disabled="true", so force=True simulates user pointer click)
        missing_rows.first.click(force=True)
        p.get_by_text("未加载对应录像", exact=False).wait_for()
        # One-click Restore Snapshot ROIs restores the ROI!
        p.get_by_role("button", name="恢复快照 ROI").click()
        p.get_by_role("tab", name="区域与参数").click()
        assert p.get_by_role("button", name="R1 夜间车道", exact=True).is_visible()

        # Reload matching video -> events MUST automatically un-grey and allow jumping!
        p.get_by_role("tab", name="数据包").click()
        p.get_by_label("选择本地录像").set_input_files(str(night_vid))
        p.get_by_text("索引就绪", exact=False).first.wait_for()
        p.get_by_role("tab", name="事件", exact=True).click()
        assert p.locator(selector(".event-row.missing-video")).count() == 0
        p.locator(selector(".event-row")).first.click()
        p.wait_for_function(
            browser_js(
                "([name,t])=>document.querySelector('.video-card h2')?.textContent===name&&Math.abs(Number(document.querySelector('.picture canvas')?.dataset.pts)-t)<0.25"
            ),
            arg=[night_vid.name, night_ev["start"]],
        )

        # Remove video -> events MUST immediately re-grey!
        p.get_by_role("tab", name="数据包").click()
        p.get_by_role("button", name=f"移除 {night_vid.name}").click()
        p.get_by_role("tab", name="事件", exact=True).click()
        assert p.locator(selector(".event-row.missing-video")).count() == len(doc_night_high["events"])

        # Also verify CSV import works cleanly and greys out unloaded video!
        p.get_by_role("button", name="清空事件").click()
        p.locator(selector(".import-status-banner")).wait_for(state="hidden")
        p.get_by_label("导入事件 HTML、JSON 或 CSV").set_input_files(str(exported_csv))
        p.locator(selector(".import-status-banner")).wait_for()
        assert p.locator(selector(".event-row.missing-video")).count() == len(doc_night_high["events"])
        report["scenario3_import_reactive_grey"] = True

        ctx.close()
        b.close()

    assert not report["page_errors"] and not report["external_requests"], report
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
