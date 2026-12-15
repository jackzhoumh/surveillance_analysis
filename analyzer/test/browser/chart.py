"""Measure input-to-canvas-paint latency on 50,000 intervals using a production build."""
import json
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from functools import partial
import threading
import subprocess
import math
from playwright.sync_api import sync_playwright
from recording import ROOT,launch
def main():
    dest=ROOT/'out/chart-build'
    entry='analyzer/test/browser/timeline.html'
    code="import {build} from 'vite';await build({publicDir:false,build:{outDir:'out/chart-build',rolldownOptions:{input:'"+entry+"'}}});"
    subprocess.run(['node','--input-type=module','-e',code],cwd=ROOT,check=True,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    http=ThreadingHTTPServer(('127.0.0.1',0),partial(SimpleHTTPRequestHandler,directory=str(dest)))
    threading.Thread(target=http.serve_forever,daemon=True).start()
    with sync_playwright() as pw:
        b=launch(pw);p=b.new_page(viewport={'width':1366,'height':768})
        p.add_init_script("""for(const key of ['clearRect','fill','stroke','fillRect','drawImage']){
        const before=CanvasRenderingContext2D.prototype[key];CanvasRenderingContext2D.prototype[key]=function(...args){
        const val=before.apply(this,args);if(this.canvas.closest?.('.chart-marks'))window.paint=performance.now();return val;}}""")
        p.goto('http://127.0.0.1:'+str(http.server_port)+'/'+entry);p.wait_for_function('window.paint>0');p.wait_for_timeout(180)
        measures=[]
        for i in range(28):
            direction='放大时间轴' if i%14<7 else '缩小时间轴'
            result=p.evaluate("""async(label)=>{const start=performance.now(),button=document.querySelector('[aria-label="'+label+'"]');button.click();
               while(window.paint<=start){if(performance.now()-start>4000)throw Error('no redraw');await new Promise(requestAnimationFrame);}
               return window.paint-start;}""",direction)
            measures.append(result)
        track=p.get_by_role('slider',name='录像时间轴');rect=track.bounding_box();x=rect['x']+rect['width']*.50;y=rect['y']+rect['height']*.50
        p.mouse.click(x,y)
        hit=p.locator('body').get_attribute('data-hit')
        assert hit is not None and int(hit)%5==2,hit
        duration = float(p.locator('main[data-duration]').get_attribute('data-duration'))
        result={'events':50000,'duration_seconds':duration,'lanes':5,'zoom_samples_ms':measures,
                'p95_ms':sorted(measures)[math.ceil(.95*len(measures))-1],'clicked_event':hit}
        print(json.dumps(result));(ROOT/'out/verification/timeline.json').write_text(json.dumps(result,indent=2)+'\n')
        b.close()
    http.shutdown()
if __name__=='__main__':main()
