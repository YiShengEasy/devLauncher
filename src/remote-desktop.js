// Keep all input and selection inside the authorized demo handset.
function setupDesktopTools(notes,lines,hint) {
  const t = siteText;
  const apps = [
    ['备忘录','Notes','clip',lines[0],lines.slice(1).map(line=>'○　'+line)],
    ['终端','Terminal','terminal','% npm run build',['› DevLauncher','✓ Build complete','% ▏']],
    ['访达','Finder','folder',t('下载','Downloads'),['DevLauncher.dmg','DevLauncher.exe','README.md']],
    ['提醒事项','Reminders','clock',t('今天','Today'),[t('09:30  组会','09:30  Team sync'),t('14:00  评审','14:00  Review')]],
  ].map(([zh,en,glyph,title,rows]) => ({name:t(zh,en),keywords:zh+en.toLowerCase(),glyph,title,rows,text:'',pinned:false}));
  let active = apps[0], previous = apps[1];
  const grid = $('rd-grid');
  const search = $('rd-search');
  const input = $('desktop-type');
  const toggle = $('rd-apps');
  const cursor = $('desktop-pointer');

  function library(open) {
    $('rd-library').hidden = !open;
    $('desktop-pad').hidden = input.parentElement.hidden = open;
    $('desktop-menu').hidden = true;
    toggle.setAttribute('aria-expanded',open);
    toggle.innerHTML = open ? icon('pointer')+t('触控板','Pad') : icon('grid')+t('应用','Apps');
    hint.textContent = open ? t('点星标置顶应用','Star an app to pin it') : t('轻点单击 · 双指轻点右键','Tap · Two fingers to right-click');
  }
  function show(app) {
    if (active !== app) [previous,active] = [active,app];
    for (const item of apps) item.open.setAttribute('aria-pressed',item === app);
    notes.className = 'desktop-notes rd-'+app.glyph;
    notes.innerHTML = `<b>${app.name} · ${app.title}</b><div id="desktop-text"></div>${app.rows.map(row=>`<div>${row}</div>`).join('')}`;
    $('desktop-text').textContent = input.value = app.text;
    notes.scrollTop = 0;
    $('desktop-menu').hidden = true;
    hint.textContent = 'Mac · '+app.name;
  }
  input.oninput = () => {
    $('desktop-text').textContent = active.text = input.value;
    notes.classList.remove('rd-selected');
    notes.scrollTop = 0;
  };
  toggle.onclick = () => library($('rd-library').hidden);
  search.oninput = () => {
    const term = search.value.trim().toLowerCase();
    for (const app of apps) app.cell.hidden = !app.keywords.includes(term);
    $('rd-empty').hidden = apps.some(app => !app.cell.hidden);
  };
  for (const app of apps) {
    const cell = app.cell = document.createElement('div');
    const open = app.open = document.createElement('button');
    open.innerHTML = icon(app.glyph)+app.name;
    open.onclick = () => show(app);
    const star = document.createElement('button');
    star.innerHTML = icon('star');
    star.setAttribute('aria-label',t('收藏','Favorite ')+app.name);
    star.setAttribute('aria-pressed',false);
    star.onclick = () => {
      app.pinned = !app.pinned;
      star.setAttribute('aria-pressed',app.pinned);
      for (const item of [...apps].sort((a,b)=>b.pinned-a.pinned)) grid.append(item.cell);
      star.focus({preventScroll:true});
      hint.textContent = (app.pinned ? t('已置顶 · ','Pinned · ') : t('已取消置顶 · ','Unpinned · '))+app.name;
    };
    cell.append(open,star);
    grid.append(cell);
  }
  show(active);
  $('rd-switch').onclick = () => show(previous);
  $('rd-select').onclick = () => {
    notes.classList.add('rd-selected');
    hint.textContent = t('已全选','All selected');
  };
  $('rd-copy').onclick = () => {
    hint.textContent = notes.classList.contains('rd-selected') ? t('已模拟复制','Copy simulated') : t('先点 ⌘ A 全选','Tap ⌘ A first');
  };
  return {
    library,
    terminal:()=>show(apps[1]),
    movePointer() {
      return cursor.animate([{left:'55%',top:'42%'},{left:'74%',top:'58%'},{left:'55%',top:'42%'}],
        {duration:950,easing:'ease-in-out'});
    },
  };
}
