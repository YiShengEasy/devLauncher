import { describe, expect, it } from "vitest";
import { canStop, healthSummary, parsePorts, projectVisitUrl, serviceState, validateHealth, type OperationsProject, type OperationsStatus } from "./model";
import type { WorkflowRun } from "@/types/actions";
const status = (phase: WorkflowRun["status"], activeSessions = 0): OperationsStatus => ({
  projectId: "p", activeSessions, ports: [], run: { id: "r", workflowId: "w", workflowName: "w", startedAt: 1, trigger: "manual", status: phase, steps: [] },
});
describe("operations service state", () => {
  it("visits the active environment when two launch plans use different web ports", () => {
    const project: OperationsProject = {
      id: "p", name: "web", workflowId: "w", group: "", favorite: false, color: "blue", ports: [],
      url: "http://localhost:5175", defaultPlanId: "dev",
      launchPlans: [{ id: "dev", name: "dev", target: { type: "local", profile: "web", plan: "dev", catalog: "/plans", digest: "abc" } }],
      services: [
        { name: "Web", port: 5173, url: "http://localhost:5173" },
        { name: "Dev", port: 5175, url: "http://localhost:5175", launch: { planId: "dev", stepId: "web", worktree: "/src" } },
        { name: "Database", port: 9000, url: "http://localhost:9000", checkOnly: true },
      ],
    };
    const running = { ...status("running"), checkedPlanId: "original", nextPlanId: "dev" };
    expect(projectVisitUrl(project)).toBe(project.url);
    expect(projectVisitUrl(project, running)).toBe("http://localhost:5173");
    expect(projectVisitUrl({ ...project, url: "https://example.org" }, running)).toBe("https://example.org");
    expect(projectVisitUrl({ ...project, services: project.services!.slice(1) }, running)).toBeUndefined();
  });
  it("does not call a completed workflow a healthy service", () => {
    expect(serviceState(status("succeeded"))).toBe("completed");
    expect(serviceState({ ...status("succeeded"), ports: [{ port: 80, reachable: false }] })).toBe("unhealthy");
  });
  it("keeps an older live run controllable while flagging the latest failure", () => {
    const live = status("succeeded", 1);
    const latestAttempt = { ...status("failed").run!, id: "new", startedAt: 2 };
    expect(serviceState({ ...live, latestAttempt })).toBe("unhealthy");
    expect(canStop({ ...live, latestAttempt })).toBe(true);
  });
  it("requires an owned session to identify a running service", () => {
    expect(serviceState({ ...status("succeeded"), ports: [{ port: 80, reachable: true }] })).toBe("unknown");
    expect(serviceState(status("succeeded", 2))).toBe("running");
    expect(canStop(status("succeeded", 2))).toBe(true);
    expect(canStop(status("cancelled"))).toBe(false);
  });
  it("validates port lists without silently dropping bad input", () => {
    expect(parsePorts("5173, 8888，5173")).toEqual([5173, 8888]);
    expect(() => parsePorts("3000,bad")).toThrow();
    expect(() => parsePorts("65536")).toThrow();
    expect(parsePorts("")).toEqual([]);
  });
  it("flags failed HTTP probes even when the process and port are alive", () => {
    const live = { ...status("succeeded", 1), ports: [{ port: 3000, reachable: true }], services: [{ serviceId: "web", port: 3000, mode: "http" as const, healthy: false, checkedAt: 1, latencyMs: 10, statusCode: 503, message: "HTTP 503" }] };
    expect(serviceState(live)).toBe("unhealthy");
    expect(canStop(live)).toBe(true);
    expect(serviceState({ ...live, activeSessions: 0 })).toBe("unknown");
  });
  it("does not treat missing probes or an empty result as healthy", () => {
    const project: OperationsProject = { id: "p", name: "web", workflowId: "w", group: "dev", favorite: false, color: "blue", ports: [], services: [{ id: "web", name: "Web", port: 3000, url: "", health: { protocol: "http", path: "/health", expectedStatus: 200, timeoutMs: 1000 } }] };
    expect(healthSummary(project, { ...status("succeeded"), ports: [] }).text).toBe("待检查");
    const live = { ...status("succeeded", 1), ports: [{ port: 3000, reachable: true }] };
    expect(healthSummary(project, live).healthy).toBe(false);
    expect(healthSummary(project, { ...live, services: [{ serviceId: "web", port: 3000, mode: "http", healthy: true, checkedAt: 1, latencyMs: 1, statusCode: 200, message: "HTTP 200", configuration: project.services![0].health }] }).text).toBe("HTTP 检查通过");
    expect(healthSummary(project, { ...live, services: [{ serviceId: "web", port: 3000, mode: "tcp", healthy: true, checkedAt: 1, latencyMs: 1, message: "端口可用" }] }).text).toBe("待检查");
    expect(healthSummary(project, { ...live, services: [{ serviceId: "web", port: 3000, mode: "http", healthy: true, checkedAt: 1, latencyMs: 1, statusCode: 200, message: "HTTP 200", configuration: { ...project.services![0].health!, path: "/old" } }] }).text).toBe("待检查");
    expect(healthSummary({ ...project, services: [{ ...project.services![0], health: null }] }, live).text).toBe("端口可用");
  });
  it("validates HTTP health configuration before saving", () => {
    const h = { protocol: "http" as const, path: "/ready?brief=1", expectedStatus: 200, timeoutMs: 2000 };
    expect(() => validateHealth(h)).not.toThrow();
    for (const path of ["https://elsewhere/", "//elsewhere/", "/\\elsewhere/", "/health#fragment", "/health\r\nHost: x"]) expect(() => validateHealth({ ...h, path })).toThrow();
    expect(() => validateHealth({ ...h, timeoutMs: 50 })).toThrow();
    expect(() => validateHealth({ ...h, expectedStatus: 199 })).toThrow();
  });
});
