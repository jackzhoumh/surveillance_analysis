"""Pair foreground input and actual displayed PTS against idle on the same local recording."""

import argparse
import os
import hashlib
import json
import math
import statistics
import time
from time import perf_counter
from pathlib import Path

from playwright.sync_api import sync_playwright
from recording import ROOT, standalone_path, standalone_url
from jitter_workflow import configure_accelerator, number, setup_regions
from release_dom import selector
from workflows import report_file, set_cpu_budget

MODES = ["混合运行模式", "仅 GPU 模式", "仅 CPU 模式"]
RATES = [0.5, *range(1, 33)]


def p95(values):
    return sorted(values)[math.ceil(0.95 * len(values)) - 1]


def timed_action(page, action, visible, event, effect):
    page.evaluate(
        """([event,effect,taskSelector]) => {
      window.feedbackMs=null;
      window.addEventListener(event, e => {
        const initialPhase=document.querySelector(taskSelector)?.dataset.phase??'idle';
        const previousId=document.querySelector(taskSelector)?.dataset.taskId;
        const t=e.timeStamp;
        function visibleEffect() {
          const dlg=[...document.querySelectorAll('[role=dialog]')].find(el=>el.getBoundingClientRect().height>0 && getComputedStyle(el).visibility!=='hidden');
          if(effect==='open') return !!dlg && dlg.getBoundingClientRect().height>0;
          if(effect==='close') return !dlg || !!dlg.closest('[class*=zoom-leave],[aria-hidden=true]') ||
            getComputedStyle(dlg).opacity<.98;
          if(effect==='start'){
            const task=document.querySelector(taskSelector);
            return task?.querySelector('[role=status]') || (task?.dataset.taskId!==previousId && task?.dataset.status==='running');
          }
          if(effect==='cancel') return document.querySelector('[data-status=cancelling],[data-status=cancelled]');
          return [...document.querySelectorAll('[role=tab]')].some(t=>t.getAttribute('aria-selected')==='true' && t.textContent.includes(effect));
        }
        function sample(){
          if(!visibleEffect()){requestAnimationFrame(sample);return;}
          requestAnimationFrame(()=>{
            window.feedbackMs=performance.now()-t;
            (window.feedbackByPhase??=[]).push([event,effect,initialPhase,window.feedbackMs]);
          });
        }
        requestAnimationFrame(sample);
      }, {capture:true,once:true});
    }""",
        [event, effect, selector(".task-box")],
    )
    action()
    visible()
    page.wait_for_function("window.feedbackMs !== null")
    return page.evaluate("window.feedbackMs")


def present(page, canvas, ms):
    return page.evaluate(
        """async ([selector,ms])=>{
      const surface=document.querySelector(selector);
      const started=performance.now(),gaps=[];
      let last=started, count=0, pts=surface.dataset.pts, initial=+pts, maxQueue=0;
      await new Promise(resolve=>{
        function frame(t){
          const value=surface.dataset.pts;
          if(value!==pts){count++;gaps.push(t-last);last=t;pts=value;}
          maxQueue=Math.max(maxQueue,Number(surface.dataset.queuePeak)||0);
          if(t-started>=ms){resolve();}else requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      });
      const duration=performance.now()-started;gaps.push(performance.now()-last);
      return {frames:count,windowMs:duration,fps:1000*count/duration,ptsSeconds:+pts-initial,maxGapMs:Math.max(...gaps),maxQueue};
    }""",
        [canvas, ms],
    )


def interactions(page, rounds):
    click, key = [], []
    for _ in range(rounds):
        for name in ("数据包", "区域与参数"):
            tab = page.get_by_role("tab", name=name, exact=True)
            click.append(
                timed_action(
                    page,
                    tab.click,
                    lambda: page.wait_for_function(
                        "(name)=>[...document.querySelectorAll('[role=tab]')].some(t=>t.textContent.includes(name)&&t.getAttribute('aria-selected')==='true')",
                        arg=name,
                    ),
                    "pointerdown",
                    name,
                )
            )
        opener = page.get_by_role("button", name="打开离线帮助")
        opener.focus()
        key.append(
            timed_action(
                page,
                lambda: page.keyboard.press("Enter"),
                lambda: page.get_by_role("dialog").wait_for(),
                "keydown",
                "open",
            )
        )
        key.append(
            timed_action(
                page,
                lambda: page.keyboard.press("Escape"),
                lambda: page.get_by_role("dialog").wait_for(state="hidden"),
                "keydown",
                "close",
            )
        )
    return {
        "clickMs": click,
        "keyMs": key,
        "clickP95Ms": p95(click),
        "keyP95Ms": p95(key),
    }


def scroll_and_drag(page):
    """Real wheel and pointer gestures while the detector retains its initial ROI snapshot."""
    page.get_by_role("tab", name="区域与参数").click()
    field = page.get_by_label("左边距", exact=True)
    target = field.evaluate("""field=>{
      let el=field.parentElement;
      while(el && !(el.scrollHeight>el.clientHeight+50 && /auto|scroll/.test(getComputedStyle(el).overflowY)))el=el.parentElement;
      if(!el)return false;
      el.dataset.qosWheel='true';el.scrollTop=0;return true;
    }""")
    if not target:
        raise AssertionError("ROI settings have no scrollable surface")
    scroll = page.locator("[data-qos-wheel=true]")
    scroll.hover()
    t = perf_counter()
    page.mouse.wheel(0, 320)
    page.wait_for_function(
        "document.querySelector('[data-qos-wheel=true]').scrollTop>0"
    )
    scroll_ms = (perf_counter() - t) * 1000
    scroll.evaluate("e=>{e.scrollTop=0;delete e.dataset.qosWheel;}")
    previous = field.input_value()
    roi = page.locator(selector(".roi-box")).first.bounding_box()
    x, y = roi["x"] + roi["width"] * 0.55, roi["y"] + roi["height"] * 0.65
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 20, y, steps=8)
    page.mouse.up()
    assert field.input_value() != previous
    field.fill(previous)
    field.press("Tab")
    track = page.get_by_role("slider", name="录像时间轴").bounding_box()
    x, y = track["x"] + track["width"] * 0.21, track["y"] + track["height"] * 0.9
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + track["width"] * 0.04, y, steps=8)
    page.mouse.up()
    slider = page.get_by_role("slider", name="录像时间轴")
    at = float(slider.get_attribute("aria-valuenow"))
    page.wait_for_function(
        """t=>Math.abs(Number(document.querySelector('canvas[aria-label="录像画面"]').dataset.pts)-t)<.2""",
        arg=at,
    )
    return {
        "wheelFirstDisplacementMs": scroll_ms,
        "restoredRoiPercent": previous,
        "dragSeekSeconds": at,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--recording", type=Path, required=True)
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--modes", nargs="+", choices=MODES, default=MODES)
    ap.add_argument("--rates", type=float, nargs="+", default=RATES)
    ap.add_argument("--window-ms", type=int, default=3000)
    ap.add_argument(
        "--interaction-rounds",
        type=int,
        default=20,
        help="Two click and two key measurements per round; also record start and cancellation",
    )
    ap.add_argument(
        "--windows",
        type=int,
        default=1,
        help="Predeclared repeated windows per rate; pool unique frames and wall time",
    )
    ap.add_argument("--headless", action="store_true")
    ap.add_argument("--virtual-display", action="store_true")
    ap.add_argument("--gpu-match")
    ap.add_argument(
        "--copies",
        type=int,
        default=1,
        help="Distinct recording entries backed by the same real local Blob",
    )
    ap.add_argument("--cpu-limit", type=int, default=0)
    ap.add_argument(
        "--cores",
        type=int,
        help="Restrict this test browser process tree to available OS logical cores",
    )
    args = ap.parse_args()
    if args.cores:
        allowed = sorted(os.sched_getaffinity(0))
        if not 1 <= args.cores <= len(allowed):
            raise ValueError("Unavailable CPU count")
        os.sched_setaffinity(0, allowed[: args.cores])
    report = {
        "recordingBytes": args.recording.stat().st_size,
        "modes": {},
        "errors": [],
    }
    with sync_playwright() as pw:
        exe = (
            next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
            if args.headless
            else Path("/usr/bin/microsoft-edge")
        )
        browser = pw.chromium.launch(
            executable_path=str(exe),
            headless=args.headless,
            args=[]
            if args.headless
            else [
                "--enable-features=Vulkan",
                *(
                    [
                        "--enable-unsafe-webgpu",
                        "--use-angle=vulkan",
                        "--disable-vulkan-surface",
                        "--ignore-gpu-blocklist",
                    ]
                    if args.virtual_display
                    else []
                ),
            ],
            ignore_default_args=[]
            if args.headless
            else ["--enable-unsafe-swiftshader", "--disable-field-trial-config"],
        )
        try:
            ctx = browser.new_context(
                offline=True,
                viewport={"width": 1440, "height": 900},
                accept_downloads=True,
            )
            p = ctx.new_page()
            p.set_default_timeout(30000)
            p.on("pageerror", lambda exc: report["errors"].append(str(exc)))
            report["browser"] = browser.version
            report["osCpuCount"] = len(os.sched_getaffinity(0))
            with standalone_path().open("rb") as html:
                report["releaseSha256"] = hashlib.file_digest(
                    html, "sha256"
                ).hexdigest()
            t = time.monotonic()
            p.goto(standalone_url() + "?profile=1")
            p.bring_to_front()
            p.get_by_role("tab", name="数据包").wait_for()
            report["startupMs"] = (time.monotonic() - t) * 1000
            t = time.monotonic()
            if args.copies > 1:
                p.get_by_label(
                    "选择本地录像"
                ).evaluate("""el=>el.addEventListener('change',()=>{
                    window.qosRecording=el.files[0];
                },{capture:true,once:true})""")
            p.get_by_label("选择本地录像").set_input_files(
                str(args.recording.resolve())
            )
            canvas = 'canvas[aria-label="录像画面"]'
            p.wait_for_function(
                "s=>document.querySelector(s)?.dataset.pts==='0'",
                arg=canvas,
                timeout=120000,
            )
            report["firstFrameMs"] = (time.monotonic() - t) * 1000
            p.get_by_text("索引就绪", exact=False).first.wait_for(timeout=180000)
            report["indexMs"] = (time.monotonic() - t) * 1000
            if args.copies > 1:
                p.get_by_label("选择本地录像").evaluate(
                    """(el,n)=>{
                  const input=new DataTransfer(),src=window.qosRecording;
                  for(let i=1;i<n;i++) input.items.add(new File([src],'Bench'+i+'_20010203120000.mp4',{type:src.type,lastModified:src.lastModified}));
                  el.files=input.files;el.dispatchEvent(new Event('change',{bubbles:true}));delete window.qosRecording;
                }""",
                    args.copies,
                )
                p.get_by_text("索引就绪", exact=False).nth(args.copies - 1).wait_for(
                    timeout=480000
                )
            report["copies"] = args.copies
            report["logicalCores"] = p.evaluate("navigator.hardwareConcurrency")
            p.get_by_role("tab", name="区域与参数").click()
            setup_regions(p, (1920, 1080), 1, 96, False)
            set_cpu_budget(p, args.cpu_limit)
            current = 1
            for mode in ["idle", *args.modes]:
                if mode != "idle":
                    configure_accelerator(p, mode, args.gpu_match)
                    timed_action(
                        p,
                        p.get_by_role("button", name="开始运动侦测").click,
                        lambda: None,
                        "pointerdown",
                        "start",
                    )
                    p.wait_for_function(
                        "document.querySelector('[data-phase=running]')", timeout=120000
                    )
                row = {
                    "rates": {},
                    **interactions(p, args.interaction_rounds),
                    "gestures": scroll_and_drag(p),
                }
                box = p.get_by_label("精确跳转时刻")
                for rate in args.rates:
                    observations = []
                    for _ in range(max(1, args.windows)):
                        if p.get_by_role("button", name="暂停", exact=True).count():
                            p.get_by_role("button", name="暂停", exact=True).click()
                        old = p.locator(canvas).get_attribute("data-serial")
                        box.fill("5")
                        box.press("Enter")
                        p.wait_for_function(
                            "([s,id])=>{const el=document.querySelector(s);return el.dataset.serial!==id&&Math.abs(+el.dataset.pts-5)<.12}",
                            arg=[canvas, old],
                        )
                        while current != rate:
                            increasing = RATES.index(current) < RATES.index(rate)
                            p.get_by_role(
                                "button", name="提高倍速" if increasing else "降低倍速"
                            ).click()
                            current = RATES[
                                RATES.index(current) + (1 if increasing else -1)
                            ]
                        p.get_by_role("button", name="播放", exact=True).click()
                        p.wait_for_timeout(350)
                        measurement = present(p, canvas, args.window_ms)
                        p.get_by_role("button", name="暂停", exact=True).click()
                        observations.append(measurement)
                    measurement = {
                        "fps": 1000
                        * sum(x["frames"] for x in observations)
                        / sum(x["windowMs"] for x in observations),
                        "ptsSeconds": statistics.median(
                            x["ptsSeconds"] for x in observations
                        ),
                        "maxQueue": max(x["maxQueue"] for x in observations),
                        "maxGapMs": max(x["maxGapMs"] for x in observations),
                        "observations": observations,
                    }
                    row["rates"][str(rate)] = measurement
                    if mode != "idle":
                        baseline = report["modes"]["idle"]["rates"][str(rate)]["fps"]
                        measurement["ratio"] = (
                            measurement["fps"] / baseline if baseline else 0
                        )
                if mode != "idle":
                    timed_action(
                        p,
                        p.get_by_role("button", name="取消检测").click,
                        lambda: None,
                        "pointerdown",
                        "cancel",
                    )
                    p.wait_for_function(
                        "document.querySelector('[data-status=cancelled]')",
                        timeout=30000,
                    )
                    p.get_by_role("tab", name="事件", exact=True).click()
                    task = report_file(p)
                    stats = task["resources"]
                    row["load"] = {
                        k: stats.get(k)
                        for k in (
                            "cpuLimit",
                            "peakCpuPermits",
                            "peakLanes",
                            "peakThreads",
                            "foregroundWaitMs",
                            "foregroundThrottleMs",
                            "workByDevice",
                            "loadedGpus",
                        )
                    }
                    row["load"]["jitterFileBackends"] = {
                        device: sum(
                            r.get("backend") == device
                            for r in stats.get("jitterFiles", {}).values()
                        )
                        for device in ("cpu", "webgpu")
                    }
                    assert (
                        stats["peakCpuPermits"] <= stats["cpuLimit"]
                        and stats["peakLanes"] > 0
                    )
                    p.get_by_role("tab", name="区域与参数").click()
                row["byPhase"] = p.evaluate("window.feedbackByPhase.splice(0)")
                row["inputCounts"] = {
                    e: sum(v[0] == e for v in row["byPhase"])
                    for e in ("pointerdown", "keydown")
                }
                row["inputMaxMs"] = {
                    e: max(v[3] for v in row["byPhase"] if v[0] == e)
                    for e in ("pointerdown", "keydown")
                }
                row["clickP95Ms"] = p95(
                    [
                        sample[3]
                        for sample in row["byPhase"]
                        if sample[0] == "pointerdown"
                    ]
                )
                row["keyP95Ms"] = p95(
                    [sample[3] for sample in row["byPhase"] if sample[0] == "keydown"]
                )
                report["stages"] = p.evaluate(
                    "performance.getEntriesByType('measure').filter(e=>e.name.startsWith('desk.')).map(e=>[e.name,e.duration])"
                )
                report["modes"][mode] = row
                args.out.parent.mkdir(parents=True, exist_ok=True)
                args.out.write_text(
                    json.dumps(report, ensure_ascii=False, indent=2) + "\n"
                )
                print(mode, row["clickP95Ms"], row["keyP95Ms"], flush=True)
        finally:
            browser.close()
    for mode in args.modes:
        row = report["modes"][mode]
        assert row["clickP95Ms"] <= 100 and row["keyP95Ms"] <= 100, (
            mode,
            "input",
            row["clickP95Ms"],
            row["keyP95Ms"],
        )
        assert all(m["ratio"] >= 0.95 for m in row["rates"].values()), (
            mode,
            "playback",
            row["rates"],
        )
    assert not report["errors"], report["errors"]


if __name__ == "__main__":
    main()
