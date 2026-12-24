// Pair codes configure future devices. Existing devices keep a snapshot of the
// permissions from their scan, plus their own optional WorkBuddy and file grants.
function setupPairing(onDevice, onCamera) {
  const personal = {enabled:true,code:1};
  const guest = {enabled:true,code:2};
  const devices = new Map();
  const grants = ['files','buddy'];
  const permissions = $('permissions').elements;
  const deviceList = $('devices').firstElementChild;
  const pairingLabel = () => code === guest ? siteText('游客 · 仅自己的对话', 'Guest · Own chats only') :
    permissions.access.value + ' · ' + permissions.scope.value;
  let code = personal;
  let current;
  let sequence = 0;
  let scanning = false;
  let revoked = false;

  // Reuse the same inputs when switching devices so arrow keys keep their focus.
  function displayDevices() {
    $('pair-route').hidden = devices.size > 0;
    $('devices').hidden = !devices.size;
    if (deviceList.childElementCount !== devices.size) {
      deviceList.innerHTML = [...devices.values()].map(device =>
        `<label><input type="radio" name="devices" value="${device.id}">
          <span>${icon('phone')}${siteText("手机", "Phone")} ${device.id} · ${device.label}${icon('check')}</span></label>`).join('');
    }
    for (const input of deviceList.querySelectorAll('input')) {
      input.checked = Number(input.value) === current?.id;
      if (input.checked) deviceList.scrollTop = input.parentElement.offsetTop;
    }
  }

  function render(message) {
    const visitor = code === guest;
    $('personal').setAttribute('aria-pressed',!visitor);
    $('guest').setAttribute('aria-pressed',visitor);
    $('permissions').hidden = visitor;
    $('scope-note').textContent = visitor
      ? siteText('游客只能新建和续聊自己的文字对话，无法访问你的项目、历史会话或文件。使用机主的 Codex 额度。', 'Guests can only use their own text chats. Projects, history and files stay private. Uses your Codex quota.')
      : permissions.access.value === siteText('只读', 'Read only') ? siteText('可查看会话和命令输出，无法发送或审批。', 'View chats and output. Sending and approval are disabled.') : siteText('可继续对话、停止任务和处理审批。', 'Chat, stop tasks and approve requests.');
    $('pair-code').src = `./public/pair-${code.code}.svg`;
    $('pair-code').hidden = !code.enabled;
    $('code-off').hidden = code.enabled;
    $('scan').disabled = $('disable-code').disabled = !code.enabled;
    $('scan').textContent = !code.enabled ? siteText('已停用', 'Disabled') : current ? siteText('新手机扫码', 'Add phone') : siteText('模拟扫码', 'Simulate scan');
    $('renew').textContent = code.enabled ? siteText('更换配对码', 'New code') : siteText('生成配对码', 'Create code');
    $('device-count').textContent = siteText('已授权设备 · ', 'Paired devices · ') + devices.size;
    displayDevices();
    $('to-camera').hidden = $('revoke').hidden = !current;
    $('grants').hidden = !current?.all;
    for (const key of grants) $('grant-' + key).setAttribute('aria-checked',!!current?.[key]);
    $('pair-status').textContent = message || siteText('模拟扫码，不会连接真实设备。', 'Demo scan only. No real connection.');
    if (!current) onCamera({code,visitor,revoked,label:pairingLabel()});
  }

  function focusPhone() {
    if (matchMedia('(max-width:820px)').matches) goTo('phone-stage');
  }

  function activate(device,message,channel) {
    current = device;
    render(message);
    if (device) onDevice(device,channel);
  }

  function sweep(line,duration) {
    const travel = line.parentElement.clientHeight * .44;
    return line.animate([{transform:`translateY(-${travel}px)`},{transform:`translateY(${travel}px)`}],
      {duration,easing:'ease-in-out'});
  }

  async function scan(automatic = false) {
    if (scanning || !code.enabled) return;
    const keyboardScan = document.activeElement.matches('#scan:focus-visible,#phone-scan:focus-visible');
    scanning = true;
    const visitor = code === guest;
    const all = !visitor && permissions.scope.value === siteText('全部项目', 'All projects');
    const device = {
      id:++sequence,
      visitor,
      readOnly:!visitor && permissions.access.value === siteText('只读', 'Read only'),
      all,
      label:pairingLabel(),
      files:all, buddy:all,
    };
    revoked = false;
    if (!automatic) {
      $('pairing').inert = true;
      focusPhone();
    }
    try {
      const beam = !automatic && onCamera({code,visitor,scanning:true,label:device.label});
      if (beam && !reducedMotion.matches) {
        await sweep(beam,680).finished;
      }
      devices.set(device.id,device);
      activate(device,automatic ? siteText('已配对示例手机，未连接真实设备。', 'Demo paired. No real connection.')
        : device.all ? siteText('已连接。可在手机上切换 Codex、WorkBuddy 和文件库。', 'Connected. Switch between Codex, WorkBuddy and files.')
        : visitor ? siteText('游客已连接，只能看到自己的文字对话。', 'Guest connected. Only their chats are visible.') : siteText('已连接。限定项目的设备只能访问该项目的 Codex 会话。', 'Connected. This phone can only access this project’s Codex sessions.'));
    } finally {
      scanning = false;
      $('pairing').inert = false;
      if (!automatic && keyboardScan && document.activeElement === document.body) {
        $('paired').querySelector('input:checked')?.focus({preventScroll:true});
      }
    }
  }

  function renew() {
    code.enabled = true;
    code.code = 3 - code.code;
    render(siteText('已生成新码。再次扫码使用新权限，已连接的手机保持原权限。', 'New code ready. Existing devices keep their permissions.'));
  }
  $('permissions').onchange = $('renew').onclick = renew;
  $('personal').onclick = () => { code = personal; render(siteText('个人配对码仅供本人使用，请勿转发。', 'Keep your personal pairing code private.')); };
  $('guest').onclick = () => { code = guest; render(siteText('用游客码模拟扫码，查看访客能使用的功能。', 'Scan the guest code to try guest mode.')); };
  $('scan').onclick = () => scan();
  $('disable-code').onclick = () => {
    code.enabled = false;
    render(siteText('已停止新设备配对，已授权设备仍可访问。', 'Pairing disabled. Existing devices keep access.'));
    $('renew').focus({preventScroll:true});
  };
  deviceList.onchange = event => {
    revoked = false;
    activate(devices.get(Number(event.target.value)),siteText('已切换演示手机。', 'Phone switched.'));
    focusPhone();
  };
  $('to-camera').onclick = () => {
    revoked = false;
    activate(undefined,siteText('已返回配对界面，已授权设备仍可使用。', 'Back to pairing. Existing devices keep access.'));
    const target = $('scan').getClientRects().length && getComputedStyle($('scan')).visibility === 'visible' ? $('scan') : $('phone-scan');
    (code.enabled ? target : $('renew')).focus({preventScroll:true});
    focusPhone();
  };
  for (const key of grants) {
    $('grant-' + key).onclick = () => {
      if (!current?.all) return;
      current[key] = !current[key];
      const note = key === 'files' ? siteText('手机现在可以查看文件库中的示例资料。', 'Sample files are now available.')
        : siteText('仅支持已有会话的文字续聊。示例 Mac 已登录 CodeBuddy。', 'Text only in existing chats. Demo Mac is signed in to CodeBuddy。');
      activate(current,current[key] ? note : siteText('已关闭这台手机的', 'Disabled ') + $('grant-' + key).textContent + siteText('权限。', ' access.'),current[key] ? key : undefined);
      focusPhone();
    };
  }
  $('revoke').onclick = () => {
    devices.delete(current.id);
    code = current.visitor ? guest : personal;
    code.enabled = false;
    revoked = true;
    activate(undefined,siteText('已撤销手机 ', 'Revoked phone ') + current.id + siteText(' 的授权，同时停用对应配对码。', ' and disabled the code.'));
    $('renew').focus({preventScroll:true});
    focusPhone();
  };
  render();
  // The pairing panel precedes the handset on narrow screens.
  const route = $('pair-route');
  const stopRoute = demoOnce($('remote'),route,({after,finish})=>{
    route.classList.add('linking');
    after(1050,finish);
    return ()=>route.classList.remove('linking');
  });
  // Keep both scan controls live during playback. Only complete the offline
  // pairing if the visitor stayed to see the phone scan without intervening.
  const stopIntro = demoOnce($('remote'),document.querySelector('.handset'),({finish})=>{
    const animation = sweep($('phone-body').querySelector('.scan-line'),1050);
    animation.onfinish = ()=>{
      scan(true);
      finish();
    };
    return ()=>{
      animation.onfinish = null;
      animation.cancel();
    };
  });
  return {
    stopIntro() {
      stopRoute();
      stopIntro();
    },
    requestFiles() {
      const note = current?.all ? siteText('请为当前手机开启「文件访问」，查看刚才选择的资料。', 'Enable Files,  to preview this file.')
        : siteText('请用「我的设备」选择全部项目，模拟扫码后即可预览文件。', 'Choose My device and All projects, then scan to preview.');
      $('pair-status').textContent = note;
      goTo('pairing');
    },
  };
}
