"""Exercise the finished task panel from the offline release with mouse, keyboard and touch."""

import argparse
import json
from pathlib import Path

from playwright.sync_api import expect, sync_playwright
from recording import ROOT, launch, standalone_url
from release_dom import selector


def center(target):
    # Let the scroll event settle before pressing. Scrolling during a press dismisses hints.
    return target.evaluate("""async el => {
        el.scrollIntoView({block: 'center', behavior: 'instant'});
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const box = el.getBoundingClientRect();
        return [box.x + box.width / 2, box.y + box.height / 2];
    }""")


def drag(page, target, dx, dy, touch=None, cancel=False):
    x, y = center(target)
    if touch:
        for event, points in (
            ("touchStart", [{"x": x, "y": y}]),
            ("touchMove", [{"x": x + dx, "y": y + dy}]),
            ("touchCancel" if cancel else "touchEnd", []),
        ):
            touch.send("Input.dispatchTouchEvent", {"type": event, "touchPoints": points})
    else:
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + dx, y + dy, steps=6)
        page.mouse.up()


def exercise(page, touch, recording):
    start = page.get_by_role("button", name="开始运动侦测")
    collapse = page.get_by_role("button", name="收起任务详情")
    expand = page.get_by_role("button", name="展开任务详情")
    task_box = page.locator(selector(".task-box"))
    stats = task_box.get_by_label("本轮实测峰值")
    page.get_by_label("选择本地录像").set_input_files(str(recording))
    page.get_by_text("索引就绪", exact=False).first.wait_for()
    page.get_by_role("tab", name="区域与参数").click()
    page.get_by_role("button", name="居中添加").click()
    start.click()
    page.get_by_role("heading", name="分析完成").wait_for(timeout=90000)
    page.get_by_role("tab", name="事件", exact=True).click()
    expect(collapse).to_have_attribute("aria-expanded", "true")
    expect(stats).to_be_visible()
    summary = task_box.locator(selector(".progress-text")).inner_text()
    task_id = task_box.get_attribute("data-task-id")
    results = page.get_by_role("tabpanel")
    expanded_height = task_box.bounding_box()["height"]
    list_height = results.bounding_box()["height"]
    drag(page, collapse, 60, 2)
    expect(collapse).to_be_visible()
    drag(page, collapse, 0, 50)
    expect(expand).to_have_attribute("aria-expanded", "false")
    expect(stats).to_be_hidden()
    expect(task_box.get_by_text(summary, exact=True)).to_be_visible()
    expect(start).to_be_enabled()
    compact_height = task_box.bounding_box()["height"]
    gain = results.bounding_box()["height"] - list_height
    assert gain > 0 and abs(expanded_height - compact_height - gain) <= 1
    page.get_by_role("tab", name="区域与参数").click()
    page.get_by_role("button", name="折叠侧栏").click()
    page.get_by_role("button", name="展开侧栏").click()
    expect(expand).to_be_visible()
    drag(page, expand, 0, -50)
    expect(stats).to_be_visible()
    assert task_box.get_attribute("data-task-id") == task_id
    collapse.press("Enter")
    expect(expand).to_be_focused()
    expand.press("Space")
    expect(collapse).to_be_focused()
    expect(stats).to_be_visible()

    page.set_viewport_size({"width": 390, "height": 844})
    if touch:
        x, y = center(collapse)
        touch.send(
            "Input.dispatchTouchEvent", {"type": "touchStart", "touchPoints": [{"x": x, "y": y}]}
        )
        hint = page.get_by_role("tooltip").filter(has_text="向下拖动任务面板顶边")
        hint.wait_for()
        touch.send("Input.dispatchTouchEvent", {"type": "touchEnd", "touchPoints": []})
        expect(collapse).to_be_visible()
        expect(hint).to_be_visible()
        drag(page, collapse, 0, 50, touch, cancel=True)
        expect(collapse).to_be_visible()
        drag(page, collapse, 0, 50, touch)
        expect(expand).to_be_visible()
        drag(page, expand, 0, -50, touch)
        expect(collapse).to_be_visible()
        collapse.tap()
    else:
        collapse.click()
    expect(expand).to_be_visible()
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")

    start.click()
    expect(task_box.get_by_label("实时资源消耗")).to_be_visible()
    page.wait_for_function("""s=>parseFloat(document.querySelector(s)?.getAttribute('aria-valuenow'))>0""",
                           arg=selector('.task-box [role=progressbar]'))
    expect(expand).to_have_count(0)
    page.get_by_role("button", name="取消检测").click()
    page.get_by_role("heading", name="任务已取消，已保留确认事件").wait_for()
    expect(collapse).to_have_attribute("aria-expanded", "true")
    collapse.click()
    expect(stats).to_be_hidden()

    page.get_by_role("tab", name="数据包").click()
    page.get_by_label("选择本地录像").set_input_files(
        {"name": "broken.mp4", "mimeType": "video/mp4", "buffer": b"bad video data"}
    )
    page.locator(selector(".file-row")).filter(has_text="broken.mp4").wait_for()
    start.click()
    page.get_by_role("heading", name="分析结束，部分文件未完成").wait_for(timeout=90000)
    expect(task_box.get_by_role("progressbar")).to_have_attribute("aria-valuenow", "100")
    expect(task_box.locator("[data-faults]")).to_contain_text("broken.mp4")
    collapse.click()
    expect(stats).to_be_hidden()
    expect(task_box.locator("[data-faults]")).to_contain_text("1 条故障")

    # A failure at the analysis Worker loader exercises a failed task after submission.
    page.evaluate("""() => {
        const load = window.__deskWorkerBlob;
        window.__deskWorkerBlob = async kind => {
            if (kind !== 'analysis') return load(kind);
            window.__deskWorkerBlob = load;
            throw Error('Test analysis worker unavailable');
        };
    }""")
    start.click()
    failure = page.get_by_role("heading", name="分析失败")
    failure.wait_for(timeout=90000)
    expect(task_box.get_by_role("progressbar")).to_have_attribute("aria-valuenow", "100")
    expect(task_box.locator("[data-faults]")).to_contain_text("Test analysis worker unavailable")
    collapse.click()
    expect(failure).to_be_visible()
    expect(stats).to_be_hidden()
    page.get_by_role("button", name="切换界面语言").click()
    page.get_by_role("button", name="Expand task details").click()
    expect(page.get_by_role("button", name="Collapse task details")).to_be_visible()
    page.get_by_role("button", name="Open Offline Help").click()
    page.get_by_label("Search offline help").fill("top edge")
    expect(
        page.get_by_role("dialog").get_by_role("heading", name="Collapse or expand the task panel")
    ).to_be_visible()
    return {"expanded_px": expanded_height, "compact_px": compact_height, "list_gain_px": gain}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--browser", choices=("chromium", "firefox"), default="chromium")
    parser.add_argument(
        "--recording",
        type=Path,
        default=ROOT / "testing/fixtures/motion_20010203175531.mp4",
        help="Short local recording to analyze",
    )
    args = parser.parse_args()
    family = args.browser
    with sync_playwright() as pw:
        browser = launch(pw) if family == "chromium" else pw.firefox.launch()
        with browser, browser.new_context(
            offline=True, viewport={"width": 1440, "height": 900}, has_touch=family == "chromium"
        ) as ctx:
            page = ctx.new_page()
            errors, external = [], []
            page.on("pageerror", lambda e: errors.append(str(e)))
            ctx.on(
                "request",
                lambda r: external.append(r.url) if r.url.startswith(("http:", "https:")) else None,
            )
            page.goto(standalone_url(), wait_until="networkidle")
            touch = ctx.new_cdp_session(page) if family == "chromium" else None
            sizes = exercise(page, touch, args.recording)
            assert not errors and not external, (errors, external)
            print(json.dumps({"browser": family, **sizes, "external_requests": len(external)}))


if __name__ == "__main__":
    main()
