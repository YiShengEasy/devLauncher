import { describe, it, expect, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { DeviceActivity, DeviceDirectory, listedDevices } from "./DeviceDirectory";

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
