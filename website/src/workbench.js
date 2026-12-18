// Each choice previews one saved launch plan. No commands or network requests.
const workbench = (() => {
  const projects = [
    {name:siteText('商城前后端', 'Shop'), root:'shop', front:5173, api:8080, error:siteText('端口 8080 被其他项目占用', 'Port 8080 is in use'), fix:siteText('释放端口', 'Free port')},
    {name:siteText('管理后台', 'Admin'), root:'admin', front:5174, api:3000, error:siteText('接口缺少项目依赖', 'Missing API dependency'), fix:siteText('安装依赖', 'Install dependency')},
    {name:siteText('组件库', 'UI Kit'), root:'ui', front:5175, api:6006, error:siteText('组件预览依赖版本不匹配', 'Preview version mismatch'), fix:siteText('切换版本', 'Switch version')},
  ];
  const plans = {
    local: {file:'.env.local', effect:siteText('检查本机数据库，依次启动前端和接口服务。', 'Check the database, then start the frontend and API.')},
    test: {file:'.env.test', effect:siteText('前端连接测试接口，本机不用启动后端和数据库。', 'Use the staging API without a local backend or database.')},
    lite: {file:'.env.mock', effect:siteText('前端使用模拟数据，接口还没写好也能预览页面。', 'Preview the frontend with mock data before the API is ready.')},
  };
  const labels = {idle:siteText('未启动', 'Idle'), starting:siteText('执行中', 'Starting'), ready:siteText('运行中', 'Running'), failed:siteText('需关注', 'Error'), fixed:siteText('待复验', 'Retry'), stopped:siteText('已停止', 'Stopped')};
  const config = $('work-config');
  const choices = [...$('work-plans').children];
  const button = $('retry');
  let project = projects[0];
  let plan = 'local';
  let state = 'idle';
  let timer;

  // Artwork and labels are fixed demo assets, never local paths or input.
  const glyphs = {
    shop:'M5 10h14l-1 10H6z M9 11V8a3 3 0 0 1 6 0v3',
    admin:'M5 18V9m7 9V5m7 13v-6',
    ui:'M12 3l9 5-9 5-9-5z M3 12l9 5 9-5M3 16l9 5 9-5',
    local:'M4 7l6 5-6 5m9 0h7',
    test:'M9 4h6M10 4v6l-6 9h16l-6-9V4M8 14h8',
    lite:'M12 3l9 5v9l-9 5-9-5V8zM3 8l9 5 9-5m-9 5v9',
  };
  function artwork(key) {
    const file = key in plans;
    return `<svg class="work-art" data-art="${key}" viewBox="0 0 40 40" aria-hidden="true">
      ${file ? '<path fill="currentColor" d="M11 2h12l10 10v22q0 4-4 4H11q-4 0-4-4V6q0-4 4-4"/><path fill="#fff8" d="M23 2v7q0 3 3 3h7z"/>'
      : '<path fill="currentColor" d="M2 10q0-4 4-4h9l4 4h15q4 0 4 4v16q0 4-4 4H6q-4 0-4-4z"/><rect x="5" y="12" width="30" height="12" rx="2" fill="white"/><rect x="1" y="14" width="38" height="21" rx="4" fill="currentColor"/><rect x="1" y="14" width="38" height="21" rx="4" fill="#fff2"/>'}
      <path d="${glyphs[key]}" transform="translate(10 ${file?14:15}) scale(.83)" stroke="white" stroke-width="2.4"/>
    </svg>`;
  }

  function picker(trigger, items, select) {
    const menu = $(trigger.getAttribute('aria-controls'));
    const field = trigger.parentElement;
    menu.innerHTML = items.map(({key,title,detail})=>
      `<button type="button" role="option" tabindex="-1" data-choice="${key}">
        ${artwork(key)}<span><strong>${title}</strong><small>${detail}</small></span><i>${icon('check')}</i>
      </button>`).join('');
    const options = [...menu.children];
    let selected;
    function close(restore = false) {
      menu.hidden = true;
      trigger.setAttribute('aria-expanded','false');
      if (restore) trigger.focus({preventScroll:true});
    }
    function open() {
      menu.hidden = false;
      trigger.setAttribute('aria-expanded','true');
      selected.focus({preventScroll:true});
      if (menu.getBoundingClientRect().bottom > innerHeight) menu.scrollIntoView({block:'nearest'});
    }
    trigger.onclick = ()=>menu.hidden ? open() : close();
    trigger.onkeydown = e=>{
      if (['ArrowDown','ArrowUp'].includes(e.key)) { e.preventDefault(); open(); }
    };
    options.forEach(option=>option.onclick=()=>{
      close(true);
      if (option !== selected) select(option.dataset.choice);
    });
    menu.onkeydown = e=>{
      const i = options.indexOf(document.activeElement);
      const n = options.length;
      const next = {ArrowDown:(i+1)%n, ArrowUp:(i+n-1)%n, Home:0, End:n-1}[e.key];
      if (e.key==='Tab') close(true);
      else if (e.key==='Escape') { e.preventDefault(); close(true); }
      else if (next!==undefined) { e.preventDefault(); options[next].focus(); }
    };
    field.onfocusout = e=>{ if (e.relatedTarget && !field.contains(e.relatedTarget)) close(); };
    document.addEventListener('pointerdown',e=>{
      if (!menu.hidden && !field.contains(e.target)) close();
    });
    return key=>{
      if (selected?.dataset.choice===key) return;
      for (const option of options) {
        const matches = option.dataset.choice===key;
        option.setAttribute('aria-selected',matches);
        if (matches) selected = option;
      }
      trigger.firstElementChild.innerHTML = artwork(key);
      trigger.querySelector('b').textContent = selected.querySelector('small').textContent;
    };
  }
  const projectMenu = projects.map(item=>{
    const entry = document.createElement('button');
    entry.dataset.project = item.root;
    entry.innerHTML = artwork(item.root)+'<span>'+item.name+'</span>';
    entry.onclick = ()=>{
      if (project===item) return;
      project = item;
      preview(plan);
    };
    $('work-projects').append(entry);
    return entry;
  });
  const setConfig = picker(config,choices.map(choice=>({
    key:choice.dataset.plan,title:choice.textContent,detail:plans[choice.dataset.plan].file,
  })),preview);

  function services() {
    const local = plan === 'local';
    const test = plan === 'test';
    return [
      {icon:'archive', name:siteText('数据库', 'Database'), address:local ? ':5432' : '', skip:!local, busy:siteText('检查中', 'Checking'), done:siteText('连接正常', 'Connected')},
      {icon:'grid', name:siteText('前端', 'Frontend'), address:':'+project.front, busy:siteText('启动中', 'Starting'), done:plan==='lite'?siteText('模拟数据', 'Mock data'):siteText('运行中', 'Running')},
      {icon:'terminal', name:test?siteText('测试接口', 'Staging API'):project.root==='ui'?siteText('组件预览', 'Preview'):siteText('接口服务', 'API'),
        address:test?'HTTPS':local?':'+project.api:'', skip:plan==='lite', busy:test?siteText('连接中', 'Connecting'):siteText('启动中', 'Starting'), done:'HTTP 200'},
    ];
  }

  function render(next, step = -1, recheck = false) {
    state = next;
    const busy = state === 'starting';
    const rows = services();
    const count = rows.filter(row=>!row.skip).length;
    for (const item of projectMenu) item.setAttribute('aria-pressed',item.dataset.project===project.root);
    $('work-path').textContent = '~/Projects/'+project.root;
    setConfig(plan);
    for (const choice of choices) choice.setAttribute('aria-pressed',choice.dataset.plan===plan);
    $('work-effect').textContent = project.root==='ui' && plan==='local'
      ? siteText('检查本机数据库，依次启动前端和组件预览。', 'Check the database, then start the frontend and preview.') : plans[plan].effect;
    $('project').textContent = project.name;
    $('services').innerHTML = rows.map((row,i)=>{
      let status = 'waiting', text = row.name===siteText('数据库', 'Database')?siteText('待检查', 'Pending'):siteText('待启动', 'Waiting');
      if (row.skip) {status='skip'; text=siteText('无需启动', 'Skipped');}
      else if (i===2 && state==='failed') {status='error'; text=project.root==='shop'?siteText('端口冲突', 'Port busy'):siteText('启动失败', 'Failed');}
      else if (i===2 && state==='fixed') text=siteText('待复验', 'Retry');
      else if (i===step) {status='busy'; text=row.busy;}
      else if (i<step || ['ready','failed','fixed'].includes(state)) {status='ok'; text=row.done;}
      else if (state==='stopped') text=i===0?siteText('保持运行', 'Running'):i===2 && plan==='test'?siteText('已断开', 'Offline'):siteText('已停止', 'Stopped');
      else if (i===2 && plan==='test') text=siteText('待连接', 'Waiting');
      return '<li data-state="'+status+'"><i>'+icon(row.icon)+'</i><strong>'+row.name+'</strong><code>'+row.address+
        '</code><small>'+(status==='ok'?icon('check'):'')+text+'</small></li>';
    }).join('');
    const actions = {
      idle:['play',siteText('一键启动', 'Start'),plan==='local'?siteText('检查 1 项依赖，启动 2 个服务', 'Check 1 dependency, start 2 services'):plan==='test'?siteText('启动前端，连接测试接口', 'Start frontend with staging API'):siteText('只启动前端', 'Start frontend only')],
      starting:['activity',siteText('启动中', 'Starting'),busy ? rows[step].name+' · '+rows[step].busy : ''],
      ready:['stop',siteText('停止', 'Stop'),(recheck?siteText('复验通过', 'Verified'):siteText('启动完成', 'Started'))+' · localhost:'+project.front],
      stopped:['play',siteText('重新启动', 'Restart'),plan==='local'?siteText('已停止前端和本机服务，保留外部数据库', 'Services stopped. Database still running.'):siteText('本机前端已停止', 'Frontend stopped')],
      failed:['reset',siteText('模拟', 'Fix · ')+project.fix,project.error],
      fixed:['play',siteText('按原方案复验', 'Retry plan'),siteText('已', 'Done · ')+project.fix+siteText('，前端仍在运行', ' · Frontend running')],
    };
    const [glyph,label,message] = actions[state];
    $('log').textContent = message;
    button.innerHTML = icon(glyph)+label;
    button.disabled = busy;
    button.parentElement.dataset.state = state;
    $('work-note').textContent = state==='ready' ? count+siteText(' 项检查通过', ' checks passed') : siteText('切换方案，看看哪些服务需要启动', 'Switch plans to compare services');
    $('work-fail').hidden = state==='failed' || state==='fixed' || busy;
    $('work-fail').innerHTML = icon('activity')+(plan==='local'?siteText('模拟启动失败', 'Simulate failure'):siteText('体验本地排障', 'Try debugging'));
    document.dispatchEvent(new CustomEvent('work-status',{detail:labels[state]}));
  }

  function preview(selected) {
    clearTimeout(timer);
    plan = selected;
    render('idle');
  }
  function fail() {
    clearTimeout(timer);
    plan = 'local';
    render('failed');
  }
  function start() {
    const recheck = state==='fixed';
    const steps = services().flatMap((row,i)=>row.skip || (recheck && i!==2) ? [] : [i]);
    function advance() {
      if (!steps.length || reducedMotion.matches) return render('ready',-1,recheck);
      render('starting',steps.shift());
      timer = setTimeout(advance,650);
    }
    advance();
  }
  for (const choice of choices) choice.onclick = ()=>{
    if (choice.dataset.plan !== plan) preview(choice.dataset.plan);
  };
  $('work-fail').onclick = fail;
  button.onclick = ()=>{
    if (state==='ready') render('stopped');
    else if (state==='failed') render('fixed');
    else start();
  };
  render('idle');
  return {
    resume() { goTo('operations'); },
    fromPhone() {
      clearTimeout(timer);
      project = projects[0];
      plan = 'local';
      render('ready',-1,true);
    },
    open(name = projects[0].name,step = 'idle') {
      const target = projects.find(p=>p.name===name);
      if (target && target!==project) {
        project = target;
        preview('local');
      }
      if (step==='failed') fail();
      goTo('operations');
    },
  };
})();
