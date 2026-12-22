"""Exercise native file-manager drops and verified local model cards on the offline release."""

import hashlib
import json
import os
from pathlib import Path
import shutil
import tempfile

from playwright.sync_api import sync_playwright

from recording import ROOT, launch, real_recording, standalone_url
from release_dom import browser_js, selector
from workbench_storage import model_row, models, ready


def pick(page, button, paths, key=None):
    with page.expect_file_chooser() as dialog:
        if key:
            button.focus()
            button.press(key)
        else:
            button.click()
    dialog.value.set_files(paths)


def native_drop(page, paths):
    # CDP dispatches OS-backed files and directories, including their real Entries API behavior.
    session = page.context.new_cdp_session(page)
    box = page.get_by_role("heading", name="分析工作台").bounding_box()
    data = {
        "items": [],
        "files": [str(path.resolve()) for path in paths],
        "dragOperationsMask": 1,
    }
    try:
        for event in ("dragEnter", "dragOver", "drop"):
            session.send(
                "Input.dispatchDragEvent",
                {"type": event, "x": box["x"] + 2, "y": box["y"] + 2, "data": data},
            )
    finally:
        session.detach()


def indexed(page, count, failed=0):
    page.wait_for_function(
        browser_js("""([count,failed])=>{
      const rows=[...document.querySelectorAll('.file-row')];
      return rows.length===count+failed && rows.filter(r=>r.textContent.includes('索引就绪')).length===count &&
        rows.filter(r=>r.textContent.includes('读取失败')).length===failed;
    }"""),
        arg=[count, failed],
        timeout=120000,
    )


def recordings(page, tmp):
    fixture = next((ROOT / "testing/fixtures").glob("*.mp4"))
    left, right = tmp / "入口 % #", tmp / "走廊"
    left.mkdir()
    (right / "二层").mkdir(parents=True)
    filename = "同名 # 50%.mp4"
    for path in (left / filename, right / "二层" / filename, right / "改名.bin"):
        shutil.copyfile(fixture, path)
    (right / "坏片.mp4").write_bytes(b"bad")
    (left / "note.txt").write_text("ignore me")
    loose = tmp / "散片 #.mp4"
    shutil.copyfile(fixture, loose)
    native_drop(page, [loose, left, right])
    indexed(page, 4, 1)
    expected = {
        loose.name,
        left.name + "/" + filename,
        right.name + "/二层/" + filename,
        right.name + "/改名.bin",
        right.name + "/坏片.mp4",
    }
    assert set(page.locator(selector(".file-row b")).all_text_contents()) == expected
    page.wait_for_function(
        "document.querySelector('canvas[aria-label=录像画面]')?.dataset.pts==='0'"
    )
    assert page.get_by_role("alert").count() == 0
    page.get_by_role("button", name="清空录像").click()
    header = page.get_by_role("banner").first
    pick(
        page,
        header.get_by_role("button", name="导入录像"),
        [loose, fixture],
        key="Enter",
    )
    indexed(page, 2)
    pick(page, header.get_by_role("button", name="导入文件夹"), left, key="Space")
    indexed(page, 3)
    page.get_by_role("button", name="清空录像").click()
    pick(
        page,
        page.locator(selector(".empty-view")).get_by_role("button", name="导入文件夹"),
        right,
    )
    indexed(page, 2, 1)
    page.get_by_role("button", name="清空录像").click()
    # Exercise a denied item alongside a readable File, then release a late drop after clear.
    picker = page.evaluate_handle("""() => {
        const el=Object.assign(document.createElement('input'),{type:'file',hidden:true});
        document.body.append(el);return el;
    }""")
    picker.as_element().set_input_files(fixture)
    picker.evaluate("""el => {
      const file=el.files[0], good={kind:'file',getAsFile:()=>file};
      const bad={kind:'file',getAsFile:()=>null,getAsFileSystemHandle:async()=>({
        kind:'file',name:'拒绝.mp4',getFile:async()=>{throw new DOMException('denied','NotAllowedError')}
      })};
      const drop=items=>{
        const event=new Event('drop',{bubbles:true,cancelable:true});
        Object.defineProperty(event,'dataTransfer',{value:{items,files:[]}});
        document.querySelector('main').dispatchEvent(event);
      };
      drop([bad,good]);
      window.startDelayedDrop=()=>drop([{kind:'file',getAsFile:()=>null,
        getAsFileSystemHandle:()=>new Promise(resolve=>{window.finishDelayedDrop=()=>resolve({
          kind:'file',name:file.name,getFile:async()=>file
        })})
      }]);
    }""")
    indexed(page, 1)
    page.get_by_role("alert").filter(has_text="拒绝.mp4 · 读取权限不足").wait_for()
    page.evaluate("window.startDelayedDrop()")
    page.get_by_role("button", name="清空录像").click()
    page.evaluate(
        "async()=>{window.finishDelayedDrop(); await new Promise(requestAnimationFrame)}"
    )
    indexed(page, 0)
    picker.evaluate("el=>el.remove()")
    picker.dispose()
    if os.getenv("SURVEILLANCE_TEST_VIDEO"):
        native_drop(page, [real_recording()])
        indexed(page, 1)
        page.wait_for_function(
            "document.querySelector('canvas[aria-label=录像画面]')?.dataset.pts==='0'"
        )
        assert page.get_by_role("alert").count() == 0
        page.get_by_role("button", name="清空录像").click()


def local_models(page, tmp):
    source = ROOT / "components/analysis/detection/models"
    table = {m["id"]: m for m in json.loads((source / "catalog.json").read_bytes())}
    first = table["nanodet"]
    second = table["yolov10n"] if (source / "yolov10n.onnx").is_file() else table["yolox-s"]
    renamed = tmp / "自选 #.onnx"
    damaged = tmp / second["filename"]
    shutil.copyfile(source / first["filename"], renamed)
    shutil.copyfile(source / second["filename"], damaged)
    with damaged.open("r+b") as stream:
        changed = stream.read(1)[0] ^ 0xFF
        stream.seek(0)
        stream.write(bytes([changed]))
    directory = tmp / "模型夹"
    nested = directory / "子目录"
    nested.mkdir(parents=True)
    selected = nested / "本地副本.onnx"
    shutil.copyfile(source / second["filename"], selected)
    page.evaluate(
        "Object.defineProperty(window,'showDirectoryPicker',{value:undefined,configurable:true})"
    )
    models(page)
    pick(page, page.get_by_role("button", name="选择模型文件"), [renamed, damaged])
    page.get_by_text("文件大小或 SHA-256 与推荐清单不符", exact=False).wait_for()
    row = model_row(page, first["name"])
    assert row.get_by_role("button", name="启用", exact=True).count() == 1
    assert row.get_by_role("button", name="从磁盘使用").count() == 0
    assert row.get_by_role("button", name="下载并使用").count() == 0
    row.get_by_role("button", name="启用", exact=True).press("Enter")
    page.get_by_text("模型已启用 · 仅本次会话", exact=True).wait_for(timeout=60000)
    assert row.get_by_role("button", name="使用中").is_disabled()
    unverified = model_row(page, second["name"])
    assert unverified.get_by_role("button", name="下载并使用").count() == 1
    assert unverified.get_by_role("button", name="从磁盘使用").is_enabled()
    pick(page, page.get_by_role("button", name="选择模型存放目录"), directory)
    row = model_row(page, second["name"])
    row.get_by_role("button", name="启用", exact=True).click()
    page.get_by_text("模型已启用 · 本地目录", exact=True).wait_for(timeout=60000)
    assert row.get_by_role("button", name="使用中").is_disabled()
    row.get_by_role("button", name="保存到目录").click()
    with page.expect_download() as download:
        page.get_by_role(
            "link", name="另存为 " + second["filename"], exact=True
        ).click()
    with Path(download.value.path()).open("rb") as saved:
        assert hashlib.file_digest(saved, "sha256").hexdigest() == second["digest"]
    page.get_by_role("button", name="恢复内置模型").click()
    page.get_by_text("模型已启用 · 随页内置", exact=True).wait_for()
    # Invalidate the real File snapshot after its digest was checked. Enabling must stay local.
    selected.unlink()
    model_row(page, second["name"]).get_by_role(
        "button", name="启用", exact=True
    ).click()
    page.locator(selector(".feedback")).filter(
        has_text="请重新选择模型文件或文件夹"
    ).wait_for()
    page.get_by_role("button", name="清除模型目录").click()
    assert (
        model_row(page, second["name"])
        .get_by_role("button", name="下载并使用")
        .count() == 1
    )
    model_row(page, first["name"]).get_by_role(
        "button", name="启用", exact=True
    ).click()
    page.get_by_text("模型已启用 · 仅本次会话", exact=True).wait_for()


def main():
    with (
        tempfile.TemporaryDirectory() as directory,
        sync_playwright() as pw,
        launch(pw) as b,
    ):
        ctx = b.new_context(
            offline=True, accept_downloads=True, viewport={"width": 1400, "height": 900}
        )
        requests, errors = [], []
        url = standalone_url()
        ctx.on(
            "request",
            lambda r: (
                requests.append(r.url.split(":")[0])
                if r.url.startswith(("http:", "https:", "file:")) and r.url != url
                else None
            ),
        )
        page = ctx.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(url)
        ready(page)
        recordings(page, Path(directory))
        print(
            "Native mixed drops, both pickers, relative paths and first frames passed.",
            flush=True,
        )
        local_models(page, Path(directory))
        assert not requests and not errors, (requests, errors)
        print(
            "Individual and nested directory models, verified saves, stale copies and offline activation passed."
        )
        ctx.close()
        firefox = next((ROOT / "out/browsers").glob("firefox-*/firefox/firefox"))
        with pw.firefox.launch(executable_path=str(firefox)) as other:
            p = other.new_page(offline=True, viewport={"width": 390, "height": 740})
            p.goto(url)
            ready(p)
            tmp = Path(directory)
            pick(
                p,
                p.get_by_role("banner").get_by_role("button", name="导入文件夹"),
                tmp / "入口 % #",
            )
            indexed(p, 1)
            p.get_by_role("heading", name="分析工作台").drop(
                {
                    "files": [
                        tmp / "散片 #.mp4",
                        next((ROOT / "testing/fixtures").glob("*.mp4")),
                    ]
                }
            )
            indexed(p, 3)
            assert p.evaluate("document.documentElement.scrollWidth <= innerWidth")
            print(
                "Firefox directory selection, multiple dropped files and narrow layout passed."
            )


if __name__ == "__main__":
    main()
