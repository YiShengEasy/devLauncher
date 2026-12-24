import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeviceButton, DeviceShelf, RemoteControl, RemoteSignal, watchRemote } from "./IslandEntryApp.remote";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

const phone = { running: true, portalOnline: true, active: false, configured: true, autoStart: false, name: "Test", minutes: 60 };
const active = { ...phone, active: true, autoStart: true };

describe("island remote control", () => {
  const visibility = Object.assign(new EventTarget(), { hidden: false });
  const render = vi.fn();
  const stopListening = vi.fn();
  let observer: ReturnType<typeof watchRemote>;
  beforeEach(() => {
    vi.useFakeTimers();
    visibility.hidden = false;
    vi.stubGlobal("document", visibility);
    vi.mocked(listen).mockResolvedValue(stopListening);
    vi.mocked(invoke).mockResolvedValue(phone);
  });
  afterEach(async () => {
    observer?.dispose();
    await vi.advanceTimersByTimeAsync(0);
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("identifies a global stop when multiple devices are authorized", () => {
    const device = { name: "Mac", desktop: true, readOnly: false };
    const remote = { ...active, devices: [device, { ...device, desktopConnected: true }, { ...device, desktopUntil: 1 }] };
    const html = renderToStaticMarkup(<RemoteControl remote={remote} run={vi.fn()} />);
    expect(html).toContain("已授权 2 台");
    expect(html).toContain("停止全部远控并暂停自动开启");
  });

  it("reports actual remote connections separately from paired devices and unexpired grants", () => {
    const remote = { ...active, devices: [
      { name: "Android", desktop: true, readOnly: false, lastSeenAt: Date.now() },
      { name: "iOS", desktop: false, readOnly: true },
    ] };
    const view = () => renderToStaticMarkup(<DeviceShelf remote={remote} manage={vi.fn()} close={vi.fn()} />);
    expect(view()).toContain("远控已授权");
    expect(view()).toContain("最近活动");
    expect(view()).toContain("只读");
    expect(view()).not.toContain("远控已连接");
    Object.assign(remote.devices[0], { desktopConnected: true });
    expect(view()).toContain("远控已连接");
    Object.assign(remote.devices[0], { desktopUntil: Date.now() - 1 });
    expect(view()).not.toContain("远控已连接");
    expect(renderToStaticMarkup(<DeviceButton remote={remote} open toggle={vi.fn()} />)).toContain(">2<");
  });

  it("combines group and local entries without treating presence as remote access", () => {
    const group = { online: true, pending: false, members: [
      { name: "Phone A", pending: false, online: true, favorite: true, resumeMarker: "generation", localIndex: 0 }
    ] };
    const remote = { ...phone, group, devices: [{name:"Duplicate",desktop:false,readOnly:false}] };
    const view = () => renderToStaticMarkup(<DeviceShelf remote={remote}
      resume={vi.fn()} manage={vi.fn()} close={vi.fn()} />);
    expect(view()).toContain("Phone A");
    expect(view()).not.toContain("Duplicate");
    expect(view()).toContain("恢复远控");
    expect(view()).not.toContain("远控已连接");
    group.online = false;
    expect(view()).not.toContain("恢复远控");
  });

  it("offers management when the list is empty or an older backend has no device details", () => {
    const view = (devices?: []) => renderToStaticMarkup(
      <DeviceShelf remote={{...phone, devices}} manage={vi.fn()} close={vi.fn()} />
    );
    expect(view()).toContain("暂时无法读取设备");
    expect(view([])).toContain("生成二维码");
    expect(view([])).toContain("设备管理");
  });

  it("distinguishes gateway status from device access and offers setup without an eligible phone", () => {
    const view = (remote: typeof phone) => renderToStaticMarkup(<RemoteControl remote={remote} run={vi.fn()} />);
    expect(view({ ...phone, configured: false })).toContain("打开外网远控设置");
    expect(view(phone)).toContain("开启外网远控 60 分钟");
    expect(view(active)).toContain("停止远控并取消自动开启");
    expect(view(active)).toContain('aria-pressed="true"');
    expect(renderToStaticMarkup(<RemoteSignal remote={phone} />)).toBe("");
    expect(renderToStaticMarkup(<RemoteSignal remote={active} />)).toContain("远控已开启");
  });

  it("shows pause and resume for pairing-bound control without a 15-minute fallback", () => {
    const view = (enabled: boolean) => renderToStaticMarkup(<RemoteControl remote={{
      ...phone, trusted:true, active:enabled, autoStart:enabled, minutes:null,
    }} run={vi.fn()} />);
    expect(view(true)).toContain("暂停随时连接");
    expect(view(false)).toContain("恢复随时连接至配对到期");
    expect(view(false)).not.toContain("15 分钟");
  });

  it("coalesces event and hover refreshes and suspends polling when hidden", async () => {
    let done!: (remote: typeof phone) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { done = resolve; }));
    observer = watchRemote(render);
    expect(listen).toHaveBeenCalledWith("desktop-quick-changed", expect.any(Function), { target: "island" });
    observer.expand(true);
    vi.mocked(listen).mock.calls[0][1]({ event: "desktop-quick-changed", id: 1, payload: null });
    await vi.advanceTimersByTimeAsync(60000);
    expect(invoke).toHaveBeenCalledTimes(1);
    done(active);
    await vi.advanceTimersByTimeAsync(0);
    expect(render).toHaveBeenCalledExactlyOnceWith({ remote: phone });
    visibility.hidden = true;
    visibility.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(20000);
    expect(invoke).toHaveBeenCalledTimes(2);
    visibility.hidden = false;
    visibility.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(4000);
    expect(invoke).toHaveBeenCalledTimes(4);
    observer.dispose();
    await vi.advanceTimersByTimeAsync(50000);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect(stopListening).toHaveBeenCalledOnce();
  });

  it("does not duplicate transitions or overwrite stop with an old poll", async () => {
    let done!: (remote: typeof phone) => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { done = resolve; }));
    observer = watchRemote(render);
    const stop = observer.run("stop");
    await observer.run("stop");
    await stop;
    done(active);
    await vi.advanceTimersByTimeAsync(0);
    expect(invoke).toHaveBeenCalledWith("desktop_quick_control", { action: "stop" });
    expect(vi.mocked(invoke).mock.calls.map(([, args]) => args)).toEqual([{ action: "status" }, { action: "stop" }, { action: "status" }]);
    expect(render.mock.calls.some(([state]) => state.remote?.active)).toBe(false);
    vi.mocked(invoke).mockResolvedValueOnce(active);
    await observer.run("start");
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ remote: active, busy: false }));
  });

  it("shows a failed action, refreshes the state, and accepts a null settings response", async () => {
    observer = watchRemote(render);
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(invoke).mockRejectedValueOnce("Fail");
    await observer.run("start");
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ busy: false, failure: "Fail", remote: phone }));
    await vi.advanceTimersByTimeAsync(4100);
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ failure: undefined }));
    vi.mocked(invoke).mockResolvedValueOnce(null);
    await observer.run("settings");
    expect(render).toHaveBeenLastCalledWith(expect.objectContaining({ remote: phone }));
  });
});
