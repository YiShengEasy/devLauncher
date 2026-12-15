# DevLauncher Pet MCP

DevLauncher provides a local MCP server that lets Codex update the desktop pet.

## Tools

- `pet_set_status`: set `idle`, `thinking`, `working`, `waiting`, `success`, `error`, or `disconnected`.
- `pet_notify`: show a short notification and map its level to a pet status.

## Status Semantics

Use `waiting` when Codex is blocked on the user, including permission prompts, plugin install approval, destructive command approval, GUI launch approval, clarification, or an explicit choice. While an approval prompt is open, the pet should show waiting/待批准 rather than working/执行中.

## Codex Config

Add a stdio MCP server that runs:

```bash
node /path/to/devLauncher/mcp/devlauncher-pet-mcp.mjs
```

## Codex Plugin Install

This repository also includes a Codex plugin package:

```text
plugins/devlauncher-pet
```

After cloning the GitHub repository, add the repository root as a local Codex plugin marketplace and install the plugin:

```bash
cd /path/to/devLauncher
codex plugin marketplace add "$PWD"
codex plugin add devlauncher-pet@devlauncher
```

Start a new Codex thread after installation so the `pet_set_status` and `pet_notify` MCP tools are loaded.

The server writes events to the DevLauncher app data inbox. On macOS it writes both the release and development inboxes by default:

```text
~/Library/Application Support/com.yisheng.app/pet-mcp-events.jsonl
~/Library/Application Support/com.yisheng.devlauncher.dev/pet-mcp-events.jsonl
```

You can override it:

```bash
DEVLAUNCHER_PET_MCP_INBOX=/absolute/path/pet-mcp-events.jsonl node /path/to/devLauncher/mcp/devlauncher-pet-mcp.mjs
```

## Usage Requirements

In DevLauncher settings, enable:

```text
入口 -> 桌面宠物 -> Codex 联动
```

The pet starts hidden by default. Use Option+P on macOS or Ctrl+Alt+P on Windows/Linux to show it, or enable `启动时显示桌宠` in the same section. The pet reads MCP events while visible with Codex integration enabled.

Pet summary bubbles can be marked as read by clicking the bubble. This hides the current summary while leaving the status badge visible.

## Fallback Script

If a Codex thread has not refreshed its MCP tools yet, use the local fallback script:

```bash
node /path/to/devLauncher/scripts/pet-status.mjs working "正在处理：测试 MCP"
```

Supported statuses:

```text
idle thinking working waiting success error disconnected
```

The script writes to the same event inbox as the MCP server.
