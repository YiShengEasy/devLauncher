import { describe, expect, it } from "vitest";
import { snapshotText, runningDuration } from "./logText";
const encode = (text: string) => btoa(String.fromCharCode(...new TextEncoder().encode(text)));
describe("operations terminal snapshots", () => {
  it("decodes UTF-8 and removes terminal formatting without erasing other services", () => {
    expect(snapshotText(encode("\x1b[2J\x1b[32m前端就绪\x1b[0m\r\n后端就绪"))).toBe("前端就绪\n后端就绪");
  });
  it("removes OSC title and hyperlink framing while keeping log contents", () => {
    expect(snapshotText(encode("\x1b]0;title\x07one\x1b]8;;http://localhost\x1b\\link\x1b]8;;\x1b\\two"))).toBe("onelinktwo");
  });
  it("does not reset uptime after 24 hours", () => {
    expect(runningDuration(0, 90061000)).toBe("25:01:01");
    expect(runningDuration(2000, 1000)).toBe("00:00:00");
    expect(runningDuration(undefined)).toBe("—");
  });
});
