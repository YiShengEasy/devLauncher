// Run after npm run build. Playwright is only needed for this optional browser test.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { chromium } = createRequire(import.meta.url)('playwright');
const url = new URL('../dist/index.html',import.meta.url).href;
const browser = await chromium.launch({
  executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
});
const errors = [];

async function load(width, touch = false, locale = "zh-CN", reducedMotion = "reduce") {
  const page = await browser.newPage({
    locale, viewport:{width,height:900}, hasTouch:touch, reducedMotion,
  });
  page.setDefaultTimeout(4500);
  page.on('pageerror', error => errors.push(error.message));
  page.on('requestfailed', request => errors.push(request.url()));
  await page.goto(url);
  assert(await page.evaluate(() => {
    const links = [...document.querySelectorAll('a[href^="#"]')];
    const controls = [...document.querySelectorAll('#notch button, #pad button, #folders button, #phone-nav button')];
    const pad = document.querySelector('.key-shell').getBoundingClientRect();
    const search = document.querySelector('.window').getBoundingClientRect();
    const handset = document.querySelector('.handset').getBoundingClientRect();
    const pairing = document.querySelector('#pairing').getBoundingClientRect();
    return pad.width <= 649 && (innerWidth <= 820 || (pad.right < search.left && Math.abs(pad.top - search.top) < 2 &&
      handset.left > pairing.right && handset.top < pairing.bottom && handset.bottom > pairing.top))
      && document.documentElement.scrollWidth <= innerWidth
      && links.every(a => document.querySelector(a.hash))
      && controls.every(b => b.scrollWidth <= b.clientWidth + 2 && b.scrollHeight <= b.clientHeight + 2);
  }), 'Layout and links at width ' + width);
  return page;
}

async function checkPickerHover(page) {
  const background = selector => page.locator(selector).evaluate(el=>getComputedStyle(el).backgroundColor);
  await page.hover('#hits li:first-child button');
  const hover = await background('#hits li:first-child button');
  const trigger = page.locator('#work-config');
  await trigger.scrollIntoViewIfNeeded();
  const box = el => el.evaluate(node=>{
    const r = node.querySelector('.work-art').getBoundingClientRect();
    return [r.x,r.y,r.width,r.height,getComputedStyle(node).borderColor];
  });
  await page.mouse.move(1,1);
  const before = await box(trigger);
  await trigger.hover();
  assert.deepEqual(await box(trigger),before);
  assert.equal(await background('#work-config'),hover);
  await trigger.click();
  const selected = '.work-picker [aria-selected=true]:visible';
  const color = await background(selected);
  const other = page.locator('.work-picker [aria-selected=false]:visible').first();
  const idle = await box(other);
  await other.hover();
  assert.deepEqual(await box(other),idle);
  assert.equal(await other.evaluate(el=>getComputedStyle(el).backgroundColor),hover);
  assert.notEqual(color,hover);
  await page.hover(selected);
  assert.equal(await background(selected),color);
  await page.keyboard.press('Escape');
}

async function checkThemes(page) {
  assert(await page.isHidden('#connection'));
  const cap = page.locator('#pad [data-key="W"]');
  const face = () => cap.evaluate(el => getComputedStyle(el).backgroundColor);
  assert.equal(await face(), 'rgb(246, 246, 246)');
  if (page.viewportSize().width===1024) await checkPickerHover(page);
  await page.click('#pad [data-key="U"]');
  await page.click('[data-skin="graphite"]');
  assert(await page.isVisible('#binding'));
  assert.equal(await face(), 'rgb(52, 56, 66)');
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.reload();
  assert.equal(await face(), 'rgb(52, 56, 66)');
  assert.equal(await page.getAttribute('[data-skin="graphite"]','aria-pressed'), 'true');
  if (page.viewportSize().width===1024) await checkPickerHover(page);
  await page.click('[data-skin="silver"]');
  assert.equal(await face(), 'rgb(246, 246, 246)');
}

async function tourControls() {
  const page = await load(1280);
  const click = selector => page.click(selector);
  const text = selector => page.innerText(selector);
  await click('[data-image="coast"]');
  const wallpaper = await page.locator('#desktop').evaluate(el => getComputedStyle(el).backgroundImage);
  assert(wallpaper.includes(new URL('./public/coast.svg',url).href));

  await click('#samples button:nth-child(3)');
  await click('#play');
  await page.waitForSelector('#recent-file');
  assert.match(await text('.success'),/接口文档.md/);
  assert.match(await text('#companion'),/接口文档.md/);
  await click('#recent-file');
  assert.match(await text('#library-preview'),/接口文档.md/);
  await click('#queries button');
  assert.equal(await page.locator('#library-list .entry').count(),1);
  await page.waitForSelector('#nav [href="#files"][aria-current]');
  await click('[data-action="undo"]');
  assert(await page.isHidden('#recent'));
  assert.match(await text('#companion'),/Codex/);

  await click('#nav [href="#keyboard"]');
  await page.waitForSelector('#nav [href="#keyboard"][aria-current]');
  await click('#platform button:last-child');
  assert.match(await text('#search-combo'),/Ctrl.*Alt.*K/);
  await click('#platform button:first-child');
  assert.match(await text('#key-combo'),/双击/);
  await page.dragAndDrop('#pad .clip','#pad [data-key="B"]');
  assert.equal(await text('#key-demo-title button'),'B');
  await click('#key-demo-title button');
  assert.equal(await text('#filters [aria-pressed=true]'),'剪贴记录');
  await click('#key-demo-title button:last-child');
  assert.equal(await text('#filters [aria-pressed=true]'),'最近项目');

  assert.equal(await text('#work-path'),'~/Projects/shop');
  await click('#work-config');
  await click('[data-choice="test"]');
  assert.equal(await text('#work-environment'),'测试联调');
  assert.equal(await text('#work-filename'),'.env.test');
  assert.match(await text('#services'),/测试接口/);
  await click('#retry');
  assert.equal(await page.locator('#services [data-state=ok]').count(),2);
  await click('#work-config');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  assert(await page.isHidden('#config-options'));
  assert.equal(await page.getAttribute('[data-choice=lite]','aria-selected'),'true');
  assert.equal(await text('#work-filename'),'.env.mock');
  assert.equal(await page.locator('#work-projects button:visible').count(),3);
  await click('[data-project="admin"]');
  assert.equal(await page.getAttribute('[data-project="admin"]','aria-pressed'),'true');
  assert.equal(await text('#project'),'管理后台');
  assert.equal(await text('#work-path'),'~/Projects/admin');
  assert.match(await text('#log'),/已切换到管理后台/);
  await click('#retry');
  assert.equal(await page.locator('#services [data-state=ok]').count(),1);
  assert.match(await text('#log'),/5174/);
  await click('#retry');
  assert.match(await text('#log'),/已停止/);
  await click('#work-config');
  await click('[data-choice="local"]');
  assert.equal(await text('#work-filename'),'.env.local');
  await click('#retry');
  assert.equal(await page.locator('#services [data-state=ok]').count(),3);
  await click('#retry');
  assert.match(await text('#log'),/保留外部数据库/);
  await click('[data-project="ui"]');
  await click('#work-fail');
  assert.match(await text('#log'),/版本不匹配/);
  await click('#retry');
  assert.match(await text('#retry'),/按原方案复验/);
  await click('#retry');
  assert.match(await text('#log'),/复验通过/);
  await page.close();

  const mobile = await load(390,true);
  await mobile.tap('#menu');
  await mobile.tap('#nav [href="#remote"]');
  assert(await mobile.locator('#pairing').evaluate(el => el.getBoundingClientRect().top < innerHeight));
  await mobile.tap('[data-project="admin"]');
  assert.equal(await mobile.innerText('#work-path'),'~/Projects/admin');
  await mobile.tap('#work-config');
  await mobile.tap('[data-choice="lite"]');
  assert.equal(await mobile.innerText('#work-filename'),'.env.mock');
  await mobile.tap('#retry');
  assert.match(await mobile.innerText('#log'),/启动完成/);
  assert.match(await mobile.innerText('#work-fail'),/切到本地开发/);
  await mobile.tap('#work-fail');
  assert.equal(await mobile.innerText('#work-filename'),'.env.local');
  assert.match(await mobile.innerText('#log'),/缺少项目依赖/);
  await mobile.tap('#work-fail');
  assert.equal(await mobile.innerText('#work-filename'),'.env.mock');
  assert.match(await mobile.innerText('#log'),/启动完成/);
  await mobile.close();
  console.log('Product preview, navigation and scene controls passed');
}

const showScene = (page,selector) => page.locator(selector).evaluate(el=>{
  el.scrollIntoView({block:'center',behavior:'instant'});
  return window.scrollY;
});

async function checkSceneIntros() {
  const desktop = await load(1280,false,'zh-CN','no-preference');
  const mobile = await load(390,true,'en-US','no-preference');
  const reduced = await load(390,true);
  await showScene(reduced,'.launcher');
  await desktop.waitForSelector('#desktop .flying');
  await mobile.waitForSelector('#desktop .flying');
  await mobile.tap('#play');
  assert(await mobile.isHidden('.flying'));
  assert(await mobile.isVisible('.shortcuts'));
  await desktop.waitForSelector('.success');
  assert.equal(await desktop.evaluate(()=>window.scrollY),0);
  assert.equal(await reduced.locator('.demo-key').count(),0);
  assert(await reduced.isHidden('#connection'));

  await Promise.all([desktop,mobile].map(p=>showScene(p,'.launcher')));
  await mobile.waitForSelector('.clip.demo-key');
  await mobile.fill('#quick-query','localhost');
  await desktop.waitForSelector('.search.demo-key');
  await desktop.waitForFunction(()=>$('quick-query').value==='商城');
  assert.equal(await desktop.locator('#hits li').count(),1);
  assert.equal(await mobile.inputValue('#quick-query'),'localhost');
  assert.equal(await mobile.locator('.demo-key').count(),0);

  const scroll = await showScene(desktop,'.handset');
  const top = await desktop.locator('.handset').evaluate(el=>el.getBoundingClientRect().top);
  await showScene(mobile,'.handset');
  await mobile.waitForFunction(()=>document.querySelector('.scan-line').getAnimations().length);
  await mobile.tap('#guest');
  await desktop.waitForSelector('#history');
  await desktop.waitForSelector('#allow-desktop');
  await desktop.waitForSelector('#rd-grid');
  await desktop.waitForSelector('.desktop-notes.rd-terminal');
  await desktop.waitForSelector('#desktop-pad');
  assert.equal(await desktop.evaluate(()=>window.scrollY),scroll);
  assert.equal(await desktop.locator('.handset').evaluate(el=>el.getBoundingClientRect().top),top);
  assert(await desktop.evaluate(()=>document.activeElement===document.body));
  assert.match(await desktop.innerText('#connection'),/手机 1/);
  assert(await mobile.isHidden('#connection'));
  assert.match(await mobile.innerText('.scanner'),/Guest/);

  await Promise.all([desktop,mobile].map(p=>showScene(p,'#files .library')));
  await mobile.waitForFunction(()=>$('file-query').value==='Yesterday');
  await mobile.fill('#file-query','Release');
  await desktop.waitForSelector('#library-preview .document');
  assert.match(await desktop.innerText('#library-preview'),/设计评审/);
  assert.equal(await mobile.inputValue('#file-query'),'Release');
  assert(await mobile.isHidden('#library-preview'));
  await showScene(desktop,'.launcher');
  await showScene(mobile,'#desktop');
  await desktop.waitForTimeout(1200);
  assert.equal(await desktop.locator('.demo-key').count(),0);
  assert(await mobile.isHidden('.flying'));
  assert(await mobile.isHidden('#recent'));
  await Promise.all([desktop.close(),mobile.close(),reduced.close()]);
  console.log('Island, keyboard, phone and file intros passed');
}

async function checkWorkbenchIntro() {
  const manual = await load(390,true,'zh-CN','no-preference');
  const auto = await load(1280,false,'en-US','no-preference');
  const show = p => showScene(p,'.work-stage');
  await show(manual);
  await manual.waitForSelector('.work-run[data-state=starting]');
  await manual.tap('#work-config');
  await manual.tap('[data-choice=test]');
  await show(auto);
  await auto.waitForSelector('#services [data-state=busy]');
  await auto.waitForSelector('.work-run[data-state=ready]');
  assert.match(await auto.innerText('#log'),/3\/3 checks passed/);
  assert.equal(await manual.innerText('#work-filename'),'.env.test');
  assert.equal(await manual.getAttribute('.work-run','data-state'),'idle');
  await auto.click('#retry');
  await auto.evaluate(()=>window.scrollTo({top:0,behavior:'instant'}));
  await auto.waitForFunction(()=>document.querySelector('.work-stage').getBoundingClientRect().top>innerHeight);
  await show(auto);
  await auto.waitForFunction(()=>document.querySelector('.work-stage').getBoundingClientRect().top<innerHeight);
  await manual.click('#retry');
  await manual.waitForSelector('.work-run[data-state=ready]');
  assert.equal(await auto.getAttribute('.work-run','data-state'),'stopped');
  await Promise.all([manual.close(),auto.close()]);
  console.log('Workbench intro, manual override and one-time playback passed');
}

async function checkWorkbenchLayout(page) {
  const height = await page.locator('.work-stage').evaluate(el=>el.offsetHeight);
  for (const selector of ['#retry','#work-fail','#retry','#retry','#work-config','[data-choice=lite]','[data-project=admin]','#work-fail','#retry','[data-project=ui]','#work-fail']) {
    await page.click(selector);
    const result = await page.locator('.work-stage').evaluate(stage=>({
      height:stage.offsetHeight,
      overflow:[...stage.querySelectorAll('button,li,#log,#work-filename,#work-environment,small,[role=listbox]')]
        .filter(el=>el.clientWidth && (el.scrollWidth>el.clientWidth+1 || el.getBoundingClientRect().right>innerWidth))
        .map(el=>el.id || el.innerText),
    }));
    assert.deepEqual(result,{height,overflow:[]},'Workbench layout at '+page.viewportSize().width+' after '+selector);
  }
}

async function archiveByDrag(page) {
  const file = page.locator('#samples button').first();
  const source = await file.boundingBox();
  await page.mouse.move(source.x + 12,source.y + 20);
  await page.mouse.down();
  await page.mouse.move(source.x + 12,source.y - 15);
  const drop = page.locator('[data-target="archive"]');
  await drop.waitFor();
  await drop.hover();
  await page.mouse.up();
  await page.waitForSelector('[data-action="mobile"]');
  assert(await page.locator('[data-open="plan"]').count());
}

async function demo(touch) {
  const p = await load(touch ? 390 : 1440,touch);
  const click = selector => touch ? p.tap(selector) : p.click(selector);
  const content = selector => p.locator(selector).innerText();

  if (touch) {
    await click('#menu');
    await click('#nav a[href="#island"]');
    assert(await p.locator('#nav').isHidden());
    await click('#samples button');
    await click('[data-target="archive"]');
  } else {
    await archiveByDrag(p);
  }
  await click('[data-action="mobile"]');
  assert.match(await content('#pair-status'),/请用/);
  assert.equal(await p.isVisible('#scan'),touch);
  await click(touch ? '#scan' : '#phone-scan');
  assert.equal(await p.getAttribute('#grant-files','aria-checked'),'true');
  assert.deepEqual(await p.locator('#phone-nav button').allTextContents(),['对话','桌面','文件','我的']);
  assert.match(await content('#phone-body'),/上线方案.pdf/);
  await click('#grant-files');
  await click('[data-action="mobile"]');
  assert.match(await content('#phone-body'),/实时共享/);
  assert(await p.isHidden('#phone-nav [data-channel="files"]'));
  await click('#file-permission');
  await click('#grant-files');
  assert(await p.isHidden('#file-permission'));
  assert.match(await content('#phone-body'),/上线方案.pdf/);
  await click('[data-back]');
  await click('[data-view="archived"]');
  await p.waitForSelector('[data-file="plan"]');
  await click('[data-action="undo"]');
  assert.equal(await p.locator('[data-file="plan"],[data-open="plan"]').count(),0);

  for (const [mode,key] of [['temporary','temporary'],['favorite','favorite'],['project','project']]) {
    await click('#samples button:nth-child(2)');
    await click('[data-target="' + mode + '"]');
    if (mode === 'project') await click('[data-project="商城前后端"]');
    await click('[data-action="hub"]');
    await click('[data-key="' + key + '"]');
    await p.waitForSelector('[data-open="coast"]');
  }

  await click('#queries button');
  assert.equal(await p.locator('#library-list .entry').count(),1);
  await click('[data-open="review"]');
  await click('#stage-file');
  assert.equal(await p.getAttribute('#stage-file','aria-pressed'),'true');
  await click('#stage-file');
  await click('#to-phone');
  assert.match(await content('#phone-body'),/设计评审.pdf/);
  await click('#library-preview button');
  await click('[data-star="review"]');
  await click('[data-back]');
  await click('[data-view="favorite"]');
  for (const skin of ['graphite','silver']) {
    await click('[data-skin="'+skin+'"]');
    for (const selector of ['#quick-query','#file-query','#phone-body input']) {
      const focus = await p.locator(selector).evaluate(input => {
        const wrapper = input.parentElement;
        const size = () => [wrapper.offsetWidth,wrapper.offsetHeight,input.offsetWidth,input.offsetHeight];
        const before = size();
        input.focus({preventScroll:true});
        const field = getComputedStyle(input);
        const edge = getComputedStyle(wrapper);
        return {
          focused: document.activeElement === input,
          stable: String(before) === String(size()),
          outline: field.outlineStyle,
          shadow: field.boxShadow,
          edge: input.id === 'quick-query' ? edge.borderBottomColor : edge.boxShadow,
        };
      });
      const gray = skin === 'silver' ? 'rgb(115, 115, 115)' : 'rgb(170, 170, 170)';
      assert(focus.focused && focus.stable && focus.outline === 'none' && focus.shadow === 'none');
      assert(focus.edge.includes(gray) && (selector === '#quick-query' || focus.edge.includes('inset')), selector);
    }
  }
  await p.fill('#phone-body input','评审');
  assert.equal(await p.locator('#phone-list [data-file]').count(),1);
  await click('#layout');
  await p.fill('#file-query','不存在');
  await click('#clear-query');
  await click('#layout');
  assert.equal(await p.locator('#library-list .entry').count(),7);

  await click('#phone-nav [data-channel="codex"]');
  await click('#history');
  await click('#back-chat');
  await click('#history');
  await click('[data-thread="queued"]');
  await click('.send');
  assert.match(await content('#phone-body'),/已排队/);
  await click('#history');
  await click('[data-thread="codex"]');
  assert.match(await content('#phone-body'),/实时共享/);

  // Issuing a restricted code must not downgrade a device already paired.
  await click('input[name="access"][value="只读"]');
  await click('input[name="scope"][value="商城前后端"]');
  assert(await p.isVisible('.send'));
  await click('#to-camera');
  assert.match(await content('.scanner'),/只读 · 商城前后端/);
  assert.equal(await p.isVisible('#scan'),touch);
  await click(touch ? '#scan' : '#phone-scan');
  assert.match(await content('#phone-body'),/只读/);
  assert(await p.isHidden('.send'));
  await click('#history');
  assert.equal(await p.locator('.thread-link').count(),1);
  await click('[data-thread="codex"]');
  assert(await p.isHidden('#grants'));
  await click('#disable-code');
  assert(await p.isDisabled('#scan'));
  assert.match(await content('#phone-body'),/8080/);
  await click('#renew');
  await click('#revoke');
  assert(await p.isDisabled('#scan'));
  assert.match(await content('#phone-body'),/授权已撤销/);
  assert.doesNotMatch(await content('#phone-body'),/8080/);
  await click('#guest');
  await click('#phone-scan');
  assert.match(await content('#phone-body'),/游客对话/);
  assert(await p.isHidden('#phone-nav'));
  assert(await p.isHidden('#history'));
  await click('.send');
  await p.getByText(/用半分钟介绍问题/).waitFor();
  await click('#personal');
  await click('input[name="devices"][value="1"]');
  assert.match(await content('#phone-body'),/实时共享/);
  assert(await p.isVisible('#phone-nav [data-channel="files"]'));
  await click('#phone-nav [data-channel="files"]');
  await click('#grant-files');
  assert(await p.isHidden('#phone-list'));
  assert(await p.isHidden('#phone-nav [data-channel="files"]'));
  await click('[data-channel="settings"]');
  assert.match(await content('.phone-settings'),/未开启/);

  assert.deepEqual(await p.locator('.key-row').evaluateAll(rows => rows.map(r => [...r.children].map(b => b.dataset.key).join(''))),
    ['1234567890','QWERTYUIOP','ASDFGHJKL','ZXCVBNM']);
  await click('[data-channel="desktop"]');
  await click('#allow-desktop');
  await p.fill('#desktop-type','Hello Mac');
  assert.match(await content('#desktop-text'),/Hello Mac/);
  const pad = p.locator('#desktop-pad');
  const cursorX = () => p.locator('#desktop-pointer').evaluate(el=>el.offsetLeft);
  const initialX = await cursorX();
  await pad.scrollIntoViewIfNeeded();
  const {x,y} = await pad.boundingBox();
  if (touch) {
    const session = await p.context().newCDPSession(p);
    const touchEvent = (type,points=[]) => session.send('Input.dispatchTouchEvent',{type,touchPoints:points});
    const points = dy => [30,90].map((dx,id)=>({id,x:x+dx,y:y+dy}));
    await touchEvent('touchStart',points(60));
    await touchEvent('touchMove',points(15));
    await touchEvent('touchEnd');
    await p.waitForFunction(()=>document.querySelector('.desktop-notes').scrollTop>0);
    await touchEvent('touchStart',points(40));
    await touchEvent('touchEnd');
    await p.waitForSelector('#desktop-menu');
    await session.detach();
    await pad.press('ArrowRight');
  } else {
    await p.mouse.move(x+20,y+20);
    await p.mouse.down();
    await p.mouse.move(x+60,y+20);
    await p.mouse.up();
    await pad.click({button:'right'});
    await p.waitForSelector('#desktop-menu');
  }
  assert(await cursorX()>initialX);
  await remoteDesktop(p);
  await click('[data-channel="codex"]');
  await p.waitForSelector('#history');
  await click('[data-channel="desktop"]');
  assert.equal(await p.inputValue('#desktop-type'),'Hello Mac');
  await click('#desktop-disconnect');
  await click('#key-demo-title button');
  await click('#pages button:nth-child(2)');
  await click('#pad [data-key="U"]');
  await click('#binding button');
  assert(await p.locator('#pad .terminal[data-key="U"]').count());
  if (!touch) {
    await p.dragAndDrop('#pad [data-key="U"]','#pad [data-key="I"]');
    assert(await p.locator('#pad .terminal[data-key="I"]').count());
  }
  await click('#key-reset');
  await click('[data-channel="settings"]');
  assert.match(await content('.phone-settings'),/已授权/);
  await click('#phone-nav [data-channel="codex"]');
  await click('summary');
  await click('.send');
  await p.waitForFunction(() => document.querySelector('#log').innerText.includes('复验通过'));
  assert.match(await content('#services'),/8080/);
  await click('.send');
  await p.waitForSelector(".again");
  assert(await p.isHidden('#phone-reset'));
  await click('.again');
  assert.match(await content('.thread'),/8080/);
  await click('#work-fail');
  assert.match(await content('#log'),/端口/);

  await click('#pad .search');
  await p.fill('#quick-query','商城');
  assert.equal(await p.locator('#hits li').count(),1);
  await p.keyboard.press('Enter');
  assert.match(await content('#log'),/端口/);
  await click('#retry');
  assert.match(await content('#log'),/前端仍在运行/);
  await click('#retry');
  assert.match(await content('#log'),/复验通过/);
  assert.match(await content('#services'),/8080/);
  await click('#run-history');
  assert.match(await content('#run-list'),/复验通过/);
  assert.match(await content('#run-list'),/8080/);
  await p.keyboard.press('Escape');
  assert(await p.isHidden('#run-list'));
  await click('#pad .clip');
  await click('#hits button');
  assert.match(await content('#search-note'),/模拟复制/);
  await p.focus('#quick-query');
  await p.keyboard.press('Alt+Digit3');
  await click('#hits li:last-child button');
  assert.match(await content('#log'),/依赖/);

  await click('.after-save [data-action="home"]');
  await click('[data-action="codex"]');
  await click('[data-action="checkLayout"]');
  await p.waitForFunction(()=>document.querySelectorAll('.layout-step[data-state=passed]').length===3);
  await click('.notch-top [data-action="home"]');
  await click('[data-action="record"]');
  await click('.timer');
  assert.match(await content('#island-output'),/已保存/);
  await click('#island-output button');
  await click('[data-action="fold"]');
  if (touch) await click('#compact');
  else {
    await p.mouse.move(0,0);
    await p.hover('#notch');
  }
  await p.waitForSelector('#island-panel .shortcuts');
  await click('#play');
  await p.waitForSelector('[data-action="undo"]');
  await p.close();
  console.log(touch ? 'Touch demos passed' : 'Desktop demos passed');
}

async function remoteDesktop(page) {
  await page.click('#rd-apps');
  const grid = page.locator('#rd-grid');
  assert(await page.evaluate(()=>{
    const phone = document.querySelector('.phone-screen');
    return phone.scrollHeight <= phone.clientHeight+1 &&
      [...document.querySelectorAll('#rd-grid button')].every(b=>b.scrollWidth<=b.clientWidth+1);
  }), 'Integrated desktop fits phone');
  await page.fill('#rd-search','xyz');
  assert(await page.isVisible('#rd-empty'));
  await page.fill('#rd-search','terminal');
  await grid.locator('div:visible button:first-child').click();
  assert.equal(await page.locator('.desktop-notes.rd-terminal').count(),1);
  await grid.locator('div:visible button:last-child').click();
  await page.fill('#rd-search','');
  assert.equal(await grid.locator('div:first-child button[aria-pressed=true]').count(),2);
  await page.click('#rd-switch');
  assert.equal(await page.locator('.desktop-notes.rd-clip').count(),1);
  await page.click('#rd-select');
  await page.click('#rd-copy');
  assert.match(await page.innerText('#phone-hint'),/模拟复制|Copy simulated/);
  await page.click('#rd-apps');
  assert(await page.isVisible('#desktop-pad'));
}

try {
  for (const width of [320,768,834,1024]) {
    const p = await load(width);
    await checkThemes(p);
    await p.close();
  }
  for (const width of [320,390,566,834,965,1024,1280]) {
    const en = await load(width, false, 'en-US');
    assert.equal(await en.textContent('#nav a[href="#keyboard"]'), 'Launcher');
    await checkWorkbenchLayout(en);
    await en.click('#phone-scan');
    await en.waitForSelector('#history');
    assert.match(await en.innerText('#connection'), /Phone 1/);
    await en.click('[data-channel="desktop"]');
    await en.click('#allow-desktop');
    await remoteDesktop(en);
    await en.click('#language');
    await en.waitForSelector('html[lang="zh-CN"] #language[lang=en]');
    await en.reload();
    assert.equal(await en.textContent('#nav a[href="#keyboard"]'), '快捷启动');
    await en.close();
  }
  await tourControls();
  await demo(false);
  await demo(true);
  await checkSceneIntros();
  await checkWorkbenchIntro();
  const motion = await load(1280);
  await motion.emulateMedia({reducedMotion:'no-preference'});
  for (const skin of ['graphite','silver']) {
    await motion.click('[data-skin='+skin+']');
    for (const selector of ['#play','.companion','.key-row button:not(.blank)']) {
      const control = motion.locator(selector).first();
      await control.evaluate(el=>el.scrollIntoView({block:'center',behavior:'instant'}));
      await motion.mouse.move(1,1);
      const bounds = () => control.evaluate(el=>{
        const r = (el.querySelector('svg') || el).getBoundingClientRect();
        return [r.x,r.y,r.width,r.height];
      });
      const start = await bounds();
      await control.hover();
      await motion.waitForTimeout(250);
      assert.deepEqual(await bounds(),start,skin+' hover '+selector);
    }
  }
  await motion.click('#phone-scan');
  await motion.waitForSelector('#history');
  assert.match(await motion.innerText('#connection'),/手机 1/);
  await motion.click('#play');
  await motion.waitForSelector('.flying');
  await motion.waitForSelector('[data-action="undo"]');
  await motion.click('[data-action="undo"]');
  await motion.click('#retry');
  await motion.waitForFunction(() => document.querySelector('#log').innerText.includes('启动完成'));
  await motion.click('#work-fail');
  await motion.click('#retry');
  await motion.click('#retry');
  assert.equal(await motion.innerText('#services [data-state=busy] small'),'复验中');
  assert.equal(await motion.locator('#services [data-state=ok]').count(),2);
  await motion.waitForFunction(() => document.querySelector('#log').innerText.includes('复验通过'));
  await motion.close();
  assert.deepEqual(errors,[]);
  console.log('Six layouts, animations and local assets passed');
} finally {
  await browser.close();
}
