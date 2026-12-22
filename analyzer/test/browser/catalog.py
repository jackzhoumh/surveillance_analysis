"""Check all recommended detectors on a local person image using the actual single-file UI."""
from release_dom import browser_js, selector
import argparse
import json
from pathlib import Path
import subprocess
from urllib.parse import urlsplit
from playwright.sync_api import sync_playwright
from recording import ROOT, launch, standalone_url
from workflows import report_file

def main(physical=False,image=None):
    parser=argparse.ArgumentParser()
    parser.add_argument('image',type=Path,help='Local person image or a prepared MP4 motion fixture')
    parser.add_argument('--models',nargs='*')
    parser.add_argument('--litert',action='store_true',help='Exercise the verified pairs on a physical GPU')
    parser.add_argument('--output',default='out/verification/portable-models.json')
    args=parser.parse_args([str(image),'--output','out/verification/portable-models-gpu.json'] if physical else None)
    physical=physical or args.litert
    pairs={m['id']:m for m in json.loads((ROOT/'components/analysis/detection/models/litert.json').read_bytes())} if args.litert else {}
    movie=args.image.resolve()
    if movie.suffix.lower() != '.mp4':
        movie=ROOT/'out/verification/positive-motion.mp4'
        subprocess.run(['ffmpeg','-v','error','-y','-loop','1','-i',str(args.image),'-vf',
            "scale=480:-1,crop=400:400:x='40+35*sin(4*t)':y='(ih-oh)/2',fps=8",
            '-t','3','-c:v','libx264','-g','8','-pix_fmt','yuv420p',str(movie)],check=True)
    folder=ROOT/'components/analysis/detection/models'
    catalog=json.loads((folder/'catalog.json').read_text());assert len(catalog)>=10
    report={'models':{},'requested_origins':[]}
    with sync_playwright() as pw:
        if physical:
            from hardware import FLAGS
            import os
            exe=next((ROOT/'out/browsers').glob('chromium-*/chrome-linux64/chrome'))
            browser=pw.chromium.launch(executable_path=str(exe),args=FLAGS,env={**os.environ,'__NV_PRIME_RENDER_OFFLOAD':'1','__GLX_VENDOR_LIBRARY_NAME':'nvidia'})
        else:browser=launch(pw)
        ctx=browser.new_context(accept_downloads=True);page=ctx.new_page()
        ctx.on('request',lambda r:report['requested_origins'].append(urlsplit(r.url).netloc) if r.url.startswith('https:') else None)
        ctx.set_offline(True);page.goto(standalone_url());page.wait_for_load_state('networkidle')
        if physical:
            from hardware import PROBE
            report['adapter']=page.evaluate(PROBE);assert report['adapter'] and not report['adapter']['software']
        page.get_by_label('选择本地录像').set_input_files(str(movie));page.get_by_text('索引就绪',exact=False).first.wait_for()
        page.get_by_role('tab',name='区域与参数').click();page.get_by_role('button',name='居中添加').click()
        for name,value in [('左边距',0),('上边距',0),('区域宽度',100),('区域高度',100),('最小确认时长（秒）',0),('灵敏度（0–100）',100)]:
            field=page.get_by_label(name,exact=True);field.fill(str(value));field.press('Tab')
        page.get_by_role('button',name='模型',exact=True).click()
        page.get_by_label('选择只读模型文件夹').set_input_files(str(folder))
        page.get_by_label('目录中的模型',exact=True).wait_for()
        page.locator('.ant-modal-close').click()
        for m in catalog:
            if (args.models and m['id'] not in args.models) or (args.litert and m['id'] not in pairs):continue
            if m!=catalog[0]:
                page.get_by_role('button',name='模型',exact=True).click()
                row=page.locator(selector('.model-row')+f'[data-group="{m["group"]}"]')
                for _ in range(20):
                    if row.count():break
                    nxt=page.get_by_role('button',name='下一页模型');prev=page.get_by_role('button',name='上一页模型')
                    if nxt.is_enabled():nxt.click()
                    else:
                        while prev.is_enabled():prev.click()
                quant=m.get('quantization','fp32').upper()
                pill=row.get_by_role('group',name='模型量化版本').get_by_role('button').filter(has_text=quant)
                if pill.count() and pill.first.get_attribute('aria-pressed')!='true':
                    pill.first.click()
                row.get_by_role('button',name='启用',exact=True).click(timeout=90000)
                assert row.get_by_role('button',name='从磁盘使用').count()==0
                page.wait_for_function(browser_js("(()=>{const p=document.querySelector('.feedback');return p&&!p.querySelector('button')})()"),timeout=320000)
                msg=page.locator(selector('.feedback')).inner_text();print('load',m['id'],msg,flush=True)
                assert '模型已启用' in msg,msg
                page.locator('.ant-modal-close').click()
            ctx.set_offline(True);page.get_by_role('button',name='开始运动侦测').click()
            page.wait_for_function(browser_js("document.querySelector('.task-box .section-label h3')?.textContent==='分析完成'||document.querySelector('.task-box .section-label h3')?.textContent?.includes('未完成')"),timeout=150000)
            page.get_by_role('tab',name='事件',exact=True).click();doc=report_file(page);assert not doc['errors'],doc['errors']
            assert doc['snapshot']['model']['digest']==m['digest']
            hits=[t for e in doc['events'] for t in e['targets']];labels=sorted({t['label'] for t in hits})
            assert 'person' in labels,(m['id'],labels)
            if args.litert:
                assert doc['backends']['inference']==['WebGPU / LiteRT'],(m['id'],doc['backends'],doc['resources']['gpuDiagnostics'])
                assert doc['snapshot']['model']['liteRt']['digest']==pairs[m['id']]['digest']
            report['models'][m['id']]={'sha256':m['digest'],'labels':labels,'detections':len(hits),'backends':doc['backends']}
            report['requested_origins']=sorted(set(report['requested_origins']))
            (ROOT/args.output).write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
            print('pass',m['id'],len(hits),labels,flush=True)
            page.get_by_role('tab',name='区域与参数').click()
        assert not report['requested_origins'],report['requested_origins']
        ctx.close();browser.close()
if __name__=='__main__':main()
