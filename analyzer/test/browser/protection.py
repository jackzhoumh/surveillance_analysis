"""Verify password changes and byte-preserving write failures from the delivered offline HTML."""

from functools import lru_cache
import hashlib
import json
import secrets
import shutil
import subprocess
import tempfile
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT, launch


@lru_cache(maxsize=1)
def expected_parts():
    script = "import {PARTS} from './components/security/envelope.ts'; console.log(JSON.stringify(PARTS));"
    names = json.loads(subprocess.check_output(['node','--input-type=module','-e',script],cwd=ROOT))
    assert {'lite-api','lite-factory','lite-wasm'}.issubset(names)
    return len(names)


def checksum(data):
    return hashlib.sha512(data).hexdigest()


def ready(page):
    page.get_by_role("tab", name="数据包").wait_for(timeout=30000)


def unlock(page, password):
    page.get_by_label("启动密码", exact=True).fill(password)
    page.get_by_role("button", name="解锁工作台").click()
    ready(page)


def edit(page, old="", new="", remove=False):
    page.get_by_role("button", name="高级配置").click()
    page.get_by_role("button", name="启动密码", exact=True).click()
    dlg = page.get_by_role("dialog", name="启动密码", exact=True)
    if old:
        dlg.get_by_label("当前启动密码").fill(old)
    if remove:
        dlg.get_by_text("移除密码", exact=True).click()
    else:
        dlg.get_by_label("新启动密码", exact=True).fill(new)
        dlg.get_by_label("确认新密码").fill(new)
    return dlg


def saved(page, dlg, dest):
    with page.expect_download(timeout=30000) as result:
        dlg.get_by_role("button", name="另存新 HTML").click()
    result.value.save_as(str(dest))
    sha = dlg.get_by_label("新文件 SHA-512").input_value()
    assert checksum(dest.read_bytes()) == sha
    return sha


def external_audit(file, password):
    result = subprocess.run(
        ["node", "build/audit-release.mjs", "--file", str(file), "--password-stdin"],
        cwd=ROOT,
        input=password.encode(),
        capture_output=True,
        check=True,
    )
    report = json.loads(result.stdout)
    assert report["sha512"] == checksum(file.read_bytes()) and report["parts"] == expected_parts()


def opened(browser, file, pwd=None):
    c = browser.new_context(offline=True, accept_downloads=True)
    p = c.new_page()
    p.goto(file.as_uri())
    if pwd is not None:
        p.get_by_label("启动密码", exact=True).wait_for()
        assert not p.get_by_label("选择本地录像").count() and not p.workers
        assert p.evaluate("!window.__deskAssets && !window.__deskWorkers")
        unlock(p, pwd)
    else:
        ready(p)
    return c, p


def file_checks(browser, another, d, report):
    source = d / "original.html"
    one = d / "one.html"
    two = d / "two.html"
    three = d / "three.html"
    shutil.copyfile(ROOT / "dist/surveillance_analysis.html", source)
    first = secrets.token_urlsafe(26)
    second = secrets.token_urlsafe(26)
    initial = checksum(source.read_bytes())
    c, p = opened(browser, source)
    fixture = next((ROOT / "testing/fixtures").glob("*.mp4"))
    p.get_by_label("选择本地录像").set_input_files(str(fixture))
    p.get_by_text("索引就绪", exact=False).first.wait_for()
    dlg = edit(p, new=first)
    dlg.get_by_label("确认新密码").fill("mismatch")
    assert dlg.get_by_label("新启动密码",exact=True).input_value()==first
    assert dlg.get_by_label("确认新密码").input_value()=='mismatch'
    dlg.get_by_role("button", name="另存新 HTML").press('Enter')
    dlg.get_by_role("alert").filter(has_text="不一致").wait_for()
    dlg.get_by_label("确认新密码").fill(first)
    saved(p, dlg, one)
    c.close()
    assert checksum(source.read_bytes()) == initial
    data = one.read_bytes()
    assert first.encode() not in data and fixture.name.encode() not in data
    external_audit(one, first)
    c, p = opened(another, one, first)
    assert not p.get_by_text(fixture.name, exact=True).count()
    dlg = edit(p, old="incorrect", new=second)
    dlg.get_by_role("button", name="另存新 HTML").click()
    dlg.get_by_role("alert").filter(has_text="密码错误").wait_for()
    dlg.get_by_label("当前启动密码").fill(first)
    saved(p, dlg, two)
    c.close()
    c = browser.new_context(offline=True, accept_downloads=True)
    p = c.new_page()
    p.goto(two.as_uri())
    p.get_by_label("启动密码", exact=True).fill(first)
    p.get_by_role("button", name="解锁工作台").click()
    p.get_by_role("alert").filter(has_text="启动密码错误").wait_for()
    assert not p.workers
    unlock(p, second)
    dlg = edit(p, old=second, remove=True)
    saved(p, dlg, three)
    c.close()
    c, p = opened(another, three)
    c.close()
    c, p = opened(browser, one, first)
    c.close()
    external_audit(two, second)
    external_audit(three, "")
    from protection_matrix import preview

    for shell in ("feishu", "kdocs"):
        host_file = d / (shell + ".html")
        host_file.write_text(preview(one.read_text(), shell))
        c, p = opened(browser, host_file, first)
        dlg = edit(p, old=first, new=second)
        copy = d / (shell + "-export.html")
        saved(p, dlg, copy)
        c.close()
        external_audit(copy, second)
        fresh, q = opened(another, copy, second)
        fresh.close()
    report["both_previews_export_a_clean_verified_original_shell"] = True
    report["portable_create_change_remove_wrong_password_and_original_isolation"] = True
    return one, first, second


class Quiet(SimpleHTTPRequestHandler):
    def log_message(self, *args):
        pass


def overwrite_checks(browser, d, source, old, new, report):
    server = ThreadingHTTPServer(("127.0.0.1", 0), partial(Quiet, directory=str(d)))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    c = browser.new_context(accept_downloads=True)
    try:
        p = c.new_page()
        p.goto("http://127.0.0.1:" + str(server.server_port) + "/" + source.name)
        unlock(p, old)
        p.evaluate("""async()=>{const dir=await navigator.storage.getDirectory(), h=await dir.getFileHandle('copy.html',{create:true});
          const b=await(await fetch(location.href)).blob();async function write(data){const s=await h.createWritable();await s.write(data);await s.close()}
          await write(b);window.testCopy={h,b,write,mode:'good'};
          window.showOpenFilePicker=async()=>{switch(testCopy.mode){
            case 'cancel':throw new DOMException('Cancelled','AbortError');
            case 'fail':return [{getFile:()=>h.getFile(),createWritable:async()=>{const out=await h.createWritable();
              return {async write(blob){await out.write(blob);throw Error('测试写入中断')},abort:()=>out.abort(),close:()=>out.close()}}}];
            default:return [h];}};}""")
        c.set_offline(True)
        dlg = edit(p, old=old, new=new)
        button = dlg.get_by_role("button", name="选择并覆盖原 HTML")

        def file_hash():
            return p.evaluate(
                """async()=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-512',await(await testCopy.h.getFile()).arrayBuffer())),n=>n.toString(16).padStart(2,'0')).join('')"""
            )

        before = file_hash()
        p.evaluate("testCopy.mode='cancel'")
        button.click()
        dlg.get_by_role("alert").filter(has_text="已取消").wait_for()
        assert file_hash() == before
        p.evaluate("testCopy.mode='good';testCopy.write('foreign')")
        button.click()
        dlg.get_by_role("alert").filter(has_text="不一致").wait_for()
        assert file_hash() == checksum(b"foreign")
        p.evaluate("testCopy.mode='fail';testCopy.write(testCopy.b)")
        button.click()
        dlg.get_by_role("alert").filter(has_text="测试写入中断").wait_for(timeout=30000)
        assert file_hash() == before
        p.evaluate("testCopy.mode='good'")
        button.click()
        dlg.get_by_role("button", name="取消保存").click()
        p.wait_for_timeout(550)
        assert file_hash() == before
        p.get_by_role("button", name="启动密码", exact=True).click()
        dlg = p.get_by_role("dialog", name="启动密码", exact=True)
        dlg.get_by_label("当前启动密码").fill(old)
        dlg.get_by_label("新启动密码", exact=True).fill(new)
        dlg.get_by_label("确认新密码").fill(new)
        dlg.get_by_role("button", name="选择并覆盖原 HTML").click()
        dlg.get_by_role("status").filter(has_text="已写回原文件").wait_for(timeout=30000)
        sha = dlg.get_by_label("新文件 SHA-512").input_value()
        assert sha == file_hash() and sha != before
        with p.expect_download() as request:
            p.evaluate(
                """async()=>{const a=document.createElement('a');a.href=URL.createObjectURL(await testCopy.h.getFile());a.download='copy.html';a.click()}"""
            )
        file = d / "overwritten.html"
        request.value.save_as(str(file))
        external_audit(file, new)
        fresh, q = opened(browser, file, new)
        fresh.close()
        report["directory_handle_overwrite_cancel_mismatch_write_failure_atomic"] = True
    finally:
        c.close()
        server.shutdown()
        server.server_close()


def main():
    report = {}
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
        d = Path(temp)
        b = launch(pw)
        firefox = pw.firefox.launch(
            executable_path=str(next((ROOT / "out/browsers").glob("firefox-*/firefox/firefox")))
        )
        one, first, second = file_checks(b, firefox, d, report)
        print("portable password copies passed", flush=True)
        overwrite_checks(b, d, one, first, second, report)
        b.close()
        firefox.close()
    (ROOT / "out/verification/protected-passwords.json").write_text(
        json.dumps(report, indent=2) + "\n"
    )
    print(report)


if __name__ == "__main__":
    main()
