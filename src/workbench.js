// Each choice previews one saved launch plan. No commands or network requests.
const workbench = (() => {
  const projects = [
    {name:siteText('商城前后端', 'Shop'), root:'shop', front:5173, api:8080, error:siteText('端口 8080 被其他项目占用', 'Port 8080 is in use'), fix:siteText('释放端口', 'Free port'), fixed:siteText('已释放端口 8080', 'Port 8080 freed')},
    {name:siteText('管理后台', 'Admin'), root:'admin', front:5174, api:3000, error:siteText('接口缺少项目依赖', 'Missing API dependency'), fix:siteText('安装依赖', 'Install'), fixed:siteText('已安装依赖', 'Dependency installed')},
    {name:siteText('组件库', 'UI Kit'), root:'ui', front:5175, api:6006, error:siteText('组件预览依赖版本不匹配', 'Version mismatch'), fix:siteText('切换版本', 'Switch version'), fixed:siteText('已切换版本', 'Version changed')},
  ];
  const plans = {
    local: {title:siteText('本地开发', 'Local'), file:'.env.local', effect:siteText('检查 1 项依赖，启动 2 个服务', '1 dependency, 2 services')},
    test: {title:siteText('测试联调', 'Staging'), file:'.env.test', effect:siteText('前端连接测试接口，无需本地后端', 'Connect to the staging API')},
    lite: {title:siteText('仅前端', 'Frontend only'), file:'.env.mock', effect:siteText('使用模拟数据预览前端', 'Preview with mock data')},
  };
  const labels = {idle:siteText('未启动', 'Idle'), starting:siteText('执行中', 'Starting'), ready:siteText('运行中', 'Running'), failed:siteText('需关注', 'Error'), fixed:siteText('待复验', 'To verify'), stopped:siteText('已停止', 'Stopped')};
  const config = $('work-config');
  const troubleshoot = $('work-fail');
  const stage = document.querySelector('.work-stage');
  const button = $('retry');
  let project = projects[0];
  let plan = 'local';
  let state = 'idle';
  let timer;
  let autoplay = false;
  let beforeFailure;
  const historyButton = $('run-history');
  const historyList = $('run-list');
  const records = [];

  function showRecords(open) {
    historyButton.setAttribute('aria-expanded',open);
    historyList.hidden = !open;
    if (open) {
      historyList.innerHTML = records.map(({name,env,message,detail,state})=>
        '<li data-state="'+state+'"><small>'+name+' · '+env+'</small><strong>'+message+'</strong><span>'+detail+'</span></li>'
      ).join('') || '<li>'+siteText('启动项目后，运行结果会显示在这里。','Start a project to see its results here.')+'</li>';
      historyList.scrollTop = 0;
    }
  }
  historyButton.onclick = () => showRecords(historyList.hidden);
  document.addEventListener('pointerdown',e=>{
    if (!historyList.hidden && !historyList.contains(e.target) && !historyButton.contains(e.target)) showRecords(false);
  });
  stage.addEventListener('keydown',e=>{
    if (!historyList.hidden && e.key==='Escape') {
      showRecords(false);
      historyButton.focus({preventScroll:true});
    }
  });
  stage.addEventListener('focusout',e=>{
    if (e.relatedTarget && !historyList.contains(e.relatedTarget) && e.relatedTarget!==historyButton) showRecords(false);
  });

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
      $('work-environment').textContent = plans[key].title;
      $('work-filename').textContent = plans[key].file;
      trigger.setAttribute('aria-label',siteText('启动环境，', 'Environment, ')+plans[key].title+', '+plans[key].file);
    };
  }
  const projectMenu = projects.map(item=>{
    const entry = document.createElement('button');
    entry.dataset.project = item.root;
    entry.innerHTML = artwork(item.root)+'<span>'+item.name+'</span>';
    entry.onclick = ()=>{
      if (project===item) return;
      project = item;
      preview(plan,project.name);
    };
    $('work-projects').append(entry);
    return entry;
  });
  const setConfig = picker(config,Object.entries(plans).map(([key,{title,file}])=>({
    key,title,detail:file,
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

  function render(next, {step = -1, recheck = false, selection, restore = false} = {}) {
    state = next;
    const busy = state === 'starting';
    const rows = services();
    const count = rows.filter(row=>!row.skip).length;
    const verifying = siteText('复验中', 'Verifying');
    if (busy && recheck) rows[step].busy = verifying;
    for (const item of projectMenu) item.setAttribute('aria-pressed',item.dataset.project===project.root);
    $('work-path').textContent = '~/Projects/'+project.root;
    setConfig(plan);
    $('project').textContent = project.name;
    $('services').innerHTML = rows.map((row,i)=>{
      let status = 'waiting', text = i===0?siteText('待检查', 'Pending'):siteText('待启动', 'Waiting');
      if (row.skip) {status='skip'; text=siteText('无需启动', 'Skipped');}
      else if (i===2 && state==='failed') {status='error'; text=project.root==='shop'?siteText('端口冲突', 'Port busy'):siteText('启动失败', 'Failed');}
      else if (i===2 && state==='fixed') text=siteText('待复验', 'To verify');
      else if (i===step) {status='busy'; text=row.busy;}
      else if (i<step || ['ready','failed','fixed'].includes(state)) {status='ok'; text=row.done;}
      else if (state==='stopped') text=i===0?siteText('保持运行', 'Running'):i===2 && plan==='test'?siteText('已断开', 'Offline'):siteText('已停止', 'Stopped');
      else if (i===2 && plan==='test') text=siteText('待连接', 'Waiting');
      return '<li data-state="'+status+'"><i>'+icon(row.icon)+'</i><strong>'+row.name+'</strong><code>'+row.address+
        '</code><small>'+(status==='ok'?icon('check'):status==='error'?icon('error'):'')+text+'</small></li>';
    }).join('');
    const checks = siteText(count+' 项检查通过', count+'/'+count+' checks passed');
    const running = siteText('前端仍在运行', 'Frontend still running');
    const progress = busy ? rows[step].name+' · '+rows[step].busy : '';
    const progressDetail = recheck ? running : plans[plan].file;
    const actions = {
      idle:['play',siteText('一键启动', 'Start'),
        selection ? siteText('已切换到', 'Selected: ')+selection : siteText('准备环境', 'Prepare environment'), plans[plan].effect],
      starting:autoplay
        ? ['stop',siteText('取消', 'Cancel'),progress,progressDetail]
        : ['activity',recheck ? verifying : siteText('启动中', 'Starting'),progress,progressDetail],
      ready:['stop',siteText('停止', 'Stop'),(recheck?siteText('复验通过', 'Verified'):siteText('启动完成', 'Started'))+' · '+checks,'localhost:'+project.front],
      stopped:['play',siteText('重新启动', 'Restart'),siteText('已停止', 'Stopped'),
        plan==='local'?siteText('保留外部数据库', 'Database still running'):siteText('本机前端已停止', 'Local frontend stopped')],
      failed:['reset',project.fix,project.error,running],
      fixed:['play',siteText('按原方案复验', 'Verify again'),project.fixed,running],
    };
    const [glyph,label,message,detail] = actions[state];
    if (!restore && ['ready','failed','fixed','stopped'].includes(state)) {
      records.unshift({name:project.name,env:plans[plan].title,message,detail,state});
      if (records.length > 12) records.pop();
      if (!historyList.hidden) showRecords(true);
    }
    $('log').firstElementChild.textContent = message;
    $('log').lastElementChild.textContent = detail;
    button.innerHTML = icon(glyph)+label;
    button.disabled = busy && !autoplay;
    button.parentElement.dataset.state = state;
    troubleshoot.innerHTML = beforeFailure ? icon('reset')+siteText('退出排障演示', 'Exit walkthrough')
      : icon('play')+(plan==='local'?siteText('体验启动排障', 'Try troubleshooting'):siteText('切到本地开发，体验排障', 'Switch to Local to troubleshoot'));
    document.dispatchEvent(new CustomEvent('work-status',{detail:busy && recheck ? verifying : labels[state]}));
  }

  function preview(selected, selection = plans[selected].title) {
    clearTimeout(timer);
    beforeFailure = undefined;
    plan = selected;
    render('idle',{selection});
  }
  function fail() {
    clearTimeout(timer);
    beforeFailure ??= {plan,state:state==='starting'?'idle':state};
    plan = 'local';
    render('failed');
  }
  function start(intro) {
    const recheck = state==='fixed';
    const steps = services().flatMap((row,i)=>row.skip || (recheck && i!==2) ? [] : [i]);
    function advance() {
      if (!steps.length || reducedMotion.matches) {
        autoplay = false;
        beforeFailure = undefined;
        render('ready',{recheck});
        intro?.finish();
        return;
      }
      render('starting',{step:steps.shift(),recheck});
      timer = setTimeout(advance,650);
    }
    advance();
  }

  troubleshoot.onclick = ()=>{
    takeControl();
    if (beforeFailure) {
      clearTimeout(timer);
      plan = beforeFailure.plan;
      const previous = beforeFailure.state;
      beforeFailure = undefined;
      render(previous,{restore:true});
    } else {
      fail();
    }
    button.focus({preventScroll:true});
    stage.scrollIntoView({block:'nearest'});
  };
  button.onclick = ()=>{
    if (autoplay) return takeControl();
    if (state==='ready') render('stopped');
    else if (state==='failed') render('fixed');
    else start();
  };
  render('idle');
  const takeControl = demoOnce($('operations'),stage,intro=>{
    autoplay = true;
    start(intro);
    return ()=>{
      if (!autoplay) return;
      clearTimeout(timer);
      autoplay = false;
      render('idle');
    };
  },{cancelButton:button});
  return {
    resume() { goTo('operations'); },
    fromPhone() {
      takeControl();
      clearTimeout(timer);
      beforeFailure = undefined;
      project = projects[0];
      plan = 'local';
      render('ready',{recheck:true});
    },
    open(name = projects[0].name,step = 'idle') {
      takeControl();
      const target = projects.find(p=>p.name===name);
      if (target && target!==project) {
        project = target;
        preview('local',project.name);
      }
      if (step==='failed') fail();
      goTo('operations');
    },
  };
})();
