// These examples are shared by the desktop, the search window and the phone.
// Search input is only used for matching. Rendered markup uses fixed demo data.
const library = (() => {
  const samples = [
    {id:'plan', name:'上线方案.pdf', size:'1.6 MB', title:'上线方案', body:'预演环境 → 检查服务 → 发布验收'},
    {id:'coast', name:'海岸线.png', size:'2.1 MB', image:'coast'},
    {id:'api', name:'接口文档.md', size:'12 KB', title:'商城接口', body:'GET /products\n商品列表\n\nGET /orders\n查询订单进度'},
  ];
  const files = [
    {id:'lake', name:'湖畔日出.png', image:'lake', size:'3.2 MB', favorite:true, archived:true},
    {id:'report', name:'迭代报告.pdf', size:'820 KB', title:'迭代报告', body:'商城前后端　·　本周进度', project:'商城前后端', archived:true},
    {id:'todo', name:'联调记录.md', size:'8 KB', title:'联调记录', body:'1. 复用本地数据库\n2. 检查接口服务端口\n3. 启动前端，验证商品列表', temporary:true},
    {id:'review', name:'设计评审.pdf', size:'2.3 MB', title:'设计评审', body:'从草图到商店首页', yesterday:true, archived:true},
    {id:'cover', name:'封面草稿.png', size:'1.2 MB', image:'coast', yesterday:true, project:'设计系统', archived:true},
    {id:'notes', name:'发布清单.md', size:'14 KB', title:'发布清单', body:'✓ 核对运行环境\n✓ 检查依赖\n✓ 静态资源构建\n□ 回归测试', yesterday:true, favorite:true},
  ];
  const sections = [
    ['all','files','全部文件'], ['archived','archive','已归档'], ['favorite','star','我的收藏'],
    ['project','folder','项目资料'], ['temporary','inbox','暂存区'],
  ];
  const query = $('file-query');
  const preview = $('library-preview');
  const list = $('library-list');
  let category = 'all';
  let selected;
  let grid = true;

  function find(id) {
    return files.find(file => file.id === id);
  }

  function thumbnail(file) {
    if (file.image) return `<img class="photo" src="./public/${file.image}.svg" alt="" draggable="false">`;
    const type = file.name.endsWith('.pdf') ? 'PDF' : 'MD';
    return `<span class="paper ${type}" aria-hidden="true"><b>${type}</b></span>`;
  }

  function content(file) {
    if (file.image) return `<img class="art" src="./public/${file.image}.svg" alt="${file.name}">`;
    const chart = file.name.endsWith('.pdf') ? `<div class="chart" aria-hidden="true">
      <svg viewBox="0 0 172 35"><path d="M1 31L19 18 40 24 68 9 89 16 111 7 139 13 171 1"/></svg>
    </div>` : '';
    return `<article class="document"><strong>${file.title}</strong><div>${file.body}</div>${chart}</article>`;
  }

  function matches(file, value) {
    const words = value.toLowerCase().trim().replace(/(今天|昨天)的/g,'$1 ').replace(/项目[:：]/g,' ').split(/\s+/);
    const kind = file.image ? '图片' : '文档';
    const terms = [file.name, file.project, file.yesterday ? '昨天' : '今天', kind].join(' ').toLowerCase();
    return words.every(word => terms.includes(word));
  }

  function setCategory(key, text = '') {
    selected = undefined;
    category = key;
    query.value = text;
    render();
  }

  function drawPreview() {
    preview.hidden = !selected;
    list.hidden = !!selected;
    $('file-count').hidden = !!selected;
    if (!selected) {
      preview.replaceChildren();
      return;
    }
    const location = selected.project || (selected.archived ? '已归档' : selected.temporary ? '暂存区' : '原件引用');
    preview.innerHTML = `<div class="preview-title"><strong>${selected.name}</strong>
      <button aria-label="关闭文件预览">${icon('close')}</button></div>
      ${content(selected)}<div class="metadata">${location} · ${selected.size}</div>`;
    preview.querySelector('button').onclick = () => {
      const id = selected.id;
      selected = undefined;
      drawPreview();
      list.querySelector(`[data-open="${id}"]`)?.focus({preventScroll:true});
    };
  }

  function render() {
    const results = files.filter(file => (category === 'all' || file[category]) && matches(file,query.value));
    for (const button of $('folders').children) {
      button.setAttribute('aria-pressed', button.dataset.key === category);
    }
    for (const button of $('queries').children) {
      button.setAttribute('aria-pressed', category === 'all' && query.value === button.textContent);
    }
    $('file-count').textContent = sections.find(([key]) => key === category)[2] + '  ·  ' + results.length + ' 项';
    $('layout').innerHTML = icon(grid ? 'list' : 'grid');
    $('layout').setAttribute('aria-label',grid ? '切换到列表' : '切换到缩略图');
    list.className = grid ? 'tiles' : 'rows';
    list.innerHTML = results.map(file => `<div class="entry">
      <button data-open="${file.id}">${thumbnail(file)}<span>${file.name}</span><small>${file.yesterday ? '昨天' : '今天'}</small></button>
      <button data-star="${file.id}" aria-pressed="${!!file.favorite}" aria-label="收藏 ${file.name}">${icon('star')}</button>
    </div>`).join('') || `<div class="empty">没有符合条件的文件<button id="clear-query">查看全部文件</button></div>`;
    list.scrollTop = 0;
    drawPreview();
  }

  function notify(message) {
    $('file-note').textContent = message;
    document.dispatchEvent(new Event('library-change'));
  }

  function add(file, mode, project) {
    // Keep one record per example so replaying the tour won't create duplicates.
    const previous = find(file.id);
    const index = files.indexOf(previous);
    if (previous) files.splice(index,1);
    files.unshift({...file, archived: mode === 'archive' || mode === 'project',
      favorite: mode === 'favorite', temporary: mode === 'temporary', project});
    setCategory('all');
    notify(file.name + ' 已收录');
    return () => {
      files.splice(files.indexOf(find(file.id)),1);
      if (previous) files.splice(index,0,previous);
      setCategory('all');
      notify('已撤销本次收录');
    };
  }

  function open(file) {
    setCategory('all');
    selected = file;
    drawPreview();
    goTo('files');
  }

  $('folders').innerHTML = sections.map(([key,type,label]) =>
    `<button data-key="${key}">${icon(type)}${label}</button>`).join('');
  $('folders').onclick = event => {
    const button = event.target.closest('button');
    if (button) setCategory(button.dataset.key);
  };
  $('queries').onclick = event => {
    if (!event.target.matches('button')) return;
    setCategory('all',event.target.textContent);
    goTo('files');
  };
  query.oninput = () => {
    selected = undefined;
    render();
  };
  $('layout').onclick = () => {
    grid = !grid;
    selected = undefined;
    render();
  };
  list.onclick = event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.id === 'clear-query') {
      setCategory('all');
      query.focus({preventScroll:true});
    } else if (button.dataset.open) {
      selected = find(button.dataset.open);
      drawPreview();
      preview.querySelector('button').focus({preventScroll:true});
    } else {
      const file = find(button.dataset.star);
      file.favorite = !file.favorite;
      const top = list.scrollTop;
      render();
      list.scrollTop = top;
      const star = list.querySelector(`[data-star="${file.id}"]`);
      (star || $('folders').querySelector('[aria-pressed="true"]')).focus({preventScroll:true});
      notify(file.name + (file.favorite ? ' 已收藏' : ' 已取消收藏'));
    }
  };
  $('files').onkeydown = event => {
    if (event.key === 'Escape' && selected) preview.querySelector('button').click();
  };
  $('to-phone').onclick = () => phone.openFiles(selected,category);
  render();
  return {samples, files, find, content, thumbnail, matches, add, open};
})();
