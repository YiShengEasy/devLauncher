import { t as tr } from "../i18n";
import { lazy, Suspense, useState } from "react";

const PodmanPanel = lazy(() => import("./PodmanPanel").then(m => ({ default: m.PodmanPanel })));
const panels = {
  ports: lazy(() => import("./PortsPanel").then(m => ({ default: m.PortsPanel }))),
  ssh: lazy(() => import("./SshPanel").then(m => ({ default: m.SshPanel }))),
  sftp: lazy(() => import("./SftpPanel").then(m => ({ default: m.SftpPanel }))),
  postgres: lazy(() => import("./PostgresPanel").then(m => ({ default: m.PostgresPanel }))),
  mysql: lazy(() => import("./MySqlPanel").then(m => ({ default: m.MySqlPanel }))),
  rabbit: lazy(() => import("./RabbitPanel").then(m => ({ default: m.RabbitPanel }))),
};
export type Tool = keyof typeof panels | "containers";

export function OperationsTools({ tool, port, ...props }: {
  tool: Tool; port?: number; initialSql?: string; preview: boolean; onClose: () => void;
}) {
  const [engine, setEngine] = useState<"docker" | "podman">("docker");
  const Panel = tool === "containers" ? null : panels[tool];
  return <Suspense fallback={<div className="ops-overlay" role="status">{tr("正在加载工具…", "Loading tools…")}</div>}>
    {Panel ? <Panel {...props} initialPort={port}/> :
      <PodmanPanel key={engine} {...props} engine={engine} onEngine={setEngine}/>}
  </Suspense>;
}
