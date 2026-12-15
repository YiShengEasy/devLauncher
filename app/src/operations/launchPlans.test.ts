import { describe, expect, it } from "vitest";
import { canLaunch, nextLaunchPlan, projectPlans, workflowPorts, runTitle } from "./launchPlans";
import { checkedPorts, checkedServices, serviceState, type OperationsProject, type OperationsStatus } from "./model";
import { runDiagnosis } from "./runDiagnosis";

const project: OperationsProject = {
  id: "demo", name: "Demo", group: "test", color: "blue", favorite: false,
  workflowId: "unchanged", ports: [5173, 3000],
  launchPlans: [{ id: "local", name: "sl", target: { type: "local", plan: "sl", profile: "demo",
    catalog: "/work/demo/profiles.local.json", digest: "v1", config: "/work/demo/etc/dev.yaml" } }],
  services: [
    { name: "旧版", port: 5173, url: "" },
    { name: "数据库", port: 5432, url: "", checkOnly: true },
    { name: "后端", port: 8080, url: "", launch: { planId: "local", stepId: "api", worktree: "/work/demo" } },
  ],
};
const status: OperationsStatus = {
  projectId: "demo", nextPlanId: "original", checkedPlanId: "local", activeSessions: 1, ports: [{ port: 8080, reachable: true }],
  run: { id: "run", status: "succeeded", workflowName: "name", workflowId: "wf", trigger: "manual", startedAt: 1, steps: [] },
};

describe("project-scoped launch information", () => {
  it("offers only unique local checks from enabled steps and uses the actual workflow name", () => {
    const step = (host: string, port: number, enabled = true) => ({
      id: host, name: "service", enabled, delayMs: 0, condition: { type: "always" as const },
      action: { type: "url" as const, name: "service", target: "http://localhost" },
      completion: { type: "port_ready" as const, host, port, intervalMs: 100, timeoutMs: 5000 },
    });
    expect(workflowPorts({ id: "test", name: "test", enabled: true, description: "", failurePolicy: "stop",
      createdAt: "", updatedAt: "", steps: [
        step("localhost", 8080), step("127.0.0.1", 8080), step("example.com", 443), step("localhost", 8000, false),
      ] })).toEqual([8080]);
    expect(runTitle({ ...status.run!, operationsLaunch: { projectId: "demo", planId: "original", name: "legacy" } })).toBe("name");
  });

  it("keeps active services and shared dependencies apart from the next selection", () => {
    expect(projectPlans(project).map(p => p.id)).toEqual(["original", "local"]);
    expect(canLaunch(nextLaunchPlan(project, "local"), [])).toBe(true);
    expect(canLaunch(nextLaunchPlan(project, "another"), [])).toBe(false);
    expect(checkedServices(project, status).map(s => s.port)).toEqual([5432, 8080]);
    expect(checkedPorts(project, status)).toEqual([]);
    expect(checkedServices(project).map(s => s.port)).toEqual([5173, 5432]);
    expect(checkedPorts(project)).toEqual([5173, 3000]);
  });
  it("does not turn a reachable port with bad or unknown ownership green", () => {
    expect(serviceState({ ...status, readiness: "failed" })).toBe("unhealthy");
    expect(serviceState({ ...status, readiness: "unknown" })).toBe("unknown");
    expect(serviceState({ ...status, readiness: "ready", activeSessions: 0 })).toBe("unknown");
  });
  it("copies only structured failure evidence and identifiers to the AI handoff", () => {
    const diagnosis = runDiagnosis({ ...status.run!, status: "failed", workflowName: "private name",
      operationsLaunch: { projectId: "demo", planId: "local", name: "private plan" },
      steps: [{ name: "private script", stepId: "api", status: "failed", message: "private message", output: "private token",
        failure: { code: "SERVICE_UNHEALTHY", port: 8080, statusCode: 503 } }] });
    expect(diagnosis).toContain('"runId":"run"');
    expect(diagnosis).toContain("8080");
    expect(diagnosis).toContain("HTTP 503");
    expect(diagnosis).not.toContain("private");
  });
});
