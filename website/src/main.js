const paths = {
  user: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0 M4 21a8 7 0 0 1 16 0',
  search: 'M20 20l-5-5 M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0',
  keyboard: 'M4 5h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V7q0-2 2-2 M6 9h.1M10 9h.1M14 9h.1M18 9h.1M6 12h.1M10 12h.1M14 12h.1M18 12h.1M8 15h8',
  download: 'M12 3v12m-5-5 5 5 5-5M4 15v5h16v-5',
  pointer: 'M4 4l6 17 2-7 7 7 2-2-7-7 7-2z',
  work: 'M3 7h18v13H3zM8 7V4h8v3M3 12h18M12 11v3',
  phone: 'M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2M11 18h2',
  terminal: 'M4 6l6 6-6 6M12 18h8',
  folder: 'M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2zM2 10h20',
  clip: 'M8 5H5v16h14V5h-3M8 3h8v5H8zM9 12h6M9 16h4',
  shot: 'M3 9V4h5M16 4h5v5M3 15v5h5M16 20h5v-5M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
  git: 'M9 22v-4q0-2 1-2c-8 0-9-8-6-10q-1-2 0-4l4 2q4-1 8 0l4-2q1 2 0 4c3 2 2 10-6 10q1 0 1 2v4M9 20c-6 1-4-3-7-3',
  command: 'M8 8H5a3 3 0 1 1 3-3v14a3 3 0 1 1-3-3h14a3 3 0 1 1-3 3V5a3 3 0 1 1 3 3z',
  file: 'M5 2h9l5 5v15H5zM14 2v6h5M9 12h6M9 16h4',
  error: 'M12 8v5m0 3v.1M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0',
  wifi: 'M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0M8 16a6.5 6.5 0 0 1 8 0M12 20h.1',
  battery: 'M2 6h17v12H2zM22 10v4M5 9h11v6H5zM6 12h9',
  play: 'M7 4l13 8-13 8z',
  stop: 'M6 6h12v12H6z',
  arrow: 'M4 12h16m-7-7 7 7-7 7',
  up: 'M12 20V4m-7 7 7-7 7 7',
  down: 'M6 9l6 6 6-6',
  collapse: 'M6 15l6-6 6 6',
  record: 'M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M16 12a4 4 0 1 1-8 0 4 4 0 1 1 8 0',
  token: 'M12 2l8 3v7q0 6-8 10-8-4-8-10V5z M9 11l2 2 4-4',
  island: 'M8 5h8a7 7 0 0 1 0 14H8A7 7 0 0 1 8 5 M8 12h.1 M12 12h4',
  activity: 'M2 12h5l3-9 4 18 3-9h5',
  menu: 'M3 6h18M3 12h18M3 18h18',
  archive: 'M2 4h20v5H2zM4 9v11h16V9M10 13h4',
  inbox: 'M2 13l4-9h12l4 9v7H2zM2 13h6l1 3h6l1-3h6',
  star: 'M12 2l3 6.5 7 1-5 5 1.2 7L12 18l-6.2 3.5L7 14.5l-5-5 7-1z',
  check: 'M4 12l5 5L20 6',
  close: 'M6 6l12 12M6 18 18 6',
  reset: 'M3 4v6h6M3 10a9 9 0 1 1 2 8',
  chat: 'M3 6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3H9l-6 4z M8 9h8m-8 4h5',
  list: 'M4 5h.1M4 12h.1M4 19h.1M9 5h11M9 12h11M9 19h11',
  grid: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  files: 'M9 3h12v14H9zM4 7H3v14h12v-1',
  clock: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0 M12 6v6l4 2',
};

const $ = id => document.getElementById(id);
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');

// A short dwell avoids playing every scene on the way to a navigation target.
// Intros never dispatch clicks, move focus or scroll the page.
function demoOnce(section, stage, begin, {delay = 380, cancelButton} = {}) {
  if (reducedMotion.matches || !('IntersectionObserver' in window)) return () => {};
  const events = new AbortController();
  const {signal} = events;
  const timers = [];
  let visible = false;
  let pending;
  let playing = false;
  let cleanup;

  function stop(reason = 'user') {
    if (signal.aborted) return;
    events.abort();
    observer.disconnect();
    clearTimeout(pending);
    timers.forEach(timer=>clearTimeout(timer));
    cleanup?.(reason);
  }
  function after(ms, fn) {
    timers.push(setTimeout(fn,ms));
  }
  function update() {
    clearTimeout(pending);
    if (!visible || document.hidden || reducedMotion.matches) {
      if (playing) stop('away');
    } else if (!playing && !signal.aborted) {
      pending = setTimeout(() => {
        playing = true;
        cleanup = begin({after,finish:()=>stop('done')});
      },delay);
    }
  }
  const observer = new IntersectionObserver(entries => {
    const last = entries[entries.length-1];
    // Tall, stacked demos can exceed the viewport in landscape.
    const threshold = last.rootBounds?.height < last.boundingClientRect.height * .65 ? .25 : .45;
    visible = last.isIntersecting && (playing || last.intersectionRatio >= threshold);
    update();
  },{threshold:[0,.25,.45],rootMargin:'-68px 0px 0px'});
  observer.observe(stage);
  document.addEventListener('visibilitychange',update,{signal});
  reducedMotion.addEventListener('change',update,{signal});
  function interact(event) {
    if (!event.target.closest('button,input,label,a,summary')) return;
    if (playing && cancelButton?.contains(event.target)) return;
    stop();
  }
  for (const type of ['pointerdown','focusin','click','input','keydown']) {
    section.addEventListener(type,interact,{capture:true,signal});
  }
  return stop;
}

function icon(name) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${paths[name]}"/></svg>`;
}

document.querySelectorAll('[data-icon]').forEach(el => el.innerHTML = keyIcons[el.dataset.icon] && el.closest(".key-head") ? keyIcons[el.dataset.icon] : icon(el.dataset.icon));

function goTo(id) {
  const element = $(id);
  element.tabIndex = -1;
  element.focus({preventScroll:true});
  element.scrollIntoView({block:'center'});
}

function toggleMenu(open) {
  $('menu').setAttribute('aria-expanded', open);
  $('nav').classList.toggle('open', open);
}

$('menu').onclick = () => toggleMenu(!$('nav').classList.contains('open'));
document.addEventListener('click', event => {
  if (!event.target.closest('#menu')) toggleMenu(false);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && $('nav').classList.contains('open')) {
    toggleMenu(false);
    $('menu').focus();
  }
});

const themes = document.querySelectorAll('.themes button');
function showTheme(skin) {
  document.documentElement.dataset.theme = skin;
  for (const item of themes) item.setAttribute('aria-pressed', item.dataset.skin === skin);
}

showTheme(document.documentElement.dataset.theme || 'silver');
for (const item of themes) {
  item.onclick = () => {
    showTheme(item.dataset.skin);
    try {
      localStorage.setItem('devlauncher.website.theme', item.dataset.skin);
    } catch {} // Private browsing can disable storage.
  };
}
