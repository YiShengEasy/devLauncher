import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { GatewayShare } from "./BrowserHost";

const phone = { id: "one", name: "Phone A", desktop: false };
const quick = { configured: false, autoStart: false, canAutoStart: true };
const gateway = {
  origin: "https://remote.example", running: true, supported: true, durations: true,
  devices: [phone], quick,
};

describe("Remote Desktop shortcut settings", () => {
  it("routes permissions to device management and keeps startup off by default", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={gateway} />);
    expect(html).toContain("设备与权限");
    expect(html).toContain("设置快捷设备");
    expect(html).toContain('aria-checked="false"');
    expect(html).not.toContain("移除快捷设备");
  });

  it("shows the saved shortcut and duration separately from the active grant", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={{
      ...gateway, devices: [{ ...phone, desktop: true }, { id: "two", name: "Phone B", desktop: false }],
      quick: { ...quick, configured: true, autoStart: true, id: "two", minutes: 240 },
    }} />);
    expect(html).toContain("停止远控");
    expect(html).toContain("Phone A");
    expect(html).toContain("Phone B");
    expect(html).toContain("4 小时");
    expect(html).toContain('aria-checked="true"');
    expect(html).toContain("移除快捷设备");
  });

  it("requires a login service for startup, and a personal device for a shortcut", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={{
      ...gateway, quick: { ...quick, canAutoStart: false },
    }} />);
    expect(html).toContain("开启登录自启");
    expect(html).toMatch(/<[^>]+role="switch"[^>]+disabled/);
    expect(renderToStaticMarkup(<GatewayShare gateway={{ ...gateway, devices: [] }} />))
      .not.toContain("设置快捷设备");
  });
});

describe("Remote Desktop anytime access", () => {
  const compatible = { ...quick, canTrust: true };
  const trusted = { ...compatible, trusted: true, configured: true, id: phone.id, minutes: null };
  const other = { id: "two", name: "Tablet", desktop: false };

  it("shows the current controller first and keeps separate stop actions for same-name devices", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={{
      ...gateway, quick: { ...trusted, multiGrant: true, grants: [
        { id: phone.id, trusted: true, autoStart: true }, { id: other.id, trusted: true, autoStart: true },
      ] }, devices: [{ ...phone, desktop: true }, { ...other, name: phone.name, desktop: true, connected: true }],
    }} />);
    expect(html).toContain("停止全部远控");
    expect(html).toContain("正在控制");
    expect(html.indexOf("Phone A · two")).toBeLessThan(html.indexOf("Phone A · " + phone.id));
    expect(html.match(/随时连接已开启/g)).toHaveLength(2);
    expect(html.match(/aria-label="停止远控/g)).toHaveLength(2);
  });

  it("centralizes pairing even without a public URL", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={{ ...gateway, origin: null, devices: [], quick: compatible }} />);
    expect(html).toContain("设备与权限");
    expect(html).not.toContain("开启随时连接");
    expect(html).not.toContain("授权时长");
  });

  it("keeps stop visible with no conflicting timed controls when trusted", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={{
      ...gateway, quick: { ...trusted, autoStart: true }, devices: [{ ...phone, desktop: true, until: 1893456000000 }],
    }} />);
    expect(html).toContain("随时连接已开启");
    expect(html).toContain("授权至");
    expect(html).toContain("停止远控");
    expect(html).toContain("设备与权限");
    expect(html).not.toContain("快捷设备");
    expect(html).not.toContain("授权时长");
  });

  it("shows only the trusted phone after a manual stop, even if device order changed", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={{ ...gateway, quick: trusted, devices: [other, phone] }} />);
    expect(html).toContain("Phone A · 随时连接已暂停");
    expect(html).not.toContain("恢复随时连接");
    expect(html).toContain("设备与权限");
    expect(html).not.toContain("Tablet");
    expect(html).not.toContain("设置快捷设备");
  });

  it("does not offer to replace a different device's active grant", () => {
    const html = renderToStaticMarkup(<GatewayShare gateway={{
      ...gateway, quick: trusted, devices: [phone, { ...other, desktop: true }],
    }} />);
    expect(html).toContain("Tablet");
    expect(html).toContain("停止远控");
    expect(html).not.toContain("恢复随时连接");
    expect(html).not.toContain("开启随时连接");
  });
});
