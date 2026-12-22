"""Verify settings storage, user directories, offline model restore, and the reset boundary."""

from pathlib import Path
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
import threading, json
from playwright.sync_api import sync_playwright
from recording import ROOT, launch
from workflows import option, report_file
from release_dom import selector, browser_js


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def ready(p):
    p.get_by_role("tab", name="数据包").wait_for(timeout=30000)


def advanced(p):
    p.get_by_role("button", name="高级配置").click()


def accept(p):
    p.get_by_role("button", name="应用并保存").click()


def modalclose(p):
    p.get_by_role("dialog").last.locator(".ant-modal-close").click()


def models(p):
    p.get_by_role("button", name="模型", exact=True).click()


def model_row(p, name):
    catalog = json.loads((ROOT / "components/analysis/detection/models/catalog.json").read_bytes())
    target = next((m for m in catalog if m["name"] == name), None)
    group = target["group"] if target else None
    quant = target.get("quantization", "fp32").upper() if target else None
    row = (
        p.locator(selector(".model-row") + f'[data-group="{group}"]')
        if group
        else p.locator(selector(".model-row")).filter(has=p.get_by_text(name, exact=True))
    )
    for _ in range(20):
        if row.count():
            if quant:
                pill = row.get_by_role("group", name="模型量化版本").get_by_role("button").filter(has_text=quant)
                if pill.count() and pill.first.get_attribute("aria-pressed") != "true":
                    pill.first.click()
            return row
        nxt = p.get_by_role("button", name="下一页模型")
        prev = p.get_by_role("button", name="上一页模型")
        if nxt.count() and nxt.is_enabled():
            nxt.click()
        else:
            while prev.count() and prev.is_enabled():
                prev.click()
    raise AssertionError("Model not reachable " + name)


def theme_button(p):
    return p.locator("button[data-theme-mode]")


def set_theme(p, mode):
    btn = theme_button(p)
    for _ in range(4):
        if btn.get_attribute("data-theme-mode") == mode:
            return
        btn.click()
    raise AssertionError(f"Failed to switch theme to {mode}")


def tiers(b, url):
    result = {}
    for tier in ("IndexedDB", "标签页缓存", "页面内存"):
        c = b.new_context(viewport={"width": 1280, "height": 800})
        c.set_offline(url.startswith("file:"))
        if tier != "IndexedDB":
            c.add_init_script(
                """{const open=IDBFactory.prototype.open;IDBFactory.prototype.open=function(n,...args){if(n==='surveillance-settings-v2')throw Error('blocked');return open.call(this,n,...args)}}"""
            )
        if tier == "页面内存":
            c.add_init_script(
                """{const set=Storage.prototype.setItem;Storage.prototype.setItem=function(k,v){if(k==='surv:v2:tab')throw Error('blocked');return set.call(this,k,v)}}"""
            )
        p = c.new_page()
        p.emulate_media(color_scheme="light")
        p.goto(url)
        ready(p)
        assert p.locator("html").get_attribute("data-theme") == "day"
        advanced(p)
        p.get_by_text("当前设置缓存 · " + tier, exact=False).wait_for()
        assert p.get_by_role("dialog").get_by_label("外观主题").count() == 0
        accept(p)
        btn = theme_button(p)
        seen = [btn.get_attribute("data-theme-mode")]
        for _ in range(3):
            btn.click()
            seen.append(btn.get_attribute("data-theme-mode"))
        assert seen == ["system", "day", "night", "system"], seen
        set_theme(p, "night")
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()
        p.get_by_label("区域名称").fill("缓存区域")
        p.get_by_label("区域名称").press("Tab")
        p.reload()
        ready(p)
        if tier == "页面内存":
            assert p.locator("html").get_attribute("data-theme") == "day"
        else:
            assert p.locator("html").get_attribute("data-theme") == "night"
            p.get_by_role("tab", name="区域与参数").click()
            assert p.get_by_role("button", name="R1 缓存区域").count() == 1
        result[tier] = True
        c.close()
    return result


def directory_flow(b, url):
    c = b.new_context(accept_downloads=True, viewport={"width": 1400, "height": 900})
    p = c.new_page()
    p.goto(url)
    ready(p)
    source = ROOT / "components/analysis/detection/models"
    catalog = json.loads((source / "catalog.json").read_bytes())
    plain = next(m for m in catalog if m["id"] == "nanodet")
    other = next(m for m in catalog if m["id"] == "yolox-s")
    requests = []
    ranges = []
    for m in (plain, other):

        def serve(route, request, m=m):
            requests.append(m["id"])
            if m is other:
                start, end = map(int, request.headers["range"].removeprefix("bytes=").split("-"))
                assert start == (ranges[-1][1] + 1 if ranges else 0)
                ranges.append((start, end))
                with (source / m["filename"]).open("rb") as stream:
                    stream.seek(start)
                    data = stream.read(end - start + 1)
                route.fulfill(
                    status=206,
                    body=data,
                    headers={
                        "Access-Control-Allow-Origin": "*",
                        "Access-Control-Expose-Headers": "Content-Range",
                        "Content-Range": f"bytes {start}-{end}/{m['bytes']}",
                        "Content-Type": "application/octet-stream",
                    },
                )
                return
            route.fulfill(
                path=str(source / m["filename"]),
                content_type="application/octet-stream",
                headers={"Access-Control-Allow-Origin": "*"},
            )

        c.route(m["source"], serve)
    # Serve the two approved companion requests locally as well. Never contact
    # external publishers during the storage and restore checks.
    for pair in json.loads((source / "litert.json").read_bytes()):
        if pair.get("source"):
            c.route(pair["source"], lambda route, request, pair=pair: route.fulfill(
                path=str(source / pair["filename"]),
                content_type="application/octet-stream",
                headers={"Access-Control-Allow-Origin": "*"},
            ))
    models(p)
    model_row(p, plain["name"]).get_by_role("button", name="下载并使用").click()
    p.get_by_text("模型已启用 · 仅本次会话", exact=True).wait_for(timeout=60000)
    assert requests == ["nanodet"]
    modalclose(p)
    c.add_init_script(
        "window.showDirectoryPicker=async()=>(await navigator.storage.getDirectory()).getDirectoryHandle('LocalModels',{create:true})"
    )
    p.evaluate(
        "window.showDirectoryPicker=async()=>(await navigator.storage.getDirectory()).getDirectoryHandle('LocalModels',{create:true})"
    )
    advanced(p)
    p.get_by_role("button", name="选择模型存放目录").click()
    p.get_by_text("已选择模型目录 · LocalModels").wait_for()
    accept(p)
    models(p)
    p.get_by_role("button", name="另存当前模型").click()
    p.get_by_text("已保存到所选目录").wait_for()
    assert requests == ["nanodet"]
    p.reload()
    ready(p)
    models(p)
    model_row(p, plain["name"]).get_by_role("button", name="使用中").wait_for(timeout=60000)
    model_row(p, other["name"]).get_by_role("button", name="下载并使用").click()
    p.get_by_text("模型已启用 · 本地目录", exact=True).wait_for(timeout=60000)
    assert len(ranges) > 1 and ranges[-1][1] + 1 == other["bytes"]
    assert requests == ["nanodet"] + [other["id"]] * len(ranges)
    sha = p.evaluate(
        """async n=>{const f=await(await(await window.showDirectoryPicker()).getFileHandle(n)).getFile();return [...new Uint8Array(await crypto.subtle.digest('SHA-256',await f.arrayBuffer()))].map(v=>v.toString(16).padStart(2,'0')).join('')}""",
        other["filename"],
    )
    assert sha == other["digest"]
    p.get_by_role("button", name="恢复内置模型").click()
    p.get_by_text("模型已启用 · 随页内置", exact=True).wait_for()
    model_row(p, other["name"]).get_by_role("button", name="启用", exact=True).click()
    p.get_by_text("模型已启用 · 本地目录", exact=True).wait_for(timeout=60000)
    assert len(ranges) > 1 and ranges[-1][1] + 1 == other["bytes"]
    assert requests == ["nanodet"] + [other["id"]] * len(ranges)
    p.get_by_role("button", name="选择模型存放目录").click()
    option(p, p.get_by_label("目录中的模型"), plain["filename"])
    p.get_by_role("button", name="加载所选模型").click()
    # Switching models automatically changes the page of the recommendation list.
    # Wait for the selected model instead of racing the automatic page change.
    p.locator(selector(".model-row") + f'[data-group="{plain["group"]}"]').get_by_role(
        "button", name="使用中"
    ).wait_for(timeout=60000)
    enable = model_row(p, other["name"]).get_by_role("button", name="启用", exact=True)
    enable.wait_for()
    # Change a verified OPFS file while its card is visible, preserving its length.
    flip = """async name=>{
        const h=await(await window.showDirectoryPicker()).getFileHandle(name);
        const first=new Uint8Array(await(await h.getFile()).slice(0,1).arrayBuffer());
        first[0]^=255;
        const writer=await h.createWritable({keepExistingData:true});
        await writer.write(first);await writer.close();
    }"""
    p.evaluate(flip, other["filename"])
    enable.click()
    p.locator(selector(".feedback")).filter(has_text="请重新选择模型文件或文件夹").wait_for()
    model_row(p, plain["name"]).get_by_role("button", name="使用中").wait_for()
    assert requests == ["nanodet"] + [other["id"]] * len(ranges)
    p.evaluate(flip, other["filename"])
    modalclose(p)
    c.add_init_script("FileSystemDirectoryHandle.prototype.queryPermission=async()=> 'denied'")
    p.reload()
    ready(p)
    p.get_by_role("alert").filter(has_text="重新授权").wait_for()
    models(p)
    model_row(p, catalog[0]["name"]).get_by_role("button", name="使用中").wait_for()
    modalclose(p)
    return (
        c,
        p,
        {
            "model": other["id"],
            "bytes": other["bytes"],
            "range_requests": len(ranges),
            "sha256": sha,
        },
    )


def reset(c, p, url):
    second = c.new_page()
    second.goto(url)
    ready(second)
    fixture = next((ROOT / "testing/fixtures").glob("*.mp4"))
    p.get_by_label("选择本地录像").set_input_files(str(fixture))
    p.get_by_text("索引就绪", exact=False).first.wait_for()
    p.get_by_role("tab", name="区域与参数").click()
    p.get_by_role("button", name="居中添加").click()
    p.get_by_role("button", name="开始运动侦测").click()
    advanced(p)
    p.get_by_role("button", name="一键初始化").click()
    p.get_by_role("button", name="确认初始化").click()
    p.get_by_role("button", name="打开本地监控录像").or_(
        p.get_by_text("等待导入", exact=True)
    ).first.wait_for()
    p.get_by_role("tab", name="数据包").click()
    assert not p.locator(selector(".file-row")).count()
    p.get_by_role("tab", name="事件", exact=True).click()
    p.get_by_text("等待分析", exact=True).wait_for()
    for window in (p, second):
        window.reload()
        ready(window)
        advanced(window)
        window.get_by_text("未选择 · 下载后加载到内存").wait_for()
        accept(window)
        assert theme_button(window).get_attribute("data-theme-mode") == "system"
        window.get_by_role("tab", name="区域与参数").click()
        assert not window.locator(selector(".region-row")).count()
    p.wait_for_timeout(450)
    assert not p.workers
    assert p.evaluate(
        "async()=>!!await(await window.showDirectoryPicker()).getFileHandle('yolox-s.onnx')"
    )
    c.close()


def concurrent(b, url):
    c = b.new_context()
    a = c.new_page()
    z = c.new_page()
    a.goto(url)
    z.goto(url)
    ready(a)
    ready(z)
    set_theme(a, "day")
    advanced(z)
    option(z, z.get_by_label("默认倍速"), "3×")
    accept(z)
    a.reload()
    ready(a)
    assert theme_button(a).get_attribute("data-theme-mode") == "day"
    advanced(a)
    d = a.get_by_role("dialog")
    assert "3×" in d.inner_text()
    accept(a)
    a.evaluate(
        """()=>{const transaction=IDBDatabase.prototype.transaction;IDBDatabase.prototype.transaction=function(names,mode,...args){if(this.name==='surveillance-settings-v2'&&mode==='readwrite')throw new DOMException('readonly','QuotaExceededError');return transaction.call(this,names,mode,...args)}}"""
    )
    set_theme(a, "night")
    advanced(a)
    a.get_by_text("当前设置缓存 · 标签页缓存", exact=False).wait_for()
    stale = a.evaluate("sessionStorage.getItem('surv:v2:tab')")
    assert stale
    accept(a)
    advanced(z)
    z.get_by_role("button", name="一键初始化").click()
    z.get_by_role("button", name="确认初始化").click()
    ready(z)
    z.get_by_role("dialog", name="初始化工作台").wait_for(state="hidden")
    a.evaluate("s=>sessionStorage.setItem('surv:v2:tab',s)", stale)
    a.reload()
    ready(a)
    assert theme_button(a).get_attribute("data-theme-mode") == "system"
    advanced(a)
    text = a.get_by_role("dialog").inner_text()
    assert "1×" in text, text
    c.close()
    return True


def main():
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(ROOT / "dist")))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = "http://127.0.0.1:" + str(server.server_port) + "/index.html"
    try:
        with sync_playwright() as pw:
            b = launch(pw)
            result = {"storage": tiers(b, (ROOT / "index.html").as_uri())}
            print("tiered storage passed", flush=True)
            c, p, large = directory_flow(b, url)
            result["large_model_directory_transfer"] = large
            result["model_directory_save_reuse_restore_permissions"] = True
            print("models passed", flush=True)
            reset(c, p, url)
            result["reset_clears_workspace_and_handles_preserving_files"] = True
            result["cross_tab_field_merge_and_stale_reset"] = concurrent(b, url)
            b.close()
        (ROOT / "out/verification/workbench-storage.json").write_text(
            json.dumps(result, ensure_ascii=False, indent=2) + "\n"
        )
        print(result)
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    main()
