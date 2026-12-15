"""Verify large-screen zero-scroll layout stability, topbar themes, i18n, model estimates,
universal hover tooltips, VLC single-frame/jump shortcuts, default frame interval, and live telemetry."""

from datetime import datetime, timezone
import json
import time
from playwright.sync_api import sync_playwright
from recording import ROOT, launch, standalone_url
from release_dom import browser_js, selector
from workflows import report_file


def choose_option(page, control, text):
    control.click()
    page.locator(".ant-select-dropdown:visible .ant-select-item-option-content").get_by_text(
        text, exact=True
    ).click()

FIX = ROOT / "testing/fixtures/motion_20010203175531.mp4"
OUT = ROOT / "out/verification"


def frame_boxes(page):
    return page.evaluate(
        browser_js(
            """() => {
            const box = el => {
                const r = el.getBoundingClientRect();
                return {x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height), b: Math.round(r.bottom)};
            };
            return {
                scrollH: document.documentElement.scrollHeight,
                innerH: window.innerHeight,
                scrollW: document.documentElement.scrollWidth,
                innerW: window.innerWidth,
                video: box(document.querySelector('.video-card')),
                timeline: box(document.querySelector('.timeline-card')),
                side: box(document.querySelector('.side-card')),
            };
        }"""
        )
    )


def assert_locked_aligned(state, baseline=None, label=""):
    assert state["scrollH"] <= state["innerH"] + 1, (label, state)
    assert state["scrollW"] <= state["innerW"] + 1, (label, state)
    assert abs(state["video"]["y"] - state["side"]["y"]) <= 1, (label, state)
    assert abs(state["timeline"]["b"] - state["side"]["b"]) <= 1, (label, state)
    if baseline:
        for key in ("video", "timeline", "side"):
            for coord in ("x", "y", "w", "h"):
                assert abs(state[key][coord] - baseline[key][coord]) <= 1, (
                    label,
                    key,
                    coord,
                    state[key],
                    baseline[key],
                )


def wait_pts(page, expected, tol=0.02):
    page.wait_for_function(
        browser_js(
            "([t,tol])=>Math.abs(Number(document.querySelector('.picture canvas')?.dataset.pts)-t)<=tol"
        ),
        arg=[expected, tol],
        timeout=15000,
    )


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    report = {"page_errors": [], "external_requests": []}
    with sync_playwright() as pw:
        browser = launch(pw)
        ctx = browser.new_context(
            viewport={"width": 1440, "height": 900}, accept_downloads=True, offline=True
        )
        page = ctx.new_page()
        page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
        ctx.on(
            "request",
            lambda r: (
                report["external_requests"].append(r.url)
                if r.url.startswith(("http:", "https:"))
                else None
            ),
        )
        page.emulate_media(color_scheme="dark")
        page.goto(standalone_url(), wait_until="networkidle")
        page.get_by_role("tab", name="数据包").wait_for()

        # 1. Large-screen zero-scroll & stable box coordinates across modes/tabs/themes/languages
        base_1440 = frame_boxes(page)
        assert_locked_aligned(base_1440, label="empty-1440")
        page.screenshot(path=str(OUT / "ux-dark-empty-1440.png"))

        # Check 1920x1080 full display
        page.set_viewport_size({"width": 1920, "height": 1080})
        page.wait_for_timeout(120)
        box_1920 = frame_boxes(page)
        assert_locked_aligned(box_1920, label="empty-1920")
        page.set_viewport_size({"width": 1440, "height": 900})
        page.wait_for_timeout(120)

        # Topbar control order (data loading first, theme icon & language last),
        # compact icon theme toggle cycling system -> day -> night -> system with distinct icon styles,
        # consistent font stack, and consistent button labels across views.
        topbar_order = page.evaluate(
            browser_js(
                """() => [...document.querySelectorAll('.top-actions > button')].map(el => ({
                    text: el.innerText.trim(),
                    aria: el.getAttribute('aria-label') || '',
                    mode: el.getAttribute('data-theme-mode') || '',
                    x: Math.round(el.getBoundingClientRect().x),
                    w: Math.round(el.getBoundingClientRect().width),
                    h: Math.round(el.getBoundingClientRect().height),
                }))"""
            )
        )
        assert [b["text"] for b in topbar_order[:2]] == ["导入录像", "导入文件夹"], topbar_order
        assert topbar_order[-2]["mode"] == "system" and topbar_order[-2]["text"] == "", topbar_order
        assert topbar_order[-2]["w"] <= 34 and topbar_order[-2]["h"] <= 34, topbar_order[-2]
        assert topbar_order[-1]["text"] == "EN", topbar_order
        assert [b["x"] for b in topbar_order] == sorted(b["x"] for b in topbar_order), topbar_order

        # Font stack aligns with Ant Design default system font stack (no Inter override)
        fonts = page.evaluate(
            """() => ({
                body: getComputedStyle(document.body).fontFamily,
                h1: getComputedStyle(document.querySelector('h1')).fontFamily,
                antBtn: getComputedStyle(document.querySelector('.ant-btn')).fontFamily,
            })"""
        )
        for k, fam in fonts.items():
            assert "Inter" not in fam, (k, fam)
            assert "Segoe UI" in fam and "Noto Sans" in fam, (k, fam)
        assert fonts["body"] == fonts["h1"] == fonts["antBtn"], fonts

        # Consistent button naming across topbar, empty preview, and files tab
        assert page.locator(selector(".empty-view")).get_by_role("button", name="导入录像", exact=True).count() == 1
        assert page.locator(selector(".empty-view")).get_by_role("button", name="导入文件夹", exact=True).count() == 1
        assert page.locator(selector(".side-scroll")).get_by_role("button", name="导入文件夹", exact=True).count() == 1
        assert page.locator(selector(".drop-card b")).inner_text().strip() == "导入录像"

        theme_btn = page.locator("button[data-theme-mode]")
        icon_styles = {}
        def theme_visual():
            return theme_btn.evaluate(
                """el => {
                    const cs = getComputedStyle(el);
                    return {
                        path: el.querySelector('svg path')?.getAttribute('d') || '',
                        borderStyle: cs.borderTopStyle,
                        borderColor: cs.borderTopColor,
                        bg: cs.backgroundColor,
                        color: cs.color,
                    };
                }"""
            )
        assert theme_btn.get_attribute("data-theme-mode") == "system"
        icon_styles["system"] = theme_visual()
        assert icon_styles["system"]["borderStyle"] == "dashed", icon_styles["system"]
        theme_btn.click()
        assert theme_btn.get_attribute("data-theme-mode") == "day"
        assert page.locator("html").get_attribute("data-theme") == "day"
        page.wait_for_timeout(220)
        icon_styles["day"] = theme_visual()
        assert icon_styles["day"]["borderStyle"] == "solid", icon_styles["day"]
        page.mouse.move(10, 10)
        page.wait_for_timeout(320)
        assert_locked_aligned(frame_boxes(page), base_1440, "light-mode")
        page.screenshot(path=str(OUT / "ux-light-empty-1440.png"))

        page.get_by_role("button", name="高级配置").click()
        assert page.get_by_role("dialog").get_by_label("外观主题").count() == 0
        assert page.get_by_role("dialog").get_by_role("button", name="帮助", exact=True).count() == 1
        assert page.get_by_role("dialog").get_by_role("button", name="选择模型存放目录", exact=True).count() == 1
        page.get_by_role("dialog").locator(".ant-modal-close").click()

        theme_btn.click()
        assert theme_btn.get_attribute("data-theme-mode") == "night"
        assert page.locator("html").get_attribute("data-theme") == "night"
        page.wait_for_timeout(220)
        icon_styles["night"] = theme_visual()
        assert icon_styles["night"]["borderStyle"] == "solid", icon_styles["night"]
        assert len({v["path"] for v in icon_styles.values()}) == 3, icon_styles
        assert len({v["color"] for v in icon_styles.values()}) == 3, icon_styles
        page.mouse.move(10, 10)
        page.wait_for_timeout(200)
        page.screenshot(path=str(OUT / "ux-night-empty-1440.png"))

        theme_btn.click()
        assert theme_btn.get_attribute("data-theme-mode") == "system"
        page.emulate_media(color_scheme="light")
        page.wait_for_function("document.documentElement.dataset.theme==='day'")
        page.emulate_media(color_scheme="dark")
        page.wait_for_function("document.documentElement.dataset.theme==='night'")
        report["topbar_theme_icon_order_and_fonts"] = True

        # 2. Load recording -> verify frame geometry did NOT shift at all!
        page.get_by_label("选择本地录像").set_input_files(str(FIX))
        page.get_by_text("索引就绪", exact=False).first.wait_for()
        wait_pts(page, 0.0)
        assert_locked_aligned(frame_boxes(page), base_1440, "loaded-video")

        # Switch all 3 tabs and assert zero outer box shift
        for tab_name in ("区域与参数", "事件", "数据包"):
            page.get_by_role("tab", name=tab_name, exact=True).click()
            assert_locked_aligned(frame_boxes(page), base_1440, "tab-" + tab_name)

        # Trigger an alert banner (draw without selecting? use alert via ROI tab or just verify)
        report["layout_locked_and_aligned"] = True

        # 3. Default motion parameters verification (blank interval = every frame, min=0.5s, concurrency=max(cores-3,1))
        page.get_by_role("tab", name="区域与参数").click()
        interval_input = page.get_by_role("spinbutton", name="采样间隔（秒）")
        assert interval_input.input_value() == ""
        assert "0.100s" in (interval_input.get_attribute("placeholder") or "")
        assert "每帧" in (interval_input.get_attribute("placeholder") or "")
        min_input = page.get_by_role("spinbutton", name="最小确认时长（秒）", exact=True)
        assert min_input.input_value() == "0.5", min_input.input_value()
        host_cores = int(page.evaluate("navigator.hardwareConcurrency || 1"))
        assert page.get_by_role("spinbutton",name="并发分片数").count()==0
        page.get_by_role("button", name="居中添加").click()
        report["default_frame_interval_ui"] = True

        # 4. VLC keyboard shortcuts: unscaled frame, rate-scaled frame, fixed-duration jump
        # Focus body/canvas (outside inputs)
        page.locator(selector(".picture canvas")).click(force=True)
        # Set speed to 4x using VLC ']' key (1x -> 2x -> 3x -> 4x)
        for _ in range(3):
            page.keyboard.press("]")
        assert "4×" in page.get_by_label("播放倍速").locator("..").locator("..").inner_text()

        # In default Unscaled 1x Frame mode, pressing E 5 times rapidly advances exactly 5 frames (0.5s) even at 4x rate!
        for _ in range(5):
            page.keyboard.press("e")
        wait_pts(page, 0.5)
        page.keyboard.press("Shift+E")
        wait_pts(page, 0.4)

        # Switch to Rate-Scaled Frame mode: at 4x speed, E advances +4 frames (+0.4s -> 0.8s), Shift+E rewinds -4 frames (-> 0.4s)
        choose_option(page, page.get_by_label("键盘单帧步进模式"), "倍率单帧")
        page.locator(selector(".picture canvas")).click(force=True)
        page.keyboard.press("e")
        wait_pts(page, 0.8)
        page.keyboard.press("Shift+E")
        wait_pts(page, 0.4)

        # Direct VLC Shift+ArrowRight / Shift+ArrowLeft jumps by fixed duration (default 1.0s)
        page.keyboard.press("Shift+ArrowRight")
        wait_pts(page, 1.4)
        page.keyboard.press("Shift+ArrowLeft")
        wait_pts(page, 0.4)

        # Change fixed jump step to 2.5s and test Fixed Jump mode with ArrowRight/ArrowLeft
        step_input = page.get_by_role("spinbutton", name="固定时长跳转秒数")
        step_input.fill("2.5")
        step_input.press("Tab")
        choose_option(page, page.get_by_label("键盘单帧步进模式"), "固定时长")
        page.locator(selector(".picture canvas")).click(force=True)
        page.keyboard.press("ArrowRight")
        wait_pts(page, 2.9)
        page.keyboard.press("ArrowLeft")
        wait_pts(page, 0.4)

        # VLC '=' resets playback speed to 1x, '[' steps down to 0.5x
        page.keyboard.press("=")
        assert "1×" in page.get_by_label("播放倍速").locator("..").locator("..").inner_text()
        choose_option(page, page.get_by_label("键盘单帧步进模式"), "倍率单帧")
        page.locator(selector(".picture canvas")).click(force=True)
        page.keyboard.press("[")
        assert "0.5×" in page.get_by_label("播放倍速").locator("..").locator("..").inner_text()
        page.keyboard.press("e")
        wait_pts(page, 0.5)
        page.keyboard.press("=")
        assert "1×" in page.get_by_label("播放倍速").locator("..").locator("..").inner_text()
        report["vlc_shortcuts_and_modes"] = True

        # 5. Live CPU/RAM/GPU/VRAM telemetry during analysis + default interval=0 snapshot
        page.get_by_role("button", name="开始运动侦测").click()
        telemetry_box = page.locator(selector(".telemetry-grid"))
        telemetry_box.wait_for(timeout=15000)
        telemetry_text_running = telemetry_box.inner_text()
        assert all(k in telemetry_text_running for k in ("CPU", "RAM", "GPU", "VRAM")), telemetry_text_running
        page.screenshot(path=str(OUT / "ux-dark-analyzing-1440.png"))
        page.get_by_text("分析完成", exact=True).wait_for(timeout=60000)
        assert_locked_aligned(frame_boxes(page), base_1440, "after-analysis")
        telemetry_text_done = telemetry_box.inner_text()
        assert all(k in telemetry_text_done for k in ("CPU", "RAM", "GPU", "VRAM")), telemetry_text_done
        page.screenshot(path=str(OUT / "ux-dark-done-1440.png"))

        page.get_by_role("tab", name="事件", exact=True).click()
        doc = report_file(page)
        assert doc["snapshot"]["params"]["interval"] == 0, doc["snapshot"]["params"]
        assert doc["snapshot"]["params"]["minimum"] == 0.5, doc["snapshot"]["params"]
        assert doc["snapshot"]["params"]["maxCpuCores"] == 0 and doc["resources"]["cpuLimit"] == max(host_cores - 3, 1), doc["snapshot"]["params"]
        # A fresh hybrid profile starts this short fixture on the measured CPU
        # media path. Pin the actual intervals and event sources as well as the count.
        spans = [(round(e["start"], 3), round(e["end"], 3), e["inferenceSource"]) for e in doc["events"]]
        assert spans == [(0.1, 1.0, "pure-motion"), (1.9, 3.5, "pure-motion"), (4.3, 7.3, "detector")], spans
        assert doc["resources"]["telemetry"]["peakRamBytes"] > 0, doc["resources"]
        assert doc["resources"]["telemetry"]["vramBytes"] == 0, doc["resources"]
        report["live_telemetry_and_frame_interval_run"] = {
            "events": len(doc["events"]),
            "interval": doc["snapshot"]["params"]["interval"],
            "peak_ram_mib": round(doc["resources"]["telemetry"]["peakRamBytes"] / 1048576, 1),
            "peak_vram_mib": round(doc["resources"]["telemetry"]["peakVramBytes"] / 1048576, 1),
        }

        # 6. Model resource estimates (CPU, RAM, GPU, VRAM) + hover tooltip reusing hover delay
        page.get_by_role("button", name="模型", exact=True).click()
        page.locator(selector(".model-row")).first.wait_for()
        page.wait_for_timeout(320)
        rtdetr = page.locator(selector(".model-row") + '[data-group="rtdetr-v2-r50vd"]')
        nxt = page.get_by_role("button", name="下一页模型")
        for _ in range(20):
            if rtdetr.count():
                break
            if nxt.count() and nxt.is_enabled():
                nxt.click()
        rtdetr.wait_for()
        assert rtdetr.count() == 1
        page.clock.install(time=datetime(2026, 12, 9, tzinfo=timezone.utc))
        page.clock.pause_at(datetime(2026, 12, 9, 0, 0, 2, tzinfo=timezone.utc))
        rtdetr_meta = rtdetr.locator("strong")
        rtdetr_meta.dispatch_event("pointerover", {"pointerType": "mouse"})
        page.clock.run_for(999)
        assert page.locator(".ant-tooltip:not(.ant-tooltip-hidden) [role=tooltip]").count() == 0
        page.clock.run_for(30)
        tip_el = page.locator(".ant-tooltip:not(.ant-tooltip-hidden) [role=tooltip]")
        tip_text = tip_el.inner_text()
        assert all(tok in tip_text for tok in ("CPU", "内存", "GPU", "显存", "CPU/WASM")), tip_text
        page.clock.run_for(250)
        tip_box = page.locator(".ant-tooltip:not(.ant-tooltip-hidden)").bounding_box()
        assert tip_box and 0 <= tip_box["x"] < 1440 and 0 <= tip_box["y"] < 900, tip_box
        time.sleep(0.25)
        page.screenshot(path=str(OUT / "ux-models-tooltip-1440.png"))
        page.keyboard.press("Escape")
        page.clock.run_for(200)
        page.get_by_role("dialog").locator(".ant-modal-close").click()
        page.clock.run_for(200)
        report["model_estimates_hover"] = True

        # 7. Universal hover tooltips check (topbar theme icon button)
        theme_btn = page.locator("button[data-theme-mode]")
        # An exiting modal can retarget a stationary pointer and cancel the
        # tooltip timer. Move the real pointer after the close transition.
        page.clock.run_for(300)
        page.get_by_role("dialog").wait_for(state="hidden")
        theme_btn.hover()
        page.clock.run_for(1030)
        assert "外观主题" in page.get_by_role("tooltip").inner_text()
        page.keyboard.press("Escape")
        page.clock.run_for(200)
        report["universal_hover_tips"] = True

        # 8. Bilingual English switch -> verify UI, alignment, help, and persistence
        page.get_by_role("button", name="切换界面语言").click()
        page.clock.run_for(200)
        assert page.locator("html").get_attribute("lang") == "en-US"
        assert page.get_by_role("tab", name="ROI & Params").is_visible()
        assert page.get_by_role("banner").get_by_role("button", name="Import Videos", exact=True).count() == 1
        assert page.get_by_role("banner").get_by_role("button", name="Import Folder", exact=True).count() == 1
        assert_locked_aligned(frame_boxes(page), base_1440, "english-1440")
        page.screenshot(path=str(OUT / "ux-english-1440.png"))

        page.get_by_role("button", name="Open Offline Help").click()
        page.clock.run_for(300)
        assert "VLC" in page.get_by_role("dialog").inner_text() or "Import" in page.get_by_role("dialog").inner_text()
        page.keyboard.press("Escape")
        page.clock.run_for(200)

        # Switch back to light mode in English for visual check
        while theme_btn.get_attribute("data-theme-mode") != "day":
            theme_btn.click()
        page.clock.run_for(400)
        time.sleep(0.35)
        assert_locked_aligned(frame_boxes(page), base_1440, "english-light-1440")
        page.screenshot(path=str(OUT / "ux-english-light-1440.png"))
        report["bilingual_i18n"] = True

        assert not report["page_errors"] and not report["external_requests"], report
        (OUT / "ux-and-playback.json").write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)
        ctx.close()
        browser.close()


if __name__ == "__main__":
    main()
