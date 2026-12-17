function setupKeyboard(keys, execute) {
  // Keep the same order and centering as KEY_ROWS and KeyboardPanel.
  const rows = ['1234567890','QWERTYUIOP','ASDFGHJKL','ZXCVBNM'];
  const pad = $('pad');
  const editor = $('binding');
  const actions = Object.fromEntries(keys.map(([,type,label]) => [type,label]));
  const shortLabels = {work:'工作台',phone:'手机配对'};
  const defaults = () => [
    {name:'开发', bindings:{Q:'terminal',W:'work',E:'folder',R:'phone',A:'command',S:'shot',V:'clip',K:'search'}},
    {name:'常用', bindings:{1:'shot',2:'clip',3:'command',F:'folder',P:'pet',J:'keyboard',K:'search'}},
  ];
  let pages = defaults();
  let index = 0;
  let dragged;
  let suppressClick = false;
  const hint = text => $('hint').textContent = text;
  const page = () => pages[index];
  const readout = () => hint(`已绑定 ${Object.keys(page().bindings).length} / 36`);

  function showShortcuts() {
    const title = $('key-demo-title');
    const clip = pad.querySelector('.clip');
    const search = pad.querySelector('.search');
    if (!clip || !search) {
      title.textContent = '给常用工具绑一个键';
      return;
    }
    const shortcut = key => {
      const button = document.createElement('button');
      button.setAttribute('aria-label',key.getAttribute('aria-label'));
      button.textContent = key.dataset.key;
      button.onclick = () => key.click();
      return button;
    };
    title.replaceChildren('点',shortcut(clip),'翻剪贴板，点',shortcut(search),'搜项目');
  }

  function render() {
    editor.hidden = true;
    $('pages').innerHTML = pages.map(({name},i) => `<button aria-pressed="${index === i}">${name}</button>`).join('') +
      '<button aria-label="添加键盘页">＋</button>';
    [...$('pages').children].forEach((button,i) => {
      button.onclick = () => {
        if (i === pages.length) pages.push({name:'页面 ' + (i+1),bindings:{}});
        index = i;
        render();
        $('pages').children[i].focus({preventScroll:true});
        $('pages').scrollLeft = $('pages').children[i].offsetLeft - 50;
      };
    });
    pad.innerHTML = rows.map(row => `<div class="key-row">${[...row].map(key => {
      const type = page().bindings[key];
      const label = actions[type] || '绑定动作';
      return `<button data-key="${key}" class="${type || 'blank'}" aria-label="${key} ${label}" title="${key} · ${label}">
        <span class="legend">${key}</span>${type ? `<i>${keyIcons[type]}</i><span class="key-name">${shortLabels[type] || label}</span>` : ''}</button>`;
    }).join('')}</div>`).join('');
    showShortcuts();
    readout();
  }

  function dialog(title,options,apply) {
    editor.hidden = false;
    editor.innerHTML = `<div><strong>${title}</strong>${options.map(label => `<button>${label}</button>`).join('')}<button>取消</button></div>`;
    [...editor.querySelectorAll('button')].forEach((button,i) => {
      button.onclick = () => {
        editor.hidden = true;
        if (i < options.length) apply(i);
      };
    });
    editor.querySelector('button').focus({preventScroll:true});
  }

  function edit(key) {
    const bindings = page().bindings;
    const options = Object.values(actions);
    if (bindings[key]) options.push('解除绑定');
    dialog(key + ' · 绑定动作',options,i => {
      const type = Object.keys(actions)[i];
      if (type) bindings[key] = type;
      else delete bindings[key];
      render();
      pad.querySelector(`[data-key="${key}"]`).focus({preventScroll:true});
    });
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
    if (key && !dragged) hint(key + ' · ' + (actions[page().bindings[key]] || '单击绑定动作'));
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
    hint(to ? '松开与 ' + to + ' 换位' : '拖到目标键位');
  };
  pad.onpointerup = event => {
    if (event.pointerId !== dragged?.id) return;
    const from = dragged.button.dataset.key;
    const to = target(event);
    dragged = null;
    if (!suppressClick) return;
    if (to) {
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
    dialog('显示设置',[hide ? '隐藏键名' : '显示键名'],() => pad.classList.toggle('icons-only',hide));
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
    if (event.key === 'Escape') editor.hidden = true;
  };
  render();
}
