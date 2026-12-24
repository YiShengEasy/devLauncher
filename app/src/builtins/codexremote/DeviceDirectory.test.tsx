import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DeviceActivity, DeviceDirectory, listedDevices, officeRoster } from "./DeviceDirectory";

vi.mock("@/i18n", () => ({ t: (_zh: string, en: string) => en }));

const old = { name: "Android", id: "ABC123-extra", createdAt: 100, lastSeen: 700 };
const recent = { name: "Android", id: "DEF123-extra", createdAt: 400, lastSeen: null };
const list = [old, recent];

describe("Mac device directory", () => {
  it("finds names or displayed IDs without searching private metadata", () => {
    expect(listedDevices(list, " android ", "favorites", [])).toEqual(list);
    expect(listedDevices(list, "def", "favorites", [])).toEqual([recent]);
    expect(listedDevices(list, "extra", "favorites", [])).toEqual([]);
  });

  it("orders favorites separately from activity and pairing time without mutating gateway state", () => {
    expect(listedDevices(list, "", "favorites", [recent.id])).toEqual([recent, old]);
    expect(listedDevices(list, "", "paired", [])).toEqual([recent, old]);
    expect(listedDevices(list, "", "activity", [])).toEqual([old, recent]);
    expect(list).toEqual([old, recent]);
  });

  it("distinguishes prior activity from an active desktop connection", () => {
    const markup = renderToStaticMarkup(<DeviceDirectory devices={list}>
      {(d, star) => <div>{star}<DeviceActivity device={d} /></div>}
    </DeviceDirectory>);
    expect(markup).toContain("Last active");
    expect(markup).not.toContain("Desktop connected");
    expect(markup).not.toContain("extra");
    expect(renderToStaticMarkup(<DeviceActivity device={{ ...old, desktopConnected: true }} />))
      .toContain("Desktop connected");
  });
});

describe("office roster", () => {
  const peer = { id: "ABC123-peer", name: "Android", expiresAt: 900, online: true,
    owner: false, pending: false, favorite: false, lastSeen: 500 };
  const group = { id: "self", enabled: true, online: true, devices: [peer] };
  it("keeps matching names and short IDs distinct unless an authenticated binding matches", () => {
    const roster = officeRoster([old], group, 700);
    expect(roster).toHaveLength(2);
    expect(roster[0]).toBe(old);
    expect(roster[1].peer).toBe(peer);
    expect(listedDevices(roster, "abc123", "favorites", [])).toHaveLength(2);
    expect(officeRoster([{...old, groupBinding:"different." + peer.id}], group, 700)).toHaveLength(2);
    const local = {...old, groupBinding:"self." + peer.id};
    expect(officeRoster([local], group, 700)).toEqual([{...local, peer}]);
    const linked = {...peer, localId:old.id};
    expect(officeRoster([old], {...group, devices:[linked]}, 700)).toEqual([{...old, peer:linked}]);
  });
  it("excludes the local host, pending or expired peers and locked groups", () => {
    const devices = [{...peer, id:"self"}, {...peer, pending:true}, {...peer, expiresAt:700}];
    expect(officeRoster(list, {...group, devices}, 700)).toEqual(list);
    expect(officeRoster(list, {...group, locked:true}, 700)).toEqual(list);
    expect(officeRoster(list, {...group, expiresAt:700}, 700)).toEqual(list);
  });
});
