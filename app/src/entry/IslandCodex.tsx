import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { ArrowUpRight, CheckCircle2, CircleAlert, CirclePause, SquareTerminal } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/controls";
import { t } from "../i18n";

export type CodexTask = {
  id: string;
  project: string;
  title?: string;
  action?: "command" | "edit" | "wait" | "tool" | "";
  state: "waiting" | "input" | "failed" | "running" | "completed" | "interrupted";
  done: number;
  total: number;
};

const priority = { waiting: 0, input: 0, failed: 1, running: 2, completed: 3, interrupted: 3 };

export function watchCodex(render: (tasks: CodexTask[]) => void) {
  let active = true;
  const onTasks = new Channel<CodexTask[]>();
  onTasks.onmessage = tasks => {
    if (active) render([...tasks].sort((a, b) => priority[a.state] - priority[b.state]));
  };
  void invoke("watch_codex_activity", { onTasks }).catch(() => {
    if (active) render([]);
  });
  return () => {
    active = false;
    void invoke("stop_codex_activity").catch(() => {});
  };
}

export function useCodexTasks(enabled = true) {
  const [tasks, setTasks] = useState<CodexTask[]>([]);
  useEffect(() => {
    if (enabled && isTauri()) return watchCodex(setTasks);
  }, [enabled]);
  return enabled ? tasks : [];
}

function describe({ id, title: name, action, state, project, total, done }: CodexTask) {
  const heading = name?.trim() || t("会话", "Thread") + " · " + id.slice(-6);
  const operation = state === "running" && action ? {
    command: t("运行命令", "Running command"),
    edit: t("编辑文件", "Editing files"),
    wait: t("等待命令输出", "Waiting for output"),
    tool: t("调用工具", "Using tool"),
  }[action] : "";
  const detail = [project, operation].filter(Boolean).join(" · ");
  const label = {
    waiting: t("等待审批", "Approval needed"),
    input: t("等待回复", "Reply needed"),
    running: t("执行中", "Running"),
    completed: t("已完成", "Completed"),
    failed: t("失败", "Failed"),
    interrupted: t("已中断", "Interrupted"),
  }[state];
  const progress = total > 0 ? `${done}/${total}` : "";
  const title = ["Codex", heading, detail, label, progress].filter(Boolean).join(" · ");
  const Icon = state === "completed" ? CheckCircle2 : state === "failed" ? CircleAlert :
    state === "running" ? SquareTerminal : CirclePause;
  return { label, Icon, title, progress, heading, detail };
}

export function CodexSignal({ task }: { task: CodexTask }) {
  const { title, Icon } = describe(task);
  return <span className="island-codex-signal" data-codex={task.state} role="status" aria-label={title}>
    <Icon aria-hidden size={15} />
  </span>;
}

export function CodexRows({ tasks, open }: { tasks: CodexTask[]; open: (id: string) => void }) {
  return <div className="island-codex" role="group" aria-label={t("Codex 任务", "Codex tasks")}>
    {tasks.map(task => {
      const { Icon, title, label, progress, heading, detail } = describe(task);
      return <Button key={task.id} variant="plain" type="button" data-codex={task.state}
        title={title} aria-label={t("打开会话", "Open thread") + " · " + title} onClick={() => open(task.id)}>
        <Icon size={16} aria-hidden />
        <span className="island-task-text">
          <strong>{heading}</strong>
          {detail && <small>{detail}</small>}
        </span>
        {progress && <>
          <progress value={task.done} max={task.total} aria-hidden />
          <span>{progress}</span>
        </>}
        <span>{label}</span>
        <ArrowUpRight size={15} aria-hidden />
      </Button>;
    })}
  </div>;
}
