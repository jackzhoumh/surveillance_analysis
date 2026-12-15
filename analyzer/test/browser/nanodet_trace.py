"""Compare chosen internal activations with the same model and the bundled ORT CPU bridge."""

import argparse
import base64
import json
import math
import runpy
from pathlib import Path
import subprocess
import sys
from playwright.sync_api import sync_playwright
from recording import ROOT


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--steps", nargs="+", type=int, required=True)
    p.add_argument("--seed", type=int, default=2)
    args = p.parse_args()
    sys.path.insert(0, str(ROOT / "out/testtools"))
    import onnx
    from onnx import helper, TensorProto

    sys.argv = ["nanodet_gpu.py", "--check"]
    layout = runpy.run_path(str(ROOT / "buildtools/nanodet_gpu.py"))
    model = onnx.load(str(layout["source"]))
    del model.graph.output[:]
    info = []
    for step in args.steps:
        kind, name, *_ = layout["steps"][step]
        shape = layout["arrays"][name][2]
        flt = kind in ("dequantize", "maxPool")
        model.graph.output.append(
            helper.make_tensor_value_info(
                name, TensorProto.FLOAT if flt else TensorProto.INT8, shape
            )
        )
        info.append(
            dict(
                name=name,
                step=step,
                offset=layout["addr"](name),
                size=math.prod(shape),
                float=flt,
            )
        )
    runtime = ROOT / "public/runtime/ort"
    base = lambda b: base64.b64encode(b).decode()
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """import {build} from 'vite'; await build({configFile:false,publicDir:false,build:{outDir:'out/device-costs',lib:{entry:'analyzer/test/browser/device-costs.ts',formats:['iife'],name:'DeviceCosts',fileName:()=>'audit.js'}}})""",
        ],
        cwd=ROOT,
        stdout=subprocess.DEVNULL,
        check=True,
    )
    doc = ROOT / "out/device-costs/index.html"
    doc.write_text('<!doctype html><script src="audit.js"></script>')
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
            page = b.new_context(offline=True).new_page()
            page.goto(doc.as_uri())
            for f in ("cpu-factory.js", "ort.js"):
                page.add_script_tag(content=(runtime / f).read_text())
            result = page.evaluate(
                "v=>DeviceCosts.quantizedTrace(...v)",
                [
                    base(layout["binary"]),
                    base(model.SerializeToString()),
                    base((runtime / "cpu.wasm").read_bytes()),
                    info,
                    args.seed,
                ],
            )
            print(json.dumps(result), flush=True)
        finally:
            b.close()


if __name__ == "__main__":
    main()
