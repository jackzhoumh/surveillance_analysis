"""Probe a real WebGPU device and test the product CPU/GPU paths using local inputs."""
import argparse,base64,json,os,subprocess
from pathlib import Path
from playwright.sync_api import sync_playwright
from recording import ROOT,standalone_url
from workflows import report_file,option
FLAGS=['--enable-gpu','--enable-unsafe-webgpu','--enable-features=Vulkan','--use-angle=vulkan','--disable-vulkan-surface','--ignore-gpu-blocklist']
PROBE="""async()=>{if(!navigator.gpu)return null;for(const opt of [{powerPreference:'high-performance'},{},{featureLevel:'compatibility'}]){
const a=await navigator.gpu.requestAdapter(opt);if(!a)continue;const d=await a.requestDevice();const mod=d.createShaderModule({code:'@compute @workgroup_size(1) fn main(){}'});
const k=await d.createComputePipelineAsync({layout:'auto',compute:{module:mod,entryPoint:'main'}}),e=d.createCommandEncoder(),p=e.beginComputePass();p.setPipeline(k);p.dispatchWorkgroups(1);p.end();d.queue.submit([e.finish()]);await d.queue.onSubmittedWorkDone();d.destroy();
return {vendor:a.info?.vendor,architecture:a.info?.architecture,software:a.info?.isFallbackAdapter??a.isFallbackAdapter??null,compute:true};}return null;}"""
def main():
    parser=argparse.ArgumentParser();parser.add_argument('--clip',type=Path);parser.add_argument('--image',type=Path);parser.add_argument('--headed',action='store_true');parser.add_argument('--probe-only',action='store_true');parser.add_argument('--software-adapter',action='store_true')
    parser.add_argument('--catalog',action='store_true')
    args=parser.parse_args()
    if args.catalog:
        import catalog
        return catalog.main(physical=True,image=args.image)
    with sync_playwright() as pw:
        exe=next((ROOT/'out/browsers').glob('chromium-*/chrome-linux64/chrome'),None) or Path(pw.chromium.executable_path)
        flags=(['--enable-unsafe-webgpu','--use-angle=swiftshader','--enable-unsafe-swiftshader'] if args.software_adapter else FLAGS)
        env={**os.environ}
        if not args.software_adapter:env.update(__NV_PRIME_RENDER_OFFLOAD='1',__GLX_VENDOR_LIBRARY_NAME='nvidia')
        b=pw.chromium.launch(executable_path=str(exe),headless=not args.headed,args=flags,env=env)
        ctx=b.new_context(accept_downloads=True);ctx.set_offline(True);p=ctx.new_page()
        p.on('console',lambda msg:print(msg.type,msg.text[:260],flush=True) if msg.type in ('warning','error') and any(v in msg.text.lower() for v in ('vulkan','adapter','device','webgpu','dawn','failed')) else None)
        p.goto(standalone_url());p.wait_for_load_state('networkidle');p.get_by_role('tab',name='数据包').wait_for()
        probe=p.evaluate(PROBE);print('adapter',probe,flush=True)
        if not probe:
            info=b.new_browser_cdp_session().send('SystemInfo.getInfo')['gpu']
            print('renderer',info.get('auxAttributes',{}).get('glRenderer'),'webgpu',info.get('featureStatus',{}).get('webgpu'),flush=True)
            ctx.close();b.close();return 2
        if args.probe_only:ctx.close();b.close();return 0
        p.get_by_label('选择本地录像').set_input_files(str(args.clip or ROOT/'out/verification/positive-motion.mp4'));p.get_by_text('索引就绪',exact=False).first.wait_for()
        p.get_by_role('tab',name='区域与参数').click();p.get_by_role('button',name='居中添加').click()
        for key,v in [('左边距',0),('上边距',0),('区域宽度',100),('区域高度',100),('最小确认时长（秒）',0),('灵敏度（0–100）',100)]:
            f=p.get_by_label(key,exact=True);f.fill(str(v));f.press('Tab')
        results={}
        for backend in ['auto','cpu']:
            if backend=='cpu':
                p.get_by_role('button',name='高级配置').click();option(p,p.get_by_label('分析模式'),'仅 CPU 模式');p.get_by_role('button',name='应用并保存').click()
            import time
            begin=time.perf_counter();p.get_by_role('button',name='开始运动侦测').click();p.get_by_text('分析完成',exact=True).wait_for(timeout=120000);seconds=time.perf_counter()-begin
            p.get_by_role('tab',name='事件',exact=True).click();doc=report_file(p)
            results[backend]={'seconds':round(seconds,3),'backends':doc['backends'],'events':[(e['start'],e['end']) for e in doc['events']],
                              'classes':sorted({t['label'] for e in doc['events'] for t in e['targets']})}
            print(backend,results[backend],flush=True);p.get_by_role('tab',name='区域与参数').click()
        assert results['cpu']['events']==results['auto']['events'] and (args.clip or 'person' in results['auto']['classes'])
        assert any('WebGPU' in v for v in results['auto']['backends']['motion'])
        assert any('WebGPU' in v for v in results['auto']['backends']['inference'])
        numerical={}
        if args.image:
            cmd="""import {build} from 'vite';await build({configFile:false,publicDir:false,build:{outDir:'out/gpu-reference',lib:{entry:'analyzer/test/browser/gpu-reference.ts',formats:['iife'],name:'Ref',fileName:()=>'reference.js'},rolldownOptions:{output:{codeSplitting:false}},minify:true}})"""
            subprocess.run(['node','--input-type=module','-e',cmd],cwd=ROOT,check=True,stdout=subprocess.DEVNULL)
            modeldir=ROOT/'components/analysis/detection/models'
            for item in json.loads((modeldir/'catalog.json').read_text())[:3]:
                item.update(labels=['person']+[str(i) for i in range(1,80)],byteLength=item.pop('bytes'))
                if item['profile']=='nanodet':item.update(mean=[103.53,116.28,123.675],std=[57.375,57.12,58.395],scale=1)
                raw=p.evaluate("""async ([code,m,weight,photo])=>{const u=URL.createObjectURL(new Blob([code],{type:'text/javascript'})),w=new Worker(u);const bytes=x=>Uint8Array.from(atob(x),c=>c.charCodeAt(0));m.bytes=new Blob([bytes(weight)]);try{return await new Promise((res,rej)=>{w.onmessage=e=>res(e.data);w.onerror=e=>rej(Error(e.message));const keys=['ort-js','gpu-factory','gpu-wasm','cpu-factory','cpu-wasm','threads-factory','threads-wasm','builtin'];w.postMessage({assets:Object.fromEntries(keys.map(k=>[k,globalThis.__deskAssets[k]])),model:m,photo:new Blob([bytes(photo)],{type:'image/jpeg'})})})}finally{w.terminate();URL.revokeObjectURL(u)}}""",
                    [(ROOT/'out/gpu-reference/reference.js').read_text(),item,base64.b64encode((modeldir/item['filename']).read_bytes()).decode(),base64.b64encode(args.image.read_bytes()).decode()])
                assert not raw.get('error') and raw['same'] and not raw['nonFinite'],raw.get('error')
                assert all(any(h['label']=='person' for h in output['hits']) for output in raw['results'].values())
                def iou(a,b):
                    dx=max(0,min(a['x']+a['w'],b['x']+b['w'])-max(a['x'],b['x']))
                    dy=max(0,min(a['y']+a['h'],b['y']+b['h'])-max(a['y'],b['y']))
                    inter=dx*dy;return inter/(a['w']*a['h']+b['w']*b['h']-inter)
                cpu=raw['results']['false']['hits'];gpu=list(raw['results']['true']['hits']);matches=[]
                for h in cpu:
                    same=[v for v in gpu if v['label']==h['label']];assert same,(item['id'],h['label'])
                    other=max(same,key=lambda v:iou(h,v));matches.append((iou(h,other),abs(h['confidence']-other['confidence'])));gpu.remove(other)
                assert not gpu and min(v[0] for v in matches)>.98 and max(v[1] for v in matches)<.015,matches
                if item['profile']=='nanodet':assert raw['maxRelative']<.001
                if item['id']=='nanodet-int8':assert raw['lossFallback'],raw
                numerical[item['id']]={'pixel_identical_masks':raw['same'],'max_scaled_tensor_error':raw['maxRelative'],'non_finite':raw['nonFinite'],'loss_fallback':raw['lossFallback'] if item['id']=='nanodet-int8' else None,'matched_boxes':len(matches),'minimum_matched_iou':min(v[0] for v in matches),'max_confidence_delta':max(v[1] for v in matches)}
                print('numerical',item['id'],numerical[item['id']],flush=True)
        (ROOT/'out/verification'/('gpu-clip.json' if args.clip else 'gpu-software.json' if args.software_adapter else 'gpu-device.json')).write_text(json.dumps({'browser':b.version,'adapter':probe,'runs':results,'numerical':numerical},ensure_ascii=False,indent=2)+'\n')
        ctx.close();b.close();return 0
if __name__=='__main__':raise SystemExit(main())
