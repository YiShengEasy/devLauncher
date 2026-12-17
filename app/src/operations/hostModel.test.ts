import { describe, expect, it } from "vitest";
import { EMPTY_HOST_CATALOG, sameSshTarget, saveHostProfile, type HostProfile } from "./hostModel";

const profile: HostProfile = { id: "host-1", name: "Test", environment: "test", target: { host: "example.test", user: "operator", port: 22, identityFile: null } };
describe("saved SSH hosts", () => {
  it("adds then updates in place without reordering or changing revision", () => {
    const first = saveHostProfile(EMPTY_HOST_CATALOG, profile);
    const second = saveHostProfile(first, { ...profile, id: "host-2" });
    const updated = saveHostProfile(second, { ...profile, name: "Renamed" });
    expect(updated.profiles.map((p) => p.id)).toEqual(["host-1", "host-2"]);
    expect(updated.profiles[0].name).toBe("Renamed");
    expect(first.profiles[0].name).toBe("Test");
    expect(updated.revision).toBe(0);
    expect(EMPTY_HOST_CATALOG.profiles).toEqual([]);
  });
  it("detects target changes including keys and ports", () => {
    expect(sameSshTarget(profile.target, { ...profile.target, host: " example.test ", identityFile: "" })).toBe(true);
    for (const changed of [{ port: 2222 }, { host: "other.test" }, { user: "root" }, { identityFile: "/key" }]) {
      expect(sameSshTarget(profile.target, { ...profile.target, ...changed })).toBe(false);
    }
  });
});
