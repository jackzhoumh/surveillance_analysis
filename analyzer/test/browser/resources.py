"""Test analysis-only resource budgets, migration, partial events and cache-free model switches."""

from release_dom import browser_js, selector
import argparse, hashlib, json, os, threading, tempfile, shutil
from pathlib import Path
from http.server import ThreadingHTTPServer, SimpleHTTPRequestHandler
from functools import partial
from playwright.sync_api import sync_playwright
from recording import ROOT, launch, standalone_url, standalone_path, real_recording
from workflows import report_file, option


def configure(p, threads, memory, backend="仅 CPU 模式"):
    p.get_by_role("button", name="高级配置").click()
    option(p, p.get_by_label("分析模式"), backend)
    for key, v in [("CPU 数上限（逻辑核）", threads), ("批量分析内存预算", memory)]:
        f = p.get_by_label(key, exact=True)
        f.fill(str(v))
        f.press("Tab")
    p.get_by_role("button", name="应用并保存").click()


def run(p):
    p.get_by_role("button", name="开始运动侦测").click()
    p.get_by_text("分析完成", exact=True).wait_for(timeout=70000)
    p.get_by_role("tab", name="事件", exact=True).click()
    doc = report_file(p)
    p.get_by_role("tab", name="区域与参数").click()
    return doc


class Isolated(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "require-corp")
        super().end_headers()

    def log_message(self, *args):
        pass


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--recording")
    ap.add_argument(
        "--out", type=Path, default=ROOT / "out/verification/resources.json"
    )
    args = ap.parse_args()
    with standalone_path().open("rb") as f:
        result = {
            "releaseSha256": hashlib.file_digest(f, "sha256").hexdigest(),
            "cpuBudgetMatrix": [],
        }
    fixture = next((ROOT / "testing/fixtures").glob("*.mp4"))
    with sync_playwright() as pw:
        b = launch(pw)
        c = b.new_context(accept_downloads=True)
        c.set_offline(True)
        p = c.new_page()
        p.goto(standalone_url())
        p.get_by_label("选择本地录像").set_input_files(str(fixture))
        p.get_by_text("索引就绪", exact=False).first.wait_for()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()
        host_cores = int(p.evaluate("navigator.hardwareConcurrency || 1"))
        expected_default_conc = max(host_cores - 3, 1)
        assert p.get_by_role("spinbutton", name="采样间隔（秒）").input_value() == ""
        assert (
            p.get_by_role(
                "spinbutton", name="最小确认时长（秒）", exact=True
            ).input_value()
            == "0.5"
        )
        assert p.get_by_role("spinbutton", name="并发分片数").count() == 0
        reference = None
        for threads, mem in [(0, 0), (1, 384), (2, 512), (0, 384)]:
            configure(p, threads, mem)
            doc = run(p)
            stats = p.locator(selector(".task-box")).inner_text()
            assert not doc["errors"], stats
            key = [(r["start"], r["end"]) for r in doc["events"]]
            assert key
            if reference is None:
                reference = key
            assert key == reference
            resource = doc["resources"]
            assert (resource["peakCpuPermits"] <= resource["cpuLimit"]) and (
                not mem or resource["accounted"] <= mem * 1048576
            )
            if threads == 1:
                assert resource["cpuLimit"] == 1 and resource["peakCpuPermits"] == 1
            result[str((threads, mem))] = resource
        configure(p, 1, 1)
        p.get_by_role("button", name="开始运动侦测").click()
        p.get_by_role("alert").filter(has_text="预算不足").wait_for()
        assert p.locator(selector(".picture canvas")).get_attribute("data-pts") == "0"
        result["too_small_rejected_before_dispatch"] = True
        c.close()

        for cores in (1, 2, 4, 8, 24):
            ctx = b.new_context(offline=True, accept_downloads=True)
            ctx.add_init_script(
                f"Object.defineProperty(navigator,'hardwareConcurrency',{{value:{cores},configurable:true}})"
            )
            p = ctx.new_page()
            p.goto(standalone_url())
            p.get_by_label("选择本地录像").set_input_files(str(fixture))
            p.get_by_text("索引就绪", exact=False).first.wait_for()
            p.get_by_role("tab", name="区域与参数").click()
            p.get_by_role("button", name="居中添加").click()
            for cap in (0, 7):
                configure(p, cap, 0)
                doc = run(p)
                res = doc["resources"]
                expected = min(cap or cores, max(1, cores - 3))
                assert (
                    res["cpuLimit"] == expected and res["peakCpuPermits"] <= expected
                ), res
                result["cpuBudgetMatrix"].append(
                    {
                        "visibleCores": cores,
                        "configuredCap": cap,
                        "effectiveCap": res["cpuLimit"],
                        "peakCpuPermits": res["peakCpuPermits"],
                    }
                )
                assert [(e["start"], e["end"]) for e in doc["events"]] == reference
            ctx.close()

        # Main-thread event-loop responsiveness & live UI interaction during active multi-shard detection.
        c = b.new_context(accept_downloads=True)
        c.set_offline(True)
        p = c.new_page()
        p.goto(standalone_url())
        p.get_by_label("选择本地录像").set_input_files(str(fixture))
        p.get_by_text("索引就绪", exact=False).first.wait_for()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()
        p.evaluate("""() => {
      window.__uiProbe = {ticks: 0, maxGapMs: 0, last: performance.now(), stop: false};
      const step = () => {
        if (window.__uiProbe.stop) return;
        const now = performance.now();
        const gap = now - window.__uiProbe.last;
        window.__uiProbe.last = now;
        window.__uiProbe.ticks++;
        if (gap > window.__uiProbe.maxGapMs) window.__uiProbe.maxGapMs = gap;
        setTimeout(step, 40);
      };
      setTimeout(step, 40);
    }""")
        p.get_by_role("button", name="开始运动侦测").click()
        # Perform real interactive UI operations while detection is running.
        p.get_by_role("tab", name="数据包").click()
        p.get_by_role("tab", name="事件", exact=True).click()
        p.get_by_role("button", name="高级配置").click()
        p.get_by_role("dialog").locator(".ant-modal-close").click()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_text("分析完成", exact=True).wait_for(timeout=70000)
        probe_stats = p.evaluate(
            "() => { window.__uiProbe.stop = true; return {ticks: window.__uiProbe.ticks, maxGapMs: Math.round(window.__uiProbe.maxGapMs)}; }"
        )
        assert probe_stats["ticks"] >= 2, probe_stats
        assert probe_stats["maxGapMs"] < 1500, probe_stats
        result["main_thread_responsiveness"] = probe_stats
        c.close()
        if args.recording or os.getenv("SURVEILLANCE_TEST_VIDEO"):
            c = b.new_context(accept_downloads=True)
            c.set_offline(True)
            p = c.new_page()
            p.goto(standalone_url())
            p.get_by_label("选择本地录像").set_input_files(
                str(real_recording(args.recording))
            )
            p.get_by_text("索引就绪", exact=False).first.wait_for(timeout=90000)
            p.get_by_role("tab", name="区域与参数").click()
            p.get_by_role("button", name="居中添加").click()
            p.get_by_label("最小确认时长（秒）", exact=True).fill("0")
            p.get_by_label("最小确认时长（秒）", exact=True).press("Tab")
            p.get_by_role("button", name="开始运动侦测").click()
            p.wait_for_function(
                browser_js(
                    "Number((document.querySelector('.progress-text')?.textContent.match(/(\\d+) 个事件/)||[])[1])>0"
                ),
                timeout=120000,
            )
            p.get_by_role("button", name="模型", exact=True).click()
            p.evaluate(
                "Object.defineProperty(window,'showDirectoryPicker',{value:undefined,configurable:true})"
            )
            p.locator(selector(".model-row")).filter(
                has_text="NanoDet-Plus 416 INT8"
            ).get_by_role("button", name="保存到目录").click()
            p.get_by_role("link", name="另存为 nanodet-int8.onnx").wait_for()
            assert (
                p.locator(selector(".task-box"))
                .get_by_role("button", name="取消检测")
                .is_enabled()
            )
            result["save_does_not_cancel_batch"] = True
            row = p.locator(selector(".model-row") + '[data-group="nanodet-plus-416"]')
            row.get_by_role("group", name="模型量化版本").get_by_role("button").filter(
                has_text="FP32"
            ).click()
            with p.expect_file_chooser() as chooser:
                row.get_by_role("button", name="从磁盘使用").click()
            chooser.value.set_files(
                str(ROOT / "components/analysis/detection/models/nanodet.onnx")
            )
            p.get_by_text("模型已启用 · 仅本次会话", exact=True).wait_for(timeout=50000)
            p.locator(".ant-modal-close").click()
            p.get_by_role("tab", name="事件", exact=True).click()
            doc = report_file(p)
            assert (
                doc["status"] == "cancelled"
                and doc["partial"]
                and doc["coverage"]
                and doc["events"]
            )
            assert doc["snapshot"]["model"]["id"] == "nanodet-int8"
            filtered = report_file(p, filtered=True)
            assert filtered["status"] == "cancelled" and len(filtered["events"]) == len(doc["events"])
            result["switch_cancellation"] = {
                "events": len(filtered["events"]),
                "truncated": sum(
                    e.get("truncatedEnd", False) or e.get("truncatedStart", False)
                    for e in doc["events"]
                ),
                "coverage_ranges": len(doc["coverage"]),
            }
            c.close()
        server = ThreadingHTTPServer(
            ("127.0.0.1", 0), partial(Isolated, directory=str(ROOT / "dist"))
        )
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            c = b.new_context(accept_downloads=True)
            p = c.new_page()
            p.goto(
                "http://127.0.0.1:"
                + str(server.server_port)
                + "/surveillance_analysis.html"
            )
            assert p.evaluate("crossOriginIsolated")
            p.get_by_label("选择本地录像").set_input_files(str(fixture))
            p.get_by_text("索引就绪", exact=False).first.wait_for()
            p.get_by_role("tab", name="区域与参数").click()
            p.get_by_role("button", name="居中添加").click()
            configure(p, 7, 1024)
            doc = run(p)
            assert doc["resources"]["peakCpuPermits"] <= doc["resources"]["cpuLimit"]
            result["isolated_wasm_threads"] = doc["backends"]
            c.close()
        finally:
            server.shutdown()
            b.close()
    args.out.parent.mkdir(exist_ok=True, parents=True)
    args.out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(result, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
