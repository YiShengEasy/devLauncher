const workbench = (() => {
  const scenarios = {
    商城前后端: ['接口服务','8080','端口 8080 已被占用','8081'],
    管理后台: ['接口服务','3000','缺少项目依赖','3000'],
    组件库: ['预览服务','6006','依赖版本不匹配','6006'],
  };
  const fixes = {
    商城前后端:'数据库和前端都在运行。把接口服务换到 8081 端口，再检查一次。',
    管理后台:'数据库已复用，前端也启动了。补齐接口服务缺少的依赖，再试一次。',
    组件库:'预览服务需要另一版依赖。切到兼容版本，再检查预览服务。'
  };
  const steps = {
    idle:['等待准备环境','准备环境','failed'],
    failed:['','模拟修复后复验','ready'],
    ready:['复验通过 · 3 个服务可用','查看原失败','failed'],
  };
  let timer;
  let active = false;
  function report(text) {
    active = true;
    document.dispatchEvent(new CustomEvent('work-status',{detail:text}));
  }
  function run(project,next,step = 1) {
    clearTimeout(timer);
    if (reducedMotion.matches || step > 3) return render(project,next);
    report('执行 ' + step + '/3');
    $('retry').disabled = true;
    $('retry').textContent = '检查中 ' + step + '/3';
    $('log').textContent = '正在核对服务状态…';
    [...$('services').querySelectorAll('b')].forEach((badge,i) => {
      badge.dataset.state = i+1 < step ? 'ready' : 'waiting';
      badge.textContent = i+1 < step ? '已就绪' : i+1 === step ? '检查中' : '待检查';
    });
    timer = setTimeout(() => run(project,next,step+1),350);
  }
  function render(project,step) {
    clearTimeout(timer);
    $('retry').disabled = false;
    const [service,port,failure,newPort] = scenarios[project];
    const [message,label,next] = steps[step];
    const ready = step === 'ready';
    $('project').textContent = project;
    $('case-title').textContent = {
      idle:'启动' + project, failed:failure, ready:project + '的三个服务都已就绪'
    }[step];
    $('case-detail').textContent = {
      idle:'点「准备环境」，工作台会逐项检查服务，并复用已经运行的实例。',
      failed:fixes[project], ready:'可以回看修复前的记录，也可以切换项目，看看其他启动问题。'
    }[step];
    for (const button of $('cases').children) {
      button.setAttribute('aria-pressed',button.dataset.case === project);
    }
    $('services').innerHTML = [
      ['数据库','5432','已复用'],['前端','5173',ready ? '已复用' : '已启动'],
      [service,ready ? newPort : port,ready ? '已启动' : '启动失败'],
    ].map(([name,number,status],i) => `<div class="line">${name} <code>${number}</code>
      <b data-state="${step === 'idle' ? 'waiting' : i === 2 ? step : 'ready'}">
        ${step === 'idle' ? '待检查' : status}</b></div>`).join('');
    $('log').textContent = message || failure;
    $('retry').textContent = label;
    $('retry').onclick = () => next === 'failed' && ready ? render(project,next) : run(project,next);
    if (active) report({failed:'失败 1',ready:'运行中',idle:'待启动'}[step]);
  }

  for (const button of $('cases').children) {
    button.onclick = () => {
      active = true;
      render(button.dataset.case,'failed');
    };
  }
  render('商城前后端','failed');
  return {
    resume() {
      if (!active) run('商城前后端','failed',2);
      goTo('operations');
    },
    fromPhone() {
      active = true;
      render('商城前后端','ready');
    },
    open(project = '商城前后端',step = 'idle') {
      active = true;
      render(project,step);
      goTo('operations');
    },
  };
})();

const launcher = (() => {
  const keys = [
    ['Q','terminal','终端'], ['W','work','项目工作台'], ['E','folder','文件库'], ['R','phone','Codex 远程访问'],
    ['A','command','命令速查'], ['S','shot','截图'], ['J','keyboard','虚拟键盘'], ['P','pet','桌宠'],
    ['V','clip','剪贴板'], ['K','search','全局搜索'],
  ];
  const groups = [
    ['最近文件','file',['湖畔日出.png','迭代报告.pdf','发布清单.md']],
    ['最近项目','work',['商城前后端','管理后台','组件库']],
    ['最近失败','error',['商城前后端 · 端口占用','管理后台 · 依赖缺失']],
    ['剪贴记录','clip',['http://localhost:5173','接口文档.md','首页设计.png']],
    ['常用命令','terminal',['git status','npm run dev','git diff']],
  ];
  const filters = $('filters');
  const input = $('quick-query');
  const list = $('hits');
  const output = $('tool-output');
  const note = $('search-note');
  let current = 1;

  function render() {
    const [,type,items] = groups[current];
    const matches = items.filter(item => item.toLowerCase().includes(input.value.trim().toLowerCase()));
    list.innerHTML = matches.map(item =>
      `<li><button>${keyIcons[type] || icon(type)}${item}${icon('arrow')}</button></li>`).join('') ||
      '<li class="empty">没有匹配项，试试其他关键词</li>';
    [...list.querySelectorAll('button')].forEach((button,index) => {
      const item = matches[index];
      button.onclick = () => {
        if (current === 0) library.open(library.files.find(file => file.name === item));
        else if (current <= 2) workbench.open(item.split(' · ')[0],current === 1 ? 'idle' : 'failed');
        else note.textContent = '模拟复制成功 · ' + item;
      };
    });
    note.textContent = current < 3 ? '点选结果打开 · Option 或 Alt + 1–5 切换范围' : '点选结果或按回车，模拟复制';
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
    output.innerHTML = `<button aria-label="返回搜索">${icon('close')}</button>${content}`;
    output.hidden = false;
    list.inert = true;
    filters.inert = true;
    input.disabled = true;
    output.querySelector('button').onclick = () => filter(current);
    note.textContent = '按 Esc 返回搜索';
  }

  function show(type) {
    switch (type) {
      case 'work': return workbench.open();
      case 'folder': return library.open();
      case 'phone': return goTo('pairing');
      case 'terminal':
        return preview(`<strong>${icon('terminal')} 内置终端</strong><pre>$ git status\nOn branch main\nworking tree clean</pre>`);
      case 'shot':
        return preview(`<img class="capture" src="./public/lake.svg" alt="湖畔桌面截图"><strong>截图预览 · 可标注并整理成问题报告</strong>`);
      case 'pet':
        return preview(`<img width="84" src="./public/devlauncher-icon.png" alt="桌宠"><strong>Codex 正在工作</strong>在「设置 → 入口」中开启桌宠`);
      case 'keyboard':
        return preview(`<strong>虚拟键盘</strong><span>双击 Ctrl 或按 Option + J 唤起（Mac）</span>
          <span>Ctrl + Alt + J 唤起（Windows）</span><span>按 Tab 切换键盘页面</span>`);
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
    button.onclick = () => filter(i);
    filters.append(button);
  });
  input.oninput = render;
  $('keyboard').onkeydown = event => {
    if (event.altKey && /^Digit[1-5]$/.test(event.code)) {
      event.preventDefault();
      filter(Number(event.code.at(-1))-1);
      input.focus();
    }
    if (event.key === 'Escape') filter(current);
    if (event.target === input && event.key === 'Enter' && !event.isComposing) list.querySelector('button')?.click();
  };
  show('search');
  return {
    open(type) {
      show(type);
      goTo('search');
      input.focus({preventScroll:true});
    },
  };
})();
