"""Exercise single-GPU selection and persistent scores through the offline release.

Distinct adapter identities and startup failures are simulated. Successful GPU
work runs on Chromium SwiftShader so the fixture also works without physical GPUs.
"""

import json
from pathlib import Path
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright

from gpu_diagnostics import FIX, open_settings_diag, run_batch
from recording import ROOT, standalone_url
from release_dom import selector
from event_files import empty_task, observe_empty_task
from workflows import option


SOFTWARE_GPU_FLAGS = [
    "--enable-unsafe-webgpu",
    "--use-webgpu-adapter=swiftshader",
    "--use-angle=swiftshader",
]


GPU_FIXTURE = r"""({failure, single, storageBlocked, workerPrelude}) => {
  const info = (id) => ({vendor: 'fixture', architecture: id, isFallbackAdapter: false});
  const select = (options) => single || options?.powerPreference === 'low-power' ? 'slow' : 'fast';
  globalThis.benchmarks = [];
  globalThis.attempts = [];
  if (single) Object.defineProperty(navigator, 'platform', {value: 'Win32'});
  if (storageBlocked) {
    const open = IDBFactory.prototype.open;
    IDBFactory.prototype.open = function(name, ...args) {
      if (name === 'surveillance-settings-v2') throw new Error('Fixture blocks settings IndexedDB');
      return open.call(this, name, ...args);
    };
  }
  Object.defineProperty(navigator.gpu, 'requestAdapter', {value: async (options) => {
    const id = select(options);
    return {info: info(id), features: new Set(), limits: {}, async requestDevice() {
      benchmarks.push(id);
      return {
        createBuffer: () => ({destroy() {}}),
        createShaderModule() {},
        async createComputePipelineAsync() { return {getBindGroupLayout() {}}; },
        createBindGroup() {},
        createCommandEncoder: () => ({
          beginComputePass: () => ({setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {}}),
          finish() {},
        }),
        queue: {submit() {}, async onSubmittedWorkDone() {
          if (id === 'slow') await new Promise((done) => setTimeout(done, 35));
        }},
        destroy() {},
      };
    }};
  }});
  const shim = ({failure, single}) => {
    if (!navigator.gpu) return;
    const requestNative = navigator.gpu.requestAdapter.bind(navigator.gpu);
    Object.defineProperty(navigator.gpu, 'requestAdapter', {value: async (options) => {
      const real = await requestNative();
      if (!real) throw new Error('SwiftShader adapter unavailable');
      const id = single || options?.powerPreference === 'low-power' ? 'slow' : 'fast';
      return {info: {vendor: 'fixture', architecture: id, isFallbackAdapter: false},
        features: real.features, limits: real.limits, async requestDevice(options) {
          self.postMessage({fixtureAttempt: id});
          if (failure === 'cancel' && id === 'fast') return await new Promise(() => {});
          if (failure === 'all' || (failure === 'fast' && id === 'fast'))
            throw new Error('Fixture adapter initialization failed');
          return await real.requestDevice(options);
        }};
    }});
  };
  // The batch coordinator owns child workerpool Workers. Preserve the same simulated
  // adapter identities and failure injection across that real communication boundary.
  const wrapChildren = (prefix) => {
    if (typeof Worker === 'undefined') return;
    const urls=new Map(),make=URL.createObjectURL.bind(URL),Native=Worker;
    URL.createObjectURL=blob=>{const u=make(blob);if(blob.type==='text/javascript')urls.set(u,blob);return u;};
    globalThis.Worker=class extends Native {
      constructor(url,options){
        const src=urls.get(String(url));
        super(src?make(new Blob([prefix,src],{type:'text/javascript'})):url,options);
        this.addEventListener('message', e=>{
          if(e.data?.fixtureAttempt){e.stopImmediatePropagation();self.postMessage(e.data);}
        },true);
      }
    };
  };
  const urls = new Map();
  const createURL = URL.createObjectURL.bind(URL);
  URL.createObjectURL = (blob) => {
    const url = createURL(blob);
    if (blob.type === 'text/javascript') urls.set(url, blob);
    return url;
  };
  const NativeWorker = Worker;
  globalThis.Worker = class extends NativeWorker {
    constructor(url, options) {
      const blob = urls.get(String(url));
      const prelude = `(${shim})(${JSON.stringify({failure, single})});\n${workerPrelude}\n`;
      const installed=prelude+"\n("+wrapChildren+")("+JSON.stringify(prelude)+");\n";
      super(blob ? createURL(new Blob([installed, blob], {type: 'text/javascript'})) : url, options);
      this.addEventListener('message', (event) => {
        if (!event.data?.fixtureAttempt) return;
        event.stopImmediatePropagation();
        attempts.push(event.data.fixtureAttempt);
      }, true);
    }
  };
}"""


READ_CACHE = """() => new Promise((resolve, reject) => {
  const request = indexedDB.open('surveillance-settings-v2');
  request.onerror = () => reject(request.error);
  request.onsuccess = () => {
    const db = request.result;
    const tx = db.transaction('settings', 'readonly');
    const state = tx.objectStore('settings').get('state');
    tx.oncomplete = () => {
      db.close();
      resolve(state.result?.values?.gpuBenchmarks?.measurements ?? []);
    };
    tx.onabort = () => { db.close(); reject(tx.error); };
  };
})"""


def install_gpu_fixture(
    context, *, failure=None, single=False, storage_blocked=False, worker_prelude=""
):
    config = {
        "failure": failure,
        "single": single,
        "storageBlocked": storage_blocked,
        "workerPrelude": worker_prelude,
    }
    context.add_init_script(script=f"({GPU_FIXTURE})({json.dumps(config)})")


def open_page(context, *, failure=None, single=False, storage_blocked=False):
    install_gpu_fixture(
        context, failure=failure, single=single, storage_blocked=storage_blocked
    )
    page = context.new_page()
    page.goto(standalone_url(), wait_until="networkidle")
    page.get_by_role("tab", name="数据包").wait_for()
    return page


def two_adapters(page):
    card = open_settings_diag(page)
    rows = card.locator(selector(".gpu-adapter-row"))
    rows.nth(1).wait_for()
    assert rows.first.get_attribute("data-gpu-id") == "fixture|fast|hw"
    return card


def load_recording(page):
    page.get_by_label("选择本地录像").set_input_files(str(FIX))
    page.get_by_text("索引就绪", exact=False).first.wait_for()
    page.get_by_role("tab", name="区域与参数").click()
    page.get_by_role("button", name="居中添加").click()
    # Adapter ranking/failover is a functional test on SwiftShader. Exercise
    # actual inference while keeping the complete 180-dispatch network tractable.
    interval=page.get_by_role("spinbutton",name="采样间隔（秒）")
    interval.fill("0.5")
    interval.press("Tab")


def configure_threads(page, cap):
    option(page,page.get_by_label("分析模式"),"混合运行模式")
    option(page,page.get_by_label("WebGPU 显卡加载"),"仅性能最强 GPU")
    page.get_by_role("spinbutton", name="CPU 数上限（逻辑核）").fill(str(cap))
    page.get_by_role("button", name="应用并保存", exact=True).click()


def try_model(page):
    page.get_by_role("button", name="模型", exact=True).click()
    page.get_by_role("button", name="导入本地模型或指定下载地址").click()
    form = page.locator(selector(".model-form"))
    option(page, form.locator("label").filter(has_text="输出适配").get_by_role("combobox"), "已完成 NMS 的检测框")
    form.get_by_role("spinbutton").fill("32")
    form.get_by_role("spinbutton").press("Tab")
    form.locator("textarea").fill("测试目标")
    form.locator("input[type=file]").set_input_files(str(FIX.with_name("box.onnx")))
    page.get_by_role("button", name="校验并导入本地模型").click()
    page.get_by_text("模型已启用 · 仅本次会话", exact=True).wait_for(timeout=30000)


def main():
    bundled = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"), None)
    with sync_playwright() as pw, TemporaryDirectory(prefix="surveillance-gpu-") as directory:
        browser_args = {
            "args": SOFTWARE_GPU_FLAGS,
            "executable_path": str(bundled or pw.chromium.executable_path),
        }
        context_args = {**browser_args, "offline": True, "accept_downloads": True}
        profile = Path(directory) / "profile"
        context = pw.chromium.launch_persistent_context(str(profile), **context_args)
        try:
            page = open_page(context)
            two_adapters(page)
            assert page.evaluate("benchmarks") == ["fast", "slow"]
            page.wait_for_function(f"async () => (await ({READ_CACHE})()).length === 2")
            configure_threads(page, 3)
            load_recording(page)
            _, doc = run_batch(page)
            assert [a["id"] for a in doc["resources"]["loadedGpus"]] == ["fixture|fast|hw"]
            assert set(page.evaluate("attempts")) == {"fast"}
        finally:
            context.close()

        context = pw.chromium.launch_persistent_context(str(profile), **context_args)
        try:
            page = open_page(context, failure="fast")
            card = two_adapters(page)
            assert page.evaluate("benchmarks") == []
            card.get_by_role("button", name="重新检测").click()
            page.wait_for_function("benchmarks.length === 2")
            card.locator(selector(".gpu-adapter-row")).nth(1).wait_for()
            configure_threads(page, 1)
            load_recording(page)
            _, doc = run_batch(page)
            resources = doc["resources"]
            assert resources["fused"] and resources["inferenceWorkers"] == 0, resources
            assert [a["id"] for a in resources["loadedGpus"]] == ["fixture|slow|hw"], resources
            assert [i["gpuId"] for i in resources["gpuLanePlan"]] == ["fixture|slow|hw"], resources
            assert page.evaluate("attempts.slice(0, 2)") == ["fast", "slow"]
            assert page.evaluate("attempts.slice(2).every((id) => id === 'slow')")
            page.evaluate("attempts.length = 0")
            try_model(page)
            assert page.evaluate("attempts") == ["fast", "slow"]
            page.get_by_role("dialog").locator(".ant-modal-close").click()
            two_adapters(page)
            page.get_by_role("button", name="一键初始化", exact=True).click()
            page.get_by_role("button", name="确认初始化", exact=True).click()
            page.wait_for_function(f"async () => (await ({READ_CACHE})()).length === 0")
        finally:
            context.close()

        browser = pw.chromium.launch(**browser_args)
        try:
            with browser.new_context(offline=True, accept_downloads=True) as ctx:
                page = open_page(ctx, failure="all")
                two_adapters(page)
                configure_threads(page, 3)
                load_recording(page)
                _, doc = run_batch(page)
                resources = doc["resources"]
                assert resources["deviceAffinity"] == "cpu" and not resources.get("loadedGpus"), resources
                assert page.evaluate("attempts") == ["fast", "slow"]
            with browser.new_context(offline=True) as ctx:
                page = open_page(ctx, failure="cancel")
                two_adapters(page)
                configure_threads(page, 3)
                load_recording(page)
                observe_empty_task(page)
                page.get_by_role("button", name="开始运动侦测").click()
                page.wait_for_function("attempts.length === 1")
                page.get_by_role("button", name="取消检测", exact=True).click()
                page.get_by_text("已停止，未开始检测", exact=True).wait_for()
                assert page.get_by_role("progressbar", name="任务总进度").get_attribute("aria-valuenow") == "100"
                assert page.evaluate("attempts") == ["fast"]
                page.get_by_role("tab", name="事件", exact=True).click()
                resources = empty_task(page)["resources"]
                assert not resources.get("loadedGpus") and not resources.get("gpuLanePlan"), resources
            with browser.new_context(offline=True) as ctx:
                page = open_page(ctx, storage_blocked=True)
                two_adapters(page)
                assert page.evaluate("benchmarks") == ["fast", "slow"]
                page.reload(wait_until="networkidle")
                two_adapters(page)
                assert page.evaluate("benchmarks") == []
            with browser.new_context(offline=True, viewport={"width": 390, "height": 844}) as ctx:
                page = open_page(ctx, single=True, storage_blocked=True)
                card = open_settings_diag(page)
                card.get_by_text("浏览器当前提供 1 张 WebGPU 显卡", exact=False).wait_for()
                card.get_by_text("将浏览器设为「高性能」", exact=False).wait_for()
                assert card.evaluate("(el) => el.scrollWidth <= el.clientWidth")
                assert page.evaluate("benchmarks") == []
        finally:
            browser.close()
    print("Offline GPU checks passed: persisted scores, refresh/reset, single-card selection, retry, CPU fallback, cancellation, model trial, and Windows guidance")


if __name__ == "__main__":
    main()
