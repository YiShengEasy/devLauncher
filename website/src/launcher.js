const workbench = (() => {
  const cases = {
    商城前后端: ['接口服务','8080','端口 8080 已被占用','8081','换用 8081 端口'],
    管理后台: ['接口服务','3000','缺少项目依赖','3000','安装缺失的依赖'],
    组件库: ['预览服务','6006','依赖版本不匹配','6006','切换到兼容的依赖版本'],
  };
  const labels = {idle:'待启动',starting:'启动中',ready:'运行中',failed:'启动失败',stopped:'已停止'};
  const projects = Object.entries(cases).map(([name,[service,port,error,alternate,fix]]) => ({
    name, service, port, error, alternate, fix, state:'idle', plan:'full', records:[], log:'等待准备环境',
  }));
  let current = projects[0];
  const live = p => p.state === 'ready' || p.state === 'starting';
  const planName = plan => plan === 'lite' ? '仅前端' : '完整环境';

  function output(history) {
    $('work-terminal').setAttribute('aria-pressed',!history);
    $('work-history').setAttribute('aria-pressed',history);
    $('log').hidden = history;
    $('work-records').hidden = !history;
    $('work-records').textContent = current.records.join('\n') || '暂无运行记录';
  }
  function services(p) {
    const plan = live(p) ? p.running : p.plan;
    const front = ['前端','5173','npm run dev'];
    return plan === 'lite' ? [front] : [
      ['数据库','5432','PostgreSQL · 外部服务'],front,
      [p.service,p.fixed ? p.alternate : p.port,p.port === '6006' ? 'npm run storybook' : 'npm run server'],
    ];
  }

  function view(key) {
    for (const button of document.querySelectorAll('.work-steps button')) {
      button.setAttribute('aria-pressed',button.dataset.viewKey === key);
    }
    const panel = $('project-view');
    panel.hidden = key === 'services';
    $('services').hidden = !panel.hidden;
    if (panel.hidden) return;
    const p = current;
    const port = p.fixed ? p.alternate : p.port;
    const rows = {
      steps:services(p).map(([name,number,command],index) =>
        [index+1 + ' · ' + name,number === '5432' ? '先检查端口，复用已有数据库' : command + ' → :' + number]),
      tasks:[
        ['检查代码','npm run lint'],['运行测试','npm test'],['构建' + p.name,'npm run build'],
      ],
      files:[
        ['.env.local', 'PORT=' + port],['package.json',p.service + ' · ' + (port === '6006' ? 'storybook' : 'server')],
        ['README.md',p.name + ' · 本地开发说明'],
      ],
    };
    panel.innerHTML = rows[key].map(([label,value]) =>
      '<div class="line"><strong>' + label + '</strong><code>' + value + '</code></div>').join('');
  }
  for (const button of document.querySelectorAll('.work-steps button')) {
    button.onclick = () => view(button.dataset.viewKey);
  }

  function render() {
    const p = current;
    const failed = p.state === 'failed';
    const busy = p.state === 'starting';
    const ready = p.state === 'ready';
    const changed = live(p) && p.plan !== p.running;
    const list = services(p);
    for (const button of $('cases').children) {
      const project = projects.find(item => item.name === button.dataset.case);
      button.setAttribute('aria-pressed',p === project);
      button.querySelector('small').textContent = labels[project.state];
    }
    $('project').textContent = p.name;
    $('work-state').textContent = '本地 · ' + labels[p.state];
    $('plan-label').textContent = live(p) ? '下次启动' : '启动方案';
    $('work-plan').value = p.plan;
    $('work-plan').disabled = busy;
    $('retry').disabled = $('work-fail').disabled = busy;
    $('retry').textContent = busy ? '处理中…' : ready ? '重启当前' : failed ? '修复后复验' : '准备环境';
    $('work-stop').hidden = !live(p);
    view(document.querySelector('.work-steps [aria-pressed=true]')?.dataset.viewKey || 'services');
    $('services').innerHTML = list.map(([name,port,command],index) => {
      const external = port === '5432';
      const error = failed && index === list.length-1;
      const done = ready || failed || (busy && index < p.index);
      const status = error ? '启动失败' : done ? (external ? '已复用' : '已启动') :
        busy && index === p.index ? (external ? '检查中' : '启动中') : external ? '已在运行' : p.state === 'stopped' ? '已停止' : '待启动';
      return '<div class="line"><strong>' + name + '</strong><code>:' + port + '</code><small>' + command +
        '</small><b data-state="' + (error ? 'failed' : done ? 'ready' : busy && index === p.index ? 'active' : 'waiting') + '">' + status + '</b></div>';
    }).join('');
    $('log').textContent = p.log;
    $('case-title').textContent = failed ? p.error : ready ? '服务已就绪' : '服务复用';
    $('case-detail').textContent = failed ? '点「修复后复验」模拟' + p.fix + '，再次检查失败步骤。' :
      changed ? '下次方案已保存。停止当前服务后再准备环境，即可切换。' :
      '已运行的数据库会直接复用。点「停止」只关闭本次启动的服务，外部数据库会继续运行。';
    output(!$('work-records').hidden);
    document.dispatchEvent(new CustomEvent('work-status',{detail:labels[p.state]}));
  }

  function record(p,message) {
    p.records.unshift(planName(p.running) + ' · ' + message);
    p.records.length = Math.min(12,p.records.length);
  }
  function fail(p) {
    clearTimeout(p.timer);
    p.plan = p.running = 'full';
    p.fixed = false;
    p.state = 'failed';
    p.log = p.service + ' · ' + p.error + '\n建议：' + p.fix + '，然后复验。';
    record(p,p.error);
    view('services');
    output(false);
    render();
  }
  function start(p,instant = false) {
    clearTimeout(p.timer);
    const retry = p.state === 'failed';
    if (!live(p)) p.running = p.plan;
    if (retry) p.fixed = true;
    p.state = 'starting';
    p.index = 0;
    const list = services(p);
    view('services');
    output(false);
    function advance() {
      const row = list[p.index];
      if (!row) {
        p.state = 'ready';
        p.log = (retry ? '复验通过' : '启动完成') + ' · ' + list.length + ' 个服务可用\n' +
          list.map(([name,port]) => name + ' :' + port).join('  ·  ');
        record(p,p.log.split('\n')[0]);
      } else {
        p.log = '步骤 ' + (p.index+1) + '/' + list.length + ' · ' + row[0] + '\n' +
          (row[1] === '5432' ? '检测到已有进程，复用端口 5432' : row[2] + '  →  localhost:' + row[1]);
        p.timer = setTimeout(() => { p.index++; advance(); },650);
      }
      render();
    }
    if (instant || reducedMotion.matches) p.index = list.length;
    advance();
  }
  function select(p) {
    current = p;
    view('services');
    output(false);
    render();
  }
  for (const button of $('cases').children) button.onclick = () => select(projects.find(p => p.name === button.dataset.case));
  $('work-history').onclick = () => output(true);
  $('work-terminal').onclick = () => output(false);
  $('work-fail').onclick = () => fail(current);
  $('retry').onclick = () => start(current);
  $('work-stop').onclick = () => {
    clearTimeout(current.timer);
    current.state = 'stopped';
    current.log = '已停止本次启动的服务' + (current.running === 'full' ? ' · 外部数据库继续运行' : '');
    record(current,current.log);
    select(current);
  };
  $('work-plan').onchange = event => {
    current.plan = event.target.value;
    if (!live(current)) {
      current.state = 'idle';
      current.log = '等待准备环境';
    }
    select(current);
  };
  render();
  return {
    resume() { goTo('operations'); },
    fromPhone() {
      current = projects[0];
      fail(current);
      start(current,true);
    },
    open(project = '商城前后端',step = 'idle') {
      select(projects.find(p => p.name === project));
      if (step === 'failed') fail(current);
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
