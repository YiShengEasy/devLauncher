const phone = (() => {
  const screen = $('phone-body');
  const providers = {
    codex: {
      name:'Codex', title:'商城前后端',
      turns:[
        ['帮我看下，商城为什么没启动？','数据库和前端都正常。接口服务的 8080 端口被占用了，换个端口就能继续。'],
        ['改用 8081，再验证一次。','接口已在 8081 启动，前端代理也已更新。商品列表请求返回 200，三个服务都正常。'],
        ['列一下这次改动。','这次只改了本地环境的接口端口和前端代理地址。原来的失败日志还在工作台里。'],
      ],
      results:['npm run dev\nEADDRINUSE  :8080','GET /products HTTP/1.1\n200 OK  ·  localhost:8081'],
    },
    queued: {
      name:'Codex', title:'设计系统 · 组件检查',
      turns:[['检查按钮在小屏上的显示。','正在电脑上检查窄屏布局。原生 Codex 正占用此会话，新消息可排队发送。']],
    },
    guest: {
      name:'Codex', title:'游客对话',
      turns:[
        ['能帮我列一份演示提纲吗？','先说明产品能解决什么问题，再展示一条完整操作，最后留时间答疑。'],
        ['只有三分钟，怎么安排？','用半分钟介绍问题，两分钟演示，最后半分钟收集问题。'],
      ],
    },
    buddy: {
      name:'WorkBuddy', title:'发布文案 · 已有会话',
      turns:[
        ['帮我写一句介绍手机取文件的文案。','出门忘了传文件？用手机打开 Mac 文件库，找到刚才的资料，点开就能看。'],
        ['短一点，适合放在标题里。','电脑留在家，文件随身带。'],
        ['换成适合发给同事的一句话。','下次开会，手机上就能找到 Mac 里归档的资料，不用提前传来传去了。'],
      ],
    },
  };
  const progress = {codex:1,buddy:1,queued:1};
  let queued = false;
  const sections = [['all','最近'],['favorite','收藏'],['temporary','暂存'],['archived','归档']];
  let channel;
  let device;
  let pendingFile;
  const nav = $('phone-nav');
  let category = 'all';
  let selected;
  let search = '';
  let waiting;

  function completeTurn() {
    clearTimeout(waiting);
    waiting = undefined;
    if (channel === 'guest') device.turn++;
    else progress[channel]++;
    if (channel === 'codex' && progress.codex === 2) workbench.fromPhone();
  }

  function drawChat() {
    const {name,title,turns,results} = providers[channel];
    const count = channel === 'guest' ? device.turn : progress[channel];
    const next = turns[count];
    const sent = turns.slice(0,count);
    $('phone-hint').textContent = waiting ? '正在生成示例回复…' : next ? '点蓝色箭头发送示例消息' : '示例会话已结束';
    const queue = channel === 'queued';
    const history = channel === 'buddy' || channel === 'guest' ? '' : `<button id="history">${icon('clock')}原始会话</button>`;
    if (queue) $('phone-hint').textContent = '电脑独占时，手机仅可排队';
    if (device.readOnly) $('phone-hint').textContent = '只读设备仅可查看';
    const route = device.readOnly ? '只读 · 可查看历史消息和输出' : queue ? '仅排队 · 原生 Codex 占用' : '实时共享 · 手机与电脑可同时跟进';
    screen.innerHTML = `<div class="phone-title">${title}${history}</div>
      ${history ? `<div class="route">${route}</div>` : ''}
      <div class="thread" aria-live="polite">
        ${sent.map(([question,answer],i) => `<div class="mine">${question}</div>
          <div class="agent">${icon(channel === 'buddy' ? 'chat' : 'terminal')}${name}</div>
          ${results?.[i] ? `<details ${i === 0 && count === 1 ? 'open' : ''}><summary>命令输出</summary><pre>${results[i]}</pre></details>` : ''}
          <div class="reply">${answer}</div>`).join('')}
        ${waiting ? `<div class="mine">${next[0]}</div><div class="reply">正在回复…</div>` : ''}
      </div>
      ${device.readOnly ? '<div class="readonly">当前手机为只读，无法发送消息</div>' : queue ? `<button class="send" ${queued ? 'disabled' : ''}>${queued ? '已排队，等待电脑接手' : '再检查一下横屏。　排队发送'}</button>` : next ? `<button class="send" ${waiting ? 'disabled' : ''} aria-label="发送示例消息：${next[0]}">
        ${waiting ? '等待回复…' : next[0]}<i>${icon('up')}</i></button>` :
        `<button class="again">${icon('reset')}重新体验 ${name}</button>`}`;
    const thread = screen.querySelector('.thread');
    thread.scrollTop = thread.scrollHeight;
    for (const detail of thread.querySelectorAll('details')) {
      detail.ontoggle = () => {
        if (detail.open) thread.scrollTop += Math.max(0,detail.getBoundingClientRect().bottom - thread.getBoundingClientRect().bottom);
      };
    }
    if (history) $('history').onclick = () => {
      if (waiting) completeTurn();
      screen.innerHTML = `<div class="phone-title">Mac 上的原始会话<button id="back-chat">返回对话</button></div>
        <button class="thread-link" data-thread="codex">商城前后端 · 启动排障<small>${device.readOnly ? "只读" : "实时共享　·　可继续发送和审批"}</small></button>
        ${device.all ? `<button class="thread-link" data-thread="queued">设计系统 · 组件检查<small>${device.readOnly ? '只读' : '仅排队　·　原生 Codex 占用'}</small></button>` : ''}`;
      $('phone-hint').textContent = '选择历史任务，继续原对话';
      $('back-chat').onclick = () => {
        drawChat();
        $('history').focus({preventScroll:true});
      };
      $('back-chat').focus({preventScroll:true});
      for (const item of screen.querySelectorAll('[data-thread]')) item.onclick = () => show(item.dataset.thread);
    };
    if (device.readOnly) return;
    screen.querySelector('.send,.again').onclick = () => {
      if (queue) {
        queued = true;
        drawChat();
        return;
      }
      if (!next) return reset();
      waiting = setTimeout(() => {
        completeTurn();
        drawChat();
      },reducedMotion.matches ? 0 : 650);
      drawChat();
    };
  }

  function renderList() {
    const files = library.files.filter(file => (category === 'all' || file[category]) && library.matches(file,search));
    $('phone-list').innerHTML = files.map(file =>
      `<button class="file-link" data-file="${file.id}">${library.thumbnail(file)}
        <span>${file.name}<small>${file.project || (file.image ? '图片' : '文档')} · ${file.size}</small></span>${icon('arrow')}</button>`
    ).join('') || `<div class="empty">没有匹配的文件<button data-clear>查看最近文件</button></div>`;
    for (const button of screen.querySelectorAll('[data-view]')) {
      button.setAttribute('aria-pressed',button.dataset.view === category);
    }
  }

  function drawFiles() {
    if (selected) {
      screen.innerHTML = `<div class="preview-title">
        <button aria-label="返回手机文件列表" data-back>${icon('arrow')}</button><strong>${selected.name}</strong>
        </div><div class="mobile-preview">${library.content(selected)}
          <span class="metadata">${selected.size} · ${selected.project || (selected.archived ? '已归档' : '文件库')}</span></div>`;
    } else {
      screen.innerHTML = `<div class="phone-filters">${sections.map(([key,label]) => `<button data-view="${key}">${label}</button>`).join('')}</div>
        <label class="search-box">${icon('search')}<input type="search" aria-label="搜索手机文件" placeholder="名称、项目或类型"></label>
        <div id="phone-list" aria-live="polite"></div>`;
      const input = screen.querySelector('input');
      input.value = search;
      input.oninput = () => {
        search = input.value;
        renderList();
      };
      renderList();
    }
  }

  screen.addEventListener('click',event => {
    const button = event.target.closest('button');
    if (!button || channel !== 'files') return;
    const {view,file} = button.dataset;
    if (view || button.hasAttribute('data-clear')) {
      category = view || 'all';
      search = '';
    }
    selected = library.find(file);
    drawFiles();
  });

  function show(key) {
    if (!device) return;
    if (device.visitor) key = 'guest';
    else if (key === 'queued' && !device.all) key = 'codex';
    else if ((key === 'files' || key === 'buddy') && !device[key]) key = 'codex';
    if (waiting) completeTurn();
    channel = key;
    for (const button of document.querySelectorAll('[data-channel]')) {
      button.setAttribute('aria-pressed',button.dataset.channel === (key === 'queued' ? 'codex' : key));
    }
    $('phone-reset').innerHTML = icon('reset') + '重置';
    if (key === 'files') {
      $('phone-hint').textContent = '点选文件，查看预览';
      drawFiles();
    }
    else drawChat();
  }

  function reset() {
    selected = undefined;
    search = '';
    category = 'all';
    clearTimeout(waiting);
    waiting = undefined;
    if (channel === 'queued') queued = false;
    if (channel === 'guest') device.turn = 1;
    else if (channel !== 'files') progress[channel] = 1;
    show(channel);
  }

  function camera({code,visitor,revoked,scanning,label}) {
    clearTimeout(waiting);
    waiting = undefined;
    device = channel = undefined;
    $('file-permission').hidden = true;
    $('connection').hidden = nav.hidden = $('phone-reset').hidden = true;
    screen.closest('.phone-screen').classList.add('camera');
    $('phone-hint').textContent = scanning ? '正在识别演示码…' : code.enabled ? '模拟扫码 · 无需开启相机' : '请在 Mac 端重新生成配对码';
    if (!code.enabled) {
      screen.innerHTML = `<div class="camera-off">${icon('token')}<strong>${revoked ? '设备授权已撤销' : '配对码已停用'}</strong>
        <span>重新配对后才能继续访问。</span><a href="#pairing">返回配对设置 ↑</a></div>`;
      return;
    }
    screen.innerHTML = `<div class="scanner">
      <strong>${visitor ? '游客扫码' : '扫码连接 Mac'}</strong>
      <div class="viewfinder"><img src="${$('pair-code').getAttribute('src')}" alt=""><span class="scan-line"></span></div>
      <span>${label}</span>
      <button id="phone-scan" ${scanning ? 'disabled' : ''}>${icon('shot')}${scanning ? '正在配对…' : '模拟扫码'}</button>
    </div>`;
    $('phone-scan').onclick = () => $('scan').click();
    return screen.querySelector('.scan-line');
  }

  function connect(next,key) {
    if (device !== next) {
      clearTimeout(waiting);
      waiting = selected = undefined;
      search = '';
      category = 'all';
      channel = 'codex';
    }
    device = next;
    if (device.visitor) device.turn ??= 1;
    screen.closest('.phone-screen').classList.remove('camera');
    $('connection').hidden = $('phone-reset').hidden = false;
    $('connection').innerHTML = `<span>手机 ${device.id} · ${device.visitor ? '游客' : device.readOnly ? '只读' : '可操作'}</span><b>${icon('wifi')}局域网直连</b>`;
    nav.hidden = device.visitor;
    for (const button of nav.children) {
      const type = button.dataset.channel;
      button.hidden = type !== 'codex' && !device[type];
    }
    if (pendingFile && device.files) {
      selected = library.find(pendingFile.id);
      category = pendingFile.category;
      pendingFile = undefined;
      key = 'files';
    }
    show(key || channel);
    $('file-permission').hidden = !(pendingFile && device.all);
    if (pendingFile && device.all) $('pair-status').textContent = '请开启「文件访问」以继续预览文件。';
  }

  function openFiles(file,section = 'all') {
    const view = sections.some(([key]) => key === section) ? section : 'all';
    if (!device?.files) {
      pendingFile = {id:file?.id, category:view};
      $('file-permission').hidden = !device?.all;
      pairing.requestFiles();
      return;
    }
    category = view;
    selected = file;
    search = '';
    show('files');
    goTo('phone-stage');
  }

  for (const button of nav.children) button.onclick = () => show(button.dataset.channel);
  document.addEventListener('library-change',() => {
    selected = library.find(selected?.id);
    if (channel === 'files') drawFiles();
  });
  $('file-permission').onclick = () => {
    goTo('pairing');
    $('grant-files').focus({preventScroll:true});
  };
  $('phone-reset').onclick = reset;
  const pairing = setupPairing(connect,camera);
  return {openFiles};
})();
