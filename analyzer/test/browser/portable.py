"""Copy just one HTML into an empty directory, disconnect, and exercise it in two browsers."""

from release_dom import browser_js
import json, shutil, tempfile
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT, launch
from workflows import report_file


def main():
    report = {}
    with tempfile.TemporaryDirectory() as directory, sync_playwright() as pw:
        for i, path in enumerate(
            ("index.html", "dist/index.html", "dist/surveillance_analysis.html")
        ):
            isolated = Path(directory) / str(i)
            isolated.mkdir()
            standalone = isolated / Path(path).name
            shutil.copyfile(ROOT / path, standalone)
            assert len(list(isolated.iterdir())) == 1
            for family in ("Chromium", "Firefox"):
                b = (
                    launch(pw)
                    if family == "Chromium"
                    else pw.firefox.launch(
                        executable_path=str(
                            next((ROOT / "out/browsers").glob("firefox-*/firefox/firefox"))
                        )
                    )
                )
                c = b.new_context(accept_downloads=True, viewport={"width": 1366, "height": 768})
                c.set_offline(True)
                p = c.new_page()
                requests = []
                errors = []
                c.on(
                    "request",
                    lambda r: (
                        requests.append(r.url.split(":", 1)[0])
                        if (
                            r.url.startswith(("https:", "http:"))
                            or r.url.startswith("file:")
                            and r.url != standalone.as_uri()
                        )
                        else None
                    ),
                )
                p.on("pageerror", lambda e: errors.append(str(e)))
                p.goto(standalone.as_uri())
                p.wait_for_load_state("networkidle")
                p.get_by_label("选择本地录像").set_input_files(
                    str(next((ROOT / "testing/fixtures").glob("*.mp4")))
                )
                p.get_by_text("索引就绪", exact=False).first.wait_for(timeout=45000)
                p.wait_for_function(
                    browser_js("document.querySelector('.picture canvas').dataset.pts==='0'")
                )
                p.get_by_role("tab", name="区域与参数").click()
                p.get_by_role("button", name="居中添加").click()
                p.get_by_role("button", name="开始运动侦测").click()
                p.get_by_text("分析完成", exact=True).wait_for(timeout=60000)
                p.get_by_role("tab", name="事件", exact=True).click()
                doc = report_file(p)
                cores = p.evaluate("navigator.hardwareConcurrency || 1")
                assert doc["snapshot"]["params"]["maxCpuCores"] == 0 and doc["resources"]["cpuLimit"] == max(cores - 3, 1)
                assert doc["events"], (family, doc.get("backends"))
                assert not requests and not errors, (requests, errors)
                report.setdefault(family, {"copies": {}})["copies"][path] = {
                    "version": b.version,
                    "scheme": "file",
                    "other_file_or_http_requests": requests,
                    "page_errors": errors,
                    "events": len(doc["events"]),
                    "backends": doc["backends"],
                }
                report[family].update(report[family]["copies"][path])
                c.close()
                b.close()
                print(path, family, "passed", flush=True)
    (ROOT / "out/verification/portable.json").write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n"
    )


if __name__ == "__main__":
    main()
