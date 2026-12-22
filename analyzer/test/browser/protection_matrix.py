"""Replay captured host structures and corrupt only test copies of a protected release."""

import base64
import gzip
import hashlib
import os
import itertools
import json
import re
import secrets
import subprocess
import tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT, launch
from protection import ready, unlock

MODES = ("full", "feishu", "kdocs")
CSP = re.compile(r'<meta http-equiv="Content-Security-Policy" content="[^"]+">')
PACKET = re.compile(r'(<script type="application/json" id="sealed-release">)([^<]+)(</script>)')
# Optional local replay input. Never import it in the published application.
def reference_nodes():
    path = os.environ.get('FEISHU_TEST_CAPTURE')
    if not path:
        raise RuntimeError('Set FEISHU_TEST_CAPTURE to the approved local replay fixture')
    raw = gzip.decompress(Path(path).read_bytes())
    if hashlib.sha512(raw).hexdigest() != 'f2f054aa32893f2c6126795bc449886e10efd3f605437de3387e6251ba0e34253134a8d03a8029672d938fc3646055f941e0ca00fa2f6d7a0fe42ec0662457ae':
        raise ValueError('Unrecognized Feishu replay fixture')
    return json.loads(raw)['nodes']


def markup(node):
    tag, attrs, children = node
    fields = "".join(
        " " + k + '="' + v.replace("&", "&amp;").replace('"', "&quot;") + '"' for k, v in attrs
    )
    return (
        "<" + tag + fields + ">" + ("" if tag == "meta" else "".join(children) + "</" + tag + ">")
    )


def preview(html, mode):
    if mode == "full":
        return html
    if mode == "kdocs":
        return CSP.sub("<!-- [sanitized: meta CSP removed] -->", html, count=1)
    # The authentic host script creates the print style before DOMContentLoaded.
    return CSP.sub("", html, count=1).replace(
        "<head>", "<head>" + "".join(markup(n) for n in reference_nodes()[:3]), 1
    )


def rejected(p):
    p.locator("#startup-error").filter(has_text=re.compile("校验|结构|摘要|边界")).wait_for(
        timeout=12000
    )
    assert not p.locator("#unlock").is_visible() and not p.workers
    assert p.evaluate("!window.__deskAssets")


def tampered(html):
    yield "doctype", html.replace("<!doctype html>", '<!DOCTYPE html SYSTEM "different">', 1)
    yield "app_title", html.replace("<title>", "<title>changed ", 1)
    yield "startup_help", html.replace("无法打开？", "无法打开。", 1)
    yield "csp", html.replace("object-src 'none'", "object-src blob:", 1)
    yield (
        "bootstrap",
        html.replace('<script id="release-boot">', '<script id="release-boot">/* altered */', 1),
    )
    yield (
        "watchdog",
        html.replace(
            '<script id="release-watchdog">', '<script id="release-watchdog">/* altered */', 1
        ),
    )
    yield "anchor", html.replace('content="v4:', 'content="v1:', 1)
    yield (
        "duplicate_anchor",
        html.replace("<title>", '<meta name="release-sha512" content="bad"><title>', 1),
    )
    m = PACKET.search(html)
    for target, position in [("worker-analysis", 0), ("gpu-wasm", 0), ("builtin", 0), ("main", -1)]:
        data = json.loads(m[2])
        part = next(p for p in data["parts"] if p["name"] == target)
        cipher = bytearray(base64.b64decode(part["data"]))
        cipher[position] ^= 1
        part["data"] = base64.b64encode(cipher).decode()
        yield (
            target + ("-tag" if position < 0 else ""),
            html[: m.start(2)] + json.dumps(data, separators=(",", ":")) + html[m.end(2) :],
        )


def main():
    result = {"matrix": {}, "tampered": []}
    with tempfile.TemporaryDirectory() as temp, sync_playwright() as pw:
        d = Path(temp)
        b = launch(pw)
        f = pw.firefox.launch(
            executable_path=str(next((ROOT / "out/browsers").glob("firefox-*/firefox/firefox")))
        )
        password = secrets.token_urlsafe(25)
        checks = []
        for n in range(1, 4):
            checks.extend(itertools.combinations(MODES, n))
        for combo in checks:
            key = ",".join(combo)
            file = d / "built.html"
            subprocess.run(
                [
                    "node",
                    "build/release.mjs",
                    "--password-stdin",
                    "--integrity-checks",
                    key,
                    "--output",
                    str(file),
                ],
                input=password.encode(),
                cwd=ROOT,
                stdout=subprocess.DEVNULL,
                check=True,
            )
            html = file.read_text()
            result["matrix"][key] = {}
            for mode in MODES:
                testfile = d / (mode + ".html")
                testfile.write_text(preview(html, mode))
                result["matrix"][key][mode] = {}
                for name, browser in [("Chromium", b), ("Firefox", f)]:
                    c = browser.new_context(offline=True)
                    p = c.new_page()
                    network = []
                    c.on(
                        "request",
                        lambda req: (
                            network.append(req.url)
                            if req.url.startswith(("https:", "http:"))
                            else None
                        ),
                    )
                    p.goto(testfile.as_uri())
                    if mode in combo:
                        unlock(p, password)
                        status = "verified"
                    else:
                        rejected(p)
                        status = "rejected"
                    assert not network
                    result["matrix"][key][mode][name] = status
                    c.close()
            print("passed", key, flush=True)
        html = (ROOT / "dist/surveillance_analysis.html").read_text()
        for case, altered in tampered(html):
            assert altered != html
            file = d / "damaged.html"
            file.write_text(altered)
            c = b.new_context(offline=True)
            p = c.new_page()
            p.goto(file.as_uri())
            rejected(p)
            c.close()
            result["tampered"].append(case)
        # Cover each position separately, including the dynamically created print style.
        feishu = preview(html, "feishu")
        mutations = {
            "feishu-host": feishu.replace("<head>", "<head><!--unknown-->", 1),
            "feishu-csp": feishu.replace("<head><meta ", '<head><meta data-extra="1" ', 1),
            "feishu-guard": feishu.replace("<script>", "<script> ", 1),
            "feishu-style": feishu.replace("<style>", "<style> ", 1),
            "feishu-print": feishu,
            "kdocs-host": preview(html, "kdocs").replace(
                "sanitized: meta CSP removed", "unknown host modification", 1
            ),
        }
        for case, changed in mutations.items():
            if case != "feishu-print":
                assert changed not in (feishu, html, preview(html, "kdocs")), case
            file = d / "host-damage.html"
            file.write_text(changed)
            c = b.new_context(offline=True)
            if case == "feishu-print":
                c.add_init_script(
                    "document.addEventListener('DOMContentLoaded', () => "
                    "document.head.nextSibling.append(' '), {once: true})"
                )
            p = c.new_page()
            p.goto(file.as_uri())
            rejected(p)
            c.close()
            result["tampered"].append(case)
        # Independently exercise AES-GCM after the public outer checksums are valid.
        generator = """import fs from 'node:fs/promises';import {inspectDocument} from './build/verify.mjs';
          import {host} from './build/host.mjs';import {templateOf,sealDocument} from './components/security/document.ts';
          const [name,path]=process.argv.slice(1),html=await fs.readFile('dist/surveillance_analysis.html','utf8');
          const {envelope,masked,csp}=inspectDocument(html),p=envelope.parts.find(p=>p.name===name);
          const bytes=Buffer.from(p.data,'base64');bytes[bytes.length-1]^=1;p.data=bytes.toString('base64');
          await fs.writeFile(path,await sealDocument(templateOf(masked)(JSON.stringify(envelope)),host,csp));"""
        for name in ("main", "builtin"):
            file = d / "bad-tag.html"
            subprocess.run(
                ["node", "--input-type=module", "-e", generator, name, str(file)],
                cwd=ROOT,
                check=True,
            )
            c = b.new_context(offline=True)
            p = c.new_page()
            p.goto(file.as_uri())
            if name == "main":
                p.locator("#startup-error").filter(has_text="资源认证失败").wait_for()
            else:
                ready(p)
                p.get_by_label("选择本地录像").set_input_files(
                    str(next((ROOT / "testing/fixtures").glob("*.mp4")))
                )
                p.get_by_text("索引就绪", exact=False).first.wait_for()
                p.get_by_role("tab", name="区域与参数").click()
                p.get_by_role("button", name="居中添加").click()
                p.get_by_role("button", name="开始运动侦测").click()
                # The task panel reports one initialization error per shard.
                p.get_by_text("分析失败", exact=True).first.wait_for()
                p.get_by_text("资源认证失败，请重新取得完整 HTML", exact=False).filter(
                    visible=True
                ).first.wait_for()
                p.get_by_text("0 个事件", exact=False).filter(visible=True).first.wait_for()
                assert p.locator("canvas[aria-label=录像画面]").get_attribute("data-pts") == "0"
            c.close()
        result["authenticated_content_with_valid_outer_digest"] = ["startup_main", "lazy_model"]
        c = b.new_context(offline=True)
        c.add_init_script(
            "document.addEventListener('DOMContentLoaded',()=>document.getElementById('startup-help').open=true,{once:true})"
        )
        p = c.new_page()
        p.goto((ROOT / "dist/surveillance_analysis.html").as_uri())
        ready(p)
        c.close()
        result["help_open_at_snapshot"] = True
        c = b.new_context(java_script_enabled=False, offline=True)
        p = c.new_page()
        p.goto((ROOT / "dist/surveillance_analysis.html").as_uri())
        p.get_by_text("无法打开？").click()
        assert p.locator("#startup-help").get_attribute("open") is not None
        c.close()
        result["script_disabled_help"] = True
        b.close()
        f.close()
    (ROOT / "out/verification/protected-integrity.json").write_text(
        json.dumps(result, indent=2) + "\n"
    )
    print("all shells and corruption cases passed")


if __name__ == "__main__":
    main()
