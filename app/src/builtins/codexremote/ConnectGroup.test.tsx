import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ConnectGroup, approvedHandoff, inviteLink, routeRows, type Group } from "./ConnectGroup";
vi.mock("@/i18n", () => ({ t: (_zh: string, en: string) => en }));
const member = { id: "abc", name: "MacBook", pending: true, owner: false,
  expiresAt: 1000, online: true, lastSeen: 0, favorite: false };
const view = (group: Group) => renderToStaticMarkup(<ConnectGroup group={group}
  send={vi.fn()} now={100} origin="https://phone.example" />);

describe("Connect group", () => {
  it("builds same-origin links with a valid single-use code only in the fragment", () => {
    const code = "ab_CD-".repeat(3) + "12XY";
    expect(inviteLink("https://phone.example/x?unused=1", code)).toBe("https://phone.example/#connect=" + code);
    expect(inviteLink("http://phone.example", code)).toBeUndefined();
    expect(inviteLink("https://phone.example", code + "#")).toBeUndefined();
  });
  it("limits invitations and approval to the owner and omits expired records", () => {
    const group = { enabled: true, online: true, owner: true, devices: [member] };
    expect(view(group)).toContain("Invite device");
    expect(view(group)).toContain("Approve");
    expect(view({ ...group, owner: false })).not.toContain("Approve");
    expect(view({ ...group, devices: [{...member, expiresAt: 100}] })).not.toContain("MacBook");
  });
  it("keeps persistent invitation controls private to supported owners", () => {
    const owner = { enabled:true, online:true, owner:true, joinEnabled:true, renewable:true,
      devices:[{...member, localId:"paired", pending:false, approver:false}] };
    expect(view(owner)).toContain("Show group code");
    expect(view(owner)).toContain("Allow approvals");
    expect(view({...owner, owner:false})).not.toContain("Show group code");
    expect(view({...owner, owner:false})).not.toContain("Allow approvals");
    expect(view({...owner, joinEnabled:undefined})).not.toContain("Persistent group code");
    expect(view({...owner, joinEnabled:false})).toContain("Generate group code");
  });
  it("distinguishes a pending identity and a locked keychain", () => {
    expect(view({ enabled:true, pending:true, id:"all-22-characters", online:false })).toContain("all-22-characters");
    expect(view({ enabled:false, online:false, locked:true })).toContain("Unlock");
  });
});

describe("Authenticated desktop routing", () => {
  const self = "m".repeat(22), remote = "r".repeat(22), other = "s".repeat(22);
  const peers = [remote, other].map(id => ({ ...member, pending: false, id }));
  const request = { id: "a".repeat(22), source: self, target: remote, purpose: "desktop" as const,
    approved: false, redeemed: false, expiresAt: 500 };
  const routes = { targets: [remote], incoming: [], outgoing: [request] };
  const group = { id: self, enabled: true, online: true, devices: peers, routes };

  it("offers file and chat handoffs only to compatible targets", () => {
    expect(view(group)).not.toContain("File library · MacBook");
    const html = view({...group,routes:{...routes,officeTargets:[remote]}});
    expect(html).toContain("File library · MacBook · " + remote);
    expect(html).toContain("Codex · MacBook · " + remote);
    expect(html).not.toContain("Codex · MacBook · " + other);
  });
  it("offers the authenticated computer by ID even when names collide", () => {
    const html = view(group);
    expect(html).toContain("Remote control · MacBook · " + remote);
    expect(html).not.toContain("Remote control · MacBook · " + other);
    expect(html).toContain("Pair computer");
    expect(html).toContain("Connecting…");
    expect(html).toContain("Awaiting approval");
    expect(html).toContain("Cancel request");
    expect(html).not.toContain("Open desktop");
    expect(html).not.toContain("Review request");
  });

  it("offers a single handoff only after approval and before redemption", () => {
    const approved = { ...request, approved: true };
    const html = (row: typeof request) => view({ ...group, routes: { ...routes, outgoing: [row] } });
    expect(html(approved)).toContain("Open desktop");
    expect(html({ ...approved, redeemed: true })).not.toContain("Open desktop");
    expect(html({ ...approved, redeemed: true })).toContain("End session");
    expect(html({ ...approved, expiresAt: 100 })).not.toContain("End session");
    expect(html({ ...approved, source: other })).not.toContain("Open desktop");
    expect(html({ ...approved, target: "absent" })).not.toContain("Open desktop");
  });

  it("opens only the exact approved session requested here", () => {
    const current = { ...group, routes: { ...routes, outgoing: [{ ...request, approved: true }] } };
    expect(approvedHandoff(current, request, 100)).toBe(true);
    expect(approvedHandoff(group, request, 100)).toBe(false);
    expect(approvedHandoff(current, request, request.expiresAt)).toBe(false);
    expect(approvedHandoff({ ...current, routes: { ...current.routes, targets: [] } }, request, 100)).toBe(false);
    for (const patch of [{ id: other }, { source: other }, { target: other }, { purpose: "pair" as const }]) {
      expect(approvedHandoff(current, { ...request, ...patch }, 100)).toBe(false);
    }
    current.routes.outgoing[0].redeemed = true;
    expect(approvedHandoff(current, request, 100)).toBe(false);
  });

  it("shows computers directly in My devices without membership actions", () => {
    const html = renderToStaticMarkup(<ConnectGroup compact desktopOnly group={group} send={vi.fn()} now={100} origin="" />);
    expect(html).toContain("Remote control · MacBook · " + remote);
    expect(html).not.toContain(other);
    expect(html).not.toContain("Leave group");
  });

  it("keeps incoming pairing separate from desktop and requires a local decision", () => {
    const ask = { ...request, source: remote, target: self, purpose: "pair" as const };
    const inbound = { ...routes, incoming: [ask, request], outgoing: [ask] };
    const html = view({ ...group, routes: inbound });
    expect(html).toContain("Review request");
    expect(html).toContain("Decline");
    expect(html).toContain("Computer pairing");
    expect(html).not.toContain("Open pairing");
    expect(routeRows({ ...group, routes: inbound }, 100)).toHaveLength(1);
    expect(routeRows({ ...group, routes: inbound }, 501)).toEqual([]);
    expect(view({ ...group, routes: { ...routes, outgoing: [{ ...request, purpose: "pair", approved: true }] } }))
      .toContain("Open pairing");
  });

  it("excludes local phones, unapproved or expired members and offline registries", () => {
    for (const patch of [{ pending: true }, { online: false }, { locked: true }, { expiresAt: 99 },
      { devices: [{ ...peers[0], pending: true }] }, { devices: [{ ...peers[0], expiresAt: 99 }] },
      { devices: [{ ...peers[0], localId: "local" }] }, { routes: undefined }]) {
      const current = { ...group, ...patch };
      expect(routeRows(current, 100)).toEqual([]);
      expect(view(current)).not.toContain("Remote control");
    }
    expect(view({ ...group, devices: [{ ...peers[0], online: false }] })).not.toContain("Remote control");
  });
});
