"""Compare identical recorded input on one, two and four browser analysis workers."""

from release_dom import browser_js, selector
import argparse
import hashlib
import json
import subprocess
import time
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import standalone_url, standalone_path, real_recording, ROOT, launch
from workflows import report_file, option, set_cpu_budget


def real_excerpt(recording=None):
    source = real_recording(recording)
    result = subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "v",
            "-read_intervals",
            "%+#1600",
            "-show_packets",
            "-show_entries",
            "packet=pos,flags",
            "-of",
            "json",
            str(source),
        ]
    )
    keys = [int(p["pos"]) for p in json.loads(result)["packets"] if "K" in p["flags"]]
    stop = keys[8]
    dest = ROOT / "out/verification/reference_excerpt.mp4"
    with source.open("rb") as f, dest.open("wb") as out:
        f.seek(max(0, stop - 8192))
        prefix = f.read(min(8192, stop))
        pack = prefix.rfind(bytes.fromhex("000001ba"))
        if pack >= 0:
            stop = stop - len(prefix) + pack
        f.seek(0)
        while stop:
            chunk = f.read(min(1048576, stop))
            out.write(chunk)
            stop -= len(chunk)
    return dest


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--recording")
    parser.add_argument(
        "--out", type=Path, default=ROOT / "out/verification/shards.json"
    )
    args = parser.parse_args()
    excerpt = real_excerpt(args.recording)
    with sync_playwright() as pw:
        b = launch(pw)
        ctx = b.new_context(accept_downloads=True)
        p = ctx.new_page()
        cdp = b.new_browser_cdp_session()

        def rss():
            total = 0
            for d in cdp.send("SystemInfo.getProcessInfo")["processInfo"]:
                try:
                    total += int(
                        next(
                            v
                            for v in (Path("/proc") / str(d["id"]) / "status")
                            .read_text()
                            .splitlines()
                            if v.startswith("VmRSS:")
                        ).split()[1]
                    )
                except (OSError, StopIteration):
                    pass
            return round(total / 1024, 1)

        p.goto(standalone_url())
        p.wait_for_load_state("networkidle")
        ctx.set_offline(True)
        p.reload()
        p.get_by_label("选择本地录像").set_input_files(
            [str(excerpt), str(ROOT / "testing/fixtures/motion_20010203175531.mp4")]
        )
        p.wait_for_function(
            browser_js(
                "document.querySelectorAll('.file-row').length===2&&[...document.querySelectorAll('.file-row')].every(e=>e.innerText.includes('索引就绪'))"
            )
        )
        p.get_by_role("tab", name="区域与参数").click()
        p.get_by_role("button", name="居中添加").click()
        p.get_by_role("button", name="高级配置", exact=True).click()
        option(p, p.get_by_label("分析模式"), "仅 CPU 模式")
        p.get_by_role("button", name="应用并保存", exact=True).click()
        baseline = None
        with standalone_path().open("rb") as html:
            report = {"releaseSha256": hashlib.file_digest(html, "sha256").hexdigest()}
        for n in (1, 2, 4):
            p.get_by_role("tab", name="区域与参数").click()
            set_cpu_budget(p, n)
            box = p.locator(selector(".task-box"))
            previous = box.get_attribute("data-task-id")
            t = time.perf_counter()
            peak = rss()
            p.get_by_role("button", name="开始运动侦测").click()
            p.wait_for_function(
                "([s,previous])=>{const e=document.querySelector(s);return e?.dataset.taskId && e.dataset.taskId!==previous}",
                arg=[selector(".task-box"), previous],
            )
            while box.get_attribute("data-status") in ("running", "cancelling"):
                p.wait_for_timeout(100)
                peak = max(peak, rss())
                if time.perf_counter() - t > 180:
                    raise TimeoutError("shard test timed out")
            seconds = round(time.perf_counter() - t, 3)
            p.get_by_role("tab", name="事件", exact=True).click()
            doc = report_file(p)
            assert not doc["errors"], doc["errors"]
            assert (
                doc["resources"]["peakCpuPermits"] <= n
                and doc["resources"]["deviceAffinity"] == "cpu"
            )
            normalized = [
                (
                    e["fileName"],
                    e["roiName"],
                    e["start"],
                    e["end"],
                    [
                        (t["label"], t["time"], round(t["confidence"], 5))
                        for t in e["targets"]
                    ],
                )
                for e in doc["events"]
            ]
            assert normalized
            if baseline is None:
                baseline = normalized
            else:
                assert baseline == normalized, (n, len(baseline), len(normalized))
            duration = sum(f["info"]["duration"] for f in doc["snapshot"]["inputs"])
            report[str(n)] = {
                "video_seconds": duration,
                "wall_seconds": seconds,
                "realtime_factor": round(duration / seconds, 2),
                "rss_peak_mib": peak,
                "events": len(normalized),
                "cpuPermits": doc["resources"]["peakCpuPermits"],
                "lanes": doc["resources"]["peakLanes"],
                "result_sha256": hashlib.sha256(
                    json.dumps(normalized).encode()
                ).hexdigest(),
            }
            print(n, seconds, len(normalized), flush=True)
        option(p, p.get_by_label("按文件筛选"), "motion_20010203175531.mp4")
        selected = report_file(p, filtered=True)
        assert selected["events"] and all(
            e["fileName"].startswith("motion_") for e in selected["events"]
        )
        assert all(
            (e.get("thumbnail") or "").startswith("data:image/jpeg;base64,")
            for e in selected["events"]
        )
        p.locator(selector(".event-row")).first.click()
        p.wait_for_function(
            browser_js(
                "document.querySelector('.video-card h2')?.textContent==='motion_20010203175531.mp4'&&Math.abs(Number(document.querySelector('.picture canvas').dataset.pts)-"
            )
            + str(selected["events"][0]["start"])
            + ")<.01"
        )
        track = p.get_by_role("slider", name="录像时间轴")
        r = track.bounding_box()
        p.mouse.move(r["x"] + 2, r["y"] + r["height"] * 0.94)
        p.mouse.down()
        for frac in (0.9, 0.22, 0.86, 0.05, 0.76):
            p.mouse.move(r["x"] + r["width"] * frac, r["y"] + r["height"] * 0.94)
        p.mouse.up()
        p.wait_for_function(
            browser_js(
                "Math.abs(+document.querySelector('.picture canvas').dataset.pts-6)<.12"
            )
        )
        report["filtered_export_cross_file_and_scrub"] = True
        args.out.parent.mkdir(exist_ok=True, parents=True)
        args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
        print(json.dumps(report))
        ctx.close()
        b.close()


if __name__ == "__main__":
    main()
