"""Exercise the packaged model download UI without publishing or fetching weights."""

import hashlib
import json
from pathlib import Path

from playwright.sync_api import sync_playwright

from recording import ROOT, launch, standalone_url
from workbench_storage import model_row, models, ready

FOLDER = ROOT / "components/analysis/detection/models"
ROWS = {m["id"]: m for m in json.loads((FOLDER / "catalog.json").read_bytes())}
PAIRS = {m["id"]: m for m in json.loads((FOLDER / "litert.json").read_bytes())}


def check(browser, scenario):
    model = ROWS["nanodet"]
    pair = PAIRS[model["id"]]
    requests, errors, held = [], [], []
    ctx = browser.new_context(accept_downloads=True, viewport={"width": 1400, "height": 900})
    ctx.add_init_script("Object.defineProperty(window,'showDirectoryPicker',{value:undefined})")

    def respond(route, request):
        requests.append(request.url)
        if request.url not in (model["source"], pair["source"]):
            route.abort()
            return
        part = model if request.url == model["source"] else pair
        if scenario == "cancel" and part == pair:
            held.append(route)
            return
        if scenario == "missing" and part == pair:
            route.abort()
            return
        body = (FOLDER / part["filename"]).read_bytes()
        if (scenario == "bad-pair" and part == pair) or (scenario == "bad-model" and part == model):
            body = bytes([body[0] ^ 1]) + body[1:]
        route.fulfill(body=body, content_type="application/octet-stream",
                      headers={"Access-Control-Allow-Origin": "*"})

    try:
        ctx.route("https://**/*", respond)
        page = ctx.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(standalone_url())
        ready(page)
        models(page)
        row = model_row(page, model["name"])
        assert row.get_by_role("link", name="本项目转换件").get_attribute("href") == pair["source"]
        assert row.get_by_role("link", name="ONNX 上游").get_attribute("href") == model["source"]
        assert not requests
        action = row.get_by_role("button", name="下载并使用", exact=True)
        if scenario == "cancel":
            with page.expect_request(pair["source"]):
                action.click()
            page.get_by_role("button", name="取消", exact=True).click()
            page.get_by_text("已取消模型传输", exact=False).first.wait_for()
            assert held
        elif scenario == "bad-model":
            action.click()
            page.get_by_text("模型 SHA-256 与发布清单不符", exact=False).first.wait_for()
            assert requests == [model["source"]]
        else:
            action.click()
            page.get_by_text("模型已启用 · 仅本次会话", exact=True).wait_for(timeout=60000)
            if scenario != "ok":
                page.get_by_text("TFLite 不可用", exact=False).first.wait_for()
            page.get_by_role("button", name="另存当前模型").click()
            with page.expect_download() as result:
                page.get_by_role("link", name="另存为 " + model["filename"]).click()
            assert hashlib.sha256(Path(result.value.path()).read_bytes()).hexdigest() == model["digest"]
            link = page.get_by_role("link", name="另存为 " + pair["filename"])
            if scenario == "ok":
                with page.expect_download() as result:
                    link.click()
                assert hashlib.sha256(Path(result.value.path()).read_bytes()).hexdigest() == pair["digest"]
            else:
                assert link.count() == 0
        if scenario != "bad-model":
            assert requests == [model["source"], pair["source"]], requests
        assert not errors, errors
        print("PASS", scenario, flush=True)
    finally:
        ctx.close()


if __name__ == "__main__":
    with sync_playwright() as pw, launch(pw) as browser:
        for case in ("ok", "missing", "bad-pair", "bad-model", "cancel"):
            check(browser, case)
