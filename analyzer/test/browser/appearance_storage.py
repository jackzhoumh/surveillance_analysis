"""Exercise themes, session-only weights, directory saves and strict aggregate limits."""
from release_dom import browser_js, selector
import hashlib,json,tempfile,threading
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from functools import partial
from playwright.sync_api import sync_playwright
from recording import ROOT,launch,standalone_url
from workflows import option

def main():
    report={};models=ROOT/'components/analysis/detection/models';small=json.loads((models/'catalog.json').read_text())[0]
    with sync_playwright() as pw:
        b=launch(pw);c=b.new_context(accept_downloads=True,viewport={'width':1400,'height':900});p=c.new_page()
        c.set_offline(True);p.emulate_media(color_scheme='light');p.goto(standalone_url());p.get_by_role('tab',name='数据包').wait_for()
        assert p.locator('html').get_attribute('data-theme')=='day'
        p.evaluate("localStorage.setItem('surv:v1:preferences',JSON.stringify({light:true,rate:1,mode:'auto',delay:1}))");p.reload();p.get_by_role('tab',name='数据包').wait_for()
        assert p.locator('html').get_attribute('data-theme')=='day'
        p.get_by_label('选择本地录像').set_input_files(str(next((ROOT/'testing/fixtures').glob('*.mp4'))));p.get_by_text('索引就绪',exact=False).first.wait_for()
        p.get_by_label('精确跳转时刻').fill('3');p.get_by_label('精确跳转时刻').press('Enter')
        p.wait_for_function(browser_js("Math.abs(+document.querySelector('.picture canvas').dataset.pts-3)<.01"))
        theme_btn=p.locator('button[data-theme-mode]')
        while theme_btn.get_attribute('data-theme-mode')!='system':theme_btn.click()
        p.emulate_media(color_scheme='dark');p.wait_for_function("document.documentElement.dataset.theme==='night'")
        p.emulate_media(color_scheme='light');p.wait_for_function("document.documentElement.dataset.theme==='day'")
        assert float(p.locator(selector('.picture canvas')).get_attribute('data-pts'))==3
        report['theme_migration_system_and_playback_preserved']=True
        p.get_by_role('button',name='模型',exact=True).click();assert 2<=p.locator(selector('.model-row')).count()<=10
        assert p.get_by_role('button',name='保存到目录',exact=True).count()==p.locator(selector('.model-row')).count()
        # Browsers without directory writes expose individual verified file downloads.
        p.evaluate("Object.defineProperty(window,'showDirectoryPicker',{value:undefined,configurable:true})")
        row=p.locator(selector('.model-row')).filter(has_text='NanoDet-Plus 416 INT8')
        row.get_by_role('button',name='保存到目录').click()
        with p.expect_download() as download:p.get_by_role('link',name='另存为 nanodet-int8.onnx').click()
        assert hashlib.sha256(Path(download.value.path()).read_bytes()).hexdigest()==small['digest']
        report['save_as_checksum']=True
        p.get_by_role('button',name='导入本地模型或指定下载地址').click();f=p.locator(selector('.model-form'))
        with tempfile.TemporaryDirectory() as d:
            main=ROOT/'testing/fixtures/external.onnx';side=Path(d)/'boxes.data'
            for total,button,expected in [(90_000_001,'保存到目录',''),(1_000_000_000,'校验并导入本地模型','小于 1 GB')]:
                side=Path(d)/('part-'+str(total)+'.data')
                with side.open('wb') as stream:stream.truncate(total-main.stat().st_size)
                f.locator('input[type=file]').set_input_files([str(main),str(side)])
                f.get_by_role('button',name=button).click()
                if expected:p.locator(selector('.feedback')).filter(has_text=expected).wait_for(timeout=8000)
                else:p.get_by_role('link',name='另存为 '+side.name).wait_for(timeout=30000)
        report['exact_multi_file_limits']=True
        c.close()
        # A real filesystem handle substitutes only for the interactive directory chooser.
        server=ThreadingHTTPServer(('127.0.0.1',0),partial(SimpleHTTPRequestHandler,directory=str(ROOT/'dist')))
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            c=b.new_context();p=c.new_page();url='http://127.0.0.1:'+str(server.server_port)+'/surveillance_analysis.html'
            p.goto(url);p.get_by_role('tab',name='数据包').wait_for()
            p.evaluate("""async()=>{await new Promise((res,rej)=>{const r=indexedDB.open('surveillance-models-v1',1);r.onupgradeneeded=()=>r.result.createObjectStore('models');r.onsuccess=()=>{const tx=r.result.transaction('models','readwrite');tx.objectStore('models').put(new Blob(['legacy']),'test');tx.oncomplete=()=>{r.result.close();res()}};r.onerror=()=>rej(r.error)})}""")
            p.reload();p.get_by_role('tab',name='数据包').wait_for()
            p.wait_for_function("async()=>!(await indexedDB.databases()).some(d=>d.name==='surveillance-models-v1')")
            p.evaluate("""window.showDirectoryPicker=async()=>(await navigator.storage.getDirectory()).getDirectoryHandle('test-save',{create:true})""")
            p.get_by_role('button',name='模型',exact=True).click();row=p.locator(selector('.model-row')).filter(has_text='NanoDet-Plus 416 INT8')
            row.get_by_role('button',name='保存到目录').click();p.get_by_text('已保存到所选目录',exact=True).wait_for()
            actual=p.evaluate("""async()=>{const dir=await window.showDirectoryPicker();const f=await (await dir.getFileHandle('nanodet-int8.onnx')).getFile();return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',await f.arrayBuffer())),b=>b.toString(16).padStart(2,'0')).join('')}""")
            assert actual==small['digest']
            p.evaluate("""async()=>{const h=await(await window.showDirectoryPicker()).getFileHandle('nanodet-int8.onnx');const s=await h.createWritable();await s.write('preserve');await s.close()}""")
            row.get_by_role('button',name='保存到目录').click();p.locator(selector('.feedback')).filter(has_text='目标文件已存在且摘要不符').wait_for()
            report['directory_write_digest_no_overwrite']=True;report['legacy_same_origin_store_removed']=True
            c.close()
        finally:server.shutdown();b.close()
    (ROOT/'out/verification/appearance-storage.json').write_text(json.dumps(report,indent=2)+'\n');print(report)
if __name__=='__main__':main()
