(() => {
  const desktop = $('desktop');
  const notch = $('notch');
  const panel = $('island-panel');
  const output = $('island-output');
  const play = $('play');
  const actions = [
    ['search','搜索'], ['clip','剪贴板'], ['shot','截图'], ['record','录屏'],
    ['token','令牌'], ['command','命令速查'], ['work','工作台'],
  ];
  const targets = [
    ['archive','archive','智能归档','复制分类'], ['favorite','star','常用文件','收藏原件'],
    ['project','folder','项目资料','选择项目'], ['temporary','inbox','暂存区','稍后拖出'],
  ];
  const instruction = '拖放示例文件，体验智能归档';
  let selectedSample = library.samples[0];
  const hint = message => $('instruction').textContent = message;
  let picked;
  let undo;
  let drag;
  let tour;
  let recordedAt;
  let clock;
  let activity = '执行 2/3';
  let collapseDelay;

  function expand(value) {
    clearTimeout(collapseDelay);
    notch.classList.toggle('small',!value);
    $('compact').setAttribute('aria-expanded',value);
    panel.inert = !value;
    $('compact').inert = value;
    desktop.classList.toggle('folded',!value);
    hint(value ? instruction : '悬停或点击黑色小岛展开');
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
      `<button data-action="record" aria-label="停止录屏并保存" class="timer">${icon('stop')}<span id="elapsed">${elapsed()}</span></button>` :
      `<button data-action="progress" aria-label="查看工作流运行记录">${icon('activity')}<span id="activity">${activity}</span></button>`;
    panel.innerHTML = `<div class="notch-top">
      ${status}
      <button class="island-keys" data-action="keyboard">${keyIcons.keyboard}虚拟键盘</button>
      <button data-action="hub">${keyIcons.folder}文件库</button>
      <button class="fold" data-action="fold" aria-label="收起灵动岛">${icon('collapse')}</button>
    </div>
    <div class="shortcuts">${actions.map(([action,label]) =>
      `<button data-action="${action}">${keyIcons[action]}${action === 'record' && recordedAt ? '停止' : label}</button>`).join('')}
    </div>`;
    if (recordedAt) hint('模拟录屏中，点击红色计时器保存');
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
    hint('选择一种收纳方式');
    panel.innerHTML = `<div class="notch-top">${file.name}<button data-action="home">取消</button></div>
      <div class="destinations">${targets.map(([key,type,label,detail]) =>
        `<button data-target="${key}"><span>${icon(type)}${label}</span><small>${detail}</small></button>`).join('')}
      </div>`;
  }

  function save(mode,project) {
    if (mode === 'project' && !project) {
      hint('选择要归入的项目');
      panel.innerHTML = `<div class="notch-top">选择项目<button data-action="home">取消</button></div>
        <div class="destinations"><button data-project="商城前后端">商城前后端</button><button data-project="设计系统">设计系统</button></div>`;
      return;
    }
    undo = library.add(picked,mode,project);
    const message = {archive:'已按类型归档副本',favorite:'已收藏原件',project:'已归入' + project,temporary:'已暂存原件'}[mode];
    panel.innerHTML = `<div class="success">${icon('check')}${picked.name} · ${message}</div>
      <div class="after-save">
        <button data-action="undo">撤销</button><button data-action="hub">查看文件库</button>
        <button data-action="mobile">手机预览 ${icon('arrow')}</button>
        <button data-action="home" aria-label="关闭提示">${icon('close')}</button>
      </div>`;
    hint('已收下 ' + picked.name + '，试试在手机上预览');
  }

  function showOutput(content) {
    output.innerHTML = `<button aria-label="关闭演示" data-action="home">${icon('close')}</button>${content}`;
    output.hidden = false;
  }

  function recording() {
    if (recordedAt) {
      const duration = elapsed();
      clearInterval(clock);
      recordedAt = null;
      home();
      showOutput(`${icon('check')} 模拟录屏已保存 · ${duration}`);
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
      hint('已撤销收录，原件仍在桌面');
    },
    record: recording,
    token: () => showOutput(`示例令牌　<strong>382 014</strong>`),
    shot: () => showOutput(`<img src="./public/lake.svg" alt="">已框选画面 · 截图预览`),
    search: () => launcher.open('search'),
    clip: () => launcher.open('clip'),
    command: () => launcher.open('command'),
    work: () => workbench.open(),
  };

  document.addEventListener('work-status',event => {
    activity = event.detail;
    if ($('activity')) $('activity').textContent = activity;
  });
  notch.onpointerenter = event => {
    clearTimeout(collapseDelay);
    if (event.pointerType === 'mouse' && notch.classList.contains('small')) expand(true);
  };
  notch.onpointerleave = event => {
    if (event.pointerType !== 'mouse' || picked || recordedAt || !output.hidden) return;
    collapseDelay = setTimeout(() => {
      if (!notch.querySelector(':focus-visible')) expand(false);
    },500);
  };
  desktop.ondragover = desktop.ondrop = event => {
    event.preventDefault();
    hint('请使用桌面上的三个示例文件');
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
    play.innerHTML = icon('play') + '再看一次';
  }

  play.onclick = () => {
    if (tour) {
      endTour();
      home();
      return;
    }
    if (drag) return;
    if (desktop.getBoundingClientRect().bottom > innerHeight) {
      desktop.scrollIntoView({block:'center'});
    }
    const index = library.samples.indexOf(selectedSample);
    const sourceButton = $('samples').children[index];
    lift(library.samples[index]);
    desktop.inert = true;
    play.innerHTML = icon('stop') + '停止演示';
    hint('把 ' + picked.name + ' 拖到「智能归档」');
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
      } else tour = requestAnimationFrame(frame);
    }
    tour = requestAnimationFrame(frame);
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
