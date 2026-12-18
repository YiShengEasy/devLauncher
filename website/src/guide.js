(() => {
  const links = [...$('nav').querySelectorAll('a')];
  const scenes = links.map(link => document.querySelector(link.hash));
  let active = -1;

  function markScene() {
    const threshold = Math.min(320,innerHeight * .38);
    const atEnd = scrollY + innerHeight >= document.documentElement.scrollHeight - 2;
    let index = -1;
    for (let i = 0; i < scenes.length; i++) {
      if (atEnd || scenes[i].getBoundingClientRect().top <= threshold) index = i;
    }
    if (index === active) return;
    links[active]?.removeAttribute('aria-current');
    links[index]?.setAttribute('aria-current','location');
    active = index;
  }
  window.addEventListener('scroll',markScene,{passive:true});
  window.addEventListener('resize',markScene);
  markScene();

  for (const button of document.querySelectorAll('.wallpapers button')) {
    button.onclick = () => {
      document.documentElement.dataset.wallpaper = button.dataset.image;
      for (const item of button.parentElement.children) item.setAttribute('aria-pressed',item === button);
    };
  }

  const phonePreview = $('companion');
  const conversation = phonePreview.innerHTML;
  function updatePreview(file) {
    if (!file) {
      phonePreview.innerHTML = conversation;
      phonePreview.setAttribute('aria-label',siteText('体验手机远程会话', 'Try remote'));
      phonePreview.onclick = null;
      return;
    }
    phonePreview.setAttribute('aria-label',siteText('在手机上预览 ', 'Preview on phone ') + file.name);
    phonePreview.querySelector('.pocket-title').innerHTML = icon('folder') + siteText('文件库<small>示例</small>', 'Library<small>Demo</small>');
    const body = $('pocket-content');
    body.classList.add('pocket-file');
    body.innerHTML = library.thumbnail(file) + '<strong>' + file.name + '</strong><small>' + file.size + '</small>';
    phonePreview.querySelector('.pocket-link').innerHTML = siteText('在手机上预览', 'Preview on phone') + icon('arrow');
    phonePreview.onclick = event => {
      event.preventDefault();
      phone.openFiles(file);
    };
  }

  // The library keeps its newest item first, even when its visible list is filtered.
  document.addEventListener('library-change',() => {
    const latest = library.files[0];
    const show = library.samples.some(file => file.id === latest.id);
    updatePreview(show ? latest : null);
    $('recent').hidden = !show;
    if (!show) return;
    $('recent-file').innerHTML = library.thumbnail(latest) + latest.name;
    $('recent-file').onclick = () => library.open(latest);
  });

  const [mac,windows] = $('platform').children;
  function shortcuts(isMac) {
    mac.setAttribute('aria-pressed',isMac);
    windows.setAttribute('aria-pressed',!isMac);
    const chord = (...keys) => keys.map(key => '<kbd>' + key + '</kbd>').join(' + ');
    $('key-trigger').textContent = isMac ? siteText('双击 Ctrl 唤起', 'Double-tap Ctrl to open') : siteText('Ctrl Alt J 唤起', 'Ctrl Alt J to open');
    $('key-combo').innerHTML = isMac ? siteText('双击 ', 'Double-tap ') + chord('Ctrl') : chord('Ctrl','Alt','J');
    $('search-combo').innerHTML = isMac ? chord('Option','K') : chord('Ctrl','Alt','K');
  }
  mac.onclick = () => shortcuts(true);
  windows.onclick = () => shortcuts(false);
  shortcuts(!/Windows/.test(navigator.userAgent));
})();
