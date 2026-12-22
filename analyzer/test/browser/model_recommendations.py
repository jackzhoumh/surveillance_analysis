"""Verify merged model recommendations, all 8 metadata fields, 5 sort modes, table view, and responsiveness."""

import json
import time
from playwright.sync_api import sync_playwright
from recording import ROOT, launch, standalone_url
from release_dom import selector
from workflows import option

OUT = ROOT / "out/verification/model-recommendations.json"


def main():
    report = {"page_errors": [], "external_requests": []}
    with sync_playwright() as pw:
        browser = launch(pw)
        ctx = browser.new_context(viewport={"width": 1440, "height": 900}, accept_downloads=True)
        ctx.set_offline(True)
        page = ctx.new_page()
        page.on("pageerror", lambda e: report["page_errors"].append(str(e)))
        ctx.on(
            "request",
            lambda r: report["external_requests"].append(r.url)
            if r.url.startswith(("http:", "https:"))
            else None,
        )
        page.goto(standalone_url(), wait_until="networkidle")
        page.get_by_role("tab", name="数据包").wait_for()

        # Open Models modal
        page.get_by_role("button", name="模型", exact=True).click()
        page.locator(selector(".model-row")).first.wait_for()
        page.wait_for_timeout(250)

        # 1. Verify all 8 metadata fields are directly visible on the first card (no hover needed)
        first_card = page.locator(selector(".model-row")).first
        card_text = first_card.inner_text()
        for token in (
            "NanoDet-Plus",
            "架构",
            "精度",
            "计算量",
            "CPU",
            "GPU",
            "核心定位",
            "特点",
            "INT8",
            "FP32",
            "MB",
            "G",
        ):
            assert token in card_text, (token, card_text)
        report["card_fields_verified"] = True

        # 2. Verify merged quantization switching on the same card (INT8 <-> FP32)
        fp32_btn = (
            first_card.get_by_role("group", name="模型量化版本")
            .get_by_role("button")
            .filter(has_text="FP32")
        )
        fp32_btn.click()
        assert first_card.locator("strong").inner_text() == "NanoDet-Plus 416"
        assert "3.80 MB" in first_card.inner_text()
        int8_btn = (
            first_card.get_by_role("group", name="模型量化版本")
            .get_by_role("button")
            .filter(has_text="INT8")
        )
        int8_btn.click()
        assert first_card.locator("strong").inner_text() == "NanoDet-Plus 416 INT8"
        report["quant_toggle_verified"] = True

        # Capture desktop card view screenshot
        page.screenshot(path=str(ROOT / "out/verification/models-cards-1440.png"))

        # 3. Verify all 5 sort modes and CPU vs GPU distinction
        sort_box = page.get_by_label("推荐模型排序方式")
        sort_results = {}
        for label, expected_first, expected_second in [
            ("精度最高", "dfine-x", "yolo26x"),
            ("体积最小", "nanodet-plus-416", "yolov10n"),
            ("CPU 延迟/计算量最低", "nanodet-plus-416", "yolov10n"),
            ("GPU 延迟/计算量最低", "nanodet-plus-416", "yolo11n"),
            ("综合推荐", "nanodet-plus-416", "yolo26x"),
        ]:
            option(page, sort_box, label)
            page.wait_for_timeout(150)
            groups = [
                page.locator(selector(".model-row")).nth(i).get_attribute("data-group")
                for i in range(min(3, page.locator(selector(".model-row")).count()))
            ]
            names = [
                page.locator(selector(".model-row")).nth(i).locator("strong").inner_text()
                for i in range(min(3, page.locator(selector(".model-row")).count()))
            ]
            assert groups[0] == expected_first and groups[1] == expected_second, (label, groups, names)
            if label == "CPU 延迟/计算量最低":
                assert "INT8" in names[1], names
            if label == "GPU 延迟/计算量最低":
                # Equal latency: FP32 preferred since FP16 shaders need optional shader-f16.
                assert "FP16" not in names[1] and "INT8" not in names[1], names
            sort_results[label] = {"groups": groups, "names": names}
        report["sort_modes"] = sort_results

        # 4. Switch to Comparison Table view and verify all 30 models & all 8 columns
        page.get_by_text("参数对比表", exact=True).click()
        page.locator(".ant-table-tbody tr.ant-table-row").first.wait_for()
        rows = page.locator(".ant-table-tbody tr.ant-table-row")
        assert rows.count() == 30, rows.count()
        agpl_rows = rows.filter(has_text="AGPL-3.0")
        assert agpl_rows.count() == 15
        assert agpl_rows.get_by_role("button", name="下载并使用").count() == 15
        assert agpl_rows.get_by_role("link", name="ONNX 上游").count() == 15
        assert agpl_rows.get_by_role("button", name="从磁盘使用").count() == 15
        headers = " | ".join(page.locator(".ant-table-thead th").all_inner_texts())
        for col in ("模型与量化", "系列", "架构", "大小", "精度", "计算量", "延迟", "核心定位", "特点", "操作"):
            assert col in headers, (col, headers)
        option(page, sort_box, "精度最高")
        page.locator(".ant-select-dropdown:visible").wait_for(state="hidden", timeout=5000)
        page.wait_for_timeout(150)
        assert "D-FINE-X" in rows.first.inner_text()
        # Verify right-pinned Actions column button is directly visible inside the modal viewport without horizontal scroll!
        first_action_btn = rows.first.get_by_role("button", name="下载并使用")
        assert first_action_btn.is_visible()
        btn_box = first_action_btn.bounding_box()
        tbl_box = page.locator(selector(".model-table-wrap")).bounding_box()
        assert btn_box and tbl_box and btn_box["x"] + btn_box["width"] <= tbl_box["x"] + tbl_box["width"] + 2, (
            btn_box,
            tbl_box,
        )
        page.screenshot(path=str(ROOT / "out/verification/models-table-1440.png"))
        report["table_rows"] = rows.count()
        report["table_actions_pinned_visible"] = True

        # 4b. Verify visible-first priority verification & session cache speed against the real 3.2 GB local model folder
        page.get_by_text("卡片视图", exact=True).click()
        option(page, sort_box, "综合推荐")
        page.locator(selector(".model-row")).first.wait_for()
        folder = ROOT / "components/analysis/detection/models"
        if (folder / "yolo26x.onnx").is_file() and (folder / "yolo26x-fp16.onnx").is_file():
            t0 = time.perf_counter()
            page.get_by_label("选择只读模型文件夹").set_input_files(str(folder))
            # YOLO26x is on page 1 (alphabetically near the very end of the 3.2 GB folder!).
            # With visible-first priority + Web Crypto SHA-256, it must become enabled quickly!
            yolo26_row = page.locator(selector(".model-row") + '[data-group="yolo26x"]')
            yolo26_row.get_by_role("button", name="启用", exact=True).wait_for(timeout=15000)
            first_visible_ms = round((time.perf_counter() - t0) * 1000, 1)
            # Wait briefly or close and reopen immediately to verify instant session-cache hit on reopen!
            page.get_by_role("dialog").locator(".ant-modal-close").click()
            t1 = time.perf_counter()
            page.get_by_role("button", name="模型", exact=True).click()
            yolo26_row.get_by_role("button", name="启用", exact=True).wait_for(timeout=5000)
            reopen_cached_ms = round((time.perf_counter() - t1) * 1000, 1)
            report["local_dir_visible_first_ms"] = first_visible_ms
            report["local_dir_reopen_cached_ms"] = reopen_cached_ms
            assert first_visible_ms < 8000, f"Visible page 1 model took too long: {first_visible_ms}ms"
            assert reopen_cached_ms < 1500, f"Reopen cached modal took too long: {reopen_cached_ms}ms"
            page.get_by_role("button", name="清除模型目录").click()

        # 5. Switch back to cards and verify English locale & narrow viewport (390px)
        page.get_by_text("卡片视图", exact=True).click()
        page.locator(selector(".model-row")).first.wait_for()
        page.get_by_role("dialog").locator(".ant-modal-close").click()
        page.get_by_role("button", name="切换界面语言").click()
        page.get_by_role("button", name="Models", exact=True).click()
        page.locator(selector(".model-row")).first.wait_for()
        en_text = page.locator(selector(".model-row")).first.inner_text()
        for tok in ("Arch", "mAP", "FLOPs", "Role", "Notes"):
            assert tok in en_text, (tok, en_text)
        page.set_viewport_size({"width": 390, "height": 660})
        page.wait_for_timeout(250)
        assert page.locator(selector(".model-row")).count() == 2
        page.screenshot(path=str(ROOT / "out/verification/models-cards-390-en.png"))
        report["en_and_narrow_verified"] = True

        ctx.close()
        browser.close()

    assert not report["page_errors"] and not report["external_requests"], report
    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps(report, ensure_ascii=False, indent=2), flush=True)


if __name__ == "__main__":
    main()
