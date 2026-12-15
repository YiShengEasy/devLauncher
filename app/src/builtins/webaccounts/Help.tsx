export function WebAccountHelp() {
  return (
    <details className="dl-account-help">
      <summary>Chrome 自动填入设置</summary>
      <ol>
        <li>在按键绑定中选择「网址」，启用登录页自动填入。</li>
        <li>打开 <code>chrome://extensions</code>，在开发者模式下选择「加载已解压的扩展程序」，使用
          <code>app/src/builtins/webaccounts/chrome-extension</code>。</li>
        <li>在本机注册 Native Messaging Host <code>com.devlauncher.webaccounts</code>，指向已构建的
          <code>devlauncher_native_host</code> 程序。</li>
      </ol>
      <p>扩展仅在匹配的网站填入账号信息，提交登录表单前请核对网址。</p>
    </details>
  );
}
