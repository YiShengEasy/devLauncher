import { IslandProjects } from "../IslandProjects";
import { IslandShelf } from "../IslandShelf";
import { DeviceShelf, type useIslandRemote } from "../IslandEntryApp.remote";
import { CopyPreview } from "./CopyPreview";
import type { IslandView } from "./previewRegistry";

type Props = {
  view: IslandView;
  control: ReturnType<typeof useIslandRemote>;
  close: () => void;
  openHub: () => void;
  open: (target: "codexremote" | "operations" | "clipboard" | "totp" | "quickmemory" | { projectId: string }) => void;
};

export function IslandPreview({ view, control, close, openHub, open }: Props) {
  switch (view) {
    case "devices":
      return <DeviceShelf remote={control?.remote} busy={control?.busy}
        openTarget={marker => control?.run("openTarget", marker)} resume={marker => control?.run("start", marker)}
        close={close} manage={() => open("codexremote")} />;
    case "projects":
      return <IslandProjects close={close} open={id => open(id ? { projectId: id } : "operations")} />;
    case "tokens":
    case "commands":
      return <CopyPreview view={view} close={close} open={() => open(view === "tokens" ? "totp" : "quickmemory")} />;
    default:
      return <IslandShelf view={view} onClose={close} openHub={openHub} openClipboard={() => open("clipboard")} />;
  }
}
