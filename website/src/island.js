(() => {
  const desktop = $('desktop');
  const notch = $('notch');
  const panel = $('island-panel');
  const output = $('island-output');
  const play = $('play');
  const actions = [
    ['search',siteText('搜索', 'Search')], ['clip',siteText('剪贴板', 'Clip')], ['shot',siteText('截图', 'Capture')], ['record',siteText('录屏', 'Record')],
    ['token',siteText('令牌', 'Tokens')], ['command',siteText('命令速查', 'Cmd')], ['work',siteText('工作台', 'Work')],
  ];
  const targets = [
    ['archive','archive',siteText('智能归档', 'Archive'),siteText('复制分类', 'Save copy')], ['favorite','star',siteText('常用文件', 'Favorites'),siteText('收藏原件', 'Star original')],
    ['project','folder',siteText('项目资料', 'Projects'),siteText('选择项目', 'Pick project')], ['temporary','inbox',siteText('暂存区', 'Inbox'),siteText('稍后拖出', 'Save for later')],
  ];
  const instruction = siteText('拖放示例文件，体验智能归档', 'Drop a sample to organize it');
  let selectedSample = library.samples[0];
  const hint = message => $('instruction').textContent = message;
  let picked;
  let undo;
  let drag;
  let tour;
  let recordedAt;
  let clock;
  let activity = siteText('工作台', 'Projects');
  let projectHint = activity;
  let collapseDelay;
  let checked = 1;
  let checking = false;
  const widths = [1440,768,390];
  const taskProject = siteText('设计系统', 'Design system');

  function taskStatus() {
    return checked === widths.length ? siteText('已完成','Done') :
      checking ? siteText('执行中','Running') : siteText('等待回复','Reply needed');
  }

  function updateTask() {
    const done = checked === widths.length;
    const status = taskStatus();
    const label = `Codex · ${taskProject} · ${checked}/${widths.length} · ${status}`;
    const glyph = icon(done ? 'check' : checking ? 'terminal' : 'chat');
    const task = panel.querySelector('[data-action="codex"]');
    if (task) {
      task.setAttribute('aria-label',siteText('打开会话','Open thread') + ' · ' + label);
      task.innerHTML = `${glyph} Codex <strong>${taskProject}</strong>
        <progress value="${checked}" max="${widths.length}"></progress>
        ${checked}/${widths.length} <span>${status}</span> ${icon('arrow')}`;
    }
    const compact = $('compact');
    compact.innerHTML = recordedAt ? icon('stop') : glyph + ' Codex';
    compact.setAttribute('aria-label',siteText('展开灵动岛','Expand Island') + ' · ' +
      (recordedAt ? siteText('录屏中','Recording') : label));
    const next = panel.querySelector('[data-action="checkLayout"]');
    if (!next) return;
    panel.querySelector('.task-chat strong').textContent = done ? siteText('按钮均完整显示','All buttons fit') :
      checking ? siteText('正在检查窄屏布局','Checking narrow layouts') :
      siteText('也要检查平板和手机上的按钮吗？','Check tablet and phone buttons too?');
    next.textContent = checking ? status : done ? siteText('重新检查','Run again') : siteText('继续检查','Continue');
    next.setAttribute('aria-disabled',checking);
    for (const [i,step] of panel.querySelectorAll('.layout-step').entries()) {
      const state = i < checked ? 'passed' : checking && i === checked ? 'busy' : 'pending';
      step.dataset.state = state;
      step.innerHTML = icon(state === 'passed' ? 'check' : 'clock') + widths[i] + ' px';
    }
    hint(done ? siteText('三个尺寸的按钮均完整显示','Buttons fit at all three widths') :
      checking ? siteText('正在检查','Checking') + ' · ' + widths[checked] + ' px' :
      siteText('Codex 等待你回复','Codex needs a reply'));
  }

  function openThread() {
    output.hidden = true;
    clearTimeout(collapseDelay);
    panel.innerHTML = `<div class="notch-top">${icon('terminal')} Codex · ${taskProject}
      <button data-action="home" aria-label="${siteText('返回','Back')}">${icon('close')}</button></div>
      <div class="task-chat">
        <strong></strong>
        <div>${widths.map(()=>'<span class="layout-step"></span>').join('')}</div>
        <button data-action="checkLayout"></button>
      </div>`;
    updateTask();
  }

  function checkLayout() {
    if (checking) return;
    if (checked === widths.length) checked = 0;
    checking = true;
    function advance() {
      if (reducedMotion.matches) checked = widths.length;
      checking = checked < widths.length;
      updateTask();
      if (checking) setTimeout(()=>{ checked++; advance(); },650);
    }
    advance();
  }

  function expand(value) {
    clearTimeout(collapseDelay);
    notch.classList.toggle('small',!value);
    $('compact').setAttribute('aria-expanded',value);
    panel.inert = !value;
    $('compact').inert = value;
    desktop.classList.toggle('folded',!value);
    hint(value ? instruction : siteText('移到桌面顶边或点击展开', 'Hover at the top or tap to expand'));
  }

  function elapsed() {
    const seconds = Math.floor((Date.now() - recordedAt)/1000);
    return [Math.floor(seconds/60),seconds%60].map(n => String(n).padStart(2,'0')).join(':');
  }

  function home() {
    picked = null;
    output.hidden = true;
    desktop.classList.remove('choosing');
    expand(true);
    const status = recordedAt ?
      `<button data-action="record" aria-label="${siteText("停止录屏并保存", "Stop and save")}" class="timer">${icon('stop')}<span id="elapsed">${elapsed()}</span></button>` :
      `<button data-action="progress">${icon('activity')}<span id="activity"></span></button>`;
    panel.innerHTML = `<div class="notch-top">
      ${status}
      <button class="island-keys" data-action="keyboard">${keyIcons.keyboard}${siteText("虚拟键盘", "Keyboard")}</button>
      <button data-action="hub">${keyIcons.folder}${siteText("文件库", "Library")}</button>
      <button class="fold" data-action="fold" aria-label="${siteText("收起灵动岛", "Collapse Island")}">${icon('collapse')}</button>
    </div>
    <div class="shortcuts">${actions.map(([action,label]) =>
      `<button data-action="${action}">${keyIcons[action]}${action === 'record' && recordedAt ? siteText('停止', 'Stop') : label}</button>`).join('')}
    </div>
    <button class="island-task" data-action="codex"></button>`;
    updateActivity();
    updateTask();
    if (recordedAt) hint(siteText('模拟录屏中，点击红色计时器保存', 'Recording demo. Click timer to save.'));
  }

  function selectSample(file) {
    selectedSample = file;
    [...$('samples').children].forEach((button,i) => {
      button.classList.toggle('current',library.samples[i] === file);
    });
  }

  function choose(file) {
    selectSample(file);
    picked = file;
    output.hidden = true;
    expand(true);
    desktop.classList.add('choosing');
    hint(siteText('选择一种收纳方式', 'Choose a destination'));
    panel.innerHTML = `<div class="notch-top">${file.name}<button data-action="home">${siteText("取消", "Cancel")}</button></div>
      <div class="destinations">${targets.map(([key,type,label,detail]) =>
        `<button data-target="${key}"><span>${icon(type)}${label}</span><small>${detail}</small></button>`).join('')}
      </div>`;
  }

  function save(mode,project) {
    if (mode === 'project' && !project) {
      hint(siteText('选择要归入的项目', 'Choose a project'));
      panel.innerHTML = `<div class="notch-top">${siteText("选择项目", "Pick project")}<button data-action="home">${siteText("取消", "Cancel")}</button></div>
        <div class="destinations"><button data-project="${siteText("商城前后端", "Shop")}">${siteText("商城前后端", "Shop")}</button><button data-project="${siteText("设计系统", "Design system")}">${siteText("设计系统", "Design system")}</button></div>`;
      return;
    }
    undo = library.add(picked,mode,project);
    const message = {archive:siteText('已按类型归档副本', 'Copy archived'),favorite:siteText('已收藏原件', 'Original starred'),project:siteText('已归入', 'Filed in ') + project,temporary:siteText('已暂存原件', 'Saved for later')}[mode];
    panel.innerHTML = `<div class="success">${icon('check')}${picked.name} · ${message}</div>
      <div class="after-save">
        <button data-action="undo">${siteText("撤销", "Undo")}</button><button data-action="hub">${siteText("查看文件库", "Library")}</button>
        <button data-action="mobile">${siteText("手机预览", "On phone")} ${icon('arrow')}</button>
        <button data-action="home" aria-label="${siteText("关闭提示", "Dismiss")}">${icon('close')}</button>
      </div>`;
    hint(siteText('已收下 ', 'Received ') + picked.name + siteText('，试试在手机上预览', ', Preview on phone'));
  }

  function showOutput(content) {
    output.innerHTML = `<button aria-label="${siteText("关闭演示", "Close demo")}" data-action="home">${icon('close')}</button>${content}`;
    output.hidden = false;
  }

  function recording() {
    if (recordedAt) {
      const duration = elapsed();
      clearInterval(clock);
      recordedAt = null;
      home();
      showOutput(`${icon('check')} ${siteText("模拟录屏已保存", "Recording saved")} · ${duration}`);
    } else {
      recordedAt = Date.now();
      home();
      clock = setInterval(() => {
        if ($('elapsed')) $('elapsed').textContent = elapsed();
      },1000);
    }
  }

  const operations = {
    home,
    codex:openThread,
    checkLayout,
    fold: () => {
      output.hidden = true;
      expand(false);
      $('compact').focus({preventScroll:true});
    },
    hub: () => library.open(),
    progress: () => workbench.resume(),
    keyboard: () => goTo('keyboard'),
    mobile: () => phone.openFiles(library.find(picked.id)),
    undo: () => {
      undo();
      home();
      hint(siteText('已撤销收录，原件仍在桌面', 'Undone. Original kept.'));
    },
    record: recording,
    token: () => showOutput(`${siteText("示例令牌", "Demo token")}　<strong>382 014</strong>`),
    shot: () => showOutput(`<img src="./public/lake.svg" alt="">${siteText("已框选画面", "Area selected")} · ${siteText("截图预览", "Screenshot")}`),
    search: () => launcher.open('search'),
    clip: () => launcher.open('clip'),
    command: () => launcher.open('command'),
    work: () => workbench.open(),
  };

  function updateActivity() {
    const badge = $('activity');
    if (!badge) return;
    badge.textContent = activity;
    badge.parentElement.title = projectHint;
    badge.parentElement.setAttribute('aria-label',siteText('打开工作台','Open Workbench') + ' · ' + projectHint);
  }
  document.addEventListener('work-status',event => {
    const rows = [...$('services').querySelectorAll('li:not([data-state=skip])')];
    const step = rows.findIndex(row=>row.dataset.state==='busy');
    activity = step < 0 ? event.detail : siteText('执行','Run') + ` ${step+1}/${rows.length}`;
    projectHint = $('project').textContent + ' · ' + event.detail;
    updateActivity();
  });
  desktop.querySelector('.menubar').onpointerenter = notch.onpointerenter = event => {
    clearTimeout(collapseDelay);
    if (event.pointerType === 'mouse' && notch.classList.contains('small')) expand(true);
  };
  notch.onpointerleave = event => {
    if (event.pointerType !== 'mouse' || picked || recordedAt || !output.hidden || panel.querySelector('.task-chat')) return;
    collapseDelay = setTimeout(() => {
      if (!notch.querySelector(':focus-visible')) expand(false);
    },500);
  };
  desktop.ondragover = desktop.ondrop = event => {
    event.preventDefault();
    hint(siteText('请使用桌面上的三个示例文件', 'Use one of the three samples'));
  };
  $('compact').onclick = () => expand(true);
  desktop.onclick = event => {
    const button = event.target.closest('button');
    if (!button || tour) return;
    const {action,target,project} = button.dataset;
    if (action) operations[action]();
    if (target) save(target);
    if (project) save('project',project);
    if (event.detail === 0 && !button.isConnected) panel.querySelector('button')?.focus({preventScroll:true});
  };

  // Use pointer capture so that mouse, pen and touch follow the same drop path.
  // We only move sample icons, never accept files from the host.
  const ghost = document.createElement('div');
  ghost.className = 'flying';
  ghost.hidden = true;
  desktop.append(ghost);
  function moveGhost(x,y) {
    const rect = desktop.getBoundingClientRect();
    ghost.style.left = x - rect.left + 'px';
    ghost.style.top = y - rect.top + 'px';
    const element = document.elementFromPoint(x,y);
    const hit = element?.closest('[data-target]') ||
      (element?.closest('#notch') && !element.closest('button') ? panel.querySelector('[data-target]') : null);
    for (const option of panel.querySelectorAll('[data-target]')) option.classList.toggle('over',option === hit);
    return hit?.dataset.target;
  }

  function lift(file) {
    choose(file);
    ghost.innerHTML = library.thumbnail(file) + icon('pointer');
    ghost.hidden = false;
  }

  function endDrag() {
    ghost.hidden = true;
    drag = null;
  }

  for (const file of library.samples) {
    const button = document.createElement('button');
    button.innerHTML = library.thumbnail(file) + `<span>${file.name}</span>`;
    button.onpointerdown = event => {
      if (!event.isPrimary || event.button !== 0 || tour) return;
      button.setPointerCapture(event.pointerId);
      drag = {id:event.pointerId,x:event.clientX,y:event.clientY,moving:false};
    };
    button.onpointermove = event => {
      if (event.pointerId !== drag?.id) return;
      if (!drag.moving) {
        if (Math.hypot(event.clientX - drag.x,event.clientY - drag.y) < 6) return;
        lift(file);
        drag.moving = true;
      }
      moveGhost(event.clientX,event.clientY);
    };
    button.onpointerup = event => {
      if (event.pointerId !== drag?.id) return;
      if (drag.moving) {
        const mode = moveGhost(event.clientX,event.clientY);
        if (mode) save(mode);
        else home();
      } else choose(file);
      endDrag();
    };
    button.onlostpointercapture = event => {
      if (event.pointerId !== drag?.id) return;
      endDrag();
      home();
    };
    button.onclick = event => {
      if (event.detail === 0 && !tour) {
        choose(file);
        panel.querySelector('[data-target]').focus({preventScroll:true});
      }
    };
    $('samples').append(button);
  }

  function endTour() {
    if (!tour) return;
    cancelAnimationFrame(tour);
    tour = null;
    endDrag();
    desktop.inert = false;
    play.innerHTML = icon('play') + siteText('再看一次', 'Replay');
  }

  function playTour(intro) {
    if (!intro && desktop.getBoundingClientRect().bottom > innerHeight) {
      desktop.scrollIntoView({block:'center'});
    }
    const index = library.samples.indexOf(selectedSample);
    const sourceButton = $('samples').children[index];
    lift(library.samples[index]);
    desktop.inert = !intro;
    play.innerHTML = icon('stop') + siteText('停止演示', 'Stop demo');
    hint(siteText('把 ', 'Drag ') + picked.name + siteText(' 拖到「智能归档」', ' to Archive'));
    const start = performance.now();
    const target = panel.querySelector('[data-target="archive"]');
    function frame(now) {
      const source = sourceButton.getBoundingClientRect();
      const dest = target.getBoundingClientRect();
      const p = reducedMotion.matches ? 1 : Math.min(1,(now-start)/1250);
      const t = p*p*(3-2*p);
      const x = source.left + source.width/2;
      const y = source.top + source.height/3;
      moveGhost(x + (dest.left+dest.width/2-x)*t + Math.sin(p*Math.PI)*44, y + (dest.top+dest.height/2-y)*t);
      target.classList.toggle('over',p > .8);
      if (reducedMotion.matches || now - start > 1740) {
        endTour();
        save('archive');
        intro?.after(2300,intro.finish);
      } else tour = requestAnimationFrame(frame);
    }
    tour = requestAnimationFrame(frame);
  }
  const stopIntro = demoOnce($('island'),desktop,intro=>{
    playTour(intro);
    return reason=>{
      endTour();
      // A tap on an active drop target or the undo button must still reach it.
      if (reason !== 'user') home();
    };
  },{delay:950});
  play.onclick = () => {
    const stopping = !!tour;
    stopIntro();
    if (stopping) {
      endTour();
      home();
    } else if (!drag) playTour();
  };
  desktop.onkeydown = event => {
    if (event.key === 'Escape') {
      endDrag();
      home();
      $('samples').firstElementChild.focus({preventScroll:true});
    }
  };
  selectSample(library.samples[0]);
  home();
})();
