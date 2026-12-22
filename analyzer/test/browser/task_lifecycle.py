"""Offline production UI checks with real detection and controlled stop receipts."""

from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic

from playwright.sync_api import expect, sync_playwright

from jitter_workflow import number, setup_regions
from recording import ROOT, standalone_url
from resources import configure
from tracking_jitter_import import make_jitter_movie
from release_dom import selector
from workflows import report_file

FIXTURE = ROOT / "testing/fixtures/motion_20010203175531.mp4"
READ_MODE = """async () => new Promise((resolve,reject)=>{
  const open=indexedDB.open('surveillance-settings-v2');
  open.onerror=()=>reject(open.error);
  open.onsuccess=()=>{
    const db=open.result, tx=db.transaction('settings','readonly');
    const r=tx.objectStore('settings').get('state');
    tx.oncomplete=()=>{db.close();resolve(r.result?.values?.params?.accelerator)};
  };
})"""

# Delay only the stop receipt on the control port. Retain the actual decoder,
# workers, clock, coordinator, merge and export code from the standalone file.
DELAY_RECEIPT = """delay => {
  const inject = ms => {
    const proto=MessagePort.prototype, handler=Object.getOwnPropertyDescriptor(proto,'onmessage');
    Object.defineProperty(proto, 'onmessage', {...handler, set(callback) {
      if(!callback) return handler.set.call(this,callback);
      handler.set.call(this,event=>{
        const data=event.data;
        if(data?.type==='batch' && data.items.some(m=>m.type==='stopped')) {
          if(ms>0) setTimeout(()=>callback.call(this,event),ms);
          return;
        }
        callback.call(this,event);
      });
    }});
  };
  const load=window.__deskWorkerBlob;
  window.__deskWorkerBlob=async kind=>{
    const source=await load(kind);
    if(kind!=='coordinator')return source;
    window.__deskWorkerBlob=load;
    return new Blob(['('+inject+')('+delay+');\\n',source],{type:'text/javascript'});
  };
}"""

OBSERVE = """s=>{
  const changes=window.progressChanges=[];
  const read=()=>{
    const el=document.querySelector(s), label=el?.querySelector("h3");
    const bar=el?.querySelector('[role=progressbar]');
    if(!bar || !label)return;
    const row=[el.dataset.status,el.dataset.phase,label.nextElementSibling.textContent,
               Number(bar.getAttribute('aria-valuenow'))];
    if(JSON.stringify(changes.at(-1))!==JSON.stringify(row)) changes.push(row);
  };
  new MutationObserver(read).observe(document.body,{
    attributes:true,childList:true,subtree:true,characterData:true});
}"""


def check_progress(page):
    changes = page.evaluate("window.progressChanges.splice(0)")
    assert changes, changes
    for status, phase, label, value in changes:
        assert float(label.rstrip("%")) == value and label.endswith("%"), changes
        assert not label.endswith(".0%") and round(value, 1) == value, changes
        if status in ("done", "failed", "cancelled"):
            assert label == "100%", changes
        else:
            assert 0 <= value <= 99.9, changes
    assert changes[-1][2] == "100%", changes
    return changes


def stop_with_receipt(page, delay):
    box = page.locator(selector(".task-box"))
    page.evaluate(DELAY_RECEIPT, delay)
    start = page.get_by_role("button", name="开始运动侦测")
    start.click()
    page.wait_for_function(
        """s=>{const box=document.querySelector(s);
          return box?.dataset.phase==='running' &&
            Number(box.querySelector('[role=progressbar]')?.getAttribute('aria-valuenow')) >= 35}""",
        arg=selector(".task-box"),
        timeout=90000,
    )
    t = monotonic()
    page.get_by_role("button", name="取消检测", exact=True).click()
    expect(box).to_have_attribute("data-phase", "cancelling")
    expect(page.get_by_role("button", name="取消检测", exact=True)).to_be_disabled()
    expect(box.get_by_role("heading")).to_have_text("正在停止，正在整理已检测结果")
    expect(box).to_have_attribute("data-status", "cancelled", timeout=25000)
    elapsed = monotonic() - t
    changes = check_progress(page)
    stopped = [v for _, phase, _, v in changes if phase == "cancelling"]
    assert stopped and len(set(stopped)) == 1, changes
    if delay:
        assert elapsed >= delay / 1000 and not box.locator("[data-faults]").count(), elapsed
    else:
        assert elapsed >= 15, elapsed
        expect(box.locator("[data-faults]")).to_contain_text("15 秒")
        expect(box.locator("[data-faults]")).to_contain_text(FIXTURE.name)
    page.get_by_role("tab", name="事件", exact=True).click()
    doc = report_file(page)
    assert doc["status"] == "cancelled" and doc["partial"]
    assert doc["coverage"] and doc["events"]
    assert all(c["last"] < 79 for c in doc["coverage"])
    assert bool(doc["errors"]) == (not delay), doc["errors"]
    rows = report_file(page, filtered=True)["events"]
    assert len(rows) == len(doc["events"]) and [e["id"] for e in rows] == [e["id"] for e in doc["events"]]
    assert doc["events"] == report_file(page)["events"]
    page.locator(selector(".event-row")).first.click()
    page.wait_for_function(
        "([s,targets])=>targets.some(t=>Math.abs(Number(document.querySelector(s)?.dataset.pts)-t)<0.2)",
        arg=[selector(".picture canvas"), [e["start"] for e in doc["events"]]],
    )
    page.get_by_role("tab", name="区域与参数").click()
    print("receipt delay", delay, "ms, stopped at", stopped[0], "elapsed", round(elapsed, 2),
          "events", len(rows), flush=True)


def check_group_failure(browser):
    # At 200 MiB the ordinary model cannot start, but the jitter group fits.
    with TemporaryDirectory() as td, browser.new_context(offline=True, accept_downloads=True) as ctx:
        page = ctx.new_page()
        page.goto(standalone_url(), wait_until="networkidle")
        clip = make_jitter_movie(Path(td))
        page.get_by_label("选择本地录像").set_input_files(str(clip))
        page.get_by_text("索引就绪", exact=False).first.wait_for()
        page.get_by_role("tab", name="区域与参数").click()
        number(page, "最小确认时长（秒）", 0.2)
        setup_regions(page, (128, 128), 1, 28, True)
        page.get_by_role("button", name="居中添加").click()
        configure(page, 1, 200)
        page.evaluate(OBSERVE, selector(".task-box"))
        page.get_by_role("button", name="开始运动侦测").click()
        box = page.locator(selector(".task-box"))
        expect(box).to_have_attribute("data-phase", "partial", timeout=30000)
        expect(box.locator("[data-faults]")).to_contain_text("预算不足")
        expect(box.locator("[data-faults]")).to_contain_text("ROI 2")
        check_progress(page)
        page.get_by_role("tab", name="事件", exact=True).click()
        doc = report_file(page)
        assert doc["partial"] and doc["events"] and doc["coverage"]
        assert all(e["number"] == 1 for e in doc["events"])
        print("Partial group failure retained", len(doc["events"]), "jitter events", flush=True)


def main():
    with sync_playwright() as pw:
        exe = next((ROOT / "out/browsers").glob("chromium-*/chrome-linux64/chrome"))
        browser = pw.chromium.launch(executable_path=str(exe), headless=True)
        with browser, browser.new_context(offline=True, accept_downloads=True) as context:
            context.add_init_script("""localStorage.setItem('surv:v1:params',JSON.stringify({
              accelerator:'cpu_preferred',maxCpuCores:1,prioritySpeedRatio:1.3}))""")
            errors = []
            page = context.new_page()
            page.on("pageerror", lambda e: errors.append(str(e)))
            context.on("request", lambda r: errors.append(r.url)
                       if r.url.startswith(("http:", "https:")) else None)
            page.goto(standalone_url(), wait_until="networkidle")
            page.get_by_role("tab", name="数据包").wait_for()
            page.wait_for_function("async()=>await (" + READ_MODE + ")()==='hybrid'")
            page.reload(wait_until="networkidle")
            page.get_by_role("button", name="高级配置", exact=True).click()
            mode = page.get_by_role("combobox", name="分析模式")
            mode.click()
            options = page.locator(".ant-select-dropdown:visible .ant-select-item-option-content")
            expect(options).to_have_text(["混合运行模式", "仅 GPU 模式", "仅 CPU 模式"])
            options.get_by_text("仅 CPU 模式", exact=True).click()
            assert float(page.get_by_label("处理器速度筛选倍率").input_value()) == 1.3
            page.get_by_role("button", name="应用并保存").click()
            page.get_by_role("dialog").wait_for(state="hidden")
            page.get_by_label("选择本地录像").set_input_files(str(FIXTURE))
            page.get_by_text("索引就绪", exact=False).first.wait_for()
            page.get_by_role("tab", name="区域与参数").click()
            page.get_by_role("button", name="居中添加").click()
            page.evaluate(OBSERVE, selector(".task-box"))
            stop_with_receipt(page, 14000)
            stop_with_receipt(page, 0)
            # Run to completion after cancellation. Only the final update may reach 100.
            page.get_by_role("button", name="开始运动侦测").click()
            box = page.locator(selector(".task-box"))
            expect(box).to_have_attribute("data-status", "done", timeout=90000)
            changes = check_progress(page)
            assert any(row[1] == "finalizing" and row[3] == 99.9 for row in changes), changes
            assert any("." in row[2] and row[3] < 99 for row in changes), changes
            assert not box.locator("[data-faults]").count()
            assert not errors, errors
            print("Three modes, saved migration, decimal progress, recovery and offline export passed", flush=True)
            check_group_failure(browser)


if __name__ == "__main__":
    main()
