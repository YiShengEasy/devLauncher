import assert from "node:assert/strict";
import { test } from "node:test";

test("bundled LAN and preview pages never request external ICE services", async t => {
  const fetch = t.mock.method(globalThis, "fetch", () => { throw Error("Unexpected request"); });
  for (const configured of [false, true]) {
    globalThis.location = new URL("https://192.168.1.20:47831");
    if (configured) globalThis.devLauncherServer = {
      origin: "https://remote.example.org", publicIP: "203.0.113.7", turnHost: "turn.example.org",
    };
    const { iceConfig, turnConfig } = await import("../public/desktop/lan.js?configured=" + configured);
    assert.deepEqual(iceConfig(true).iceServers, []);
    assert.deepEqual(iceConfig(true, {urls:["turn:other.invalid"]}).iceServers, []);
    await assert.rejects(turnConfig("phone", new AbortController().signal), /TURN unavailable/);
    assert.equal(fetch.mock.callCount(), 0);
  }
});
