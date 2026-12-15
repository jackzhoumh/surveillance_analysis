"""Compare actual WebGPU LiteRT and CPU ORT detections on the same decoded frames."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import time
from playwright.sync_api import sync_playwright
from hardware import FLAGS
from recording import ROOT, standalone_url


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--clip", type=Path, required=True)
    p.add_argument("--candidates", type=Path, default=ROOT / "out/litert-evaluation")
    p.add_argument("--faults", action="store_true")
    p.add_argument("--verbose", action="store_true")
    p.add_argument("--reuse", type=Path)
    p.add_argument("--rerun", action="store_true")
    p.add_argument("models", nargs="*")
    args = p.parse_args()
    work = args.candidates.resolve()
    photos = []
    for second in [0.6, 1.6, 2.3]:
        path = work / ("frame-" + str(second) + ".png")
        photos.append(str(path))
        subprocess.run(
            [
                "ffmpeg",
                "-loglevel",
                "error",
                "-y",
                "-ss",
                str(second),
                "-i",
                str(args.clip),
                "-frames:v",
                "1",
                str(path),
            ],
            check=True,
        )
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            "import {build} from 'vite';await build({configFile:false,publicDir:false,logLevel:'error',build:{outDir:'out/litert-reference',lib:{entry:'analyzer/test/browser/litert-reference.ts',name:'Reference',formats:['iife'],fileName:()=>'reference.js'},target:'es2022'}})",
        ],
        cwd=ROOT,
        check=True,
    )
    script = (ROOT / "out/litert-reference/reference.js").read_text()
    folder = ROOT / "components/analysis/detection/models"
    rows = json.loads((folder / "catalog.json").read_bytes())
    with sync_playwright() as pw:
        exe = next(
            (ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"),
            pw.chromium.executable_path,
        )
        browser = pw.chromium.launch(
            executable_path=str(exe),
            args=FLAGS,
            env={
                **os.environ,
                "__NV_PRIME_RENDER_OFFLOAD": "1",
                "__GLX_VENDOR_LIBRARY_NAME": "nvidia",
            },
        )
        try:
            for m in rows:
                name = m["id"]
                stage = work / name
                conv = stage / "conversion.json"
                report = stage / ("faults.json" if args.faults else "browser.json")
                if args.models and name not in args.models or not conv.is_file():
                    continue
                meta = json.loads(conv.read_bytes())
                digest = meta.get("tflite")
                if not digest or (
                    report.exists()
                    and not args.rerun
                    and json.loads(report.read_bytes()).get("digest") == digest
                ):
                    continue
                if args.reuse and m.get("profile") != "yolox":
                    previous = args.reuse / name / "browser.json"
                    if previous.is_file():
                        saved = json.loads(previous.read_bytes())
                        if (
                            saved.get("digest") == digest
                            and saved.get("onnx") == m["digest"]
                            and (
                                saved.get("ok")
                                or "Failed to modify graph" in saved.get("reason", "")
                            )
                        ):
                            report.write_text(json.dumps(saved, indent=2) + "\n")
                            continue
                start = time.monotonic()
                ctx = browser.new_context(offline=True)
                page = ctx.new_page()
                if args.verbose:
                    page.on(
                        "console",
                        lambda msg: (
                            print("browser", msg.text[:260], flush=True)
                            if msg.type in ("error", "warning")
                            else None
                        ),
                    )
                try:
                    page.goto(standalone_url())
                    page.get_by_role("tab", name="数据包").wait_for()
                    page.evaluate(
                        "() => {const el=document.createElement('input');el.type='file';el.multiple=true;el.id='validation-files';document.body.appendChild(el)}"
                    )
                    page.locator("#validation-files").set_input_files(
                        [
                            str(folder / m["filename"]),
                            str(stage / (name + ".tflite")),
                            *photos,
                        ]
                    )
                    result = page.evaluate(
                        """async ([script,id,onnxDigest,digest,faults])=>{const fs=document.querySelector('#validation-files').files,wurl=URL.createObjectURL(new Blob([script],{type:'text/javascript'}));const worker=new Worker(wurl);try{return await new Promise((resolve,reject)=>{const timer=setTimeout(()=>reject(Error('GPU evaluation timed out')),90000);worker.onmessage=e=>{clearTimeout(timer);resolve(e.data)};worker.onerror=e=>{clearTimeout(timer);reject(Error(e.message))};const keys=['ort-js','cpu-factory','cpu-wasm','lite-api','lite-factory','lite-wasm'];if(faults)keys.push('gpu-factory','gpu-wasm');worker.postMessage({faults,assets:Object.fromEntries(keys.map(k=>[k,globalThis.__deskAssets[k]])),id,onnxDigest,digest,onnx:fs[0],tflite:fs[1],photos:Array.from(fs).slice(2)});});}finally{worker.terminate();URL.revokeObjectURL(wurl)}}""",
                        [script, name, m["digest"], digest, args.faults],
                    )
                except Exception as err:
                    result = {"ok": False, "reason": str(err).splitlines()[0][:160]}
                finally:
                    ctx.close()
                result.update(id=name, onnx=m["digest"], digest=digest)
                report.write_text(json.dumps(result, indent=2) + "\n")
                print(
                    name,
                    result.get("reason", "passed"),
                    round(time.monotonic() - start, 1),
                    flush=True,
                )
                if args.faults and not result["ok"]:
                    raise AssertionError(result)
        finally:
            browser.close()


if __name__ == "__main__":
    main()
