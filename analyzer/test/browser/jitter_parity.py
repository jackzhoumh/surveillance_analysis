"""Execute the actual compiled WebGPU and WASM kernels on identical deterministic frames."""

import argparse
import json
import subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT
from hardware import FLAGS


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--software", action="store_true")
    parser.add_argument("--virtual-display",action="store_true")
    args = parser.parse_args()
    folder = ROOT / "out/jitter-reference"
    subprocess.run(
        [
            "node",
            "--input-type=module",
            "-e",
            """
import {build} from 'vite';
await build({configFile:false,publicDir:false,build:{outDir:'out/jitter-reference',lib:{entry:'analyzer/test/browser/jitter-reference.ts',formats:['iife'],name:'JitterAudit',fileName:()=>'audit.js'},minify:false}});
""",
        ],
        cwd=ROOT,
        check=True,
        stdout=subprocess.DEVNULL,
    )
    (folder / "index.html").write_text(
        '<!doctype html><meta charset="utf-8"><script src="audit.js"></script>'
    )
    with sync_playwright() as pw:
        exe = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
        flags = (
            [
                "--enable-unsafe-webgpu",
                "--use-angle=swiftshader",
                "--enable-unsafe-swiftshader",
            ]
            if args.software
            else FLAGS
        )
        if not args.software and Path("/usr/bin/microsoft-edge").exists():
            exe = Path("/usr/bin/microsoft-edge")
        browser = pw.chromium.launch(
            executable_path=str(exe),
            headless=args.software,
            args=flags if args.software or args.virtual_display else ["--enable-features=Vulkan"],
            ignore_default_args=[]
            if args.software
            else ["--enable-unsafe-swiftshader", "--disable-field-trial-config"],
        )
        try:
            p = browser.new_page()
            p.goto((folder / "index.html").as_uri())
            binary = (
                ROOT / "components/analysis/motion/jitter-core/jitter.wasm"
            ).read_bytes()
            print(
                json.dumps(
                    p.evaluate(
                        "([b,s])=>JitterAudit.audit(b,s)", [list(binary), args.software]
                    )
                ),
                flush=True,
            )
        finally:
            browser.close()


if __name__ == "__main__":
    main()
