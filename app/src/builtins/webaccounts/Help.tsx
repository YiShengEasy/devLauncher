import { t as trUi } from "../../i18n";
export function WebAccountHelp() {
  return (
    <details className="dl-account-help">
      <summary>{trUi("Chrome 自动填入设置", "Chrome autofill")}</summary>
      <ol>
        <li>{trUi("在按键绑定中选择「网址」，启用登录页自动填入。", "Choose URL in key bindings and enable login autofill.")}</li>
        <li>{trUi("打开", "Open")} <code>chrome://extensions</code>{trUi("，在开发者模式下选择「加载已解压的扩展程序」，使用", " and choose Load unpacked in developer mode. Use ")}
          <code>app/src/builtins/webaccounts/chrome-extension</code>。</li>
        <li>{trUi("在本机注册 Native Messaging Host", "Register the Native Messaging Host ")} <code>com.devlauncher.webaccounts</code>{trUi("，指向已构建的", " and point it to the built ")}
          <code>devlauncher_native_host</code> {trUi("程序。", " executable.")}</li>
      </ol>
      <p>{trUi("扩展仅在匹配的网站填入账号信息，提交登录表单前请核对网址。", "The extension fills only matching sites. Check the URL before submitting.")}</p>
    </details>
  );
}
