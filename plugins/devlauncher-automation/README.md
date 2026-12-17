# DevLauncher Automation Codex Plugin

This local Codex plugin exposes MCP tools for creating and binding DevLauncher
workflows without editing YAML. It also provides read-only project discovery,
project-task reference preview, sanitized run-history tools, and Operations
Desktop project control through a running DevLauncher instance.

## Requirements

- DevLauncher repository checkout or a packaged `devlauncherctl` binary.
- Node.js and Rust/Cargo available on PATH for repository development.
- Start a new Codex task after plugin installation.

## Safety

- Preview is read-only.
- Project tools never return absolute project paths, full commands, terminal
  output, or configuration contents.
- Operations Desktop controls act on configured project IDs through the running
  app. A bound plan can execute scripts, tasks and remote deployment steps.
  Check its scope before preparing, starting or restarting an environment.
- List Operations Desktop projects first. Control tools require its current
  configuration revision and reject stale requests.
- The app publishes an ephemeral loopback port and a private discovery token.
  The control listener accepts only authenticated local requests.
- Apply uses configuration revision checks and never executes a workflow.
- Secret-like fields are rejected.
- Delete and unbind tools are marked destructive.
- The Rust helper validates and atomically writes the same `keyboard.yaml`
  consumed by DevLauncher.
- Read-only project calls append a sanitized local audit record containing the
  tool name, project ID when available, time, risk class, and result code.

Set `DEVLAUNCHER_CONFIG_PATH` to test against an isolated configuration.
Set `DEVLAUNCHER_CTL` to a packaged `devlauncherctl` executable.

## Operations Desktop

Use `devlauncher_list_operations_projects` to obtain project IDs and the
current revision. `devlauncher_get_operations_status` reads one project's
run/session/port state. `devlauncher_start_operations_project`,
`devlauncher_stop_operations_project`, and
`devlauncher_restart_operations_project` take `projectId` and
`expectedRevision`. These controls require an open DevLauncher instance.

A project can bind named environments to a workflow and optional configuration,
a discovered package/Runme task and saved arguments, or a reviewed local launch
plan imported on macOS. Manage these in the
Operations Desktop project editor under **环境启动方案**. The list tool returns
each plan's ID and name. Use `devlauncher_select_operations_plan` for a
selection-only request. Start and restart also accept an explicit `planId`.
A selection applies to the next successful launch in the running app. The saved
default stays available for subsequent launches. Status and run history include
the environment name captured when the run started.

Use `devlauncher_prepare_operations_project` with the listed `projectId`,
`nextPlanId` as `planId`, and `revision` as `expectedRevision`. Preparation
checks dependencies and can execute the bound workflow. A check-only dependency
must be healthy and stays under its original owner's control. Restart without
`planId` preserves the active plan. If its launch inputs have changed, review
the updated binding before explicitly selecting a restart target.

## Diagnose a failed launch

`devlauncher_get_run_diagnostics` reads local history even when the desktop
app is closed. Pass a run number from the project workbench or an unsuccessful
preflight response. To locate a project's latest failure, use its Operations
project ID and set `failedOnly` to true.

| Request arguments | Returned record |
| --- | --- |
| `{"runId":"run-42"}` | That exact attempt |
| `{"projectId":"api"}` | Latest attempt, including a preflight rejection |
| `{"projectId":"api","failedOnly":true}` | Latest failed or interrupted attempt |
| `{"projectId":"api","runId":"run-42"}` | Exact attempt if both identifiers match |

Use `steps[].failure` and `steps[].summary` to report the failing step,
exit code, port or HTTP result where available. The response excludes raw
terminal output, command text and configuration paths. Treat missing fields
in older records as unknown. `RUN_NOT_FOUND` means no saved record matched.
The equivalent CLI reads the same JSON arguments from standard input via
`devlauncherctl run-diagnostics`.

Check `activeRunId` and `latestAttempt.runId` separately. A failed attempt
can leave a previous instance running. Current probe results refer to
`checkedPlanId` at `checkedAt`. A successful workflow alone cannot establish
service readiness. `configVerified: false` indicates that an externally managed
service was reused and its actual configuration remains unverified.

When comparing a retry with the original failure, record both run numbers and
compare `projectId`, `planId`, `worktreeId` and `recipeRevision`. The last
two fields fingerprint the configured locations and execution inputs. Files
can still change in place. Check the live services before reporting recovery.
