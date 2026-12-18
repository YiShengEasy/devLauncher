import { afterEach, expect, it, vi } from "vitest";
import { monitor } from "../transport";

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function start(guest = false, directAvailable?: boolean) {
  vi.useFakeTimers();
  vi.stubGlobal("window", Object.assign(new EventTarget(), { setInterval, clearInterval, setTimeout, clearTimeout }));
  vi.stubGlobal("document", Object.assign(new EventTarget(), { hidden: false }));
  vi.stubGlobal("navigator", {});
  const create = vi.fn();
  vi.stubGlobal("RTCPeerConnection", class {
    constructor() { create(); throw new Error("simulate unsupported WebRTC"); }
  });
  const ping = vi.fn(async () => ({ ok: true, json: async () => ({ route: "public", directAvailable }) }));
  vi.stubGlobal("fetch", ping);
  stop = monitor("phone", "public", guest, vi.fn(), vi.fn());
  return { create, ping, install: () => { directAvailable = true; } };
}

it("uses only HTTPS until a heartbeat announces the optional component", async () => {
  const { create, ping, install } = start(false, false);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(create).not.toHaveBeenCalled();
  expect(ping).toHaveBeenCalledTimes(6);
  install();
  await vi.advanceTimersByTimeAsync(8_000);
  expect(create).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(8_000);
  expect(create).toHaveBeenCalledTimes(1);
  expect(ping).toHaveBeenCalledTimes(8);
});

it("preserves negotiation with servers that only return the route", async () => {
  const { create } = start();
  await vi.advanceTimersByTimeAsync(0);
  expect(create).toHaveBeenCalledTimes(1);
});

it("does not negotiate a direct channel for guest devices", async () => {
  const { create } = start(true, true);
  await vi.advanceTimersByTimeAsync(32_000);
  expect(create).not.toHaveBeenCalled();
});
