"""Offline event report downloads, native preview, exact re-import and ROI gating."""

import json
from pathlib import Path
from tempfile import TemporaryDirectory

from event_files import report_file
from playwright.sync_api import expect, sync_playwright
from recording import ROOT, standalone_url
from release_dom import browser_js, selector
from workflows import option

FIX = ROOT / "testing/fixtures/motion_20010203175531.mp4"
FILE_INPUT = "导入事件 HTML、JSON 或 CSV"


def button(page, text):
    return page.get_by_role("button", name=text, exact=True)


def tab(page, text):
    page.get_by_role("tab", name=text, exact=True).click()


def clear(page):
    button(page, "清空事件").click()
    expect(button(page, "导出事件")).to_be_disabled()
    expect(button(page, "导出当前筛选")).to_be_disabled()


def import_file(page, path):
    page.get_by_label(FILE_INPUT).set_input_files(str(path))
    expect(page.locator(selector(".import-status-banner"))).to_contain_text(path.name)


def preview(ctx, path, count, thumbnail):
    report = ctx.new_page()
    report.goto(path.as_uri(), wait_until="networkidle")
    expect(report.locator("tbody tr")).to_have_count(count)
    if thumbnail:
        img = report.locator("tbody img").first
        img.click()
        large = report.get_by_role("dialog").locator("img")
        expect(large).to_be_visible()
        report.wait_for_function(
            "document.querySelector('dialog img').naturalWidth > 0"
        )
        report.keyboard.press("Escape")
        expect(large).to_be_hidden()
    report.locator("main > details summary").click()
    expect(report.locator("main > details pre")).to_contain_text('"snapshot"')
    report.locator("tbody summary").first.click()
    expect(report.locator("tbody pre").first).to_contain_text('"targets"')
    report.set_viewport_size({"width": 390, "height": 844})
    assert report.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    assert not report.locator("script[src], iframe, link[rel=stylesheet]").count()
    report.close()


def overlapping(path):
    regions = []
    events = []
    for n in range(1, 4):
        name = "test-" + str(n)
        regions.append(
            {
                "id": name,
                "number": n,
                "name": name,
                "enabled": n != 3,
                "x": n * 0.3 - 0.23,
                "y": 0.2,
                "w": 0.18,
                "h": 0.4,
            }
        )
        for k in range(18 if n == 1 else 1):
            events.append(
                {
                    "id": f"{n}-{k}",
                    "roiId": name,
                    "number": n,
                    "roiName": name,
                    "fileName": FIX.name,
                    "fileId": "test",
                    "start": 1 + k / 10,
                    "end": 5,
                    "targets": [
                        {
                            "time": i / 10,
                            "label": f"hit{n}",
                            "confidence": 0.98,
                            "x": n * 0.3 - 0.2,
                            "y": 0.25,
                            "w": 0.1,
                            "h": 0.25,
                        }
                        for i in range(10 + k, 51)
                    ]
                    if k == 0
                    else [],
                }
            )
    snapshot = {
        "id": "mixed",
        "inputs": [{"id": "test", "name": FIX.name, "bytes": FIX.stat().st_size}],
        "files": ["test"],
        "regions": regions,
    }
    path.write_text(
        json.dumps({"schema": 3, "snapshot": snapshot, "events": events}),
        encoding="utf8",
    )


def test_review(page, folder):
    tab(page, "事件")
    for label in ("导出事件", "导出当前筛选"):
        expect(button(page, label)).to_be_disabled()
    for width in [1440, 1024, 390, 320]:
        page.set_viewport_size({"width": width, "height": 844})
        a = button(page, "清空事件").bounding_box()
        b = button(page, "导出事件").bounding_box()
        assert a["x"] + a["width"] < b["x"] and abs(a["y"] - b["y"]) <= 1
    page.set_viewport_size({"width": 1440, "height": 900})
    old = folder / "legacy.json"
    overlapping(old)
    import_file(page, old)
    expect(page.locator(selector(".event-row.missing-video"))).to_have_count(16)
    option(page, page.get_by_label("按区域筛选"), "test-1")
    button(page, "下一页").click()
    expect(page.locator(selector(".event-row"))).to_have_count(2)
    filtered = report_file(page, filtered=True)
    assert [e["id"] for e in filtered["events"]] == [f"1-{i}" for i in range(18)]
    full = report_file(page)
    assert len(full["events"]) == 20
    option(page, page.get_by_label("按类别筛选"), "识别未完成")
    expect(button(page, "导出当前筛选")).to_be_disabled()
    assert len(report_file(page)["events"]) == 20
    button(page, "清除筛选").click()
    tab(page, "数据包")
    page.get_by_label("选择本地录像").set_input_files(str(FIX))
    page.get_by_text("索引就绪", exact=False).first.wait_for()
    tab(page, "事件")
    row = page.locator(selector(".event-row")).filter(has_text="test-2").first
    row.click()
    page.wait_for_function(
        browser_js("document.querySelector('.picture canvas').dataset.pts==='1'")
    )
    boxes = page.locator(selector(".roi-box"))
    hits = page.locator(selector(".target-box"))
    expect(boxes).to_have_count(0)
    expect(hits).to_have_count(0)
    button(page, "恢复快照 ROI").click()
    expect(boxes).to_have_count(1)
    expect(hits).to_have_count(1)
    expect(hits.first).to_contain_text("hit1")
    button(page, "播放").click()
    page.wait_for_function(
        browser_js("Number(document.querySelector('.picture canvas').dataset.pts)>1.3")
    )
    expect(boxes).to_have_count(1)
    expect(hits.first).to_contain_text("hit1")
    button(page, "暂停").click()
    tab(page, "区域与参数")
    expect(boxes).to_have_count(3)
    button(page, "R3 test-3").click()
    tab(page, "事件")
    row.click()
    expect(boxes).to_have_count(0)
    expect(hits).to_have_count(0)
    tab(page, "区域与参数")
    button(page, "R2 test-2").click()
    tab(page, "事件")
    expect(hits.first).to_contain_text("hit2")
    button(page, "识别框 开").click()
    row.click()
    expect(hits).to_have_count(0)
    expect(boxes).to_have_count(1)
    bad = folder / "corrupt.html"
    bad.write_bytes(b"<!doctype html><script>document.title='injected'</script>")
    page.get_by_label(FILE_INPUT).set_input_files(str(bad))
    expect(page.locator(selector(".event-file-status"))).to_contain_text("导入失败")
    assert page.title() != "injected"
    assert len(report_file(page)["events"]) == 20
    clear(page)


def check_cross_browser(writer, reader, clip, folder, minimum, name):
    errors, requests = [], []
    with (
        writer.new_context(offline=True, accept_downloads=True) as source,
        reader.new_context(
            offline=True, accept_downloads=True, color_scheme="dark"
        ) as destination,
    ):
        for ctx in (source, destination):
            ctx.on(
                "request",
                lambda r: (
                    requests.append(r.url)
                    if r.url.startswith(("https:", "http:"))
                    else None
                ),
            )
            ctx.on(
                "page", lambda p: p.on("pageerror", lambda err: errors.append(str(err)))
            )
        p = source.new_page()
        p.goto(standalone_url(), wait_until="networkidle")
        if clip == FIX:
            test_review(p, folder)
            tab(p, "区域与参数")
            button(p, "清空区域").click()
        else:
            p.get_by_label("选择本地录像").set_input_files(str(clip))
            p.get_by_text("索引就绪", exact=False).first.wait_for()
            tab(p, "区域与参数")
        button(p, "居中添加").click()
        p.get_by_role("spinbutton", name="最小确认时长（秒）", exact=True).fill(
            str(minimum)
        )
        button(p, "开始运动侦测").click()
        tab(p, "事件")
        expect(button(p, "导出事件")).to_be_disabled()
        p.get_by_text("分析完成", exact=True).wait_for(timeout=120000)
        file = folder / "report.html"
        result = report_file(p, save_as=file)
        count = len(result["events"])
        assert count and any(e["thumbnail"] for e in result["events"])
        print(name, "events", count, "file bytes", file.stat().st_size, flush=True)
        preview(destination, file, count, True)
        q = destination.new_page()
        q.goto(standalone_url(), wait_until="networkidle")
        tab(q, "事件")
        import_file(q, file)
        expect(q.locator(selector(".event-row.missing-video"))).to_have_count(
            min(count, 16)
        )
        second = report_file(q)
        for key in result:
            if key != "exportedAt":
                assert result[key] == second[key], key
        button(q, "恢复快照 ROI").click()
        clear(q)
        assert not errors and not requests, (errors, requests)
        print(
            name,
            "offline preview and full byte-preserving round trip passed",
            flush=True,
        )


if __name__ == "__main__":
    import argparse

    parser = argparse.ArgumentParser()
    parser.add_argument("--recording", type=Path)
    parser.add_argument("--minimum", type=float, default=0.5)
    args = parser.parse_args()
    with TemporaryDirectory() as temp, sync_playwright() as pw:
        chrome = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
        firefox = next((ROOT / "out/browsers").glob("firefox-*/firefox/firefox"))
        with (
            pw.chromium.launch(executable_path=str(chrome)) as c,
            pw.firefox.launch(executable_path=str(firefox)) as f,
        ):
            if args.recording:
                check_cross_browser(
                    c,
                    f,
                    args.recording.resolve(),
                    Path(temp),
                    args.minimum,
                    "recording",
                )
            else:
                check_cross_browser(c, f, FIX, Path(temp), 0, "Chromium to Firefox")
                check_cross_browser(f, c, FIX, Path(temp), 0, "Firefox to Chromium")
