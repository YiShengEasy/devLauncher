// Standalone local animation. Pairing and the shared file library stay untouched.
(() => {
  const stage = $('transfer');
  const parcel = $('transfer-parcel');
  const play = $('transfer-play');
  const status = $('transfer-status');
  const devices = stage.querySelectorAll('.transfer-items');
  const trips = [
    {file:library.find('review'), button:$('send-pdf'), target:'手机'},
    {file:library.find('lake'), button:$('send-photo'), target:'Mac'},
  ];
  let active;
  let roundTrip = false;

  function tile(file) {
    return '<div class="transfer-tile">' + library.thumbnail(file) + '<span>' + file.name + '</span></div>';
  }
  for (const [i,trip] of trips.entries()) {
    devices[i].innerHTML = tile(trip.file);
    trip.button.onclick = () => start(i);
  }

  function control(action,label) {
    play.innerHTML = icon(action);
    play.title = label;
    play.setAttribute('aria-label',label);
  }

  function finish() {
    active = undefined;
    delete stage.dataset.direction;
    parcel.replaceChildren();
    for (const trip of trips) trip.button.removeAttribute('aria-current');
    control('reset','重播双向互传演示');
  }

  function arrive() {
    const {target,file} = trips[active];
    const receiver = devices[1-active];
    receiver.insertAdjacentHTML('beforeend',tile(file));
    receiver.lastElementChild.classList.add('received');
    if (roundTrip && active === 0) {
      send(1);
      return;
    }
    status.textContent = roundTrip ? '互传完成 · 手机收到 PDF，Mac 收到照片' : target + ' 已收到 ' + file.name;
    finish();
  }

  function send(i) {
    active = i;
    const {button,file,target} = trips[i];
    devices[1-i].querySelector('.received')?.remove();
    trips[1-i].button.removeAttribute('aria-current');
    button.setAttribute('aria-current','step');
    stage.dataset.direction = i ? 'mac' : 'phone';
    status.textContent = file.name + ' · ' + file.size + ' → ' + target;
    if (reducedMotion.matches) return arrive();
    // Replace the animated child so rapid repeats restart cleanly.
    parcel.innerHTML = library.thumbnail(file);
    const moving = parcel.firstElementChild;
    moving.onanimationend = () => {
      if (moving.isConnected) arrive();
    };
  }

  function start(i) {
    observer.disconnect();
    roundTrip = i === undefined;
    if (roundTrip) stage.querySelectorAll('.received').forEach(item => item.remove());
    control('stop','停止互传演示');
    send(i ?? 0);
  }

  play.onclick = () => {
    if (active === undefined) return start();
    finish();
    status.textContent = '演示已停止';
  };
  reducedMotion.addEventListener('change', () => {
    if (active !== undefined && reducedMotion.matches) arrive();
  });
  const observer = new IntersectionObserver(entries => {
    if (!reducedMotion.matches && active === undefined && entries.some(entry => entry.intersectionRatio >= .65)) start();
  },{threshold:.65});
  if (!reducedMotion.matches) observer.observe(stage);
})();
