"""Exercise camera groups, responsive models, and qualified motion from a released HTML."""

from pathlib import Path
import argparse
import csv
import io
import json
import math
import shutil
import subprocess
import tempfile
from playwright.sync_api import sync_playwright
from recording import ROOT, launch
from release_dom import selector, browser_js
from workflows import option, report_file


def stable_frame(p, name, pts):
    p.wait_for_function(
        browser_js(
            "([name,t])=>document.querySelector('.video-card h2')?.textContent===name&&Math.abs(Number(document.querySelector('.picture canvas')?.dataset.pts)-t)<.06"
        ),
        arg=[name, pts],
    )


def seek(p, t):
    field = p.get_by_label("精确跳转时刻")
    field.fill(str(t))
    field.press("Enter")


def joined(p, tmp):
    directory = tmp / "clips"
    sub = directory / "nested"
    sub.mkdir(parents=True)
    source = next((ROOT / "testing/fixtures").glob("*.mp4"))
    names = [
        "A_20010101235958.mp4",
        "A_20010102000002.mp4",
        "A_20010102000015.bin",
        "B_20010102000001.mp4",
    ]
    for i, name in enumerate(names):
        shutil.copyfile(source, (sub if i == 2 else directory) / name)
    short = directory / "A_20010102000000.mp4"
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-i",
            str(source),
            "-t",
            "2",
            "-an",
            "-c:v",
            "libx264",
            str(short),
        ],
        check=True,
    )
    (sub / "broken.mp4").write_bytes(b"bad video data")
    (sub / "notes.txt").write_text("folder enumeration")
    p.get_by_label("选择录像文件夹").set_input_files(str(directory))
    p.wait_for_function(
        browser_js(
            "()=>document.querySelectorAll('.file-row').length===6&&[...document.querySelectorAll('.file-row')].filter(e=>e.textContent.includes('索引就绪')).length===5"
        )
    )
    p.get_by_label("播放摄像头").select_option("A")
    p.wait_for_function(
        "document.querySelector('[aria-label=录像时间轴]').getAttribute('aria-valuemax')==='20'"
    )
    seek(p, 8)
    stable_frame(p, names[1], 4)
    seek(p, 12)
    stable_frame(p, names[2], 0)
    p.get_by_role("button", name="上一帧", exact=True).click()
    stable_frame(p, names[1], 7.9)
    p.get_by_role("button", name="下一关键帧").click()
    stable_frame(p, names[2], 0)
    seek(p, "2001-01-02 00:00:15.100")
    stable_frame(p, names[2], 0.1)
    seek(p, "2001-01-02 00:00:13")
    p.get_by_text("请输入录像范围内的时刻").wait_for()
    seek(p, 7.8)
    stable_frame(p, names[0], 7.8)
    p.get_by_role("button", name="播放", exact=True).click()
    p.wait_for_function(
        browser_js(
            "name=>document.querySelector('.video-card h2').textContent===name&&Number(document.querySelector('.picture canvas').dataset.pts)>=4"
        ),
        arg=names[1],
    )
    p.get_by_role("button", name="暂停", exact=True).click()
    p.get_by_role("tab", name="区域与参数").click()
    p.get_by_role("button", name="居中添加").click()
    p.get_by_role("spinbutton", name="最小确认时长（秒）").fill("0")
    p.get_by_role("button", name="开始运动侦测").click()
    p.get_by_role("heading", name="分析结束，部分文件未完成").wait_for(timeout=60000)
    p.get_by_role("tab", name="事件", exact=True).click()
    doc = report_file(p)
    covered = next(e for e in doc["events"] if e["fileName"] == short.name)
    option(p, p.get_by_label("按文件筛选"), short.name)
    p.locator(selector(".event-row")).first.click()
    stable_frame(p, short.name, covered["start"])
    assert (
        not p.get_by_label("按摄像头拼接播放").count()
        or not p.get_by_label("按摄像头拼接播放").is_checked()
    )
    p.get_by_role("tab", name="数据包").click()
    p.get_by_role("button", name="清空录像").click()
    assert p.locator(selector(".file-row")).count() == 0
    # Exercise asynchronous directory traversal and multiple readEntries batches on the normal drop listener.
    p.evaluate(
        """async data=>{const file=new File([Uint8Array.from(atob(data),c=>c.charCodeAt(0))],'Drop_20010101235959.mp4');const leaf={name:file.name,isFile:true,file:cb=>cb(file)};
        const dir={name:'Dropped',isDirectory:true,createReader:()=>{let sent=false;return {readEntries:cb=>{cb(sent?[]:[leaf]);sent=true}}}};
        const e=new Event('drop',{bubbles:true,cancelable:true});Object.defineProperty(e,'dataTransfer',{value:{files:[],items:[{kind:'file',webkitGetAsEntry:()=>dir,getAsFile:()=>null}]}});document.querySelector('main').dispatchEvent(e)}""",
        __import__("base64").b64encode(source.read_bytes()).decode(),
    )
    p.get_by_text("Dropped/Drop_20010101235959.mp4", exact=True).wait_for()
    p.get_by_text("索引就绪", exact=False).first.wait_for()
    p.get_by_role("button", name="清空录像").click()


def responsive(p):
    p.get_by_role("button", name="模型", exact=True).click()
    result = {}
    for w, h in [(1440, 1080), (390, 660), (950, 770)]:
        p.set_viewport_size({"width": w, "height": h})
        p.wait_for_timeout(220)
        first = p.get_by_role("button", name="上一页模型")
        while first.count() and first.is_enabled():
            first.click()
        pages = []
        seen = set()
        while True:
            labels = p.locator(selector(".model-row strong")).all_text_contents()
            assert 2 <= len(labels) <= 10
            assert not seen.intersection(labels)
            seen.update(labels)
            pages.append(len(labels))
            nxt = p.get_by_role("button", name="下一页模型")
            if not nxt.count() or not nxt.is_enabled():
                break
            nxt.click()
        assert len(seen) == 30, len(seen)
        if w == 390:
            assert pages == [2] * 15, pages
        result[str(w)] = pages
    p.get_by_role("dialog").locator(".ant-modal-close").click()
    p.set_viewport_size({"width": 1400, "height": 900})
    return result


def region_filters(p):
    tab = p.get_by_role("tab", name="区域与参数")
    tab.click()
    types = p.get_by_role("group", name="运动目标类型", exact=True)
    colors = p.get_by_role("group", name="目标颜色", exact=True)
    add = p.get_by_role("button", name="居中添加")
    clear = p.get_by_role("button", name="清除当前区域条件")
    red = colors.get_by_role("checkbox", name="红", exact=True)
    green = colors.get_by_role("checkbox", name="绿", exact=True)
    person = types.get_by_role("checkbox", name="行人", exact=True)
    expand = types.get_by_role("button", name="展开具体模型类别")
    search = types.get_by_role("textbox", name="搜索具体模型类别")

    def assert_readonly():
        assert p.get_by_text("请先添加或选择检测区域", exact=True).is_visible()
        for group, count in [(types, 4), (colors, 12)]:
            boxes = group.get_by_role("checkbox").all()
            assert len(boxes) == count
            assert all(
                b.is_visible() and b.is_disabled() and not b.is_checked() for b in boxes
            )
        assert expand.is_disabled() and clear.is_disabled()

    for width, theme in [(390, "dark"), (1280, "light")]:
        p.set_viewport_size({"width": width, "height": 800})
        p.emulate_media(color_scheme=theme)
        assert_readonly()
        assert all(
            g.evaluate("el => el.scrollWidth <= el.clientWidth + 1")
            for g in [types, colors]
        )

    # The label and the native input both reject activation before a region exists.
    red.evaluate("el => {el.labels[0].click(); el.focus()}")
    assert not red.is_checked() and not red.evaluate(
        "el => el === document.activeElement"
    )
    add.click()
    person.press("Space")
    red.check()
    expand.click()
    assert types.get_by_role("checkbox").count() == 84
    search.fill("BICY")
    types.get_by_role("checkbox", name="bicycle", exact=True).check()
    search.fill("dog")
    types.get_by_role("checkbox", name="dog", exact=True).check()
    search.fill("no such class")
    assert p.get_by_text("没有匹配的模型类别").is_visible()
    types.get_by_role("button", name="收起具体模型类别").click()
    assert expand.inner_text().endswith("（已选 2）") and person.is_checked()

    add.click()
    assert clear.is_disabled() and not red.is_checked() and not person.is_checked()
    green.check()
    first = p.get_by_role("button", name="R1 区域 1", exact=True)
    second = p.get_by_role("button", name="R2 区域 2", exact=True)
    blue = colors.get_by_role("checkbox", name="蓝", exact=True)
    first.click()
    assert red.is_checked() and person.is_checked() and not green.is_checked()
    p.reload()
    tab.click()
    assert first.get_attribute("aria-pressed") == "true"
    assert p.get_by_text("请先添加或选择检测区域", exact=True).count() == 0
    assert (
        red.is_enabled()
        and red.is_checked()
        and person.is_enabled()
        and person.is_checked()
        and expand.inner_text().endswith("（已选 2）")
    )
    blue.check()
    assert blue.is_checked()
    expand.click()
    assert all(
        types.get_by_role("checkbox", name=n, exact=True).is_checked()
        for n in ["dog", "bicycle"]
    )
    clear.click()
    assert not any(
        b.is_checked() for g in (types, colors) for b in g.get_by_role("checkbox").all()
    )
    second.click()
    assert green.is_checked()
    p.reload()
    tab.click()
    assert second.get_attribute("aria-pressed") == "true"
    assert green.is_enabled() and green.is_checked()
    p.get_by_role("button", name="删除 区域 2").click()
    assert first.get_attribute("aria-pressed") == "true"
    assert red.is_enabled() and person.is_enabled() and not red.is_checked()
    red.check()
    assert red.is_checked()
    p.get_by_role("button", name="删除 区域 1").click()
    assert_readonly()
    add.click()
    red.check()
    p.get_by_role("button", name="清空区域").click()
    assert_readonly()


def legacy_region_restore(browser):
    ctx = browser.new_context(offline=True, viewport={"width": 1280, "height": 800})
    p = ctx.new_page()
    errors = []
    p.on("pageerror", lambda e: errors.append(str(e)))
    p.goto((ROOT / "dist/index.html").resolve().as_uri())
    p.get_by_role("tab", name="数据包").wait_for()
    p.evaluate(
        """() => {
            localStorage.setItem('surv:v1:regions', JSON.stringify([
                {id: 'legacy-1', number: 1, name: '历史区域', enabled: true, x: 0.2, y: 0.2, w: 0.3, h: 0.3}
            ]));
        }"""
    )
    p.reload()
    p.get_by_role("tab", name="区域与参数").click()
    row = p.get_by_role("button", name="R1 历史区域", exact=True)
    types = p.get_by_role("group", name="运动目标类型", exact=True)
    colors = p.get_by_role("group", name="目标颜色", exact=True)
    person = types.get_by_role("checkbox", name="行人", exact=True)
    red = colors.get_by_role("checkbox", name="红", exact=True)
    assert row.get_attribute("aria-pressed") == "true"
    assert p.get_by_text("请先添加或选择检测区域", exact=True).count() == 0
    assert person.is_enabled() and red.is_enabled()
    person.check()
    red.check()
    assert person.is_checked() and red.is_checked()
    assert not errors, errors
    ctx.close()


def color_movie(tmp):
    w = 128
    file = tmp / "Palette_20010101235958.mp4"
    with subprocess.Popen(
        [
            "ffmpeg",
            "-y",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pixel_format",
            "rgb24",
            "-video_size",
            "128x128",
            "-framerate",
            "4",
            "-i",
            "-",
            "-c:v",
            "libx264",
            "-pix_fmt",
            "yuv420p",
            str(file),
        ],
        stdin=subprocess.PIPE,
    ) as proc:
        for i in range(32):
            split = 48 + (i * 13) % 32
            v = 240 if (i // 2) % 2 else 110
            proc.stdin.write(
                (bytes([v, 3, 3]) * split + bytes([3, 3, v]) * (w - split)) * w
            )
        proc.stdin.close()
        assert proc.wait() == 0
    return file


def load_box_model(p, labels):
    p.get_by_role("button", name="模型", exact=True).click()
    open_form = p.get_by_role("button", name="导入本地模型或指定下载地址")
    if open_form.count():
        open_form.click()
    form = p.locator(selector(".model-form"))
    option(
        p,
        form.locator("label").filter(has_text="输出适配").get_by_role("combobox"),
        "已完成 NMS 的检测框",
    )
    form.get_by_role("spinbutton").fill("32")
    form.get_by_role("spinbutton").press("Tab")
    form.locator("textarea").fill(labels)
    form.locator("input[type=file]").set_input_files(
        str(ROOT / "testing/fixtures/box.onnx")
    )
    form.get_by_role("button", name="校验并导入本地模型").click()
    p.get_by_text("模型已启用", exact=False).wait_for()
    p.get_by_role("dialog").locator(".ant-modal-close").click()


def filter_events(p, tmp):
    movie = color_movie(tmp)
    p.get_by_label("选择本地录像").set_input_files(str(movie))
    p.get_by_text("索引就绪", exact=False).first.wait_for()
    p.get_by_role("tab", name="区域与参数").click()
    clear = p.get_by_role("button", name="清空区域")
    if clear.count():
        clear.click()
    p.get_by_role("button", name="居中添加").click()
    types = p.get_by_role("group", name="运动目标类型", exact=True)
    colors = p.get_by_role("group", name="目标颜色", exact=True)
    types.get_by_role("checkbox", name="动物", exact=True).check()
    types.get_by_role("button", name="展开具体模型类别").click()
    types.get_by_role("checkbox", name="dog", exact=True).check()
    load_box_model(p, "parcel,crate")
    assert types.get_by_text("当前模型不支持的已选项，可取消勾选").is_visible()
    types.get_by_role("checkbox", name="parcel", exact=True).check()
    for name in ["动物", "dog"]:
        missing = types.get_by_role("checkbox", name=name, exact=True)
        assert missing.is_checked()
        missing.click()
        assert missing.count() == 0
    clear.click()
    parcel = types.get_by_role("checkbox", name="parcel", exact=True)
    assert parcel.is_visible() and parcel.is_disabled() and not parcel.is_checked()
    load_box_model(p, "person,car")

    def append(name, kinds=(), swatches=()):
        p.get_by_role("button", name="居中添加").click()
        p.get_by_label("区域名称").fill(name)
        for kind in kinds:
            types.get_by_role("checkbox", name=kind, exact=True).check()
        for color in swatches:
            colors.get_by_role("checkbox", name=color, exact=True).check()

    append("matching", ["机动车", "行人"], ["绿", "红"])
    append("wrong class", ["机动车"], ["红"])
    append("wrong color", ["行人"], ["绿"])
    append("color only", swatches=["蓝"])
    append("motion only")
    p.get_by_role("spinbutton", name="灵敏度（0–100）").fill("100")
    p.get_by_role("spinbutton", name="最小确认时长（秒）").fill("1")
    p.get_by_role("button", name="开始运动侦测").click()
    colors.get_by_role("checkbox", name="绿", exact=True).check()
    p.get_by_text("草稿已修改，下次分析生效", exact=True).wait_for()
    p.get_by_role("heading", name="分析完成", exact=True).wait_for(timeout=60000)
    p.get_by_role("tab", name="事件", exact=True).click()
    p.get_by_role("button", name="清除筛选").click()
    doc = report_file(p)
    assert doc["schema"] == 3
    assert {e["roiName"] for e in doc["events"]} == {
        "matching",
        "color only",
        "motion only",
    }, [e["roiName"] for e in doc["events"]]
    targets = [
        t for e in doc["events"] if e["roiName"] == "matching" for t in e["targets"]
    ]
    assert targets and any(
        {"红", "蓝"} <= {c["name"] for c in t["colors"]} for t in targets
    )
    snapshot = {r["name"]: r for r in doc["snapshot"]["regions"]}
    assert set(snapshot["matching"]["targetTypes"]) == {"group:行人", "group:机动车"}
    assert set(snapshot["matching"]["targetColors"]) == {"红", "绿"}
    assert not snapshot["motion only"].get("targetColors")
    assert p.get_by_role("button", name="matching ·").count() > 0
    filtered = report_file(p, filtered=True)
    assert {r["id"] for r in filtered["events"]} == {e["id"] for e in doc["events"]}
    assert filtered["snapshot"]["regions"] == doc["snapshot"]["regions"]
    p.get_by_role("tab", name="区域与参数").click()
    p.get_by_role("button", name="开始运动侦测").click()
    p.get_by_role("heading", name="分析完成", exact=True).wait_for(timeout=60000)
    p.get_by_role("tab", name="事件", exact=True).click()
    rerun = report_file(p)
    updated = next(
        r for r in rerun["snapshot"]["regions"] if r["name"] == "motion only"
    )
    assert updated["targetColors"] == ["绿"]
    assert {e["roiName"] for e in rerun["events"]} == {"matching", "color only"}
    return len(doc["events"])


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--browser", choices=["chromium", "firefox"], default="chromium"
    )
    family = parser.parse_args().browser
    report = {"browser": family}
    with tempfile.TemporaryDirectory() as d, sync_playwright() as pw:
        b = launch(pw) if family == "chromium" else pw.firefox.launch()
        ctx = b.new_context(
            offline=True, accept_downloads=True, viewport={"width": 1400, "height": 900}
        )
        p = ctx.new_page()
        externals = []
        ctx.on(
            "request",
            lambda r: (
                externals.append(r.url)
                if r.url.startswith(("http:", "https:"))
                else None
            ),
        )
        errors = []
        p.on("pageerror", lambda e: errors.append(str(e)))
        p.goto((ROOT / "dist/index.html").resolve().as_uri())
        p.get_by_role("tab", name="数据包").wait_for()
        report["pages"] = responsive(p)
        print("responsive", report["pages"], flush=True)
        region_filters(p)
        legacy_region_restore(b)
        report["region_checkboxes"] = True
        joined(p, Path(d))
        report["joined_and_evidence"] = True
        print("groups passed", flush=True)
        report["qualified_events"] = filter_events(p, Path(d))
        assert not externals and not errors, (externals, errors)
        report["external_requests"] = len(externals)
        report["page_errors"] = errors
        ctx.close()
        b.close()
    filename = (
        "workbench-features.json"
        if family == "chromium"
        else "workbench-features-firefox.json"
    )
    (ROOT / "out/verification" / filename).write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    )
    print(report)


if __name__ == "__main__":
    main()
