import "./portal-fixture";
import { afterEach, expect, it, vi } from "vitest";
import { api } from "../api";
import { invitation, targetOrigin } from "../connect-directory";
import { remoteFetch } from "../transport";

vi.mock("../transport", () => ({ remoteFetch: vi.fn() }));
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

it("preserves mixed-case invitations without accepting URLs or other fragments", () => {
  const code = "ABcd_0123456789-wxyzZQ";
  expect(invitation(code)).toBe(code);
  for (const value of [null, code.slice(1), code + "0", code + "#", "https://other/#connect=" + code]) {
    expect(invitation(value)).toBe("");
  }
});

it("accepts only clean HTTPS computer origins distinct from this computer", () => {
  const current = "https://paired.example";
  expect(targetOrigin(" https://MAC.example:443/ ", current)).toBe("https://mac.example");
  expect(targetOrigin("https://mac.example:8443", current)).toBe("https://mac.example:8443");
  for (const value of ["https://paired.example/", "https://user:pass@mac.example", "https://mac.example/#pair=abc",
    "https://mac.example/?token=q", "https://mac.example/x/..", "http://mac.example", "https://mac.example\\@attacker.example",
    "javascript:alert(1)", "//mac.example", "https://127.1", "https://mac.example\tname", "https://mac.example:65536"]) {
    expect(targetOrigin(value, current)).toBe("");
  }
});

it("binds Connect reads and writes to the same HTTPS pairing even when a direct channel exists", async () => {
  const http = vi.fn(async () => Response.json({ enabled: true }));
  vi.stubGlobal("fetch", http);
  await api("connect", undefined, "this-device");
  const command = { operation: "join", name: "Phone", code: "abc" };
  await api("connect", command, "this-device");
  expect(remoteFetch).not.toHaveBeenCalled();
  expect(http).toHaveBeenNthCalledWith(1, "/api/connect", expect.objectContaining({
    headers: { "X-Codex-Identity": "this-device" }, cache: "no-store", credentials: "same-origin", redirect: "error",
  }));
  expect(http).toHaveBeenNthCalledWith(2, "/api/connect", expect.objectContaining({
    headers: expect.objectContaining({ "X-Codex-Identity": "this-device", "X-Codex-Remote": "1" }),
    method: "POST", body: JSON.stringify(command),
  }));
});
