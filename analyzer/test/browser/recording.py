"""Exercise the real recording through the offline production UI. Supply a private recording through --recording or SURVEILLANCE_TEST_VIDEO."""
from release_dom import browser_js, selector
import argparse
import os
import json
import math
import statistics
import subprocess
import time
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[3]
def standalone_path():
    return Path(os.environ.get('SURVEILLANCE_TEST_HTML') or ROOT/'dist/surveillance_analysis.html').resolve()

def standalone_url():
    return standalone_path().as_uri()

def real_recording(value=None):
    location=value or os.getenv('SURVEILLANCE_TEST_VIDEO')
    if not location or not Path(location).is_file(): raise ValueError('Provide --recording or SURVEILLANCE_TEST_VIDEO')
    return Path(location).resolve()

def launch(pw):
    return pw.chromium.launch(executable_path=str(pw.chromium.executable_path)
                              if Path(pw.chromium.executable_path).exists()
                              else str(next((Path.home()/'.cache/ms-playwright').glob('chromium-*/chrome-linux64/chrome'))),
                              args=['--no-sandbox','--disable-dev-shm-usage'])
def timings(values):
    ordered=sorted(values)
    return {'median_ms':round(statistics.median(values),1),'p95_ms':round(ordered[math.ceil(len(ordered)*.95)-1],1)}
def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--url',default=standalone_url())
    parser.add_argument('--recording')
    parser.add_argument('--interval',type=float,default=30)
    parser.add_argument('--minimum',type=float,default=1)
    parser.add_argument('--cpu-limit','--concurrency',dest='cpu_limit',type=int,default=0)
    parser.add_argument('--batch-only',action='store_true')
    parser.add_argument('--software',action='store_true')
    parser.add_argument('--output',default='out/verification/recording.json')
    args=parser.parse_args()
    source=real_recording(args.recording)
    probe=json.loads(subprocess.check_output(['ffprobe','-v','error','-select_streams','v:0','-show_entries','stream=duration,avg_frame_rate','-of','json',str(source)]))['streams'][0]
    duration=float(probe['duration']);ratio=probe['avg_frame_rate'].split('/');fps=float(ratio[0])/max(1,float(ratio[1]));last=max(0,duration-1/(fps or 10))
    report={'sample':'private-recording','rates':[],'seek_ms':[],'external_requests':[],'page_errors':[]}
    target=ROOT/args.output;target.parent.mkdir(parents=True,exist_ok=True)
    def save():target.write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
    with sync_playwright() as pw:
        browser=launch(pw)
        context=browser.new_context(viewport={'width':1440,'height':900},accept_downloads=True)
        page=context.new_page()
        page.on('pageerror',lambda e:report['page_errors'].append(str(e)))
        context.on('request',lambda req:report['external_requests'].append(req.url) if req.url.startswith(('https:','http:')) and not req.url.startswith(args.url.rstrip('/')+'/') else None)
        cdp=browser.new_browser_cdp_session()
        def browser_rss():
            total=0
            for process in cdp.send('SystemInfo.getProcessInfo')['processInfo']:
                try:
                    stat=Path('/proc')/str(process['id'])/'status'
                    row=next(v for v in stat.read_text().splitlines() if v.startswith('VmRSS:'))
                    total+=int(row.split()[1])
                except (OSError,StopIteration):pass
            return round(total/1024,1)
        report['browser']=browser.version
        page.goto(args.url);page.wait_for_load_state('networkidle')
        context.set_offline(True);page.reload(wait_until='networkidle')
        if args.software:
            page.get_by_role('button',name='高级配置').click()
            page.get_by_text('自动 · 优先 WebCodecs',exact=True).click()
            page.get_by_text('强制 FFmpeg WASM 软解',exact=True).click()
            page.get_by_role('button',name='应用并保存').click()
        t0=time.perf_counter()
        page.get_by_label('选择本地录像').set_input_files(str(source))
        page.wait_for_function("document.querySelector('canvas[aria-label=录像画面]')?.dataset.pts==='0'",timeout=90000)
        report['first_frame_ms']=round(1000*(time.perf_counter()-t0),1)
        page.get_by_text('索引就绪',exact=False).first.wait_for(timeout=120000)
        report['indexed_ms']=round(1000*(time.perf_counter()-t0),1)
        report['duration_label']=page.locator(selector('.metadata div')).filter(has_text='视频时长').inner_text()
        report['decoder']=page.locator(selector('.seek-row>span')).first.inner_text()
        print('indexed',report['first_frame_ms'],report['indexed_ms'],report['decoder'],flush=True)
        canvas=page.locator('canvas[aria-label=录像画面]')
        def seek(t):
            old=canvas.get_attribute('data-serial')
            page.get_by_label('精确跳转时刻').fill(str(t))
            start=time.perf_counter()
            page.get_by_label('精确跳转时刻').press('Enter')
            page.wait_for_function("""([old,t])=>{const c=document.querySelector('canvas[aria-label=录像画面]');return c.dataset.serial!==old&&Math.abs(+c.dataset.pts-t)<.104}""",arg=[old,t],timeout=30000,polling='raf')
            return 1000*(time.perf_counter()-start)
        if not args.batch_only:
            points=[round(duration/2,3),round(last,3),0]+[round(min(last,((i*7919)%duration)+.045),3) for i in range(1,21)]
            for t in points:report['seek_ms'].append(round(seek(t),1))
            report['seek_stats']=timings(report['seek_ms'])
            page.get_by_role('button',name='降低倍速').click()
            page.get_by_role('button',name='播放',exact=True).click()
            code=browser_js("""async()=>{const canvas=document.querySelector('canvas[aria-label=录像画面]'),clock=()=>document.querySelector('.counter b').textContent.split(':').map(Number).reduce((a,b)=>a*60+b,0);
            const start=performance.now(),ct=clock(),first=Number(canvas.dataset.pts),ticks=[start];
            const observer=new MutationObserver(()=>ticks.push(performance.now()));observer.observe(canvas,{attributes:true,attributeFilter:['data-serial']});
            await new Promise(r=>setTimeout(r,1250));observer.disconnect();const end=performance.now(),last=Number(canvas.dataset.pts),n=ticks.length-1;ticks.push(end);
            return {clock_rate:(clock()-ct)*1000/(end-start),frame_rate:(last-first)*1000/(end-start),fps:n*1000/(end-start),max_gap_ms:Math.max(...ticks.slice(1).map((v,i)=>v-ticks[i])),queue_peak:Number(canvas.dataset.queuePeak)};}""")
            for i,v in enumerate([.5,*range(1,33)]):
                if i:page.get_by_role('button',name='提高倍速').click()
                stats=page.evaluate(code);report['rates'].append({'rate':v,**stats});save()
            page.get_by_role('button',name='暂停',exact=True).click()
            assert all(s['fps']>0 for s in report['rates']), 'Frozen presentation'
            print('rates',len(report['rates']),report['rates'][-1],flush=True)
        page.get_by_label('选择本地录像').set_input_files(str(ROOT/'testing/fixtures/motion_20010203175531.mp4'))
        page.get_by_label('选择本地录像').set_input_files({'name':'damaged.mp4','mimeType':'video/mp4','buffer':b'not valid monitoring video'})
        page.get_by_text('读取失败',exact=False).first.wait_for()
        page.get_by_role('tab',name='区域与参数').click()
        page.get_by_role('button',name='居中添加').click()
        page.get_by_role('spinbutton',name='采样间隔（秒）').fill(str(args.interval))
        page.get_by_role('spinbutton',name='最小确认时长（秒）').fill(str(args.minimum))
        from workflows import set_cpu_budget
        set_cpu_budget(page,args.cpu_limit)
        page.get_by_role('spinbutton',name='最小确认时长（秒）').press('Tab')
        page.get_by_role('button',name='开始运动侦测').click()
        page.get_by_role('button',name='取消检测').click()
        page.locator('[data-status="cancelled"]').wait_for()
        assert page.get_by_role('progressbar', name='任务总进度').get_attribute('aria-valuenow') == '100'
        page.wait_for_timeout(300)
        report['workers_after_cancel']=len(page.workers)
        report['cancelled']=True
        report['rss_before_batch_mib']=browser_rss()
        report['rss_peak_sampled_mib']=report['rss_before_batch_mib']
        t0=time.perf_counter();page.get_by_role('button',name='开始运动侦测').click()
        while page.get_by_role('button',name='取消检测').count():
            page.wait_for_timeout(1000)
            report['rss_peak_sampled_mib']=max(report['rss_peak_sampled_mib'],browser_rss())
            elapsed=time.perf_counter()-t0
            if int(elapsed)%20==0:print('analyzing',round(elapsed,1),page.locator(selector('.task-box .section-label')).inner_text(),flush=True)
            if elapsed>7200:raise TimeoutError('real recording exceeded two hours')
        report['full_analysis_s']=round(time.perf_counter()-t0,2)
        report['interval_s']=args.interval
        report['minimum_s']=args.minimum
        report['cpu_limit']=args.cpu_limit
        page.wait_for_timeout(300);report['workers_after_batch']=len(page.workers);report['rss_after_batch_mib']=browser_rss()
        report['task_status']=page.locator(selector('.task-box .section-label')).inner_text()
        report['throughput_video_seconds_per_second']=round((duration+8)/report['full_analysis_s'],2)
        page.get_by_role('tab',name='事件',exact=True).click()
        from event_files import report_file
        result=report_file(page)
        report['events']=len(result['events']);report['file_errors']=result['errors']
        from collections import Counter
        report['classes']=dict(Counter(t['label'] for e in result['events'] for t in e['targets']))
        report['events_by_file']=dict(Counter('private-recording' if e['fileName']==source.name else 'test-fixture' for e in result['events']))
        report['confirmed_durations_s']=[round(e['end']-e['start'],3) for e in result['events'][:8]]
        assert len(result['errors'])==1, result['errors']
        assert len(result['snapshot']['files'])==3
        assert all(e['end']>=e['start'] for e in result['events'])
        save();print('complete',report['full_analysis_s'],report['events'],report['file_errors'],flush=True)
        assert not report['external_requests'] and not report['page_errors']
        context.close();browser.close()

if __name__=='__main__':
    main()
