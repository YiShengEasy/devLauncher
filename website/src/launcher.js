const launcher = (() => {
  const keys = [
    ['Q','terminal',siteText('终端', 'Terminal')], ['W','work',siteText('项目工作台', 'Workbench')], ['E','folder',siteText('文件库', 'Library')], ['R','phone',siteText('Codex 远程访问', 'Codex Remote')],
    ['A','command',siteText('命令速查', 'Commands')], ['S','shot',siteText('截图', 'Capture')], ['J','keyboard',siteText('虚拟键盘', 'Keyboard')], ['P','pet',siteText('桌宠', 'Pet')],
    ['V','clip',siteText('剪贴板', 'Clipboard')], ['K','search',siteText('全局搜索', 'Search')],
  ];
  const groups = [
    [siteText('最近文件', 'Recent files'),'file'],
    [siteText('最近项目', 'Projects'),'work',[siteText('商城前后端', 'Shop'),siteText('管理后台', 'Admin'),siteText('组件库', 'UI Kit')]],
    [siteText('最近失败', 'Failures'),'error',[siteText('商城前后端 · 端口占用', 'Shop · Port busy'),siteText('管理后台 · 依赖缺失', 'Admin · Missing dependency')]],
    [siteText('剪贴记录', 'Clipboard'),'clip',['http://localhost:5173',siteText('接口文档.md', 'API.md'),siteText('首页设计.png', 'Homepage.png')]],
    [siteText('常用命令', 'Commands'),'terminal',['git status','npm run dev','git diff']],
  ];
  const filters = $('filters');
  const input = $('quick-query');
  const list = $('hits');
  const output = $('tool-output');
  const note = $('search-note');
  let current = 1;
  let selected = 0;
  function select(index) {
    const buttons = [...list.querySelectorAll('button')];
    if (!buttons.length) return;
    selected = Math.max(0, Math.min(index,buttons.length-1));
    buttons.forEach((button,i) => button.classList.toggle('selected',i === selected));
    input.setAttribute('aria-activedescendant',buttons[selected].id);
  }

  function render() {
    selected = 0;
    input.removeAttribute('aria-activedescendant');
    const [,type,items = library.files.map(file => file.name)] = groups[current];
    const matches = items.filter(item => item.toLowerCase().includes(input.value.trim().toLowerCase())).slice(0,3);
    list.innerHTML = matches.map(item =>
      `<li><button>${keyIcons[type] || icon(type)}${item}${icon('arrow')}</button></li>`).join('') ||
      siteText('<li class="empty">没有匹配项，试试其他关键词</li>', '<li class="empty">No matches. Try another search.</li>');
    [...list.querySelectorAll('button')].forEach((button,index) => {
      const item = matches[index];
      button.id = 'search-hit-' + index;
      button.onclick = () => {
        if (current === 0) library.open(library.files.find(file => file.name === item));
        else if (current <= 2) workbench.open(item.split(' · ')[0],current === 1 ? 'idle' : 'failed');
        else note.textContent = siteText('模拟复制成功 · ', 'Copied (demo) · ') + item;
      };
    });
    note.textContent = current < 3 ? siteText('↑ ↓ 选择 · 回车打开 · Option / Alt + 1–5 切换范围', '↑ ↓ Select · Enter Open · Option / Alt + 1–5 Scope') : siteText('点选结果或按回车，模拟复制', 'Click or press Enter to copy');
  }

  function filter(index) {
    current = index;
    input.value = '';
    output.hidden = true;
    list.inert = false;
    filters.inert = false;
    input.disabled = false;
    [...filters.children].forEach((button,i) => button.setAttribute('aria-pressed',i === current));
    render();
  }

  function preview(content) {
    output.innerHTML = `<button aria-label="${siteText("返回搜索", "Back")}">${icon('close')}</button>${content}`;
    output.hidden = false;
    list.inert = true;
    filters.inert = true;
    input.disabled = true;
    output.querySelector('button').onclick = () => filter(current);
    note.textContent = siteText('按 Esc 返回搜索', 'Press Esc to return');
  }

  function show(type) {
    switch (type) {
      case 'work': return workbench.open();
      case 'folder': return library.open();
      case 'phone': return goTo('pairing');
      case 'terminal':
        return preview(`<strong>${icon('terminal')} ${siteText("内置终端", "Terminal")}</strong><pre>$ git status\nOn branch main\nworking tree clean</pre>`);
      case 'shot':
        return preview(`<img class="capture" src="./public/lake.svg" alt="${siteText("湖畔桌面截图", "Lake")}"><strong>${siteText("截图预览", "Screenshot")} · ${siteText("可标注并整理成问题报告", "Annotate and report a problem")}</strong>`);
      case 'pet':
        return preview(`<img width="84" src="./public/devlauncher-icon.png" alt="${siteText("桌宠", "Pet")}"><strong>Codex ${siteText("正在工作", "Working")}</strong>${siteText("在", "Open")}「${siteText("设置", "Settings")} → ${siteText("入口", "Shortcuts")}」${siteText("中开启桌宠", " to enable the pet")}`);
      case 'keyboard':
        return preview(`<strong>${siteText("虚拟键盘", "Keyboard")}</strong><span>${siteText("双击", "Double-tap")} Ctrl ${siteText("或按", "or press")} Option + J ${siteText("唤起", "to open")}（Mac）</span>
          <span>Ctrl + Alt + J ${siteText("唤起", "to open")}（Windows）</span><span>${siteText("按", "Press")} Tab ${siteText("切换键盘页面", "to switch pages")}</span>`);
      default:
        filter({search:1,clip:3,command:4}[type]);
    }
  }

  setupKeyboard(keys,type => {
    show(type);
    if (['work','folder','phone'].includes(type)) return;
    if (matchMedia('(max-width:820px)').matches) goTo('search');
    if (!input.disabled) input.focus({preventScroll:true});
  });

  groups.forEach(([name],i) => {
    const button = document.createElement('button');
    button.textContent = name;
    button.setAttribute('aria-keyshortcuts','Alt+' + (i+1));
    button.title = 'Option / Alt + ' + (i+1);
    button.onclick = () => {
      filter(i);
      input.focus({preventScroll:true});
    };
    filters.append(button);
  });
  document.addEventListener('library-change',() => {
    if (current === 0 && output.hidden) render();
  });
  input.setAttribute('aria-controls',list.id);
  input.oninput = render;
  $('keyboard').onkeydown = event => {
    if (event.isComposing || event.repeat && event.key === 'Enter') return;
    if (event.target === input && ['ArrowUp','ArrowDown'].includes(event.key)) {
      event.preventDefault();
      select(selected + (event.key === 'ArrowDown' ? 1 : -1));
      return;
    }
    if (event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && /^Digit[1-5]$/.test(event.code)) {
      event.preventDefault();
      filter(Number(event.code.at(-1))-1);
      input.focus();
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      filter(current);
      input.focus({preventScroll:true});
    }
    if (event.target === input && event.key === 'Enter') list.querySelectorAll('button')[selected]?.click();
  };
  show('search');
  const stopIntro = demoOnce($('keyboard'),document.querySelector('.launcher'),({after,finish})=>{
    let pressed;
    function press(type) {
      pressed?.classList.remove('demo-key');
      pressed = $('pad').querySelector('.'+type);
      pressed.classList.add('demo-key');
      show(type);
    }
    press('clip');
    after(1250,()=>press('search'));
    after(1900,()=>{
      input.value = siteText('商','Sh');
      render();
    });
    after(2140,()=>{
      input.value = siteText('商城','Shop');
      render();
    });
    after(3700,finish);
    return reason=>{
      pressed.classList.remove('demo-key');
      if (reason !== 'user') show('search');
    };
  });
  return {
    open(type) {
      stopIntro();
      show(type);
      goTo('search');
      input.focus({preventScroll:true});
    },
  };
})();
