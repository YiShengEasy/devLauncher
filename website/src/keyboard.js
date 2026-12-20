function setupKeyboard(keys, execute) {
  // Keep the same order and centering as KEY_ROWS and KeyboardPanel.
  const rows = ['1234567890','QWERTYUIOP','ASDFGHJKL','ZXCVBNM'];
  const pad = $('pad');
  const editor = $('binding');
  const actions = Object.fromEntries(keys.map(([,type,label]) => [type,label]));
  const shortLabels = {command:siteText('命令速查','Cmd'),clip:siteText('剪贴板','Clip'),shot:siteText('截图','Shot'),work:siteText('工作台', 'Work'),phone:siteText('手机配对', 'Pair')};
  const defaults = () => [
    {name:siteText('开发', 'Dev'), bindings:{Q:'terminal',W:'work',E:'folder',R:'phone',A:'command',S:'shot',V:'clip',K:'search'}},
    {name:siteText('常用', 'Tools'), bindings:{1:'shot',2:'clip',3:'command',F:'folder',P:'pet',J:'keyboard',K:'search'}},
  ];
  let pages = defaults();
  let index = 0;
  let dragged;
  let suppressClick = false;
  const hint = text => $('hint').textContent = text;
  const page = () => pages[index];
  const mac = () => $('platform').firstElementChild.getAttribute('aria-pressed') === 'true';
  const shortcuts = () => page().shortcuts ??= {};
  function chord(key) {
    if (!mac()) return 'Alt + ' + key;
    const {scope, modifier} = shortcuts()[key] || {};
    if (scope === 'keyboard') return key;
    return (scope === 'app' ? 'Codex · ' : '') + (modifier || 'Ctrl') + ' + ' + key;
  }
  const instructions = $('hint').nextElementSibling;
  instructions.textContent = siteText('空键绑定 · 右键编辑 · 拖动换位','Bind an empty key · Right-click to edit · Drag to swap');
  const readout = () => hint(`${siteText("已绑定", "bound")} ${Object.keys(page().bindings).length} / 36`);

  function showShortcuts() {
    const title = $('key-demo-title');
    const examples = [...new Set([pad.querySelector('.clip'),pad.querySelector('.search'),...pad.querySelectorAll('button:not(.blank)')].filter(Boolean))].slice(0,2);
    if (!examples.length) {
      title.textContent = siteText('给常用工具绑一个键', 'Bind a favorite tool');
      return;
    }
    const shortcut = key => {
      const button = document.createElement('button');
      const id = key.dataset.key;
      const combo = chord(id);
      button.setAttribute('aria-label', combo + ' · ' + actions[page().bindings[id]]);
      button.title = actions[page().bindings[id]];
      button.dataset.prefix = combo.slice(0,-1);
      button.textContent = id;
      button.onclick = () => {
        hint(combo + ' · ' + actions[page().bindings[id]]);
        key.click();
      };
      return button;
    };
    title.replaceChildren(siteText('点按体验', 'Try'),...examples.map(shortcut));
  }

  // Platform buttons are initialized in guide.js after the launcher.
  new MutationObserver(showShortcuts).observe($('platform').firstElementChild, {attributeFilter:['aria-pressed']});

  function render() {
    editor.hidden = true;
    $('pages').innerHTML = pages.map(({name},i) => `<button aria-pressed="${index === i}">${name}</button>`).join('') +
      siteText('<button aria-label="添加键盘页">＋</button>', '<button aria-label="Add page">＋</button>');
    [...$('pages').children].forEach((button,i) => {
      button.onclick = () => {
        if (i === pages.length) pages.push({name:siteText('页面 ', 'Page ') + (i+1),bindings:{}});
        index = i;
        render();
        $('pages').children[i].focus({preventScroll:true});
        $('pages').scrollLeft = $('pages').children[i].offsetLeft - 50;
      };
    });
    pad.innerHTML = rows.map(row => `<div class="key-row">${[...row].map(key => {
      const type = page().bindings[key];
      const label = actions[type] || siteText('绑定动作', 'Bind key');
      return `<button data-key="${key}" class="${type || 'blank'}" aria-label="${key} ${label}" title="${key} · ${label}">
        <span class="legend">${key}</span>${type ? `<i>${keyIcons[type]}</i><span class="key-name">${shortLabels[type] || label}</span>` : ''}</button>`;
    }).join('')}</div>`).join('');
    showShortcuts();
    readout();
  }

  function closeDialog() {
    editor.hidden = true;
    editor.returnTo?.focus({preventScroll:true});
  }

  function dialog(title,options,apply,returnTo = document.activeElement) {
    editor.returnTo = returnTo;
    editor.setAttribute('role','dialog');
    editor.setAttribute('aria-label',title);
    editor.hidden = false;
    editor.innerHTML = `<div><strong>${title}</strong>${options.map(label => `<button>${label}</button>`).join('')}<button>${siteText("取消", "Cancel")}</button></div>`;
    [...editor.querySelectorAll('button')].forEach((button,i) => {
      button.onclick = () => {
        closeDialog();
        if (i < options.length) apply(i);
      };
    });
    editor.querySelector('button').focus({preventScroll:true});
  }

  function edit(key) {
    const bindings = page().bindings;
    const button = pad.querySelector('[data-key="'+key+'"]');
    const options = Object.entries(actions).map(([type,label]) =>
      '<i>' + keyIcons[type] + '</i>' + label);
    const settings = {...(shortcuts()[key] || {scope:bindings[key] ? 'global' : 'keyboard'})};
    if (bindings[key]) options.push(siteText('解除绑定', 'Unbind'));
    dialog(key + siteText(' · 绑定动作', ' · Bind key'),options,i => {
      const type = Object.keys(actions)[i];
      if (type) {
        bindings[key] = type;
        if (mac()) shortcuts()[key] = settings;
      } else {
        delete bindings[key];
        delete shortcuts()[key];
      }
      render();
      pad.querySelector(`[data-key="${key}"]`).focus({preventScroll:true});
    },button);
    const active = Object.keys(actions).indexOf(bindings[key]);
    if (active >= 0) editor.querySelectorAll('button')[active].setAttribute('aria-pressed','true');
    if (!mac()) return;
    const controls = document.createElement('div');
    controls.className = 'key-scope';
    controls.innerHTML = `
      <select aria-label="${siteText('快捷键范围','Shortcut scope')}">
        <option value="keyboard">${siteText('键盘内','Keyboard only')}</option>
        <option value="global">${siteText('全局','Global')}</option>
        <option value="app">${siteText('仅 Codex','Codex only')}</option>
      </select>
      <select aria-label="${siteText('组合键','Modifier')}"><option>Ctrl</option><option>⌘ ⌥</option></select>`;
    const [scope,modifier] = controls.children;
    scope.value = settings.scope;
    modifier.value = settings.modifier || 'Ctrl';
    modifier.hidden = settings.scope === 'keyboard';
    scope.onchange = () => {
      settings.scope = scope.value;
      modifier.hidden = settings.scope === 'keyboard';
    };
    modifier.onchange = () => settings.modifier = modifier.value;
    editor.querySelector('strong').after(controls);
    scope.focus({preventScroll:true});
  }

  pad.onclick = event => {
    const key = event.target.closest('button')?.dataset.key;
    if (!key || (event.detail && suppressClick)) return;
    const type = page().bindings[key];
    if (type) execute(type);
    else edit(key);
  };
  pad.oncontextmenu = event => {
    const key = event.target.closest('button')?.dataset.key;
    if (key) {
      event.preventDefault();
      edit(key);
    }
  };
  pad.onpointerover = event => {
    const key = event.target.closest('button')?.dataset.key;
    if (key && !dragged) hint((page().bindings[key] ? chord(key) : key) + ' · ' + (actions[page().bindings[key]] || siteText('单击绑定动作', 'Click to bind')));
  };
  pad.onpointerleave = readout;
  pad.onpointerdown = event => {
    if (!event.isPrimary || event.button) return;
    suppressClick = false;
    const button = event.target.closest('button');
    if (!button) return;
    dragged = {button,id:event.pointerId,x:event.clientX,y:event.clientY};
    button.setPointerCapture(event.pointerId);
  };
  function target(event) {
    const button = document.elementFromPoint(event.clientX,event.clientY)?.closest('#pad button');
    return button && button !== dragged.button ? button.dataset.key : null;
  }
  pad.onpointermove = event => {
    if (event.pointerId !== dragged?.id) return;
    const dx = event.clientX - dragged.x;
    const dy = event.clientY - dragged.y;
    if (!suppressClick && Math.hypot(dx,dy) < 5) return;
    suppressClick = true;
    dragged.button.classList.add('moving');
    dragged.button.style.transform = `translate(${dx}px,${dy}px)`;
    const to = target(event);
    hint(to ? siteText('松开与 ', 'Release to swap with  ') + to + siteText(' 换位', '  ') : siteText('拖到目标键位', 'Drag to target key'));
  };
  pad.onpointerup = event => {
    if (event.pointerId !== dragged?.id) return;
    const from = dragged.button.dataset.key;
    const to = target(event);
    dragged = null;
    if (!suppressClick) return;
    if (to) {
      const prefs = shortcuts();
      [prefs[from],prefs[to]] = [prefs[to],prefs[from]];
      const bindings = page().bindings;
      [bindings[from],bindings[to]] = [bindings[to],bindings[from]];
      if (!bindings[from]) delete bindings[from];
      if (!bindings[to]) delete bindings[to];
    }
    render();
  };
  pad.onlostpointercapture = () => {
    if (dragged) {
      dragged = null;
      render();
    }
  };
  $('key-settings').onclick = () => {
    const hide = !pad.classList.contains('icons-only');
    dialog(siteText('显示设置', 'Display'),[hide ? siteText('隐藏键名', 'Hide labels') : siteText('显示键名', 'Show labels')],() => pad.classList.toggle('icons-only',hide));
  };
  $('key-work').onclick = () => execute('work');
  $('key-search').onclick = () => execute('search');
  $('key-reset').onclick = () => {
    pages = defaults();
    index = 0;
    pad.classList.remove('icons-only');
    render();
  };
  editor.onkeydown = event => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      closeDialog();
    }
  };
  render();
}
