"""Offline Chromium and Firefox playback with mapped and unmapped PS, TS, MOV and MP4."""
from release_dom import browser_js, selector
from pathlib import Path
import json
import subprocess
from playwright.sync_api import sync_playwright
from recording import standalone_url,real_recording,ROOT, launch
URL=standalone_url()
def main():
    fixture=ROOT/'testing/fixtures/motion_20010203175531.mp4'
    recording=real_recording()
    probe=json.loads(subprocess.check_output(['ffprobe','-v','error','-select_streams','v:0','-show_entries',
        'stream=duration,avg_frame_rate','-of','json',str(recording)]))['streams'][0]
    numerator,denominator=map(int,probe['avg_frame_rate'].split('/'))
    last_frame=max(0,float(probe['duration'])-denominator/numerator)
    output=ROOT/'out/verification'
    output.mkdir(parents=True, exist_ok=True)
    # The MPEG muxer writes no program stream map. FFmpeg must recognize Annex B.
    unmapped = output / 'unmapped.ps'
    subprocess.run(['ffmpeg', '-v', 'error', '-y', '-i', str(fixture), '-map', '0:v:0',
                    '-c:v', 'copy', '-bsf:v', 'h264_mp4toannexb', '-f', 'mpeg', str(unmapped)], check=True)
    for ext in ('mov','ts'):
        subprocess.run(['ffmpeg','-v','error','-y','-i',str(fixture),'-c','copy',str(output/('fixture.'+ext))],check=True)
    report={}
    with sync_playwright() as pw:
        firefox=next((ROOT/'out/browsers').glob('firefox-*/firefox/firefox'),Path(pw.firefox.executable_path))
        for family in ('chromium','firefox'):
            b=launch(pw) if family=='chromium' else pw.firefox.launch(executable_path=str(firefox))
            ctx=b.new_context();p=ctx.new_page();p.goto(URL);p.wait_for_load_state('networkidle')
            p.evaluate("""localStorage.setItem('surv:v1:preferences',JSON.stringify({rate:1,mode:'software',light:false,delay:1}))""")
            ctx.set_offline(True);p.reload(wait_until='networkidle')
            case={}
            for file in [fixture,output/'fixture.ts',output/'fixture.mov',unmapped,recording]:
                p.get_by_label('选择本地录像').set_input_files(str(file))
                p.locator(selector('.file-row')).filter(has_text=file.name).locator('button').first.click()
                p.wait_for_function(browser_js("document.querySelector('.file-row.active')?.textContent.includes('索引就绪')"),timeout=90000)
                p.wait_for_function(browser_js("document.querySelector('.picture canvas').dataset.pts==='0'"),timeout=60000)
                point=round(last_frame,3) if file==recording else 4.1
                p.get_by_label('精确跳转时刻').fill(str(point));p.get_by_label('精确跳转时刻').press('Enter')
                p.wait_for_function(browser_js("t=>Math.abs(+document.querySelector('.picture canvas').dataset.pts-t)<.101"),arg=point,timeout=30000)
                case['private-recording' if file==recording else file.name]=[p.locator(selector('.seek-row>span')).first.inner_text(),p.locator(selector('.picture canvas')).get_attribute('data-pts')]
            report[family]={'version':b.version,'files':case};ctx.close();b.close();print(family,case,flush=True)
    (output/'compatibility.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
if __name__=='__main__':main()
