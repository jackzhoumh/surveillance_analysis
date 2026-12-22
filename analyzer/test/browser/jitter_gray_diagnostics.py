"""Verify non-blocking gray comparisons and file-scoped GPU loss in the offline release."""

import json
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import expect, sync_playwright

from gpu_selection import SOFTWARE_GPU_FLAGS, install_gpu_fixture
from jitter_workflow import analyze, number, setup_regions, configure_accelerator
from recording import ROOT, standalone_url
from release_dom import selector


LOSE_DEVICE_AFTER_FIRST_BATCH = """
(() => {
  if (typeof GPUDevice === 'undefined') return;
  // Simulate previously measured rates for this loss test only. On SwiftShader
  // real CPU trials usually win, so a preferred mode cannot force a GPU retry.
  self.addEventListener('message', ({data}) => {
    if (data?.type !== 'start' || !data.costs) return;
    data.costs = new Proxy(data.costs, {get(target, key) {
      if (typeof key !== 'string' || !key.startsWith('[')) return target[key];
      return target[key] ?? {rate:key.endsWith('cpu') ? 1 : 10, startupMs:0, recorded:Date.now()};
    }});
  });
  let loseDevice = false;
  let copies = 0;
  let jitterDevice;
  self.addEventListener('message', ({data}) => {
    if (data?.method !== 'analyze') return;
    loseDevice = data.params[0].file.file.name.startsWith('Loss_');
    copies = 0;
    jitterDevice = undefined;
  });
  const createPipeline = GPUDevice.prototype.createComputePipelineAsync;
  GPUDevice.prototype.createComputePipelineAsync = function(descriptor) {
    if (loseDevice && descriptor.compute.entryPoint === 'verifyInput') jitterDevice = this;
    return createPipeline.call(this, descriptor);
  };
  for (const name of ['copyExternalImageToTexture','writeTexture']) {
    const original=GPUQueue.prototype[name];
    GPUQueue.prototype[name]=function(...args){
      if(jitterDevice && this===jitterDevice.queue && ++copies===9)jitterDevice.destroy();
      return original.apply(this,args);
    };
  }
})();
"""


def make_clip(path: Path):
    """Produce 17 frames with chroma clipping in both ROIs, the left ROI, then the right ROI."""
    luma = bytes([25]) * (128 * 128)
    neutral_chroma = bytes([128]) * (64 * 64)
    frames = bytearray()
    for n in range(17):
        cb_row = bytes(
            32 if n == 0 or (n == 3 and x < 16) or (n == 16 and x >= 35) else 128
            for x in range(64)
        )
        frames.extend(luma + cb_row * 64 + neutral_chroma)
    subprocess.run(
        [
            "ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", "yuv420p",
            "-video_size", "128x128", "-framerate", "10", "-i", "-", "-c:v", "libx264",
            "-pix_fmt", "yuv420p", "-g", "1", "-crf", "8", "-color_range", "pc",
            "-colorspace", "bt709", "-color_trc", "bt709", "-color_primaries", "bt709", str(path),
        ],
        input=frames,
        check=True,
    )


def verify_task(browser, clip, loss_clip=None):
    viewport = {"width": 390, "height": 660} if loss_clip else {"width": 1440, "height": 900}
    with browser.new_context(offline=True, accept_downloads=True, viewport=viewport) as context:
        install_gpu_fixture(
            context, worker_prelude=LOSE_DEVICE_AFTER_FIRST_BATCH if loss_clip else ""
        )
        requests = []
        errors = []
        context.on(
            "request",
            lambda r: requests.append(r.url) if r.url.startswith(("http:", "https:")) else None,
        )
        page = context.new_page()
        page.on("pageerror", lambda error: errors.append(str(error)))
        page.goto(standalone_url(), wait_until="networkidle")
        configure_accelerator(page, "混合运行模式" if loss_clip else "仅 GPU 模式", "fast")
        paths = [str(clip), str(loss_clip)] if loss_clip else [str(clip)]
        page.get_by_label("选择本地录像").set_input_files(paths)
        page.get_by_text("索引就绪", exact=False).nth(len(paths) - 1).wait_for()
        page.get_by_role("tab", name="区域与参数").click()
        setup_regions(page, (128, 128), 2, 24, False)
        _, doc = analyze(page, expect_empty=True)
        assert not doc["events"], doc["events"]
        inputs = {recording["name"]: recording["id"] for recording in doc["snapshot"]["inputs"]}
        routes = doc["resources"]["jitterFiles"]
        gpu = routes[inputs[clip.name]]
        assert gpu["backend"] == "webgpu" and not gpu.get("fallback"), gpu
        assert gpu["grayMismatchFrames"] == 3 and gpu["verifiedFrames"] == 14, gpu
        assert gpu["firstGrayMismatchSample"] == 0, gpu
        for file_id in inputs.values():
            assert sum(
                span["last"] - span["first"] + 1
                for span in doc["coverage"]
                if span["fileId"] == file_id
            ) == 17, doc["coverage"]

        collapsed = page.get_by_role("button", name="展开任务详情", exact=True)
        if collapsed.is_visible():
            collapsed.press("Enter")
        page.get_by_text("任务快照与分片进度", exact=True).press("Enter")
        summary = page.get_by_text("灰度一致 14 帧 · 灰度差异 3 帧 · 首个差异采样 0", exact=False)
        summary.scroll_into_view_if_needed()
        expect(summary).to_be_in_viewport()
        warnings = page.locator(selector(".task-runtime-warnings li")).filter(
            has_text="GPU（WebGPU Q31）"
        )
        if not loss_clip:
            expect(warnings).to_have_count(0)
        else:
            cpu = routes[inputs[loss_clip.name]]
            assert cpu["backend"] == "cpu" and "lost" in cpu.get("fallback", "").lower(), cpu
            attempt = cpu["gpuAttempt"]
            assert attempt["verifiedFrames"] == 6 and attempt["grayMismatchFrames"] == 2, attempt
            assert attempt["firstGrayMismatchSample"] == 0, attempt
            expect(warnings).to_have_count(1)
            expect(warnings.locator(selector(".task-warn-count"))).to_have_count(0)

        page.get_by_role("tab", name="日志", exact=True).click()
        log_row = page.locator(selector(".log-row")).filter(has_text=f"{clip.name} · 灰度差异 3 帧")
        log_row.get_by_text("诊断详情", exact=True).click()
        expect(log_row.get_by_text('"firstGrayMismatchSample":0', exact=False)).to_be_visible()
        assert not requests and not errors, (requests, errors)
        return routes


def main():
    with TemporaryDirectory(prefix="jitter-gray-") as directory, sync_playwright() as pw:
        folder = Path(directory)
        clip = folder / "Color_20010203120000.mp4"
        loss_clip = folder / "Loss_20010204120000.mp4"
        make_clip(clip)
        shutil.copyfile(clip, loss_clip)
        exe = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
        with pw.chromium.launch(executable_path=str(exe), args=SOFTWARE_GPU_FLAGS) as browser:
            report = {
                "comparison": verify_task(browser, clip),
                "deviceLoss": verify_task(browser, clip, loss_clip),
            }
            print(json.dumps(report), flush=True)


if __name__ == "__main__":
    main()
