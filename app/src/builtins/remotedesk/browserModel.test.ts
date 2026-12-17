import { describe, expect, it } from "vitest";
import { shareAddresses, viewerUrl, type HostStatus } from "./browserModel";

const token = "ABCDEFghijklmnopqrstuvwxyZ-_0123";
const host: HostStatus = {
  running: true, connections: 0, pin: "012345", token, port: 20345,
  local_ip: "192.168.0.2", addresses: ["10.0.0.7", "192.168.0.2", "127.0.0.1"], error: null,
};

describe("browser desktop addresses", () => {
  it.each([
    ["192.168.0.2:20345", "http://192.168.0.2:20345/"],
    ["ws://my-pc:20345/", "http://my-pc:20345/"],
    ["wss://example.com", "https://example.com/"],
    ["http://[fd00::1]:20345", "http://[fd00::1]:20345/"],
    [` https://example.com/#${token} `, `https://example.com/#${token}`],
  ])("opens %s as a browser URL", (value, url) => {
    expect(viewerUrl(value)?.href).toBe(url);
  });

  it.each([
    "", "not a url", "file:///tmp", "tauri://app", "javascript:alert(1)",
    "http://a@evil.com/", "http://a\n.b/", "https://example.com:0", "host:65536",
    "http://a\\b", "http://a?pin=123456", "http://a/#bad", "https://example.com/path",
  ])("rejects malformed or non-viewer addresses (%s)", value => {
    expect(viewerUrl(value)).toBeNull();
  });

  it("keeps the bound port, deduplicates interfaces and excludes loopback", () => {
    const origins = shareAddresses(host, null).map(item => item.value);
    expect(origins).toEqual(["http://192.168.0.2:20345", "http://10.0.0.7:20345"]);
    expect(shareAddresses({ ...host, local_ip: "127.0.0.1", addresses: [] }, null)).toEqual([]);
  });

  it("accepts an HTTPS ngrok origin without credentials", () => {
    expect(shareAddresses(host, "https://desk.example.com/")[0].value).toBe("https://desk.example.com");
    for (const unsafe of ["http://desk.example.com", "wss://desk.example.com", `https://desk.example.com/#${token}`]) {
      expect(shareAddresses(host, unsafe)).toEqual(shareAddresses(host, null));
    }
  });
});
