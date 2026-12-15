"""Cancel after real recording shard progress, then verify draft isolation and a new task."""
from release_dom import browser_js, selector
import json
from time import monotonic
from playwright.sync_api import sync_playwright
from recording import standalone_url,real_recording,ROOT,launch
from workflows import report_file
def main():
    with sync_playwright() as pw:
        b=launch(pw);ctx=b.new_context(accept_downloads=True);p=ctx.new_page()
        p.goto(standalone_url());p.wait_for_load_state('networkidle');
        ctx.set_offline(True);p.reload()
        p.get_by_label('选择本地录像').set_input_files(str(real_recording()))
        p.get_by_text('索引就绪',exact=False).first.wait_for(timeout=30000)
        p.get_by_role('tab',name='区域与参数').click();p.get_by_role('button',name='居中添加').click()
        p.get_by_role('button',name='开始运动侦测').click()
        p.wait_for_function(browser_js("parseFloat(document.querySelector('.task-box .section-label span')?.textContent)>0"),timeout=75000)
        active_workers=len(p.workers)
        assert active_workers>=3 and not p.get_by_role('button',name='开始运动侦测').count()
        task_id=p.locator(selector('.task-box')).get_attribute('data-task-id')
        interval=p.get_by_role('spinbutton',name='采样间隔（秒）');interval.fill('1');interval.press('Tab')
        assert '草稿已修改' in p.locator(selector('.task-box')).inner_text()
        playback=p.evaluate('window.__deskWorkers.playback')
        started=monotonic()
        p.get_by_role('button',name='取消检测').click();p.get_by_text('任务已取消，已保留确认事件',exact=True).wait_for()
        terminal_ms=round(1000*(monotonic()-started))
        # Browser target detachment can follow Worker.terminate() after the UI settles.
        while any(w.url!=playback for w in p.workers) and monotonic()-started<5:
            p.wait_for_timeout(25)
        detached_ms=round(1000*(monotonic()-started));after=len(p.workers)
        assert [w.url for w in p.workers]==[playback], 'A batch worker remained attached'
        preserved=p.locator(selector('.task-box')).inner_text();p.wait_for_timeout(600);assert preserved==p.locator(selector('.task-box')).inner_text()
        p.get_by_role('tab',name='数据包').click();p.get_by_role('button',name='移除 '+real_recording().name).click()
        p.get_by_label('选择本地录像').set_input_files(str(ROOT/'testing/fixtures/motion_20010203175531.mp4'));p.get_by_text('索引就绪',exact=False).first.wait_for()
        p.get_by_role('button',name='开始运动侦测').click();p.get_by_text('分析完成',exact=True).wait_for(timeout=30000)
        p.get_by_role('tab',name='事件',exact=True).click();doc=report_file(p)
        assert doc['snapshot']['id']!=task_id and doc['snapshot']['params']['interval']==1
        assert len(doc['snapshot']['files'])==1 and all(e['fileName'].startswith('motion_') for e in doc['events'])
        result={'active_workers_before':active_workers,'active_workers_after':after,'terminal_ms':terminal_ms,
                'all_batch_targets_detached_ms':detached_ms,'late_messages_ignored':True,'new_task_snapshot_verified':True}
        (ROOT/'out/verification/cancellation.json').write_text(json.dumps(result,indent=2)+'\n');print(result);ctx.close();b.close()
if __name__=='__main__':main()
