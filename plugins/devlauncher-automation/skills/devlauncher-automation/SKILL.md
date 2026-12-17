---
name: devlauncher-automation
description: Use the DevLauncher Automation MCP tools to manage workflows, prepare or restart a project's environment, inspect readiness, or diagnose a failed run by project or run ID.
---

# DevLauncher Automation

Use the MCP tools instead of editing `keyboard.yaml` directly.

For creation or updates:

1. Call `devlauncher_get_capabilities`.
2. Call `devlauncher_list_workflows` and retain the returned revision.
3. Call `devlauncher_preview_workflow` with the complete draft.
4. Explain validation errors or high-risk findings before mutation.
5. Call `devlauncher_apply_workflow` with the exact previewed workflow and current revision.
6. If requested, call `devlauncher_bind_workflow` using the revision returned by apply.

Use stable workflow and step IDs when updating. Never put passwords, tokens,
cookies, private key bodies, or authorization headers in a workflow. Store
credentials in the operating system credential store.

Completion rules are explicit:

- `action_resolved`: the launcher action returned successfully.
- `process_started`: the launched app remained alive for the stabilization period.
- `process_exit`: a managed script exited with an allowed code.
- `port_ready`: a TCP connection succeeded before timeout.
- `timer`: the configured duration elapsed.
- `manual`: DevLauncher waits for the user to confirm.

An apply operation saves configuration but never executes the workflow.

For Operations Desktop environment requests, use `devlauncher_list_operations_projects`
to match the named project and one of its bound plans. Ask which candidate to use
if a name matches several projects or plans. For “切到测试”, call
`devlauncher_select_operations_plan` with the project ID, plan ID and current
revision. For “用测试环境启动”, pass that plan ID to the project start tool.
Restart only when requested. On a stale revision, fetch the list again and
verify the same binding. Report an unavailable binding to the user.

## Prepare an environment

For “准备环境”, use `devlauncher_prepare_operations_project` with `projectId`,
the current `nextPlanId` as `planId`, and `revision` as `expectedRevision`.
Preparation can execute the bound workflow. Confirm that the requested scope
covers its effects, especially if a plan includes deployment. For “重启当前环境”,
omit `planId` to preserve the running plan. Supply a different plan only for an
explicit environment switch. Review any `LAUNCH_CHANGED` result before retrying.

## Diagnose and verify

1. For “查这次失败”, call `devlauncher_get_run_diagnostics` with the provided
   `runId`, including IDs returned by failed preflight checks.
   For “查这个项目最近的失败”, pass its Operations `projectId` and `failedOnly: true`.
   Disambiguate projects before choosing a run. Diagnostics work offline.
2. Report the run number, plan and failing step with the available structured
   exit code or probe result. Treat missing evidence as unknown. A diagnostic
   request alone does not authorize startup or repair.
3. For current state, call `devlauncher_get_operations_status`. Distinguish
   `latestAttempt.runId` from `activeRunId`. Quote live readiness with its
   `checkedPlanId` and time. If `configVerified` is false, mention that a reused
   external service's actual configuration remains unverified.
4. After an authorized retry, compare the original and new run IDs, project,
   plan, worktree and recipe fingerprints. Report any differences and verify
   live readiness before stating that the service recovered.
