"""Serve only the release HTML at Pages URLs and analyze the local synthetic recording."""

import argparse
import hashlib
import json
import secrets
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from urllib.request import urlopen

from playwright.sync_api import sync_playwright
from recording import ROOT, launch
from workflows import report_file


def exercise(browser, url, recording, password):
    context = browser.new_context(
        accept_downloads=True, viewport={"width": 1366, "height": 768}
    )
    try:
        extra_requests, errors = [], []

        def allowed(route):
            if route.request.url != url and route.request.url.startswith(
                ("http:", "https:")
            ):
                extra_requests.append(route.request.resource_type)
                route.abort()
            else:
                route.continue_()

        context.route("**/*", allowed)
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        response = page.goto(url, wait_until="networkidle")
        assert response and response.status == 200
        context.set_offline(True)
        if password:
            field = page.get_by_label("启动密码", exact=True)
            field.fill(secrets.token_hex(16))
            page.get_by_role("button", name="解锁工作台").click()
            page.get_by_text("启动密码错误", exact=False).wait_for()
            field.fill(password)
            page.get_by_role("button", name="解锁工作台").click()
        page.get_by_label("选择本地录像").set_input_files(recording)
        page.get_by_text("索引就绪", exact=False).first.wait_for(timeout=45000)
        page.get_by_role("tab", name="区域与参数").click()
        page.get_by_role("button", name="居中添加").click()
        page.get_by_role("button", name="开始运动侦测").click()
        page.get_by_text("分析完成", exact=True).wait_for(timeout=60000)
        page.get_by_role("tab", name="事件", exact=True).click()
        exported = report_file(page)
        assert len(exported["events"]) == 3, exported["events"]
        assert not errors and not extra_requests, (errors, extra_requests)
        return {
            "events": len(exported["events"]),
            "extra_http_requests": len(extra_requests),
            "page_errors": len(errors),
        }
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("html", type=Path)
    parser.add_argument("--password-stdin", action="store_true")
    args = parser.parse_args()
    password = sys.stdin.readline().rstrip("\r\n") if args.password_stdin else ""
    if args.password_stdin and not password:
        parser.error("Expected a test password on standard input")
    raw = args.html.read_bytes()
    routes = ("/", "/surveillance_analysis/")

    class Site(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path not in routes:
                self.send_error(404)
                return
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def log_message(self, *args):
            pass

    recording = next((ROOT / "testing/fixtures").glob("*.mp4"))
    with ThreadingHTTPServer(("127.0.0.1", 0), Site) as server, sync_playwright() as pw:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            browser = launch(pw)
            try:
                report = {
                    "browser": browser.version,
                    "bytes": len(raw),
                    "sha512": hashlib.sha512(raw).hexdigest(),
                    "routes": {},
                }
                for route in routes:
                    url = f"http://127.0.0.1:{server.server_port}" + route
                    with urlopen(url, timeout=15) as response:
                        assert response.status == 200 and response.read() == raw
                    report["routes"][route] = exercise(
                        browser, url, recording, password
                    )
                print(json.dumps(report, ensure_ascii=False, indent=2))
            finally:
                browser.close()
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    main()
