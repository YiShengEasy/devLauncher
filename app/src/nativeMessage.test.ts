import { expect, it } from "vitest";
import { nativeMessage } from "./nativeMessage";
import messages from "./nativeMessages.json";

it("preserves native values, paths and unknown diagnostics", () => {
  expect(nativeMessage("无法读取 /项目/a@b：EACCES", "en")).toBe("Cannot read /项目/a@b: EACCES");
  expect(nativeMessage("端口 8080 被占用，已保留原进程", "en")).toBe("Port 8080 busy. Existing process retained.");
  expect(nativeMessage("外部错误", "en")).toBe("外部错误");
  expect(nativeMessage("连接已删除，请重新选择", "zh")).toBe("连接已删除，请重新选择");
});

it("keeps the number of diagnostic parameters", () => {
  for (const [source, translation] of Object.entries(messages)) {
    expect(translation.split("@").length, source).toBe(source.split("@").length);
  }
});
