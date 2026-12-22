"""Pointer timer boundaries, long press cancellation, keyboard focus and help."""
from datetime import datetime,timezone
import json
from playwright.sync_api import sync_playwright
from recording import standalone_url,real_recording,ROOT,launch
URL=standalone_url()


def region_filter_touches(page):
    page.get_by_role("tab", name="区域与参数").click()
    colors = page.get_by_role("group", name="目标颜色", exact=True)
    red = colors.get_by_role("checkbox", name="红", exact=True)
    label = colors.get_by_text("红", exact=True)
    # Deliver the touch at the disabled label, bypassing Playwright's enabled-state wait.
    label.tap(force=True)
    assert red.is_disabled() and not red.is_checked()
    page.get_by_role("button", name="居中添加").click()
    blue = colors.get_by_text("蓝", exact=True)
    tip = page.get_by_role("tooltip").filter(has_text="已选颜色")
    label.dispatch_event("pointerover", {"pointerType": "mouse"})
    page.clock.run_for(700)
    blue.dispatch_event("pointerover", {"pointerType": "mouse"})
    page.clock.run_for(700)
    assert not tip.is_visible()
    page.clock.run_for(350)
    assert tip.is_visible()
    touch = {"pointerType": "touch", "pointerId": 7, "clientX": 20, "clientY": 30}
    label.dispatch_event("pointerdown", touch)
    page.clock.run_for(1100)
    label.dispatch_event("pointerup", touch)
    label.dispatch_event("click")
    assert tip.is_visible() and not red.is_checked()
    page.keyboard.press("Escape")
    page.clock.run_for(350)
    label.tap()
    assert red.is_checked()


def main():
    with sync_playwright() as pw:
        browser=launch(pw);ctx=browser.new_context(has_touch=True,viewport={'width':1366,'height':768});p=ctx.new_page()
        p.goto(URL);p.wait_for_load_state('networkidle')
        p.clock.install(time=datetime(2026,12,8,tzinfo=timezone.utc))
        p.clock.pause_at(datetime(2026,12,8,0,0,2,tzinfo=timezone.utc))
        button=p.get_by_role('banner').get_by_role('button',name='导入录像',exact=True)
        def visible():return p.locator('.ant-tooltip:not(.ant-tooltip-hidden) [role=tooltip]').count()>0
        def event(kind,**extra):
            button.dispatch_event(kind,{'pointerType':'touch','pointerId':6,'clientX':10,'clientY':20,**extra})
        button.dispatch_event('pointerover',{'pointerType':'mouse'})
        p.clock.run_for(999);assert not visible(),'999ms'
        p.clock.run_for(1);assert not visible(),'1000ms'
        p.clock.run_for(20);assert visible(),'after threshold'
        p.keyboard.press('Escape');p.clock.run_for(300);assert not visible()
        p.evaluate("""window.opens=0;document.querySelector('input[aria-label="选择本地录像"]').addEventListener('click',e=>{window.opens++;e.preventDefault()})""")
        event('pointerdown');p.clock.run_for(1100);event('pointerup');button.dispatch_event('click');assert visible() and p.evaluate('window.opens')==0
        p.keyboard.press('Escape');p.clock.run_for(300)
        event('pointerdown');p.clock.run_for(90);event('pointerup');button.dispatch_event('click');assert p.evaluate('window.opens')==1
        event('pointerdown');event('pointermove',clientX=21);p.clock.run_for(1200);assert not visible();event('pointerup')
        event('pointerdown');event('pointercancel');p.clock.run_for(1200);assert not visible()
        p.keyboard.press('Tab');button.focus();p.clock.run_for(32);assert visible()
        p.keyboard.press('Escape');p.clock.run_for(300)
        p.get_by_role('button',name='打开离线帮助').click();p.clock.run_for(400);assert p.get_by_role('dialog').is_visible()
        p.get_by_label('检索离线帮助').fill('运动');p.keyboard.press('Escape');p.clock.run_for(350)
        if p.get_by_role('dialog').count():p.keyboard.press('Escape');p.clock.run_for(350)
        p.wait_for_function("document.activeElement?.getAttribute('aria-label')==='打开离线帮助'",polling=50,timeout=3000)
        region_filter_touches(p)
        p.evaluate("""localStorage.setItem('surv:v1:preferences',JSON.stringify({delay:0,rate:1,mode:'auto',light:false}))""")
        p.reload(wait_until='networkidle')
        p.evaluate("""window.opens=0;document.querySelector('input[aria-label="选择本地录像"]').addEventListener('click',e=>{window.opens++;e.preventDefault()})""")
        event('pointerdown');p.clock.run_for(100);event('pointerup');button.dispatch_event('click');assert p.evaluate('window.opens')==1
        event('pointerdown');p.clock.run_for(1100);event('pointerup');button.dispatch_event('click');assert p.evaluate('window.opens')==1
        result={'default_ms':[999,1000,1020],'short_tap':True,'long_press':True,'move_cancel':True,'pointer_cancel':True,'zero_threshold':True,'keyboard_and_focus_restore':True,'region_checkbox_touches':True}
        print(result);(ROOT/'out/verification/hints.json').write_text(json.dumps(result,indent=2)+'\n')
        ctx.close();browser.close()
if __name__=='__main__':main()
