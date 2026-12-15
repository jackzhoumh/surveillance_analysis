"""Verify structured GPU diagnostics across default Edge, Vulkan Edge, budget caps, CPU mode, RT-DETR fallback, and simulated browser states."""

from datetime import datetime, timezone
import json
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT, standalone_url
from release_dom import selector
from workflows import option, report_file

FIX = ROOT / "testing/fixtures/motion_20010203175531.mp4"
RTDETR = ROOT / "components/analysis/detection/models/rtdetr-v2-r50vd.onnx"
OUT = ROOT / "out/verification/gpu-diagnostics.json"


def browser_exe(pw):
    edge = Path("/usr/bin/microsoft-edge")
    if edge.exists():
        return str(edge), "edge"
    bundled = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"), None)
    return str(bundled or pw.chromium.executable_path), "chromium"


def run_batch(page):
    box=page.locator(selector(".task-box"))
    previous=box.get_attribute("data-task-id")
    page.get_by_role("button", name="开始运动侦测").click()
    try:
        page.wait_for_function("([s,id])=>{const e=document.querySelector(s);return e?.dataset.taskId && e.dataset.taskId!==id && ['failed','done'].includes(e.dataset.status)}",arg=[selector(".task-box"),previous],timeout=120000)
    except Exception:
        print(box.inner_text()[:1200],flush=True)
        raise
    assert box.get_attribute("data-status")=="done",box.inner_text()[:1200]
    gpu_cell_text = page.locator(selector(".telemetry-cell")).nth(2).inner_text()
    page.get_by_role("tab", name="事件", exact=True).click()
    doc = report_file(page)
    page.get_by_role("tab", name="区域与参数").click()
    return gpu_cell_text, doc


def open_settings_diag(page):
    page.get_by_role("button", name="高级配置", exact=True).click()
    card = page.get_by_role("region", name="本机 GPU 加速诊断")
    card.wait_for(timeout=10000)
    page.wait_for_function(
        "() => !document.querySelector('[aria-label=\"本机 GPU 加速诊断\"]')?.textContent?.includes('正在探测')",
        timeout=10000,
    )
    return card


def main():
    report = {"page_errors": [], "external_requests": []}
    with sync_playwright() as pw:
        exe, kind = browser_exe(pw)
        report["browser_kind"] = kind

        # 1. Default Edge/Chromium (NO Vulkan flag -> Linux no_adapter + hardware WebGL cue)
        b = pw.chromium.launch(
            executable_path=exe,
            headless=False,
            args=[],
            ignore_default_args=["--enable-unsafe-swiftshader", "--disable-field-trial-config"],
        )
        ctx = b.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True, offline=True)
        p = ctx.new_page()
        p.on("pageerror", lambda e: report["page_errors"].append("default:" + str(e)))
        ctx.on(
            "request",
            lambda r: report["external_requests"].append(r.url)
            if r.url.startswith(("http:", "https:"))
            else None,
        )
        p.goto(standalone_url(), wait_until="networkidle")
        p.get_by_role("tab", name="数据包").wait_for()

        # Verify offline help includes Vulkan / GPU diagnostic guidance across both task & settings chapters
        p.get_by_role("button", name="打开离线帮助").click()
        p.get_by_label("检索离线帮助").fill("Vulkan")
        help_dialog = p.get_by_role("dialog")
        assert "非安全上下文" in help_dialog.inner_text(), help_dialog.inner_text()
        help_dialog.get_by_role("button", name="外观、语言与高级配置").click()
        assert "enable-vulkan" in help_dialog.inner_text(), help_dialog.inner_text()
        help_dialog.locator(".ant-modal-close").click()
        help_dialog.wait_for(state="hidden")

        # Check Settings diagnostic card in default Linux browser
        card = open_settings_diag(p)
        default_card_text = card.inner_text()
        assert "未就绪" in default_card_text, default_card_text
        assert "Vulkan" in default_card_text, default_card_text
        assert "WebCodecs" in default_card_text, default_card_text
        # Test Re-check button works
        card.get_by_role("button", name="重新检测").click()
        p.wait_for_timeout(300)
        assert "Vulkan" in card.inner_text()
        # Test live draft warning for CPU-only and tight budget
        option(p, p.get_by_label("分析模式"), "仅 CPU 模式")
        assert "已禁用" in card.inner_text() and "仅 CPU" in card.inner_text(), card.inner_text()
        option(p, p.get_by_label("分析模式"), "混合运行模式")
        mem = p.get_by_label("批量分析内存预算", exact=True)
        mem.fill("200")
        mem.press("Tab")
        assert "内存预算" in card.inner_text() and "低于启用 GPU" in card.inner_text(), card.inner_text()
        p.get_by_role("dialog").locator(".ant-modal-close").click()

        # Run batch analysis in default browser (no Vulkan) -> should report no_adapter & 未启 Vulkan
        p.get_by_label("选择本地录像").set_input_files(str(FIX))
        p.get_by_text("索引就绪", exact=False).first.wait_for()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()
        gpu_text, doc = run_batch(p)
        diag = doc["resources"]["gpuDiagnostics"]
        assert diag["motion"]["code"] == "no_adapter", diag
        assert diag["inference"]["code"] == "no_adapter", diag
        assert "未启 Vulkan" in gpu_text or "无可用适配器" in gpu_text, gpu_text

        # Hover over GPU card past 1s threshold to verify tooltip includes full guidance
        p.clock.install(time=datetime(2026, 12, 9, tzinfo=timezone.utc))
        p.clock.pause_at(datetime(2026, 12, 9, 0, 0, 2, tzinfo=timezone.utc))
        gpu_cell = p.locator(selector(".telemetry-cell")).nth(2)
        gpu_cell.dispatch_event("pointerover", {"pointerType": "mouse"})
        p.clock.run_for(1050)
        tip = p.locator(".ant-tooltip:not(.ant-tooltip-hidden) [role=tooltip]").inner_text()
        assert "Vulkan" in tip, tip
        p.keyboard.press("Escape")
        p.clock.run_for(200)

        # Open <details> and verify GPU diagnostic summary line is present
        p.locator(selector(".task-box details summary")).click()
        details_text = p.locator(selector(".task-box details")).inner_text()
        assert "GPU 诊断" in details_text and "Vulkan" in details_text, details_text

        # Switch to English and check Settings GPU card localization
        p.get_by_role("button", name="切换界面语言").click()
        p.clock.run_for(200)
        p.get_by_role("button", name="Advanced Settings").click()
        en_card = p.get_by_role("region", name="Local GPU Diagnostics")
        en_card.wait_for(timeout=10000)
        en_text = en_card.inner_text()
        assert "Vulkan" in en_text and "WebCodecs" in en_text, en_text
        p.get_by_role("dialog").locator(".ant-modal-close").click()
        report["default_no_vulkan"] = {
            "gpu_cell": gpu_text.replace("\n", " | "),
            "motion_diag": diag["motion"],
            "inference_diag": diag["inference"],
            "tooltip_mentions_vulkan": "Vulkan" in tip,
            "english_card_ok": True,
        }
        ctx.close()

        # 1b. Simulated insecure_context and api_unsupported in Settings modal
        for sim_name, init_js, expected_zh in [
            (
                "insecure_context",
                "Object.defineProperty(window, 'isSecureContext', {value: false, configurable: true});",
                "非安全上下文",
            ),
            (
                "api_unsupported",
                "Object.defineProperty(navigator, 'gpu', {value: undefined, configurable: true});",
                "未暴露 WebGPU",
            ),
        ]:
            c2 = b.new_context(viewport={"width": 1440, "height": 900}, offline=True)
            c2.add_init_script(init_js)
            p2 = c2.new_page()
            p2.goto(standalone_url(), wait_until="networkidle")
            p2.get_by_role("tab", name="数据包").wait_for()
            card2 = open_settings_diag(p2)
            txt2 = card2.inner_text()
            assert expected_zh in txt2, (sim_name, txt2)
            report["simulated_" + sim_name] = txt2.splitlines()[:3]
            c2.close()
        b.close()

        # 2. Vulkan-enabled Edge/Chromium -> ready (physical NVIDIA GPU), disabled_by_user, budget_exceeded, and RT-DETR operator_fallback
        b2 = pw.chromium.launch(
            executable_path=exe,
            headless=False,
            args=["--enable-features=Vulkan"],
            ignore_default_args=["--enable-unsafe-swiftshader", "--disable-field-trial-config"],
        )
        ctx2 = b2.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True, offline=True)
        p = ctx2.new_page()
        p.on("pageerror", lambda e: report["page_errors"].append("vulkan:" + str(e)))
        ctx2.on(
            "request",
            lambda r: report["external_requests"].append(r.url)
            if r.url.startswith(("http:", "https:"))
            else None,
        )
        p.goto(standalone_url(), wait_until="networkidle")
        p.get_by_role("tab", name="数据包").wait_for()

        card = open_settings_diag(p)
        vk_card_text = card.inner_text()
        assert "可用" in vk_card_text and "WebGPU" in vk_card_text, vk_card_text
        gpu_rows = card.locator(selector(".gpu-adapter-row"))
        detected_gpus = [gpu_rows.nth(i).get_attribute("data-gpu-id") for i in range(gpu_rows.count())]
        if len(detected_gpus) >= 2:
            # Ranking reflects the benchmark, independently of the vendor or power preference.
            first_row_text = gpu_rows.nth(0).inner_text()
            assert "#1" in first_row_text and "最强" in first_row_text, first_row_text
        p.get_by_role("dialog").locator(".ant-modal-close").click()

        p.get_by_label("选择本地录像").set_input_files(str(FIX))
        p.get_by_text("索引就绪", exact=False).first.wait_for()
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()

        # 2a. Auto GPU run (default gpuSelection='all': loads all physical GPUs with strongest first)
        gpu_text_vk, doc_vk = run_batch(p)
        assert doc_vk["resources"]["gpuDiagnostics"]["motion"]["code"] == "ready", doc_vk["resources"]
        assert doc_vk["resources"]["gpuDiagnostics"]["inference"]["code"] == "ready", doc_vk["resources"]
        assert doc_vk["resources"]["telemetry"]["peakVramBytes"] > 0, doc_vk["resources"]
        loaded_all = doc_vk["resources"].get("loadedGpus", [])
        assert len(loaded_all) >= 1, doc_vk["resources"]
        if len(detected_gpus) >= 2:
            assert len(loaded_all) == len(detected_gpus), (loaded_all, detected_gpus)
            assert loaded_all[0]["id"] == detected_gpus[0], (loaded_all, detected_gpus)
            assert doc_vk["resources"]["inferenceWorkers"] == len(detected_gpus), doc_vk["resources"]
            # Switch to 'strongest' only -> loads only rank #1 GPU
            p.get_by_role("button", name="高级配置").click()
            option(p, p.get_by_label("WebGPU 显卡加载", exact=True), "仅性能最强 GPU（自动优先）")
            p.get_by_role("button", name="应用并保存").click()
            _, doc_strongest = run_batch(p)
            loaded_strongest = doc_strongest["resources"].get("loadedGpus", [])
            assert len(loaded_strongest) == 1 and loaded_strongest[0]["id"] == detected_gpus[0], loaded_strongest
            # Switch specifically to the 2nd GPU (e.g. Intel iGPU) -> loads only 2nd GPU
            p.get_by_role("button", name="高级配置").click()
            card_sw = p.get_by_role("region", name="本机 GPU 加速诊断")
            second_label = card_sw.locator(selector(".gpu-adapter-row")).nth(1).locator(selector(".gpu-adapter-name")).inner_text()
            second_name = second_label.split(" ", 1)[1] if " " in second_label else second_label
            option(p, p.get_by_label("WebGPU 显卡加载", exact=True), f"仅 {second_name}（#2）")
            p.get_by_role("button", name="应用并保存").click()
            _, doc_second = run_batch(p)
            loaded_second = doc_second["resources"].get("loadedGpus", [])
            assert len(loaded_second) == 1 and loaded_second[0]["id"] == detected_gpus[1], loaded_second
            # Restore back to default 'all'
            p.get_by_role("button", name="高级配置").click()
            option(p, p.get_by_label("WebGPU 显卡加载", exact=True), f"全部可用 GPU（默认 · 最强优先，共 {len(detected_gpus)} 张）")
            p.get_by_role("button", name="应用并保存").click()
            report["vulkan_multi_gpu"] = {
                "detected": detected_gpus,
                "default_all_loaded": [g["id"] for g in loaded_all],
                "strongest_only_loaded": [g["id"] for g in loaded_strongest],
                "switched_second_loaded": [g["id"] for g in loaded_second],
            }
        report["vulkan_auto"] = {
            "backends": doc_vk["backends"],
            "diagnostics": doc_vk["resources"]["gpuDiagnostics"],
            "loaded_gpus": [g["label"] for g in loaded_all],
            "peak_vram_mib": round(doc_vk["resources"]["telemetry"]["peakVramBytes"] / 1048576, 1),
        }

        # 2b. User disabled GPU (CPU Only)
        p.get_by_role("button", name="高级配置").click()
        option(p, p.get_by_label("分析模式"), "仅 CPU 模式")
        p.get_by_role("button", name="应用并保存").click()
        gpu_text_cpu, doc_cpu = run_batch(p)
        assert doc_cpu["resources"]["gpuDiagnostics"]["motion"]["code"] == "disabled_by_user", doc_cpu["resources"]
        assert doc_cpu["resources"]["gpuDiagnostics"]["inference"]["code"] == "disabled_by_user", doc_cpu["resources"]
        assert "仅 CPU（已设）" in gpu_text_cpu, gpu_text_cpu
        report["vulkan_cpu_only"] = {
            "gpu_cell": gpu_text_cpu.replace("\n", " | "),
            "diagnostics": doc_cpu["resources"]["gpuDiagnostics"],
        }

        # 2c. Tight memory budget forces GPU off -> budget_exceeded (fixture 320x180 needs ~261 MiB CPU, ~342 MiB GPU)
        p.get_by_role("button", name="高级配置").click()
        option(p, p.get_by_label("分析模式"), "混合运行模式")
        mem = p.get_by_label("批量分析内存预算", exact=True)
        mem.fill("300")
        mem.press("Tab")
        p.get_by_role("button", name="应用并保存").click()
        gpu_text_budget, doc_budget = run_batch(p)
        assert doc_budget["resources"]["gpuDiagnostics"]["motion"]["code"] == "budget_exceeded", doc_budget["resources"]
        assert doc_budget["resources"]["gpuDiagnostics"]["inference"]["code"] == "budget_exceeded", doc_budget["resources"]
        assert "内存预算不足" in gpu_text_budget, gpu_text_budget
        report["vulkan_budget_exceeded"] = {
            "gpu_cell": gpu_text_budget.replace("\n", " | "),
            "diagnostics": doc_budget["resources"]["gpuDiagnostics"],
        }

        # Reset budget back to 0 and test RT-DETRv2 operator_fallback if local model exists
        p.get_by_role("button", name="高级配置").click()
        mem = p.get_by_label("批量分析内存预算", exact=True)
        mem.fill("0")
        mem.press("Tab")
        p.get_by_role("button", name="应用并保存").click()
        if RTDETR.exists():
            p.get_by_role("button", name="模型", exact=True).click()
            row = p.locator(selector(".model-row") + '[data-group="rtdetr-v2-r50vd"]')
            nxt = p.get_by_role("button", name="下一页模型")
            for _ in range(20):
                if row.count():
                    break
                if nxt.count() and nxt.is_enabled():
                    nxt.click()
            row.wait_for()
            fp32 = row.get_by_role("group", name="模型量化版本").get_by_role("button").filter(has_text="FP32")
            if fp32.count() and fp32.first.get_attribute("aria-pressed") != "true":
                fp32.first.click()
            with p.expect_file_chooser() as chooser:
                row.get_by_role("button", name="从磁盘使用").click()
            chooser.value.set_files(str(RTDETR))
            p.get_by_text("模型已启用 · 仅本次会话", exact=True).wait_for(timeout=60000)
            p.get_by_role("dialog").locator(".ant-modal-close").click()
            # Keep minimum=0, interval=2s for fast RT-DETR verification
            iv = p.get_by_role("spinbutton", name="采样间隔（秒）")
            iv.fill("2")
            iv.press("Tab")
            _, doc_rtdetr = run_batch(p)
            assert doc_rtdetr["resources"]["gpuDiagnostics"]["motion"]["code"] == "device_affinity_cpu", doc_rtdetr["resources"]
            assert doc_rtdetr["resources"]["gpuDiagnostics"]["inference"]["code"] == "operator_fallback", doc_rtdetr["resources"]
            assert doc_rtdetr["resources"].get("deviceAffinity") == "cpu", doc_rtdetr["resources"]
            report["vulkan_rtdetr_fallback"] = {
                "backends": doc_rtdetr["backends"],
                "diagnostics": doc_rtdetr["resources"]["gpuDiagnostics"],
            }

        ctx2.close()
        b2.close()

    assert not report["page_errors"] and not report["external_requests"], report
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
