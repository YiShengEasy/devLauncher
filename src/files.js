// These examples are shared by the desktop, the search window and the phone.
// Search input is only used for matching. Rendered markup uses fixed demo data.
const library = (() => {
  const samples = [
    {id:'plan', name:siteText('上线方案.pdf', 'Launch.pdf'), size:'1.6 MB', title:siteText('上线方案', 'Launch'), body:siteText('预演环境 → 检查服务 → 发布验收', 'Staging → Check services → Sign off')},
    {id:'coast', name:siteText('海岸线.png', 'Coast.png'), size:'2.1 MB', image:'coast'},
    {id:'api', name:siteText('接口文档.md', 'API.md'), size:'12 KB', title:siteText('商城接口', 'Shop API'), body:siteText('GET /products\n商品列表\n\nGET /orders\n查询订单进度', 'GET /products\nProducts\n\nGET /orders\nOrder status')},
  ];
  const files = [
    {id:'lake', name:siteText('湖畔日出.png', 'Sunrise.png'), image:'lake', size:'3.2 MB', favorite:true, archived:true},
    {id:'report', name:siteText('迭代报告.pdf', 'Sprint.pdf'), size:'820 KB', title:siteText('迭代报告', 'Sprint'), body:siteText('商城前后端　·　本周进度', 'Shop　·　This week'), project:siteText('商城前后端', 'Shop'), archived:true},
    {id:'todo', name:siteText('联调记录.md', 'Integration.md'), size:'8 KB', title:siteText('联调记录', 'Integration'), body:siteText('1. 复用本地数据库\n2. 检查接口服务端口\n3. 启动前端，验证商品列表', '1. Reuse local database\n2. Check API port\n3. Start frontend and verify products'), temporary:true},
    {id:'review', name:siteText('设计评审.pdf', 'Review.pdf'), size:'2.3 MB', title:siteText('设计评审', 'Review'), body:siteText('从草图到商店首页', 'From sketch to storefront'), yesterday:true, archived:true},
    {id:'cover', name:siteText('封面草稿.png', 'Cover.png'), size:'1.2 MB', image:'coast', yesterday:true, project:siteText('设计系统', 'Design system'), archived:true},
    {id:'notes', name:siteText('发布清单.md', 'Release.md'), size:'14 KB', title:siteText('发布清单', 'Release'), body:siteText('✓ 核对运行环境\n✓ 检查依赖\n✓ 静态资源构建\n□ 回归测试', '✓ Check environment\n✓ Check dependencies\n✓ Build assets\n□ Regression tests'), yesterday:true, favorite:true},
  ];
  const sections = [
    ['all','files',siteText('全部文件', 'All')], ['archived','archive',siteText('已归档', 'Archived')], ['favorite','star',siteText('我的收藏', 'Starred')],
    ['project','folder',siteText('项目资料', 'Projects')], ['temporary','inbox',siteText('暂存区', 'Inbox')],
  ];
  const query = $('file-query');
  const previewHint = $('file-note').textContent;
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
    const words = value.toLowerCase().trim().replace(/(今天|昨天)的/g,'$1 ').replace(/(?:项目|project)[:：]/g,' ').split(/\s+/);
    const kind = file.image ? siteText('图片', 'Images') : siteText('文档', 'Docs');
    const terms = [file.name, file.project, file.yesterday ? siteText('昨天', 'Yesterday') : siteText('今天', 'Today'), kind].join(' ').toLowerCase();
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
    const location = selected.project || (selected.archived ? siteText('已归档', 'Archived') : selected.temporary ? siteText('暂存区', 'Inbox') : siteText('原件引用', 'Original'));
    preview.innerHTML = `<div class="preview-title"><strong>${selected.name}</strong>
      <button aria-label="${siteText("关闭文件预览", "Close preview")}">${icon('close')}</button></div>
      ${content(selected)}<div class="metadata"><span>${location} · ${selected.size}</span>
        <button id="stage-file" aria-pressed="${!!selected.temporary}"></button></div>`;
    const stage = $('stage-file');
    stage.innerHTML = icon(selected.temporary ? 'check' : 'inbox') +
      (selected.temporary ? siteText('移出暂存','Unstage') : siteText('加入暂存','Stage'));
    stage.onclick = () => {
      selected.temporary = !selected.temporary;
      const file = selected;
      render();
      $('stage-file').focus({preventScroll:true});
      notify(file.name + (file.temporary ? siteText(' 已加入暂存区',' staged') : siteText(' 已移出暂存区',' unstaged')));
    };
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
    $('file-count').textContent = sections.find(([key]) => key === category)[2] + '  ·  ' + results.length + siteText(' 项', ' items');
    $('layout').innerHTML = icon(grid ? 'list' : 'grid');
    $('layout').setAttribute('aria-label',grid ? siteText('切换到列表', 'List view') : siteText('切换到缩略图', 'Grid view'));
    list.className = grid ? 'tiles' : 'rows';
    list.innerHTML = results.map(file => `<div class="entry">
      <button data-open="${file.id}">${thumbnail(file)}<span>${file.name}</span><small>${file.yesterday ? siteText('昨天', 'Yesterday') : siteText('今天', 'Today')}</small></button>
      <button data-star="${file.id}" aria-pressed="${!!file.favorite}" aria-label="${siteText("收藏", "Starred")} ${file.name}">${icon('star')}</button>
    </div>`).join('') || `<div class="empty">${siteText("没有符合条件的文件", "No matches")}<button id="clear-query">${siteText("查看全部文件", "Show all")}</button></div>`;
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
    notify(file.name + siteText(' 已收录', ' added'));
    return () => {
      files.splice(files.indexOf(find(file.id)),1);
      if (previous) files.splice(index,0,previous);
      setCategory('all');
      notify(siteText('已撤销本次收录', 'Undone'));
    };
  }

  function open(file) {
    stopIntro();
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
      notify(file.name + (file.favorite ? siteText(' 已收藏', ' starred') : siteText(' 已取消收藏', ' unstarred')));
    }
  };
  $('files').onkeydown = event => {
    if (event.key === 'Escape' && selected) preview.querySelector('button').click();
  };
  $('to-phone').onclick = () => phone.openFiles(selected,category);
  render();
  const stopIntro = demoOnce($('files'),$('files').querySelector('.library'),({after,finish})=>{
    const example = $('queries').firstElementChild.textContent;
    $('file-note').textContent = previewHint;
    setCategory('all',siteText('昨天','Yesterday'));
    after(720,()=>setCategory('all',example));
    after(1500,()=>{
      selected = find('review');
      drawPreview();
    });
    after(3600,finish);
    return reason=>{
      if (reason !== 'user') setCategory('all');
    };
  });
  return {samples, files, find, content, thumbnail, matches, add, open};
})();
