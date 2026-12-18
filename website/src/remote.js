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
    buddy: {
      name:'WorkBuddy', title:siteText('发布文案 · 已有会话', 'Launch copy · Existing chat'),
      turns:[
        [siteText('帮我写一句介绍手机取文件的文案。', 'Write a line about mobile file access.'),siteText('出门忘了传文件？用手机打开 Mac 文件库，找到刚才的资料，点开就能看。', 'Forgot a file? Open the Mac library on your phone to find it.')],
        [siteText('短一点，适合放在标题里。', 'Shorter, like a headline.'),siteText('电脑留在家，文件随身带。', 'Leave your computer. Take your files.')],
        [siteText('换成适合发给同事的一句话。', 'How about a message for teammates?'),siteText('下次开会，手机上就能找到 Mac 里归档的资料，不用提前传来传去了。', 'At your next meeting, open the Mac archive from your phone. No transfers needed.')],
      ],
    },
  };
  const progress = {codex:1,buddy:1,queued:1};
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
    const history = channel === 'buddy' || channel === 'guest' ? '' : `<button id="history">${icon('clock')}${siteText("原始会话", "Original chat")}</button>`;
    if (queue) $('phone-hint').textContent = siteText('电脑独占时，手机仅可排队', 'Desktop busy. Queue only.');
    if (device.readOnly) $('phone-hint').textContent = siteText('只读设备仅可查看', 'Read only');
    const route = device.readOnly ? siteText('只读 · 可查看历史消息和输出', 'Read only · View history and output') : queue ? siteText('仅排队 · 原生 Codex 占用', 'Queued · Desktop Codex busy') : siteText('实时共享 · 手机与电脑可同时跟进', 'Live · Shared with desktop');
    screen.innerHTML = `<div class="phone-title">${title}${history}</div>
      ${history ? `<div class="route">${route}</div>` : ''}
      <div class="thread" aria-live="polite">
        ${sent.map(([question,answer],i) => `<div class="mine">${question}</div>
          <div class="agent">${icon(channel === 'buddy' ? 'chat' : 'terminal')}${name}</div>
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
    else if (key === 'queued' && !device.all) key = 'codex';
    else if ((key === 'files' || key === 'buddy') && !device[key]) key = 'codex';
    if (waiting) completeTurn();
    channel = key;
    for (const button of document.querySelectorAll('[data-channel]')) {
      button.setAttribute('aria-pressed',button.dataset.channel === (key === 'queued' ? 'codex' : key));
    }
    $('phone-reset').innerHTML = icon('reset') + siteText('重置', 'Reset');
    if (key === 'files') {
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
  const pairing = setupPairing(connect,camera);
  return {openFiles};
})();
