import { describe, expect, it, vi } from "vitest";
import { normalizeConfig, toRawConfig } from "@/api/config";
import { BUILTIN_REGISTRY, findPlugin } from "@/builtins/_registry";
import { BUILTIN_FEATURES, type Action } from "@/types/actions";
import { buildBuiltinActionRecords, buildKeyboardActionRecords, mergeActionRecords, searchActionRecords, type LauncherActionRecord } from "./actionIndex";
import { executeAction, executeKeyboardAction, executeLauncherAction } from "./actionExecutor";

describe("actionExecutor", () => {
  it("runs from the script directory when a hot-reloaded UI meets an older native app", async () => {
    const invoke = vi.fn().mockRejectedValueOnce("Command execute_keyboard_file not found");
    const action: Action = { type: "file", name: "Build", target: "/tmp/a b/it's here/build-win-lite.sh" };
    await executeKeyboardAction(action, { invoke });
    expect(invoke).toHaveBeenLastCalledWith("terminal_run", {
      cmd: `cd -- '/tmp/a b/it'"'"'s here' && if [ -x './build-win-lite.sh' ]; then './build-win-lite.sh'; else /bin/bash -- './build-win-lite.sh'; fi`,
    });
    invoke.mockClear().mockRejectedValueOnce("failed to open terminal");
    await expect(executeKeyboardAction(action, { invoke })).rejects.toBe("failed to open terminal");
    expect(invoke).toHaveBeenCalledTimes(1);
    invoke.mockClear();
    const document = { ...action, target: "/tmp/readme.txt" };
    await executeKeyboardAction(document, { invoke });
    expect(invoke.mock.calls).toEqual([["execute_action", { action: document }]]);
  });

  it("routes saved keyboard files through the same handler on click and in search", async () => {
    const invoke = vi.fn();
    const action: Action = { type: "file", name: "Run", target: "/tmp/run me.sh" };
    const config = normalizeConfig({ pages: [{ name: "Tools", keys: { Q: action } }] });
    const [binding] = buildKeyboardActionRecords(config);
    await executeKeyboardAction(binding.action!, { invoke });
    await executeLauncherAction(binding, { invoke });
    await executeAction(action, { invoke });
    expect(invoke.mock.calls).toEqual([
      ["execute_keyboard_file", { target: action.target }],
      ["execute_keyboard_file", { target: action.target }],
      ["execute_action", { action }],
    ]);
  });

  it("opens a plan preview without starting it, and gives historical runs priority", async () => {
    const invoke = vi.fn();
    const record: LauncherActionRecord = {
      id: "project:demo", title: "Demo", keywords: [], source: "project",
      actionKind: "open-project", projectId: "demo", planId: "staging",
    };
    await executeLauncherAction(record, { invoke });
    await executeLauncherAction({ ...record, runId: "old" }, { invoke });
    expect(invoke.mock.calls).toEqual([
      ["show_operations_window", { projectId: "demo", planId: "staging" }],
      ["show_operations_window", { projectId: "demo", runId: "old" }],
    ]);
  });

  it("preserves retired bindings but skips them in search and execution", async () => {
    const action = JSON.parse('{"type":"builtin","feature":"projectcanvas","name":"Canvas"}') as Action;
    const config = normalizeConfig({ pages: [{ name: "工具", keys: { C: action } }] });
    expect(buildKeyboardActionRecords(config)).toEqual([]);
    expect(toRawConfig(config).pages[0].keys.C).toEqual(action);
    const invoke = vi.fn();
    await expect(executeAction(action, { invoke })).rejects.toThrow("重新绑定");
    expect(invoke).not.toHaveBeenCalled();
  });

  it("routes Remote Office and its aliases to a single QR pairing window", async () => {
    const { id } = BUILTIN_FEATURES.remotedesk;
    expect(findPlugin(id)?.manifest).toEqual(BUILTIN_FEATURES.remotedesk);
    expect(findPlugin("codexremote")).toBeUndefined();
    const records = buildBuiltinActionRecords(BUILTIN_REGISTRY.map(item => item.manifest));
    const invoke = vi.fn().mockResolvedValue(undefined);
    for (const query of ["远程办公", "Remote Office", "Codex", "Codex Remote", "Codex 远程访问", "远程访问",
      "手机配对", "手机互传", "文件互传", "File transfer", "远程桌面", "Remote Desktop", "二维码", "扫码即远控", "扫码即远程"]) {
      const { record } = searchActionRecords(records, query)[0];
      expect(record).toMatchObject({ id: "builtin:remotedesk", title: "远程办公", builtinFeature: id });
      await executeLauncherAction(record, { invoke });
      expect(invoke).toHaveBeenLastCalledWith("toggle_remotedesk_window");
    }
    for (const query of ["RDP", "连接电脑", "共享本机"]) {
      expect(searchActionRecords(records, query).some(({ record }) => record.builtinFeature === id)).toBe(false);
    }
  });

  it("keeps old Codex shortcuts executable while folding both sets of keys and recents into one result", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const action: Action = { type: "builtin", name: "我的会话", feature: "codexremote" };
    const remote: Action = { type: "builtin", name: "远程桌面", feature: "remotedesk" };
    const saved = toRawConfig({
      pages: [{ name: "工具", keys: { C: { action }, D: { action: remote } } }],
    });
    const bindings = buildKeyboardActionRecords(normalizeConfig(saved));
    expect(bindings[0]).toMatchObject({ keyId: "C", action, builtinFeature: "remotedesk" });
    await executeAction(action, { invoke });
    await executeLauncherAction(bindings[0], { invoke });
    await executeLauncherAction(bindings[1], { invoke });
    expect(invoke.mock.calls).toEqual(Array(3).fill(["toggle_remotedesk_window"]));
    expect(bindings.map(item => item.title)).toEqual(["我的会话", "远程办公"]);
    expect(toRawConfig(normalizeConfig(saved)).pages).toEqual(saved.pages);
    const records = mergeActionRecords(buildBuiltinActionRecords([BUILTIN_FEATURES.remotedesk]), bindings,
      [{ id: "builtin:codexremote", title: "Codex 远程访问", lastUsedAt: 123 }]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ id: "builtin:remotedesk", bindings: ["工具 / C", "工具 / D"], lastUsedAt: 123 });
    for (const query of ["工具 / C", "我的会话", "工具 / D"]) {
      expect(searchActionRecords(records, query)[0].record.title).toBe("远程办公");
    }
  });

  it("keeps screenshot and recorder bindings distinct and opens controls before recording", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const screenshot: Action = { type: "builtin", name: "截图", feature: "screenshot" };
    const recorder: Action = { type: "builtin", name: "录屏", feature: "screenrecord" };
    const records = buildKeyboardActionRecords({
      pages: [{ name: "工具", keys: { Q: { action: screenshot }, W: { action: recorder } } }],
    });
    await executeAction(screenshot, { invoke });
    await executeAction(recorder, { invoke });
    for (const record of records) await executeLauncherAction(record, { invoke });
    expect(invoke.mock.calls).toEqual([
      ["toggle_screenshot_window"], ["toggle_screenrecord_window"],
      ["toggle_screenshot_window"], ["toggle_screenrecord_window"],
    ]);
  });

  it("toggles builtin actions when executing a direct action", async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const action: Action = { type: "builtin", name: "剪切板", feature: "clipboard" };

    await executeAction(action, {
      invoke: async (command, args) => {
        calls.push([command, args]);
      },
    });

    expect(calls).toEqual([["show_clipboard_window", undefined]]);
  });

  it("opens the project task builtin through its native window command", async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const action: Action = { type: "builtin", name: "项目任务", feature: "projecttasks" };

    await executeAction(action, {
      invoke: async (command, args) => {
        calls.push([command, args]);
      },
    });

    expect(calls).toEqual([["toggle_projecttasks_window", undefined]]);
  });

  it("uses execute_action for non-builtin direct actions", async () => {
    const calls: Array<[string, Record<string, unknown> | undefined]> = [];
    const action: Action = { type: "url", name: "Docs", target: "https://example.com" };

    await executeAction(action, {
      invoke: async (command, args) => {
        calls.push([command, args]);
      },
    });

    expect(calls).toEqual([["execute_action", { action }]]);
  });

  it("opens plugin actions through the plugin window command", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);

    await executeAction(
      {
        type: "plugin",
        name: "Open Hello",
        pluginId: "devlauncher.tools.hello",
        actionId: "open",
      },
      { invoke },
    );

    expect(invoke).toHaveBeenCalledWith("open_plugin_window", {
      pluginId: "devlauncher.tools.hello",
      actionId: "open",
    });
  });

  it("starts workflow actions through the workflow engine", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);

    await executeAction(
      {
        type: "workflow",
        name: "Start project",
        workflowId: "workflow-start-project",
      },
      { invoke },
    );

    expect(invoke).toHaveBeenCalledWith("run_workflow", {
      workflowId: "workflow-start-project",
    });
  });

  it("executes normal actions through execute_action", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const record: LauncherActionRecord = {
      id: "keyboard:0:Q",
      title: "VS Code",
      source: "keyboard",
      actionKind: "execute-action",
      action: { type: "app", name: "VS Code", target: "C:/Code/Code.exe" },
      keywords: ["vs code"],
    };

    await executeLauncherAction(record, { invoke });

    expect(invoke).toHaveBeenCalledWith("execute_action", { action: record.action });
  });

  it("executes builtin records through the matching toggle command", async () => {
    const invoke = vi.fn().mockResolvedValue(undefined);
    const record: LauncherActionRecord = {
      id: "builtin:json",
      title: "JSON",
      source: "builtin",
      actionKind: "toggle-builtin",
      builtinFeature: "json",
      keywords: ["json"],
    };

    await executeLauncherAction(record, { invoke });

    expect(invoke).toHaveBeenCalledWith("toggle_json_helper_window");
  });
});
