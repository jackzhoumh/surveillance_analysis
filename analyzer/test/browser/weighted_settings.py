"""Verify the released form, interrupted GPU diagnostics and automatic ROI snapshots offline."""
from playwright.sync_api import expect, sync_playwright
from analysis_qos import timed_action, p95
from recording import ROOT, launch, standalone_url
from release_dom import selector
from event_files import empty_task, observe_empty_task
from workflows import option, report_file

SETUP = """() => {
  localStorage.setItem('surv:v1:params', JSON.stringify({prioritySpeedRatio:1.25}));
  window.saves=0;
  const put=IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put=function(value,key,...args){
    if(this.name==='settings' && key==='state') saves++;
    return put.call(this,value,key,...args);
  };
  window.stall='queue';
  window.probes=0;
  window.liveDevices=0;
  Object.defineProperty(navigator,'gpu',{value:{
    async requestAdapter(options) {
      probes++;
      if(stall==='adapter')return new Promise(()=>{});
      if(!stall)return null;
      const name=options?.powerPreference==='low-power'?'slow':'fast';
      return {info:{vendor:'fixture',architecture:name,isFallbackAdapter:false},limits:{},
        features:new Set(),async requestDevice() {
          liveDevices++;
          return {createBuffer:()=>({destroy(){}}),createShaderModule(){},
            async createComputePipelineAsync(){return {getBindGroupLayout(){}}},
            createBindGroup(){},
            createCommandEncoder:()=>({beginComputePass:()=>({setPipeline(){},setBindGroup(){},
              dispatchWorkgroups(){},end(){}}),finish(){}}),
            queue:{submit(){},onSubmittedWorkDone(){return new Promise(()=>{})}},
            destroy(){liveDevices--}};
        }};
    }
  }});
}"""


def main():
    with sync_playwright() as pw:
        browser = launch(pw)
        with browser.new_context(offline=True, viewport={"width": 1440, "height": 900}) as context:
            errors, network = [], []
            p = context.new_page()
            p.on("pageerror", lambda e: errors.append(str(e)))
            p.on("request", lambda r: network.append(r.url) if r.url.startswith(("https:", "http:")) else None)
            p.add_init_script(f"({SETUP})()")
            p.set_default_timeout(12000)
            p.goto(standalone_url(), wait_until="networkidle")
            def button(name):
                return p.get_by_role("button", name=name, exact=True)
            opener = button("高级配置")
            modal = p.get_by_role("dialog", name="高级配置")
            apply = button("应用并保存")
            cpu = modal.get_by_label("CPU 数上限（逻辑核）", exact=True)
            mem = modal.get_by_label("批量分析内存预算", exact=True)
            ratio = modal.get_by_label("处理器速度筛选倍率", exact=True)
            opener.click()
            p.wait_for_function("liveDevices===1")
            assert float(ratio.input_value()) == 2
            assert modal.get_by_role("slider").count() == 0
            assert "浏览器可用" not in modal.inner_text() and "预算约束批量任务" not in modal.inner_text()
            p.evaluate("window.saves=0")
            cpu.fill("2")
            modal.get_by_label("提示阈值").fill("0.1")
            apply.click()
            modal.wait_for(state="hidden")
            p.wait_for_function("liveDevices===0 && saves===1")
            p.evaluate("window.stall='adapter'")
            opener.click()
            modal.get_by_role("alert").filter(has_text="探测失败或超时").wait_for(timeout=9000)
            p.evaluate("window.stall=''")
            button("重新检测").click()
            modal.get_by_text("浏览器未返回可用 WebGPU 适配器").wait_for()
            cpu.hover()
            expect(p.get_by_role("tooltip").filter(has_text="本批最多使用 2 核")).to_be_visible()
            mem.hover()
            expect(p.get_by_role("tooltip").filter(has_text="预算约束批量任务")).to_be_visible()
            p.set_viewport_size({"width": 390, "height": 660})
            for field, invalid, valid in [(cpu,"-1","2"),(ratio,"0.9","2"),(mem,"-1","0")]:
                field.fill(invalid)
                modal.get_by_label("提示阈值").click()
                apply.click()
                expect(field).to_be_focused()
                expect(field).to_be_in_viewport()
                field.fill(valid)
            ratio.fill("1.25")
            apply.click()
            modal.wait_for(state="hidden")
            p.reload(wait_until="networkidle")
            p.evaluate("window.stall=''")
            opener.click()
            assert float(ratio.input_value()) == 1.25
            option(p,modal.get_by_role("combobox", name="分析模式"),"仅 GPU 模式")
            ratio.fill("2")
            ratio.press("Escape")
            modal.wait_for(state="hidden",timeout=1500)
            opener.click()
            assert float(ratio.input_value()) == 1.25
            option(p,modal.get_by_role("combobox", name="分析模式"),"仅 CPU 模式")
            apply.click()
            modal.wait_for(state="hidden")
            p.set_viewport_size({"width": 1440, "height": 900})
            p.get_by_label("选择本地录像").set_input_files(str(next((ROOT/"testing/fixtures").glob("*.mp4"))))
            p.get_by_text("索引就绪",exact=False).first.wait_for()
            p.wait_for_function("document.querySelector('canvas[aria-label=录像画面]')?.dataset.pts==='0'")
            p.get_by_role("tab", name="区域与参数").click()
            button("居中添加").click()
            p.locator(selector(".roi-params-box summary")).click()
            option(p,p.get_by_label("检测模式",exact=True),"小框像素抖动/碰撞")
            pct = p.get_by_label("最小变化像素占比 (%)",exact=True)
            weight = p.get_by_label("非特征像素权重",exact=True)
            automatic = p.get_by_text("自动 · 特征占比",exact=False)
            automatic.wait_for()
            initial = float(pct.input_value())
            share = float(automatic.inner_text().split()[-1].rstrip("%"))
            assert initial == max(1, share) and float(weight.input_value()) == .5
            button("播放").click()
            p.wait_for_function("Number(document.querySelector('canvas[aria-label=录像画面]').dataset.pts)>1")
            button("暂停").click()
            assert float(pct.input_value()) == initial
            pct.press("ArrowUp")
            assert float(pct.input_value()) == round(initial+.1,1)
            start = button("开始运动侦测")
            for v in ("0.9","100.1","5.15"):
                pct.fill(v)
                pct.press("Tab")
                expect(pct).to_have_attribute("aria-invalid","true")
                expect(start).to_be_disabled()
            for v in ("1.0","1.1","5.1","99.9","100.0"):
                pct.fill(v)
                pct.press("Tab")
                expect(start).to_be_enabled()
            p.get_by_label("区域宽度",exact=True).fill("20")
            assert float(pct.input_value()) == 100
            pct.fill("")
            pct.press("Tab")
            automatic.wait_for()
            weight.fill("1.01")
            expect(start).to_be_disabled()
            weight.fill("0")
            weight.press("Tab")
            observe_empty_task(p)
            start.click()
            p.locator("[data-status=done]").wait_for(timeout=45000)
            p.get_by_role("tab",name="事件",exact=True).click()
            doc=report_file(p) if button("导出事件").is_enabled() else empty_task(p)
            r=doc["snapshot"]["regions"][0]
            hist=r["jitterFeatures"]
            assert r["params"]["minChangedPixelPercent"]==max(1,100*sum(hist["peaks"][21:])/hist["pixels"])
            assert r["params"]["autoChangedPixelPercent"] and r["params"]["nonFeatureWeight"]==0
            clicks, keys = [], []
            for _ in range(10):
                clicks.append(timed_action(p,opener.click,lambda:modal.wait_for(state="visible"),"pointerdown","open"))
                cancel=button("取消")
                cancel.focus()
                keys.append(timed_action(p,lambda:p.keyboard.press("Enter"),lambda:modal.wait_for(state="hidden"),"keydown","close"))
            print("Settings feedback P95 (ms)",p95(clicks),p95(keys),flush=True)
            assert p95(clicks)<=100 and p95(keys)<=100,(clicks,keys)
            assert not errors and not network,(errors,network)
            print("Settings, stalled probes, storage, automatic threshold and weight passed")
        browser.close()


if __name__ == "__main__":
    main()
