"""Compare real ordinary detections with identical file, ROI, decode policy, grid and CPU limit."""

import argparse
import hashlib
import json
from pathlib import Path
from time import perf_counter
from playwright.sync_api import sync_playwright
from recording import ROOT, standalone_url, standalone_path
from workflows import option, report_file
from release_dom import selector
from jitter_workflow import configure_accelerator


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", type=Path, required=True)
    ap.add_argument("--trace", action="store_true")
    ap.add_argument("--gpu-match", default="nvidia")
    args = ap.parse_args()
    modes = ["仅 CPU 模式", "仅 GPU 模式"]
    with standalone_path().open("rb") as f:
        report = {
            "releaseSha256": hashlib.file_digest(f, "sha256").hexdigest(),
            "runs": {},
        }
    with sync_playwright() as pw:
        b = pw.chromium.launch(
            executable_path="/usr/bin/microsoft-edge",
            headless=False,
            args=[
                "--enable-features=Vulkan",
                "--enable-unsafe-webgpu",
                "--use-angle=vulkan",
                "--disable-vulkan-surface",
                "--ignore-gpu-blocklist",
            ],
            ignore_default_args=[
                "--enable-unsafe-swiftshader",
                "--disable-field-trial-config",
            ],
        )
        try:
            ctx = b.new_context(offline=True, accept_downloads=True)
            if args.trace:
                ctx.add_init_script(r"""(()=>{
                  window.checkpoints=[];
                  const child=function(install){
                    const urls=new Map(),make=URL.createObjectURL.bind(URL),Native=Worker;
                    URL.createObjectURL=b=>{const u=make(b);if(b.type==='text/javascript')urls.set(u,b);return u;};
                    globalThis.Worker=class extends Native{
                      constructor(url,opts){const b=urls.get(String(url));
                        super(b?make(new Blob([install,b],{type:'text/javascript'})):url,opts);
                        this.addEventListener('message',e=>{if(e.data?.debugRows){e.stopImmediatePropagation();
                          if(typeof document!=='undefined')window.checkpoints.push(...e.data.debugRows);else self.postMessage(e.data);}
                        },true);}
                    };
                  };
                  const inspect='const send=MessagePort.prototype.postMessage;MessagePort.prototype.postMessage=function(d,...args){if(d?.type==="batch"){const r=d.items.filter(x=>x.n>=60&&x.n<=76&&(x.type==="motion"||x.type==="classified"));if(r.length)self.postMessage({debugRows:r});}return send.call(this,d,...args);};';
                  child(inspect+'('+child+')('+JSON.stringify(inspect)+');');
                })()""")
            p = ctx.new_page()
            p.goto(standalone_url())
            p.get_by_label("选择本地录像").set_input_files(
                str(next((ROOT / "testing/fixtures").glob("*.mp4")))
            )
            p.get_by_text("索引就绪", exact=False).first.wait_for()
            p.get_by_role("tab", name="区域与参数").click()
            p.get_by_role("button", name="居中添加").click()
            for decoder in (
                ("自动 · 优先 WebCodecs",)
                if args.trace
                else ("强制 FFmpeg WASM 软解", "自动 · 优先 WebCodecs")
            ):
                for mode in modes:
                    configure_accelerator(p, mode, args.gpu_match)
                    p.get_by_role("button", name="高级配置", exact=True).click()
                    dialog = p.get_by_role("dialog", name="高级配置")
                    selector_control = (
                        dialog.locator(".ant-select")
                        .filter(has_text="FFmpeg WASM")
                        .or_(
                            dialog.locator(".ant-select").filter(
                                has_text="优先 WebCodecs"
                            )
                        )
                        .first
                    )
                    option(p, selector_control, decoder)
                    for label, v in [
                        ("CPU 数上限（逻辑核）", 1),
                    ]:
                        field = dialog.get_by_role("spinbutton", name=label)
                        field.fill(str(v))
                        field.press("Tab")
                    dialog.get_by_role("button", name="应用并保存").click()
                    dialog.wait_for(state="hidden")
                    box = p.locator(selector(".task-box"))
                    old = box.get_attribute("data-task-id")
                    t = perf_counter()
                    p.get_by_role("button", name="开始运动侦测").click()
                    p.wait_for_function(
                        "([s,id])=>{const n=document.querySelector(s);return n?.dataset.taskId && n.dataset.taskId!==id && ['done','failed'].includes(n.dataset.status)}",
                        arg=[selector(".task-box"), old],
                        timeout=120000,
                    )
                    p.get_by_role("tab", name="事件", exact=True).click()
                    doc = report_file(p)
                    row = {
                        "backends": doc["backends"],
                        "params": doc["snapshot"]["params"],
                        "errors": doc["errors"],
                        "durationMs": (perf_counter() - t) * 1000,
                        "events": [
                            {
                                "start": e["start"],
                                "end": e["end"],
                                "source": e.get("inferenceSource"),
                                "labels": sorted({t["label"] for t in e["targets"]}),
                            }
                            for e in doc["events"]
                        ],
                    }
                    report["runs"][decoder + " / " + mode] = row
                    if args.trace:
                        row["trace"] = p.evaluate("window.checkpoints.splice(0)")
                    assert not doc["partial"] and not doc["errors"], row
                    p.get_by_role("tab", name="区域与参数").click()
                    print(decoder, mode, len(row["events"]), flush=True)
        finally:
            b.close()
    args.out.parent.mkdir(parents=True, exist_ok=True)
    args.out.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    reference = next(iter(report["runs"].values()))["events"]
    assert all(row["events"] == reference for row in report["runs"].values()), report[
        "runs"
    ]


if __name__ == "__main__":
    main()
