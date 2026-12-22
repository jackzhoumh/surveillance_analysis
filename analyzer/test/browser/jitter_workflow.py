"""Offline production-entry jitter parity and throughput, on an explicitly selected local recording."""

import argparse
import hashlib
import json
import statistics
import re
import subprocess
import tempfile
from pathlib import Path
from shutil import copyfile
from playwright.sync_api import sync_playwright
from gpu_selection import SOFTWARE_GPU_FLAGS, install_gpu_fixture
from recording import ROOT, standalone_path, standalone_url
from release_dom import selector
from workflows import option, report_file
from tracking_jitter_import import make_jitter_movie


def number(page, label, value):
    field = page.get_by_label(label, exact=True)
    field.fill(str(value))
    field.press("Tab")


def make_chroma_movie(tmp):
    """A constant studio-range Y plane and a translated Cr texture."""
    size = 128
    side = size // 2
    path = tmp / "Chroma_20010203120000.mp4"
    y_and_cb = bytes([92]) * (size * size) + bytes([128]) * (side * side)
    with subprocess.Popen(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-f",
            "rawvideo",
            "-pixel_format",
            "yuv420p",
            "-video_size",
            f"{size}x{size}",
            "-framerate",
            "10",
            "-i",
            "-",
            "-c:v",
            "libx264",
            "-crf",
            "8",
            "-pix_fmt",
            "yuv420p",
            "-color_range",
            "tv",
            "-colorspace",
            "smpte170m",
            str(path),
        ],
        stdin=subprocess.PIPE,
    ) as proc:
        for n in range(60):
            shift = n % 2 if 10 <= n < 37 else 0
            cr = bytearray([128]) * (side * side)
            for y in range(19, 45):
                for x in range(19, 45):
                    cr[y * side + x + shift] = (
                        175 if (31 * x + 43 * y + 7 * x * y) % 97 < 49 else 82
                    )
            proc.stdin.write(y_and_cb + cr)
        proc.stdin.close()
        assert proc.wait() == 0
    return path


def configure_accelerator(page, mode, gpu_match=None):
    page.get_by_role("button", name="高级配置", exact=True).click()
    dialog = page.get_by_role("dialog", name="高级配置")
    combobox = page.get_by_role("combobox", name="分析模式")
    select = dialog.locator(".ant-select").filter(has=combobox)
    option(page, select, mode)
    if gpu_match and mode != "仅 CPU 模式":
        gpu = dialog.locator(".ant-select").filter(
            has=page.get_by_role("combobox", name="WebGPU 显卡加载")
        )
        gpu.click()
        options = page.locator(
            ".ant-select-dropdown:visible .ant-select-item-option-content"
        )
        options.filter(has_text=re.compile(gpu_match, re.I)).first.click()
    dialog.get_by_role("button", name="应用并保存", exact=True).click()
    dialog.wait_for(state="hidden")


def analyze(page, *, expect_empty=False):
    if expect_empty:
        from event_files import empty_task, observe_empty_task
        observe_empty_task(page)
    start = page.get_by_role("button", name="开始运动侦测")
    start.evaluate(
        """(button, selector) => {
      window.jitterResult = null;
      button.addEventListener('click', () => {
        const t = performance.now();
        const previous = document.querySelector(selector)?.dataset.taskId;
        let started = false;
        const observe = new MutationObserver(() => {
          const box = document.querySelector(selector);
          if (!box) return;
          const heading = box.querySelector('h3')?.textContent;
          const status = box.dataset.status;
          if (status === 'running' || status === 'cancelling' ||
              heading === '正在分析' || heading === '准备本地计算资源') started = true;
          if ((started || (box.dataset.taskId && previous !== box.dataset.taskId)) &&
              (status ? ['done','failed','cancelled'].includes(status) :
                !['准备本地计算资源','正在分析','正在停止，正在整理已检测结果','正在汇总结果'].includes(heading))) {
            observe.disconnect();
            requestAnimationFrame(()=>window.jitterResult={heading,seconds:(performance.now()-t)/1000});
          }
        });
        observe.observe(document.body,{subtree:true,childList:true,characterData:true,attributes:true});
      },{once:true,capture:true});
    }""",
        selector(".task-box"),
    )
    start.click()
    try:
        for _ in range(18):
            try:
                page.wait_for_function("window.jitterResult !== null", timeout=10000)
                break
            except Exception:
                box = page.locator(selector(".task-box"))
                print(
                    "waiting",
                    box.inner_text()[:380] if box.count() else "preparing",
                    flush=True,
                )
        else:
            raise TimeoutError("No terminal jitter result")
        result = page.evaluate("window.jitterResult")
        assert result["heading"] == "分析完成", result
    except Exception:
        print(page.locator("body").inner_text()[-5000:], flush=True)
        raise
    elapsed = result["seconds"]
    page.get_by_role("tab", name="事件", exact=True).click()
    doc = empty_task(page) if expect_empty else report_file(page)
    assert not doc["partial"] and not doc["errors"], doc["errors"]
    page.get_by_role("tab", name="区域与参数").click()
    return elapsed, doc


def setup_regions(page, dimensions, count, size, fixture, chroma=False):
    positions = [(20, 35), (40, 35), (65, 35), (30, 62), (58, 62)]
    for i in range(count):
        page.get_by_role("button", name="居中添加").click()
        x, y = positions[i]
        coords = (
            (15.5, 15.5, 22, 22)
            if fixture
            else (
                x,
                y,
                round(100 * size / dimensions[0], 2),
                round(100 * size / dimensions[1], 2),
            )
        )
        if chroma:
            coords = (25, 25, 50, 50)
            page.get_by_label("区域名称").fill("色度纹理" if i == 0 else "高占比")
        for label, value in zip(("左边距", "上边距", "区域宽度", "区域高度"), coords):
            number(page, label, value)
        summary = page.locator(selector(".roi-params-box summary"))
        if not summary.evaluate("n=>n.parentElement.open"):
            summary.click()
        option(page, page.get_by_label("检测模式", exact=True), "小框像素抖动/碰撞")
        if chroma:
            number(page, "碰撞阈值 (px)", 4)
            if i != 0:
                number(page, "最小变化像素占比 (%)", 100)


def main():
    parser = argparse.ArgumentParser()
    input_kind = parser.add_mutually_exclusive_group()
    input_kind.add_argument("--recording", type=Path)
    input_kind.add_argument(
        "--color", action="store_true", help="Use the equal-luma chroma fixture"
    )
    parser.add_argument("--frames", type=int, default=180)
    parser.add_argument("--repeats", type=int, default=1)
    parser.add_argument("--out", type=Path)
    browser_mode = parser.add_mutually_exclusive_group()
    browser_mode.add_argument("--physical", action="store_true")
    browser_mode.add_argument("--firefox", action="store_true")
    browser_mode.add_argument(
        "--simulated-gpu",
        action="store_true",
        help="Exercise the WebGPU path via SwiftShader",
    )
    parser.add_argument("--require-gpu", action="store_true")
    parser.add_argument("--multi", action="store_true")
    parser.add_argument("--mixed", action="store_true")
    parser.add_argument(
        "--full",
        action="store_true",
        help="Import the original recording including its container and PTS",
    )
    parser.add_argument("--interval", type=float, default=0)
    parser.add_argument(
        "--grayscale",
        action="store_true",
        help="Transcode a separate limited-range gray benchmark",
    )
    parser.add_argument("--one-case", action="store_true")
    parser.add_argument(
        "--virtual-display",
        action="store_true",
        help="Use physical Vulkan with an isolated X server",
    )
    parser.add_argument(
        "--gpu-match", help="Fix a visible physical adapter for paired timing"
    )
    parser.add_argument("--profile", action="store_true")
    parser.add_argument("--warmup", action="store_true")
    parser.add_argument(
        "--require-speed",
        action="store_true",
        help="Require warmed GPU median at or below CPU for each real workload",
    )
    parser.add_argument(
        "--cancel", action="store_true", help="Cancel after a device-confirmed event"
    )
    args = parser.parse_args()
    report = []
    with tempfile.TemporaryDirectory() as td, sync_playwright() as pw:
        tmp = Path(td)
        if args.full and args.recording:
            clip = args.recording.resolve()
        elif args.recording:
            clip = tmp / "Camera_20010203120000.mp4"
            codec = ["-c:v", "copy"]
            if args.grayscale:
                codec = [
                    "-vf",
                    "hue=s=0,scale=out_range=tv",
                    "-c:v",
                    "libx264",
                    "-pix_fmt",
                    "yuv420p",
                    "-color_range",
                    "tv",
                    "-colorspace",
                    "bt709",
                    "-color_trc",
                    "bt709",
                    "-color_primaries",
                    "bt709",
                    "-crf",
                    "14",
                ]
            subprocess.run(
                [
                    "ffmpeg",
                    "-nostdin",
                    "-v",
                    "error",
                    "-i",
                    str(args.recording),
                    "-map",
                    "0:v:0",
                    *codec,
                    "-frames:v",
                    str(args.frames),
                    "-avoid_negative_ts",
                    "make_zero",
                    str(clip),
                ],
                check=True,
            )
        elif args.color:
            clip = make_chroma_movie(tmp)
        else:
            clip = make_jitter_movie(tmp)
        if args.cancel:
            extended = tmp / "Extended_20010204120000.mp4"
            subprocess.run(
                [
                    "ffmpeg",
                    "-v",
                    "error",
                    "-stream_loop",
                    "59",
                    "-i",
                    str(clip),
                    "-map",
                    "0:v:0",
                    "-c:v",
                    "copy",
                    str(extended),
                ],
                check=True,
            )
            clip = extended
        info = json.loads(
            subprocess.check_output(
                [
                    "ffprobe",
                    "-v",
                    "error",
                    "-select_streams",
                    "v:0",
                    "-show_entries",
                    "stream=width,height,nb_frames",
                    "-of",
                    "json",
                    str(clip),
                ]
            )
        )["streams"][0]
        exe = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
        if args.physical and Path("/usr/bin/microsoft-edge").exists():
            exe = Path("/usr/bin/microsoft-edge")
        if args.firefox:
            exe = next((ROOT / "out/browsers").glob("firefox-*/firefox/firefox"))
            browser = pw.firefox.launch(executable_path=str(exe))
        else:
            flags = []
            if args.physical:
                flags = ["--enable-features=Vulkan"]
                if args.virtual_display:
                    flags += [
                        "--enable-unsafe-webgpu",
                        "--use-angle=vulkan",
                        "--disable-vulkan-surface",
                        "--ignore-gpu-blocklist",
                    ]
            elif args.simulated_gpu:
                flags = SOFTWARE_GPU_FLAGS
            browser = pw.chromium.launch(
                executable_path=str(exe),
                headless=not args.physical,
                args=flags,
                ignore_default_args=[
                    "--enable-unsafe-swiftshader",
                    "--disable-field-trial-config",
                ]
                if args.physical
                else [],
            )
        try:
            ctx = browser.new_context(
                offline=True,
                accept_downloads=True,
                viewport={"width": 1440, "height": 900},
            )
            if args.simulated_gpu:
                install_gpu_fixture(ctx)
            page = ctx.new_page()
            errors = []
            requests = []
            page.on("pageerror", lambda e: errors.append(str(e)))
            ctx.on(
                "request",
                lambda r: (
                    requests.append(r.url)
                    if r.url.startswith(("http:", "https:"))
                    else None
                ),
            )
            standalone = tmp / "standalone" / "surveillance_analysis.html"
            standalone.parent.mkdir()
            copyfile(standalone_path(), standalone)
            with standalone.open("rb") as release:
                release_hash = hashlib.file_digest(release, "sha256").hexdigest()
            entry = standalone.as_uri()
            page.goto(
                entry + ("?profile=1&gpu-profile=1" if args.profile else ""),
                wait_until="networkidle",
            )
            page.bring_to_front()
            files = [str(clip)]
            if args.multi:
                copy = tmp / "Other_20010203120000.mp4"
                copyfile(clip, copy)
                files.append(str(copy))
            page.get_by_label("选择本地录像").set_input_files(files)
            page.get_by_text("索引就绪", exact=False).first.wait_for(timeout=240000)
            page.get_by_role("tab", name="区域与参数").click()
            if args.interval:
                number(page, "采样间隔（秒）", args.interval)
            if not args.recording:
                number(page, "最小确认时长（秒）", 0.2)
            cases = [(1, 28)] if not args.recording else [(1, 96), (5, 96), (5, 160)]
            if args.color:
                cases = [(2, 64)]
            if args.one_case:
                cases = cases[:1]
            for count, size in cases:
                setup_regions(
                    page,
                    (info["width"], info["height"]),
                    count,
                    size,
                    not args.recording,
                    args.color,
                )
                if args.mixed:
                    page.get_by_role("button", name="居中添加").click()
                    page.get_by_label("区域名称").fill("普通区域")
                    page.locator(selector(".roi-params-box summary")).click()
                    number(page, "普通区域 最小确认时长（秒）", 4)
                if args.cancel:
                    page.get_by_role("button", name="开始运动侦测").click()
                    page.locator(selector(".progress-text")).filter(
                        has_text=re.compile(r"[1-9][0-9]* 个事件")
                    ).wait_for(timeout=90000)
                    page.get_by_role("button", name="取消检测").click()
                    page.get_by_role(
                        "heading", name="任务已取消，已保留确认事件"
                    ).wait_for()
                    page.get_by_role("tab", name="事件", exact=True).click()
                    doc = report_file(page)
                    assert (
                        doc["status"] == "cancelled"
                        and doc["partial"]
                        and doc["events"]
                    ), doc
                    ids = [event["id"] for event in doc["events"]]
                    assert len(ids) == len(set(ids)) and all(
                        e["end"] - e["start"] >= 0.2 - 1e-7 for e in doc["events"]
                    )
                    page.wait_for_timeout(500)
                    assert ids == [e["id"] for e in report_file(page)["events"]]
                    routes = list(doc["resources"]["jitterFiles"].values())
                    if args.require_gpu:
                        assert routes and all(
                            r["backend"] == "webgpu"
                            and r["verifiedFrames"] + r["grayMismatchFrames"] > 0
                            for r in routes
                        ), routes
                    report.append(
                        {
                            "cancelled": True,
                            "confirmed": len(ids),
                            "routes": routes,
                        }
                    )
                    print(json.dumps(report[-1], ensure_ascii=False), flush=True)
                    break
                baseline = None
                modes = [
                    "仅 CPU 模式",
                    "仅 GPU 模式"
                    if args.physical or args.require_gpu
                    else "混合运行模式",
                ]
                samples_by_mode = {mode: [] for mode in modes}
                first_by_mode = {}
                expected = {}
                for repeat in range(args.repeats + int(args.warmup)):
                    for mode in modes if repeat % 2 == 0 else reversed(modes):
                        configure_accelerator(page, mode, args.gpu_match)
                        print("run", count, size, mode, repeat, flush=True)
                        seconds, doc = analyze(page)
                        print("completed", round(seconds, 3), flush=True)
                        times = samples_by_mode[mode]
                        if args.warmup and repeat == 0:
                            first_by_mode[mode] = seconds
                        else:
                            times.append(seconds)
                        mode_baseline = expected.get(mode)
                        key = [
                            (
                                e["fileId"],
                                e["roiId"],
                                e["start"],
                                e["end"],
                                e["targets"],
                                e.get("jitterMetrics"),
                                e.get("truncatedEnd"),
                            )
                            for e in doc["events"]
                        ]
                        rs = list(doc["resources"]["jitterFiles"].values())
                        if mode_baseline is None:
                            expected[mode] = mode_baseline = key
                        assert key == mode_baseline, (mode, key, mode_baseline)
                        if baseline is None:
                            baseline = key
                        # A matching Y diagnostic does not compare decoder-dependent chroma.
                        same_input = not args.color and (
                            not args.recording or args.grayscale
                        )
                        if all(route["backend"] == "cpu" for route in rs) or (
                            same_input
                            and all(route["grayMismatchFrames"] == 0 for route in rs)
                        ):
                            assert key == baseline, (mode, key, baseline)
                        if repeat < args.repeats + int(args.warmup) - 1:
                            continue
                        row = {
                            "releaseSha256": release_hash,
                            "browser": browser.version,
                            "regions": count,
                            "side": size,
                            "requested": mode,
                            "frames": sum(
                                c["last"] - c["first"] + 1 for c in doc["coverage"]
                            ),
                            "source": (
                                "original"
                                if args.full
                                else "gray derivative"
                                if args.grayscale
                                else "stream copy"
                                if args.recording
                                else "equal-luma chroma fixture"
                                if args.color
                                else "synthetic"
                            ),
                            "backends": doc["backends"],
                            "devices": [
                                g["label"]
                                for g in doc["resources"].get("loadedGpus", [])
                            ],
                            "samples_s": times,
                            "first_s": first_by_mode.get(mode),
                            "median_s": statistics.median(times),
                            "events": len(key),
                            "peak_ram_bytes": doc["resources"]["telemetry"][
                                "peakRamBytes"
                            ],
                            "routes": rs,
                        }
                        print(json.dumps(row, ensure_ascii=False), flush=True)
                        report.append(row)
                        if args.out:
                            args.out.parent.mkdir(exist_ok=True, parents=True)
                            args.out.write_text(
                                json.dumps(report, indent=2, ensure_ascii=False) + "\n"
                            )
                        if args.require_gpu and mode == "仅 GPU 模式":
                            assert all(r["backend"] == "webgpu" for r in rs), rs
                        if args.color:
                            snapshots = doc["snapshot"]["regions"][:2]
                            hist = snapshots[0]["jitterFeatures"]
                            expected_percent = max(1, 100 * sum(hist["peaks"][21:]) / hist["pixels"])
                            automatic, manual = [r["params"] for r in snapshots]
                            assert automatic["autoChangedPixelPercent"]
                            assert automatic["minChangedPixelPercent"] == expected_percent
                            assert automatic["nonFeatureWeight"] == 0.5
                            assert manual["minChangedPixelPercent"] == 100
                            assert not manual.get("autoChangedPixelPercent")
                            assert len(doc["events"]) == len(files) and all(
                                e["roiName"] == "色度纹理"
                                and e["inferenceSource"] == "pixel-jitter"
                                and 0.9 <= e["start"] <= 1.5
                                and e["jitterMetrics"]["oscillationCount"] > 0
                                for e in doc["events"]
                            ), key
                        elif not args.recording:
                            assert len(
                                [
                                    e
                                    for e in key
                                    if e[5] and e[2] >= 2.5 and e[5]["kind"] == "impact"
                                ]
                            ) == len(files), key
                page.get_by_role("button", name="清空区域", exact=True).click()
                if args.color:
                    snapshot_file = tmp / "color-results.json"
                    snapshot_file.write_text(json.dumps(doc), encoding="utf-8")
                    page.get_by_role("tab", name="事件", exact=True).click()
                    page.get_by_label("导入事件 HTML、JSON 或 CSV").set_input_files(
                        str(snapshot_file)
                    )
                    page.get_by_role("button", name="恢复快照 ROI").click()
                    page.get_by_role("tab", name="区域与参数").click()
                    page.set_viewport_size({"width": 390, "height": 660})
                    page.get_by_role("button", name="R2 高占比", exact=True).click()
                    summary = page.locator(selector(".roi-params-box summary"))
                    if not summary.evaluate("n=>n.parentElement.open"):
                        summary.press("Enter")
                    assert (
                        float(page.get_by_label(
                            "最小变化像素占比 (%)", exact=True
                        ).input_value()) == 100
                    )
            assert not requests and not errors, (requests, errors)
        finally:
            browser.close()
    if args.require_speed:
        if not args.warmup or args.repeats < 5 or not args.physical:
            raise ValueError(
                "Speed acceptance needs physical GPU, warmup and five paired runs"
            )
        for count, side in sorted({(r["regions"], r["side"]) for r in report}):
            pair = {
                r["requested"]: r["median_s"]
                for r in report
                if r["regions"] == count and r["side"] == side
            }
            assert pair["仅 GPU 模式"] <= pair["仅 CPU 模式"], (count, side, pair)
    if args.out:
        args.out.parent.mkdir(exist_ok=True, parents=True)
        args.out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n")


if __name__ == "__main__":
    main()
