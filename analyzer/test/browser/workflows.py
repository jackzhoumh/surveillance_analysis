"""Integration checks through the deployed workbench, using only local fixtures."""
from release_dom import browser_js, selector
from event_files import report_file
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import threading
import time
from playwright.sync_api import sync_playwright
from recording import standalone_url,real_recording,ROOT, launch

FIX=ROOT/'testing/fixtures'
URL=standalone_url()
OUT=ROOT/'out/verification'

def option(page,control,text):
    control.click()
    page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').get_by_text(text,exact=True).or_(
        page.locator('.ant-select-dropdown:visible .ant-select-item-option-content').filter(has_text=text)).first.click()

def set_cpu_budget(page,cores):
    page.get_by_role('button',name='高级配置',exact=True).click()
    field=page.get_by_role('spinbutton',name='CPU 数上限（逻辑核）',exact=True)
    field.fill(str(cores));field.press('Tab')
    page.get_by_role('button',name='应用并保存',exact=True).click()
    page.get_by_role('dialog').wait_for(state='hidden')

class Resource(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path not in ('/model','/no-cors','/slow','/weights'):
            self.send_error(404);return
        filename='boxes.data' if self.path=='/weights' else 'external.onnx' if self.path=='/model' else 'box.onnx'
        data=(FIX/filename).read_bytes()
        self.send_response(200)
        if self.path!='/no-cors':self.send_header('Access-Control-Allow-Origin','*')
        self.send_header('Content-Type','application/octet-stream')
        self.end_headers()
        if self.path=='/slow':time.sleep(2)
        try:self.wfile.write(data)
        except (BrokenPipeError,ConnectionResetError):pass
    def log_message(self,*args):pass

def main():
    server=ThreadingHTTPServer(('127.0.0.1',0),Resource)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    remote='http://127.0.0.1:'+str(server.server_port)
    report={'concurrency':{},'page_errors':[]}
    with sync_playwright() as pw:
        browser=launch(pw);context=browser.new_context(viewport={'width':1440,'height':900},accept_downloads=True)
        page=context.new_page();page.on('pageerror',lambda e:report['page_errors'].append(str(e)))
        page.goto(URL);page.wait_for_load_state('networkidle')
        page.screenshot(path=str(OUT/'desktop.png'))
        page.get_by_label('选择本地录像').set_input_files(str(FIX/'motion_20010203175531.mp4'))
        page.get_by_text('索引就绪',exact=False).first.wait_for()
        page.wait_for_function(browser_js("document.querySelector('.picture canvas').dataset.pts==='0'"))
        page.get_by_role('tab',name='区域与参数').click()
        page.get_by_role('button',name='画面框选').click()
        box=page.locator(selector('.picture')).bounding_box()
        w,h=box['width'],box['height'];x,y=box['x'],box['y']
        page.mouse.move(x+w*.1,y+h*.12);page.mouse.down();page.mouse.move(x+w*.5,y+h*.55,steps=6);page.mouse.up()
        assert page.locator(selector('.roi-box')).count()==1
        for name in ('行人', '红'):
            checkbox = page.get_by_role('checkbox', name=name, exact=True)
            assert checkbox.is_enabled() and not checkbox.is_checked()
        for _ in range(4):page.get_by_role('button',name='居中添加').click()
        assert page.get_by_role('button',name='居中添加').is_disabled()
        assert page.locator(selector('.roi-tag')).count()==5
        def norm():
            return page.locator(selector('.roi-box')).evaluate_all("""els=>els.map(e=>{const p=e.parentElement.getBoundingClientRect(),b=e.getBoundingClientRect();return [(b.x-p.x)/p.width,(b.y-p.y)/p.height,b.width/p.width,b.height/p.height];})""")
        before=norm()
        page.set_viewport_size({'width':1100,'height':760});page.wait_for_timeout(180)
        assert max(abs(a-b) for row,other in zip(before,norm()) for a,b in zip(row,other))<.001
        page.get_by_role('button',name='切换全屏').click();page.wait_for_function('!!document.fullscreenElement')
        assert max(abs(a-b) for row,other in zip(before,norm()) for a,b in zip(row,other))<.001
        page.evaluate('document.exitFullscreen()');page.set_viewport_size({'width':1440,'height':900})
        page.get_by_role('button',name='删除 区域 5').click();assert page.get_by_role('button',name='居中添加').is_enabled()
        page.get_by_role('button',name='清空区域').click();page.get_by_role('button',name='居中添加').click()
        page.get_by_label('区域名称').fill('入口');page.get_by_label('左边距',exact=True).fill('15');page.get_by_label('左边距',exact=True).press('Tab')
        assert abs(norm()[0][0]-.15)<.001
        roi=page.locator(selector('.roi-box'));b=roi.bounding_box();page.mouse.move(b['x']+.5*b['width'],b['y']+.5*b['height']);page.mouse.down()
        page.mouse.move(b['x']+.5*b['width']+21,b['y']+.5*b['height']+11,steps=6);page.mouse.up()
        assert norm()[0][0]>.15
        old_width=norm()[0][2];br=roi.locator(selector('.handle.right.bottom')).bounding_box();page.mouse.move(br['x']+4,br['y']+4);page.mouse.down();page.mouse.move(br['x']+24,br['y']+14,steps=6);page.mouse.up()
        assert norm()[0][2]>old_width
        report['roi_limit_drag_resize_fullscreen']=True
        page.get_by_role('button',name='模型',exact=True).click()
        page.get_by_role('button',name='导入本地模型或指定下载地址').click()
        form=page.locator(selector('.model-form'))
        option(page,form.locator('label').filter(has_text='输出适配').get_by_role('combobox'),'已完成 NMS 的检测框')
        form.get_by_role('spinbutton').fill('32');form.get_by_role('spinbutton').press('Tab')
        form.locator('textarea').fill('测试目标')
        form.locator('input[type=file]').set_input_files([str(FIX/'external.onnx'),str(FIX/'boxes.data')])
        page.get_by_role('button',name='校验并导入本地模型').click()
        page.get_by_text('模型已启用 · 仅本次会话',exact=True).wait_for(timeout=30000)
        report['local_external_onnx']=True
        form.get_by_placeholder('https://…/model.onnx').fill(remote+'/slow')
        form.get_by_role('button',name='下载并使用').click();page.locator(selector('.feedback button')).click()
        page.get_by_text('已取消模型传输',exact=False).wait_for()
        form.get_by_placeholder('https://…/model.onnx').fill(remote+'/no-cors')
        form.locator('input[type=file]').set_input_files([])
        form.get_by_role('button',name='下载并使用').click()
        page.wait_for_function(browser_js("document.querySelector('.feedback')?.textContent.includes('fetch')||document.querySelector('.feedback')?.textContent.includes('网络')"),timeout=12000)
        form.get_by_placeholder('https://…/model.onnx').fill(remote+'/model')
        form.get_by_placeholder('{"model.data":"https://…/model.data"}').fill(json.dumps({'boxes.data':remote+'/weights'}))
        form.get_by_role('button',name='下载并使用').click()
        page.get_by_text('模型已启用 · 仅本次会话',exact=True).wait_for(timeout=30000)
        form.locator('details summary').click()
        form.locator('label').filter(has_text='预期 SHA-256').locator('input').fill('0'*64)
        form.get_by_role('button',name='下载并使用').click()
        page.get_by_text('模型 SHA-256 与发布清单不符',exact=False).wait_for()
        assert page.locator(selector('.model-row')).filter(has_text='NanoDet-Plus 416 INT8').get_by_role('button',name='使用中').is_disabled()
        report['checksum_failure_restores_builtin']=True
        form.locator('label').filter(has_text='预期 SHA-256').locator('input').fill('')
        form.get_by_role('button',name='下载并使用').click()
        page.get_by_text('模型已启用 · 仅本次会话',exact=True).wait_for(timeout=30000)
        report['url_cors_cancel_retry']=True
        page.get_by_role('dialog').last.get_by_role('button',name='Close').or_(page.get_by_role('dialog').last.locator('.ant-modal-close')).first.click()
        baseline=None
        for threads in (1,2,4):
            page.get_by_role('tab',name='区域与参数').click()
            set_cpu_budget(page, threads)
            start=time.perf_counter();page.get_by_role('button',name='开始运动侦测').click()
            page.get_by_text('分析完成',exact=True).wait_for(timeout=30000)
            page.get_by_role('tab',name='事件',exact=True).click();doc=report_file(page)
            actual=[(e['roiName'],e['start'],e['end'],[(t['label'],t['time'],t['x'],t['y'],t['w'],t['h']) for t in e['targets']]) for e in doc['events']]
            assert actual and any(row[3] for row in actual),actual
            if baseline is None:baseline=actual
            else:assert actual==baseline,(actual,baseline)
            report['concurrency'][str(threads)]={'seconds':round(time.perf_counter()-start,3),'events':len(actual)}
        page.locator(selector('.event-row')).first.click()
        page.wait_for_function(browser_js("document.querySelectorAll('.target-box').length>0"),timeout=10000)
        assert page.locator(selector('.event-row img')).count()>0
        rows=report_file(page,filtered=True)['events']
        assert [r['id'] for r in rows]==[e['id'] for e in doc['events']]
        report['event_overlay_export']=True
        page.set_viewport_size({'width':390,'height':844});page.wait_for_timeout(150)
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
        page.screenshot(path=str(OUT/'narrow.png'),full_page=True)
        page.get_by_role('button',name='打开离线帮助').click()
        page.get_by_role('searchbox').or_(page.get_by_label('检索离线帮助')).first.fill('最小')
        assert page.get_by_role('dialog').get_by_text('运动参数',exact=True).count()>0
        page.keyboard.press('Escape')
        context.set_offline(True);page.reload(wait_until='networkidle')
        page.get_by_role('button',name='模型',exact=True).click()
        assert 2<=page.locator(selector('.model-row')).count()<=10 and page.locator(selector('.model-row')).filter(has_text='NanoDet-Plus 416 INT8').get_by_role('button',name='使用中').is_disabled()
        assert not page.evaluate("async()=> (await indexedDB.databases()).some(v=>v.name==='surveillance-models-v1')")
        report['no_browser_weights_after_reload']=True
        assert not report['page_errors'],report['page_errors']
        (OUT/'workflows.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
        print(json.dumps(report,ensure_ascii=False),flush=True);context.close();browser.close()
    server.shutdown()
if __name__=='__main__':main()
