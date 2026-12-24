const phone = (() => {
  const screen = $('phone-body');
  const providers = {
    codex: {
      name:'Codex', title:siteText('商城前后端', 'Shop'),
      turns:[
        [siteText('帮我看下，商城为什么没启动？', 'Why did the shop fail to start?'),siteText('数据库和前端都正常。另一个项目占用了接口的 8080 端口，请先核对进程归属。', 'Database and frontend look fine. Check which process owns port 8080 before proceeding.')],
        [siteText('我已释放 8080 端口，按原方案复验。', 'I freed port 8080. Retry the same plan.'),siteText('前端保持运行，接口已在 8080 启动。商品列表请求返回 200，三个服务都正常。', 'Frontend still running. API started on 8080. Products returned 200. All services are healthy.')],
        [siteText('列一下这次改动。', 'Summarize the changes.'),siteText('沿用了原来的端口和配置。原来的失败日志还在工作台里。', 'Kept the port and config. Error logs are in Workbench.')],
      ],
      results:['npm run dev\nEADDRINUSE  :8080','GET /products HTTP/1.1\n200 OK  ·  localhost:8080'],
    },
    queued: {
      name:'Codex', title:siteText('设计系统 · 组件检查', 'Design system · Buttons'),
      turns:[[siteText('检查按钮在小屏上的显示。', 'Check buttons on small screens.'),siteText('正在电脑上检查窄屏布局。原生 Codex 正占用此会话，新消息可排队发送。', 'Checking narrow layouts. Desktop Codex is busy. Messages will queue.')]],
    },
    guest: {
      name:'Codex', title:siteText('游客对话', 'Guest chat'),
      turns:[
        [siteText('能帮我列一份演示提纲吗？', 'Can you outline a demo?'),siteText('先说明产品能解决什么问题，再展示一条完整操作，最后留时间答疑。', 'Explain the problem, show a complete workflow and leave time for questions.')],
        [siteText('只有三分钟，怎么安排？', 'What if I have three minutes?'),siteText('用半分钟介绍问题，两分钟演示，最后半分钟收集问题。', '30 seconds for the problem, two minutes for the demo and 30 seconds for questions.')],
      ],
    },
  };
  const progress = {codex:1,queued:1};
  let queued = false;
  const sections = [['all',siteText('最近', 'Recent')],['favorite',siteText('收藏', 'Starred')],['temporary',siteText('暂存', 'Inbox')],['archived',siteText('归档', 'Archive')]];
  let channel;
  let device;
  let pendingFile;
  const nav = $('phone-nav');
  let category = 'all';
  let selected;
  let search = '';
  let waiting;

  // The desktop, text and pointer exist only in this offline preview.
  const desktopIcon = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4m-5 0h10"/></svg>';
  nav.querySelector('[data-channel=files]').insertAdjacentHTML('beforebegin',`<button data-channel="desktop">${desktopIcon}${siteText('桌面','Desktop')}</button>`);
  let authorized;
  let expiry;
  let desktopSession;
  let desktopTools;

  function playDesktop(after,finish) {
    if (channel !== 'codex' || !device?.all || device.readOnly) return finish();
    let motion;
    show('desktop');
    after(1500,()=>{
      authorizeDesktop();
      $('phone-hint').textContent = siteText('模拟授权 · 离线演示','Simulated approval · Offline');
    });
    after(2600,()=>desktopTools.library(true));
    after(4100,()=>desktopTools.terminal());
    after(5300,()=>{
      desktopTools.library(false);
      motion = desktopTools.movePointer();
      motion.onfinish = finish;
    });
    return () => motion?.cancel();
  }

  function drawSettings() {
    $('phone-hint').textContent = siteText('当前设备的连接信息','Current connection');
    const rows = [
      [siteText('电脑','Computer'),'Mac'],
      [siteText('连接方式','Network'),siteText('局域网直连','Local network')],
      [siteText('设备权限','Access'),device.label],
      [siteText('文件访问','File access'),device.files ? siteText('已开启','Enabled') : siteText('未开启','Off')],
      [siteText('远程桌面','Desktop'),authorized === device ? siteText('已授权','Allowed') : device.all && !device.readOnly ? siteText('待授权','Approval needed') : siteText('不可用','Unavailable')],
    ];
    screen.innerHTML = `<div class="phone-title">${siteText('我的设备','My devices')}</div>
      <div class="phone-settings"><strong>${icon('phone')}${siteText('手机 ','Phone ')}${device.id}</strong>
      <dl>${rows.map(([key,value])=>`<div><dt>${key}</dt><dd>${value}</dd></div>`).join('')}</dl>
      <a href="#pairing">${siteText('管理配对与权限 ↑','Manage pairing & permissions ↑')}</a></div>`;
  }

  function authorizeDesktop() {
    clearTimeout(expiry);
    desktopSession = desktopTools = undefined;
    authorized = device;
    expiry = setTimeout(() => {
      const connected = authorized === device;
      authorized = desktopSession = desktopTools = undefined;
      if (!connected) return;
      if (channel === 'settings') drawSettings();
      if (channel === 'desktop') {
        show('codex');
        $('phone-hint').textContent = siteText('远控授权已到期','Control expired');
      }
    },15 * 60 * 1000);
    drawDesktop();
  }

  function drawDesktop() {
    const hint = $('phone-hint');
    if (authorized !== device) {
      hint.textContent = siteText('离线演示 · 不连接设备','Offline demo only');
      screen.innerHTML = `<div class="desktop-auth">
        <div class="desktop-poster">${desktopIcon}</div>
        <small>${siteText('Mac 端授权预览','Mac permission preview')}</small>
        <strong>${siteText('允许手机 ','Allow Phone ')}${device.id}${siteText(' 控制 Mac？',' to control Mac?')}</strong>
        <span>${siteText('在 Mac 上确认后，这台手机可以查看屏幕、移动指针和输入文字。','After approval on Mac, this phone can see the screen, move the pointer and type.')}</span>
        <button id="allow-desktop">${siteText('允许 15 分钟','Allow for 15 minutes')}</button>
      </div>`;
      $('allow-desktop').onclick = () => {
        authorizeDesktop();
        $('desktop-pad').focus({preventScroll:true});
      };
      return;
    }
    hint.textContent = siteText('点「应用」搜索或收藏','Tap Apps to search or star');
    if (desktopSession) {
      screen.replaceChildren(desktopSession);
      return;
    }
    const trackpad = siteText('滑动移动指针 · 双指滚动','Slide to move · Two fingers to scroll');
    const lines = siteText(['发布清单','检查启动端口','确认中英文布局','核对下载链接','验证安装包','整理版本说明','更新官网演示','通知测试用户'],
      ['Release checklist','Check service ports','Verify both languages','Check download links','Verify installer','Write release notes','Update demos','Notify testers']);
    screen.innerHTML = `<div class="desktop-session">
      <div class="desktop-toolbar"><strong>Mac · ${siteText('远程桌面','Desktop')}</strong>
        <button id="desktop-disconnect">${siteText('断开','Disconnect')}</button></div>
      <div class="desktop-monitor">
        <div class="desktop-notes"></div>
        <span id="desktop-menu" hidden>${siteText('复制　粘贴','Copy　Paste')}</span>
        <span id="desktop-pointer">${icon('pointer')}</span>
      </div>
      <div class="desktop-tools">
        <button id="rd-apps" aria-expanded="false" aria-controls="rd-library">${icon('grid')}${siteText('应用','Apps')}</button>
        <button id="rd-switch" aria-label="${siteText('切换应用','Switch apps')}">⌘ Tab</button>
        <button id="rd-select" aria-label="${siteText('全选','Select all')}">⌘ A</button>
        <button id="rd-copy" aria-label="${siteText('复制','Copy')}">⌘ C</button>
      </div>
      <div id="rd-library" hidden>
        <label>${icon('search')}<input id="rd-search" type="search" autocomplete="off" placeholder="${siteText('搜索 Mac 应用','Search Mac apps')}" aria-label="${siteText('搜索 Mac 应用','Search Mac apps')}"></label>
        <div id="rd-grid"></div>
        <span id="rd-empty" hidden>${siteText('没有匹配的应用','No matching apps')}</span>
      </div>
      <button id="desktop-pad" aria-label="${siteText('触控板，方向键移动，回车单击','Trackpad. Arrows to move, Enter to click')}">
        ${icon('pointer')}<b>${siteText('触控板','Trackpad')}</b><span>${trackpad}</span>
      </button>
      <label>${icon('keyboard')}<input id="desktop-type" type="text" autocomplete="off" maxlength="60" placeholder="${siteText('试着输入文字','Type a sample note')}" aria-label="${siteText('演示键盘输入','Demo keyboard input')}"></label>
    </div>`;
    const pad = $('desktop-pad');
    const cursor = $('desktop-pointer');
    const notes = screen.querySelector('.desktop-notes');
    const menu = $('desktop-menu');
    desktopSession = screen.firstElementChild;
    desktopTools = setupDesktopTools(notes,lines,hint);
    const points = new Map();
    let x = 55, y = 42, moved = false, fingers = 0;
    function move(dx,dy) {
      menu.hidden = true;
      x = Math.min(94, Math.max(0, x + dx * 100 / cursor.parentElement.clientWidth));
      y = Math.min(86, Math.max(0, y + dy * 100 / cursor.parentElement.clientHeight));
      cursor.style.left = x + '%';
      cursor.style.top = y + '%';
    }
    function click(right) {
      menu.hidden = !right;
      menu.style.left = Math.min(x,48) + '%';
      menu.style.top = Math.min(y,70) + '%';
      hint.textContent = right ? siteText('右键菜单','Context menu') : siteText('已单击','Clicked');
      if (!right && !reducedMotion.matches) cursor.animate([{opacity:.25},{opacity:1}],180);
    }
    pad.onpointerdown = event => {
      if (event.button !== 0) return;
      pad.setPointerCapture(event.pointerId);
      if (!points.size) { moved = false; fingers = 0; }
      points.set(event.pointerId,event);
      fingers = Math.max(fingers, points.size);
    };
    pad.onpointermove = event => {
      const prior = points.get(event.pointerId);
      if (!prior) return;
      const dx = event.clientX - prior.clientX;
      const dy = event.clientY - prior.clientY;
      if (!moved && Math.hypot(dx,dy) < 4) return;
      moved = true;
      points.set(event.pointerId,event);
      if (fingers === 1) move(dx,dy);
      else if (points.size === 2) notes.scrollTop -= dy / 2;
    };
    pad.onpointerup = event => {
      if (points.delete(event.pointerId) && !points.size && !moved) click(fingers === 2);
    };
    pad.onlostpointercapture = event => { if (points.delete(event.pointerId)) moved = true; };
    pad.oncontextmenu = event => {
      event.preventDefault();
      click(true);
    };
    pad.onwheel = event => {
      const previous = notes.scrollTop;
      notes.scrollTop += event.deltaY;
      if (notes.scrollTop !== previous) event.preventDefault();
    };
    pad.onkeydown = event => {
      const delta = {ArrowLeft:[-10,0], ArrowRight:[10,0], ArrowUp:[0,-10], ArrowDown:[0,10]}[event.key];
      if (delta) { event.preventDefault(); move(...delta); }
    };
    pad.onclick = event => { if (!event.detail) click(false); };
    $('desktop-disconnect').onclick = () => {
      show('codex');
      hint.textContent = siteText('已断开 · 授权期内可重连','Disconnected · Can reconnect');
      nav.querySelector('[data-channel=codex]').focus({preventScroll:true});
    };
  }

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
    $('phone-hint').textContent = waiting ? siteText('正在生成示例回复…', 'Generating a sample reply…') : next ? siteText('点蓝色箭头发送示例消息', 'Tap the arrow to send') : siteText('示例会话已结束', 'Demo complete');
    const queue = channel === 'queued';
    const history = channel === 'guest' ? '' : `<button id="history">${icon('clock')}${siteText("原始会话", "Original chat")}</button>`;
    if (queue) $('phone-hint').textContent = siteText('电脑独占时，手机仅可排队', 'Desktop busy. Queue only.');
    if (device.readOnly) $('phone-hint').textContent = siteText('只读设备仅可查看', 'Read only');
    const route = device.readOnly ? siteText('只读 · 可查看历史消息和输出', 'Read only · View history and output') : queue ? siteText('仅排队 · 原生 Codex 占用', 'Queued · Desktop Codex busy') : siteText('实时共享 · 手机与电脑可同时跟进', 'Live · Shared with desktop');
    screen.innerHTML = `<div class="phone-title">${title}${history}</div>
      ${history ? `<div class="route">${route}</div>` : ''}
      <div class="thread" aria-live="polite">
        ${sent.map(([question,answer],i) => `<div class="mine">${question}</div>
          <div class="agent">${icon('terminal')}${name}</div>
          ${results?.[i] ? `<details ${i === 0 && count === 1 ? 'open' : ''}><summary>${siteText("命令输出", "Output")}</summary><pre>${results[i]}</pre></details>` : ''}
          <div class="reply">${answer}</div>`).join('')}
        ${waiting ? `<div class="mine">${next[0]}</div><div class="reply">${siteText("正在回复", "Replying")}…</div>` : ''}
      </div>
      ${device.readOnly ? siteText('<div class="readonly">当前手机为只读，无法发送消息</div>', '<div class="readonly">Read only. Sending disabled.</div>') : queue ? `<button class="send" ${queued ? 'disabled' : ''}>${queued ? siteText('已排队，等待电脑接手', 'Queued for desktop') : siteText('再检查一下横屏。　排队发送', 'Check landscape too.　Queue')}</button>` : next ? `<button class="send" ${waiting ? 'disabled' : ''} aria-label="${siteText("发送示例消息：", "Send sample: ")}${next[0]}">
        ${waiting ? siteText('等待回复…', 'Waiting…') : next[0]}<i>${icon('up')}</i></button>` :
        `<button class="again">${icon('reset')}${siteText("重新体验", "Replay")} ${name}</button>`}`;
    const thread = screen.querySelector('.thread');
    thread.scrollTop = thread.scrollHeight;
    for (const detail of thread.querySelectorAll('details')) {
      detail.ontoggle = () => {
        if (detail.open) thread.scrollTop += Math.max(0,detail.getBoundingClientRect().bottom - thread.getBoundingClientRect().bottom);
      };
    }
    if (history) $('history').onclick = () => {
      if (waiting) completeTurn();
      screen.innerHTML = `<div class="phone-title">Mac ${siteText("上的原始会话", "chats")}<button id="back-chat">${siteText("返回对话", "Back")}</button></div>
        <button class="thread-link" data-thread="codex">${siteText("商城前后端", "Shop")} · ${siteText("启动排障", "Startup")}<small>${device.readOnly ? siteText("只读", "Read only") : siteText("实时共享　·　可继续发送和审批", "Live　·　Send and approve")}</small></button>
        ${device.all ? `<button class="thread-link" data-thread="queued">${siteText("设计系统", "Design system")} · ${siteText("组件检查", "Buttons")}<small>${device.readOnly ? siteText('只读', 'Read only') : siteText('仅排队　·　原生 Codex 占用', 'Queued　·　Desktop Codex busy')}</small></button>` : ''}`;
      $('phone-hint').textContent = siteText('选择历史任务，继续原对话', 'Resume an existing chat');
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
        <span>${file.name}<small>${file.project || (file.image ? siteText('图片', 'Images') : siteText('文档', 'Docs'))} · ${file.size}</small></span>${icon('arrow')}</button>`
    ).join('') || `<div class="empty">${siteText("没有匹配的文件", "No matches")}<button data-clear>${siteText("查看最近文件", "Recent files")}</button></div>`;
    for (const button of screen.querySelectorAll('[data-view]')) {
      button.setAttribute('aria-pressed',button.dataset.view === category);
    }
  }

  function drawFiles() {
    if (selected) {
      screen.innerHTML = `<div class="preview-title">
        <button aria-label="${siteText("返回手机文件列表", "Back to files")}" data-back>${icon('arrow')}</button><strong>${selected.name}</strong>
        </div><div class="mobile-preview">${library.content(selected)}
          <span class="metadata">${selected.size} · ${selected.project || (selected.archived ? siteText('已归档', 'Archived') : siteText('文件库', 'Library'))}</span></div>`;
    } else {
      screen.innerHTML = `<div class="phone-filters">${sections.map(([key,label]) => `<button data-view="${key}">${label}</button>`).join('')}</div>
        <label class="search-box">${icon('search')}<input type="search" aria-label="${siteText("搜索手机文件", "Search files")}" placeholder="${siteText("名称、项目或类型", "Name, project or type")}"></label>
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
    else if (key === 'desktop' && (!device.all || device.readOnly)) key = 'codex';
    else if (key === 'queued' && !device.all) key = 'codex';
    else if (key === 'files' && !device[key]) key = 'codex';
    if (waiting) completeTurn();
    channel = key;
    for (const button of document.querySelectorAll('[data-channel]')) {
      button.setAttribute('aria-pressed',button.dataset.channel === (key === 'queued' ? 'codex' : key));
    }
    $('phone-reset').innerHTML = icon('reset') + siteText('重置', 'Reset');
    if (key === 'desktop') drawDesktop();
    else if (key === 'settings') drawSettings();
    else if (key === 'files') {
      $('phone-hint').textContent = siteText('点选文件，查看预览', 'Tap a file to preview');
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
    if (channel === 'desktop') desktopSession = undefined;
    if (channel === 'queued') queued = false;
    if (channel === 'guest') device.turn = 1;
    else if (channel in progress) progress[channel] = 1;
    show(channel);
  }

  function camera({code,visitor,revoked,scanning,label}) {
    clearTimeout(waiting);
    waiting = undefined;
    device = channel = undefined;
    $('file-permission').hidden = true;
    $('connection').hidden = nav.hidden = $('phone-reset').hidden = true;
    screen.closest('.phone-screen').classList.add('camera');
    $('phone-hint').textContent = scanning ? siteText('正在识别演示码…', 'Reading demo code…') : code.enabled ? siteText('模拟扫码 · 无需开启相机', 'Simulate scan · No camera needed') : siteText('请在 Mac 端重新生成配对码', 'Use your Mac to generate a new code');
    if (!code.enabled) {
      screen.innerHTML = `<div class="camera-off">${icon('token')}<strong>${revoked ? siteText('设备授权已撤销', 'Access revoked') : siteText('配对码已停用', 'Code disabled')}</strong>
        <span>${siteText("重新配对后才能继续访问。", "Pair again to continue.")}</span><a href="#pairing">${siteText("返回配对设置", "Pairing settings")} ↑</a></div>`;
      return;
    }
    screen.innerHTML = `<div class="scanner">
      <strong>${visitor ? siteText('游客扫码', 'Guest scan') : siteText('扫码连接 Mac', 'Scan to pair Mac')}</strong>
      <div class="viewfinder"><img src="${$('pair-code').getAttribute('src')}" alt=""><span class="scan-line"></span></div>
      <span>${label}</span>
      <button id="phone-scan" ${scanning ? 'disabled' : ''}>${icon('shot')}${scanning ? siteText('正在配对…', 'Pairing…') : siteText('模拟扫码', 'Simulate scan')}</button>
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
    $('connection').innerHTML = `<span>${siteText("手机", "Phone")} ${device.id} · ${device.visitor ? siteText('游客', 'Guest') : device.readOnly ? siteText('只读', 'Read only') : siteText('可操作', 'Control')}</span><b>${icon('wifi')}${siteText("局域网直连", "Local network")}</b>`;
    nav.hidden = device.visitor;
    for (const button of nav.children) {
      const type = button.dataset.channel;
      button.hidden = type === 'desktop' ? !device.all || device.readOnly : type === 'files' && !device.files;
    }
    if (pendingFile && device.files) {
      selected = library.find(pendingFile.id);
      category = pendingFile.category;
      pendingFile = undefined;
      key = 'files';
    }
    show(key || channel);
    $('file-permission').hidden = !(pendingFile && device.all);
    if (pendingFile && device.all) $('pair-status').textContent = siteText('请开启「文件访问」以继续预览文件。', 'Enable Files to preview.');
  }

  function openFiles(file,section = 'all') {
    pairing.stopIntro();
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
  const pairing = setupPairing(connect,camera,playDesktop);
  return {openFiles};
})();
