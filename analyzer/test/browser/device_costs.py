"""Isolated physical-device compute and transfer costs on identical offline inputs."""

import argparse
import base64
import json
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT


def setup_native(page):
    native = ROOT / "components/analysis/motion/native"
    source = (Path(__file__).parent / "standard-reference.worker.mjs").read_text()
    factory = (native / "opencv.mjs").read_text()
    assert factory.count("export default Module;") == 1
    factory = factory.replace("import.meta.url", "self.location.href").replace(
        "export default Module;", "self.cvCreate=Module;"
    )
    return page.evaluate(
        """async ([worker,factory,binary])=>{
      const url=s=>URL.createObjectURL(new Blob([s],{type:'text/javascript'}));
      const entry=url(factory+"\\n"+worker);
      const w=new Worker(entry);
      window.reference=payload=>new Promise((resolve,reject)=>{
        w.onmessage=({data})=>data.error?reject(Error(data.error)):resolve(data.result);
        w.onerror=e=>reject(Error(e.message));w.postMessage(payload);
      });
      const bytes=Uint8Array.from(atob(binary),c=>c.charCodeAt(0));
      try {await window.reference({setup:true,binary:bytes.buffer});}
      finally{URL.revokeObjectURL(entry);}
      window.closeNative=()=>w.terminate();
    }""",
        [
            source,
            factory,
            base64.b64encode((native / "opencv.wasm").read_bytes()).decode(),
        ],
    )


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--clahe", action="store_true")
    parser.add_argument("--tracking", action="store_true")
    parser.add_argument("--quantized", action="store_true")
    parser.add_argument("--recording", type=Path)
    parser.add_argument("--virtual-display", action="store_true")
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    directory = ROOT / "out/device-costs"
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """import {build} from 'vite'; await build({configFile:false,publicDir:false,build:{
        outDir:'out/device-costs',lib:{entry:'analyzer/test/browser/device-costs.ts',formats:['iife'],
        name:'DeviceCosts',fileName:()=>'audit.js'}}})""",
        ],
        cwd=ROOT,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    entry = directory / "index.html"
    entry.write_text('<!doctype html><script src="audit.js"></script>')
    wasm = list(
        (ROOT / "components/analysis/motion/jitter-core/jitter.wasm").read_bytes()
    )
    results = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(
            executable_path="/usr/bin/microsoft-edge",
            headless=False,
            args=[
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
            ignore_default_args=[
                "--enable-unsafe-swiftshader",
                "--disable-field-trial-config",
            ],
        )
        try:
            context = browser.new_context(offline=True)
            page = context.new_page()
            page.goto(entry.as_uri())
            if args.quantized:
                runtime = ROOT / "public/runtime/ort"
                for name in ("cpu-factory.js", "ort.js"):
                    page.add_script_tag(content=(runtime / name).read_text())
                inputs = [
                    ROOT / "components/analysis/detection/models/nanodet-int8.onnx",
                    runtime / "cpu.wasm",
                ]
                image = None
                if args.recording:
                    frame = subprocess.check_output(
                        [
                            "ffmpeg",
                            "-nostdin",
                            "-v",
                            "error",
                            "-ss",
                            "5",
                            "-i",
                            str(args.recording),
                            "-map",
                            "0:v:0",
                            "-frames:v",
                            "1",
                            "-vf",
                            "scale=416:416",
                            "-c:v",
                            "rawvideo",
                            "-pix_fmt",
                            "rgb24",
                            "-f",
                            "rawvideo",
                            "-",
                        ]
                    )
                    assert len(frame) == 416 * 416 * 3
                    image = base64.b64encode(frame).decode()
                rows = page.evaluate(
                    "v=>DeviceCosts.bundledQuantizedFixture(...v)",
                    [
                        *[base64.b64encode(p.read_bytes()).decode() for p in inputs],
                        image,
                    ],
                )
                assert all(
                    len(row["heads"]) == 6
                    and all(h["different"] == 0 for h in row["heads"])
                    for row in rows
                ), rows
                results.append({"quantized": rows})
            elif args.tracking:
                results.append(
                    {"trackEvents": page.evaluate("()=>DeviceCosts.trackingFixture()")}
                )
            elif args.clahe:
                setup_native(page)
                results.append(
                    {
                        "localContrast": page.evaluate(
                            "()=>DeviceCosts.contrastFixture()"
                        )
                    }
                )
                results.append(
                    {"roiGate": page.evaluate("()=>DeviceCosts.roiGateFixture()")}
                )
                results.append(
                    {"trackEvents": page.evaluate("()=>DeviceCosts.trackingFixture()")}
                )
                detections = page.evaluate("()=>DeviceCosts.detectorFixture()")
                results.append({"detectors": detections})
                import cv2
                import numpy as np

                for case, w, h in [
                    (-1, 7, 12),
                    (-1, 17, 19),
                    (-1, 32, 24),
                    (-1, 127, 96),
                    (63, 115, 65),
                    (73, 115, 65),
                ]:
                    amount, clip = (1.5, 2.4) if case < 0 else (1.84, 2.8)
                    rng = np.random.default_rng(w * 100 + h)
                    image = rng.integers(0, 256, (h, w, 4), dtype=np.uint8)
                    if case >= 0:
                        pixels = subprocess.check_output(
                            [
                                "ffmpeg",
                                "-nostdin",
                                "-v",
                                "error",
                                "-i",
                                str(
                                    ROOT / "testing/fixtures/motion_20010203175531.mp4"
                                ),
                                "-vf",
                                f"select=eq(n\\,{case}),format=rgba,crop={w}:{h}:102:57",
                                "-frames:v",
                                "1",
                                "-c:v",
                                "rawvideo",
                                "-pix_fmt",
                                "rgba",
                                "-f",
                                "rawvideo",
                                "-",
                            ]
                        )
                        image = (
                            np.frombuffer(pixels, dtype=np.uint8)
                            .reshape(h, w, 4)
                            .copy()
                        )
                    image[:, :, 3] = 255
                    ycc = cv2.cvtColor(image[:, :, :3], cv2.COLOR_RGB2YCrCb)
                    lut = np.floor(
                        (np.arange(256) / 255.0) ** (1 / amount) * 255 + 0.5
                    ).astype(np.uint8)
                    ycc[:, :, 0] = lut[ycc[:, :, 0]]
                    if w >= 16 and h >= 16:
                        ycc[:, :, 0] = cv2.createCLAHE(clip, (8, 8)).apply(ycc[:, :, 0])
                    expected = cv2.cvtColor(ycc, cv2.COLOR_YCrCb2RGB)
                    values = page.evaluate(
                        "([data,w,h,g,c])=>DeviceCosts.enhanceFixture(data,w,h,g,c)",
                        [image.ravel().tolist(), w, h, amount, clip],
                    )
                    gpu = np.array(values, dtype=np.uint8).reshape(h, w, 4)[:, :, :3]
                    native_values = page.evaluate(
                        "q=>reference(q)",
                        {
                            "op": "enhance",
                            "gamma": round(100 * amount),
                            "clip": round(10 * clip),
                            "width": w,
                            "height": h,
                            "pixels": image.ravel().tolist(),
                        },
                    )
                    canonical = np.asarray(native_values, dtype=np.uint8).reshape(
                        h, w, 4
                    )[:, :, :3]
                    native_error = int(np.abs(canonical.astype(np.int32) - gpu).max())
                    assert native_error == 0, (case, w, h, native_error)
                    diff = np.abs(expected.astype(np.int32) - gpu)
                    maximum = int(np.max(diff))
                    results.append(
                        {
                            "width": w,
                            "height": h,
                            "maxChannelError": maximum,
                            "nativeMaxChannelError": native_error,
                            "nativeDifferent": int(np.count_nonzero(canonical != gpu)),
                            "case": case,
                            "meanChannelError": float(diff.mean()),
                        }
                    )
                    assert maximum <= 1, (w, h, maximum)
                w, h = 48, 40
                model = cv2.createBackgroundSubtractorMOG2(25, 24, True)
                model.setShadowThreshold(0.55)
                frames = []
                expected = []
                k3 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3))
                k5 = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (5, 5))

                def clean(mask):
                    return cv2.morphologyEx(
                        cv2.morphologyEx(mask.astype(np.uint8), cv2.MORPH_OPEN, k3),
                        cv2.MORPH_CLOSE,
                        k5,
                    )

                for i in range(24):
                    rgb = np.full((h, w, 3), 92 + (i // 9) * 3, dtype=np.uint8)
                    if i >= 5:
                        rgb[5:21, (i % 16) : i % 16 + 11] = [19, 37, 26]
                    if i > 13:
                        rgb[22:33, 20:40] = [156, 54, 82]
                    rgba = cv2.cvtColor(rgb, cv2.COLOR_RGB2RGBA)
                    frames.append(rgba.ravel().tolist())
                    raw = model.apply(rgb, learningRate=-1)
                    color = rgb.astype(np.int32)
                    y = (
                        77 * color[:, :, 0] + 150 * color[:, :, 1] + 29 * color[:, :, 2]
                    ) >> 8
                    expected.append(
                        clean(raw == 255) | (clean((raw == 127) & (y < 72)) << 1)
                    )
                gpu = page.evaluate(
                    "([frames,w,h])=>DeviceCosts.foregroundFixture(frames,w,h)",
                    [frames, w, h],
                )
                native_masks = page.evaluate(
                    "q=>reference(q)",
                    {"op": "foreground", "width": w, "height": h, "frames": frames},
                )
                native_mismatch = int(
                    np.count_nonzero(np.asarray(native_masks) != np.asarray(gpu))
                )
                assert native_mismatch == 0, native_mismatch
                mismatch = int(
                    np.count_nonzero(
                        np.array(gpu).reshape(-1, h, w) != np.array(expected)
                    )
                )
                results.append(
                    {
                        "mogFrames": len(frames),
                        "comparedPixels": len(frames) * h * w,
                        "mismatches": mismatch,
                        "nativeMismatches": native_mismatch,
                    }
                )
                assert mismatch == 0, results[-1]
                for w, h in [(128, 96), (161, 133), (320, 216)]:
                    rng = np.random.default_rng(w)
                    previous = rng.integers(5, 245, (h, w), dtype=np.uint8)
                    current = cv2.warpAffine(
                        previous,
                        np.float32([[1, 0, 2], [0, 1, -1]]),
                        (w, h),
                        borderMode=cv2.BORDER_REFLECT_101,
                    )
                    small = (w // 2, h // 2)
                    a, b = (
                        cv2.resize(im, small, interpolation=cv2.INTER_AREA)
                        for im in (previous, current)
                    )
                    expected = cv2.calcOpticalFlowFarneback(
                        a, b, None, 0.5, 2, 11, 2, 5, 1.1, 0
                    )
                    values = page.evaluate(
                        "([a,b,w,h])=>DeviceCosts.flowFixture(a,b,w,h)",
                        [previous.ravel().tolist(), current.ravel().tolist(), w, h],
                    )
                    native_flow = page.evaluate(
                        "q=>reference(q)",
                        {
                            "op": "flow",
                            "width": w,
                            "height": h,
                            "previous": previous.ravel().tolist(),
                            "current": current.ravel().tolist(),
                        },
                    )
                    native_delta = float(
                        np.max(np.abs(np.asarray(native_flow) - np.asarray(values)))
                    )
                    assert native_delta < 0.15, native_delta
                    diff = np.abs(np.array(values).reshape(expected.shape) - expected)
                    row = {
                        "flowWidth": w,
                        "flowHeight": h,
                        "maximumPx": float(diff.max()),
                        "nativeMaximumPx": native_delta,
                        "meanPx": float(diff.mean()),
                    }
                    print(row, flush=True)
                    results.append(row)
                    assert (
                        np.all(np.isfinite(diff))
                        and row["meanPx"] < 0.01
                        and row["maximumPx"] < 0.15
                    ), row
                page.evaluate("window.closeNative()")
            for side in (
                () if args.clahe or args.tracking or args.quantized else (96, 160)
            ):
                result = page.evaluate(
                    "([wasm,side])=>DeviceCosts.measure(wasm,side)", [wasm, side]
                )
                results.append(result)
                print(side, result["stageMs"], flush=True)
        finally:
            browser.close()
    args.out.parent.mkdir(exist_ok=True, parents=True)
    args.out.write_text(json.dumps(results, indent=2) + "\n")


if __name__ == "__main__":
    main()
