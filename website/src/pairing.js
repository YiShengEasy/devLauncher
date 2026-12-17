// Pair codes configure future devices. Existing devices keep a snapshot of the
// permissions from their scan, plus their own optional WorkBuddy and file grants.
function setupPairing(onDevice, onCamera) {
  const personal = {enabled:true,code:1};
  const guest = {enabled:true,code:2};
  const devices = new Map();
  const grants = ['files','buddy'];
  const permissions = $('permissions').elements;
  const deviceList = $('devices').firstElementChild;
  const pairingLabel = () => code === guest ? '游客 · 仅自己的对话' :
    permissions.access.value + ' · ' + permissions.scope.value;
  let code = personal;
  let current;
  let sequence = 0;
  let scanning = false;
  let revoked = false;

  // Reuse the same inputs when switching devices so arrow keys keep their focus.
  function displayDevices() {
    $('devices').hidden = !devices.size;
    if (deviceList.childElementCount !== devices.size) {
      deviceList.innerHTML = [...devices.values()].map(device =>
        `<label><input type="radio" name="devices" value="${device.id}">
          <span>${icon('phone')}手机 ${device.id} · ${device.label}${icon('check')}</span></label>`).join('');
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
      ? '游客只能新建和续聊自己的文字对话，无法访问你的项目、历史会话或文件。使用机主的 Codex 额度。'
      : permissions.access.value === '只读' ? '可查看会话和命令输出，无法发送或审批。' : '可继续对话、停止任务和处理审批。';
    $('pair-code').src = `./public/pair-${code.code}.svg`;
    $('pair-code').hidden = !code.enabled;
    $('code-off').hidden = code.enabled;
    $('scan').disabled = $('disable-code').disabled = !code.enabled;
    $('scan').textContent = !code.enabled ? '已停用' : current ? '新手机扫码' : '模拟扫码';
    $('renew').textContent = code.enabled ? '更换配对码' : '生成配对码';
    $('device-count').textContent = '已授权设备 · ' + devices.size;
    displayDevices();
    $('to-camera').hidden = $('revoke').hidden = !current;
    $('grants').hidden = !current?.all;
    for (const key of grants) $('grant-' + key).setAttribute('aria-checked',!!current?.[key]);
    $('pair-status').textContent = message || '点击「模拟扫码」体验配对。演示码仅含示例文字，不会连接真实设备。';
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

  async function scan() {
    if (scanning || !code.enabled) return;
    const keyboardScan = document.activeElement.matches('#scan:focus-visible,#phone-scan:focus-visible');
    scanning = true;
    const visitor = code === guest;
    const all = !visitor && permissions.scope.value === '全部项目';
    const device = {
      id:++sequence,
      visitor,
      readOnly:!visitor && permissions.access.value === '只读',
      all,
      label:pairingLabel(),
      files:all, buddy:all,
    };
    revoked = false;
    $('pairing').inert = true;
    focusPhone();
    try {
      const beam = onCamera({code,visitor,scanning:true,label:device.label});
      if (beam && !reducedMotion.matches) {
        await beam.animate([{top:'6%'},{top:'94%'}],{duration:680,easing:'ease-in-out'}).finished;
      }
      devices.set(device.id,device);
      activate(device,device.all ? '已连接。可在手机上切换 Codex、WorkBuddy 和文件库。'
        : visitor ? '游客已连接，只能看到自己的文字对话。' : '已连接。限定项目的设备只能访问该项目的 Codex 会话。');
    } finally {
      scanning = false;
      $('pairing').inert = false;
      if (keyboardScan && document.activeElement === document.body) {
        $('paired').querySelector('input:checked')?.focus({preventScroll:true});
      }
    }
  }

  function renew() {
    code.enabled = true;
    code.code = 3 - code.code;
    render('已生成新码。再次扫码使用新权限，已连接的手机保持原权限。');
  }
  $('permissions').onchange = $('renew').onclick = renew;
  $('personal').onclick = () => { code = personal; render('个人配对码仅供本人使用，请勿转发。'); };
  $('guest').onclick = () => { code = guest; render('用游客码模拟扫码，查看访客能使用的功能。'); };
  $('scan').onclick = scan;
  $('disable-code').onclick = () => {
    code.enabled = false;
    render('已停止新设备配对，已授权设备仍可访问。');
    $('renew').focus({preventScroll:true});
  };
  deviceList.onchange = event => {
    revoked = false;
    activate(devices.get(Number(event.target.value)),'已切换演示手机。');
    focusPhone();
  };
  $('to-camera').onclick = () => {
    revoked = false;
    activate(undefined,'已返回配对界面，已授权设备仍可使用。');
    $(code.enabled ? 'scan' : 'renew').focus({preventScroll:true});
    focusPhone();
  };
  for (const key of grants) {
    $('grant-' + key).onclick = () => {
      if (!current?.all) return;
      current[key] = !current[key];
      const note = key === 'files' ? '手机现在可以查看文件库中的示例资料。'
        : '仅支持已有会话的文字续聊。示例 Mac 已登录 CodeBuddy。';
      activate(current,current[key] ? note : '已关闭这台手机的' + $('grant-' + key).textContent + '权限。',current[key] ? key : undefined);
      focusPhone();
    };
  }
  $('revoke').onclick = () => {
    devices.delete(current.id);
    code = current.visitor ? guest : personal;
    code.enabled = false;
    revoked = true;
    activate(undefined,'已撤销手机 ' + current.id + ' 的授权，同时停用对应配对码。');
    $('renew').focus({preventScroll:true});
    focusPhone();
  };
  render();
  return {
    requestFiles() {
      const note = current?.all ? '请为当前手机开启「文件访问」，查看刚才选择的资料。'
        : '请用「我的设备」选择全部项目，模拟扫码后即可预览文件。';
      $('pair-status').textContent = note;
      goTo('pairing');
    },
  };
}
