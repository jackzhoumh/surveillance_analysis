"""Round-trip an authorized directory and check custom model input boundaries via the offline UI."""

import hashlib
import json
import os
from pathlib import Path
from playwright.sync_api import sync_playwright
from hardware import FLAGS
from recording import ROOT, standalone_url
from workbench_storage import model_row, models, modalclose, ready


def main():
    folder = ROOT / "components/analysis/detection/models"
    names = ["nanodet.onnx", "nanodet.tflite"]
    bad = {
        "name": "bad.tflite",
        "mimeType": "application/octet-stream",
        "buffer": b"not a flatbuffer",
    }
    with sync_playwright() as pw:
        exe = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
        browser = pw.chromium.launch(
            executable_path=str(exe),
            args=FLAGS,
            env={
                **os.environ,
                "__NV_PRIME_RENDER_OFFLOAD": "1",
                "__GLX_VENDOR_LIBRARY_NAME": "nvidia",
            },
        )
        # file:// fallback offers two real browser downloads; an origin-bound directory is tested below.
        file_ctx = browser.new_context(offline=True, accept_downloads=True)
        file_ctx.add_init_script(
            "Object.defineProperty(window,'showDirectoryPicker',{configurable:true,value:undefined})"
        )
        fp = file_ctx.new_page()
        fp.goto(standalone_url())
        ready(fp)
        models(fp)
        with fp.expect_file_chooser() as chooser:
            fp.get_by_role("button", name="选择模型文件", exact=True).click()
        chooser.value.set_files([str(folder / n) for n in names])
        row = model_row(fp, "NanoDet-Plus 416")
        row.get_by_role("button", name="启用", exact=True).click()
        row.get_by_role("button", name="使用中").wait_for()
        row.get_by_role("button", name="保存到目录", exact=True).click()
        for name in names:
            with fp.expect_download() as saved:
                fp.get_by_role("link", name="另存为 " + name, exact=True).click()
            assert (
                hashlib.sha256(Path(saved.value.path()).read_bytes()).digest()
                == hashlib.sha256((folder / name).read_bytes()).digest()
            )
        file_ctx.close()
        local_url = "http://localhost/litert-model-io.html"
        ctx = browser.new_context(offline=True, accept_downloads=True)
        ctx.add_init_script(
            "Object.defineProperty(window,'showDirectoryPicker',{configurable:true,value:async()=>(await navigator.storage.getDirectory()).getDirectoryHandle('model-test',{create:true})})"
        )
        ctx.route(
            local_url,
            lambda route: route.fulfill(
                content_type="text/html", path=str(ROOT / "index.html")
            ),
        )
        page = ctx.new_page()
        requests = []
        pageerrors = []
        ctx.on(
            "request",
            lambda r: (
                requests.append(r.url.split(":", 1)[0])
                if r.url.startswith(("http:", "https:")) and r.url != local_url
                else None
            ),
        )
        page.on("pageerror", lambda e: pageerrors.append(str(e)))
        page.goto(local_url)
        ready(page)
        models(page)

        def select(files):
            with page.expect_file_chooser() as chooser:
                page.get_by_role("button", name="选择模型文件", exact=True).click()
            chooser.value.set_files([str(folder / n) for n in files])

        select([names[0]])
        row = model_row(page, "NanoDet-Plus 416")
        row.get_by_role("button", name="启用", exact=True).click()
        row.get_by_role("button", name="使用中").wait_for()
        select([names[1]])
        row.get_by_role("button", name="启用", exact=True).click()
        row.get_by_role("button", name="使用中").wait_for()
        row.get_by_role("button", name="保存到目录", exact=True).click()
        try:
            page.get_by_text("已保存到所选目录", exact=False).wait_for(timeout=12000)
        except Exception:
            from release_dom import selector

            print(
                "save feedback",
                page.locator(selector(".feedback")).all_text_contents(),
                page.get_by_role("dialog").last.inner_text()[-480:],
                flush=True,
            )
            raise
        hashes = page.evaluate(
            """async()=>{const dir=await window.showDirectoryPicker(),h={};for await(const [name,file] of dir.entries()){const bytes=await (await file.getFile()).arrayBuffer();h[name]=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('')}return h}"""
        )
        assert hashes == {
            n: hashlib.sha256((folder / n).read_bytes()).hexdigest() for n in names
        }, hashes
        page.reload()
        ready(page)
        models(page)
        row = model_row(page, "NanoDet-Plus 416")
        row.get_by_role("button", name="使用中").wait_for()
        page.get_by_role("button", name="导入本地模型或指定下载地址").click()
        files = page.get_by_label("ONNX、标签、外置权重与可选 TFLite", exact=True)
        submit = page.get_by_role("button", name="校验并导入本地模型")
        files.set_input_files(str(folder / names[1]))
        submit.click()
        page.get_by_text("请选择配套的 ONNX 主模型以支持回退", exact=False).wait_for()
        has_yolo = all((folder / name).is_file() for name in ("yolo11n.onnx", "yolo11n.tflite"))
        if has_yolo:
            # This non-catalog import uses the YOLO class decoder and the real matching 640px pair.
            files.set_input_files(
                [str(folder / "yolo11n.onnx"), str(folder / "yolo11n.tflite")]
            )
            submit.click()
            page.get_by_text("当前使用 yolo11n.onnx。", exact=False).wait_for(timeout=60000)
            import tempfile

            with tempfile.TemporaryDirectory() as tmp:
                f = Path(tmp) / bad["name"]
                f.write_bytes(bad["buffer"])
                files.set_input_files([str(folder / "yolo11n.onnx"), str(f)])
                submit.click()
                page.get_by_text("TFLite 文件头无效", exact=False).wait_for(timeout=60000)
        assert not requests and not pageerrors, (requests, pageerrors)
        print(
            "Local pair upgrade, independent save, directory restore, missing ONNX passed. Optional custom pair exercised: " + str(has_yolo),
            flush=True,
        )
        (ROOT / "out/verification/litert-model-io.json").write_text(
            json.dumps(
                {
                    "verifiedFiles": sorted(hashes),
                    "restored": True,
                    "customInputs": 3 if has_yolo else 1,
                    "externalRequests": len(requests),
                    "fileDownloads": 2,
                    "pageErrors": pageerrors,
                },
                indent=2,
            )
            + "\n"
        )
        ctx.close()
        browser.close()


if __name__ == "__main__":
    main()
