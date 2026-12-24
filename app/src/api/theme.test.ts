import { invoke } from "@tauri-apps/api/core";
import { listen, type EventCallback } from "@tauri-apps/api/event";
import { expect, it, vi } from "vitest";
import type { ThemeConfig } from "@/types/actions";
import { THEME_CONFIG_CHANGED_EVENT, watchThemeChanges } from "./theme";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));

it("keeps a live skin change when the startup config arrives late and unsubscribes on close", async () => {
  const update = vi.fn();
  const unlisten = vi.fn();
  let resolve!: (value: unknown) => void;
  const config = new Promise(done => { resolve = done; });
  vi.mocked(listen).mockResolvedValueOnce(unlisten);
  vi.mocked(invoke).mockReturnValueOnce(config);
  const stop = watchThemeChanges(true, update);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledWith("load_config"));
  const notify = vi.mocked(listen).mock.calls[0][1] as EventCallback<Partial<ThemeConfig>>;
  notify({ event: THEME_CONFIG_CHANGED_EVENT, id: 1, payload: { iconSkin: "classic" } });
  resolve({ theme: { iconSkin: "minimal" } });
  await config;
  await Promise.resolve();
  expect(update).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ iconSkin: "classic" }));
  stop();
  await Promise.resolve();
  expect(unlisten).toHaveBeenCalledOnce();
});
