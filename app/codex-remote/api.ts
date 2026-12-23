import { t as tr, serviceMessage } from "./locale";
import { remoteFetch, type Route } from "./transport";

export type Status = "idle" | "active" | "waiting" | "completed" | "failed" | "interrupted" | "unknown";
export type Project = { cwd: string; name: string };
export type Thread = {
  id: string;
  provider?: "workbuddy";
  writeVersion?: string;
  title: string;
  cwd: string;
  projectCwd: string;
  updatedAt: number;
  branch?: string;
  status: Status;
  turnId?: string;
  progress?: { done: number; total: number };
  control: "direct" | "queue" | "view";
};
export type Prompt = {
  id: string;
  threadId: string;
  kind: "approval" | "input";
  blocked?: boolean;
  session?: boolean;
  title: string;
  detail: string;
  questions?: {
    id: string;
    question: string;
    options?: { label: string; description: string }[];
    isSecret?: boolean;
  }[];
};
export const threadBatch = 20;
export type ThreadPage = {
  total: number;
  counts: Record<string, number>;
  projects: Record<string, number>;
  busy: Pick<Thread, "id" | "status">[];
};
export type Snapshot = {
  threadPage?: ThreadPage;
  transport?: Route;
  files?: { library: boolean; folders: boolean; upload: boolean; version: string };
  identity: string;
  canReadQuota?: boolean;
  guest?: boolean;
  host: string;
  mode: "shared" | "local";
  readOnly: boolean;
  desktop?: boolean;
  desktopUntil?: number;
  drop?: import("./file-api").FileItem;
  projects: Project[];
  threads: Thread[];
  workbuddy?: { threadPage?: ThreadPage; projects: Project[]; threads: Thread[]; ready: boolean; error?: string };
  models: { id: string; name: string; efforts: string[] }[];
  requests: Prompt[];
};
export const workBuddyLogin = tr("请在 Mac 上打开「Codex 远程访问」，点击「登录 CodeBuddy」，完成后刷新。", "Open Codex Remote on Mac, sign in to CodeBuddy and refresh.");
export type ReplyImage = { ref: string; alt: string };
export type Item = {
  incomplete?: boolean;
  images?: ReplyImage[];
  id: string;
  userMessageId?: string;
  kind: "user" | "assistant" | "command" | "tool" | "file" | "error" | "info";
  text: string;
  detail?: string;
  status?: string;
};
export const queuePrefix = "排队中 · ";
export const inQueue = (item: Item) => item.kind === "info" && item.text.startsWith(queuePrefix);
export type HistoryPage = {
  thread: Thread;
  items: Item[];
  revision?: string;
  nextCursor?: string | null;
  model?: string;
  effort?: string;
};
export type HistoryUpdate = HistoryPage | { unchanged: true; revision: string };
export type SendReceipt = {
  threadId: string;
  queueId?: string;
  userMessageId?: string;
  serverMs?: number;
};

export class Unpaired extends Error {}
export class ThreadUnavailable extends Error {}
export class HistoryWatchLimit extends Error {}

export async function api<T>(path: string, body?: object, identity?: string, readSignal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(45000);
  const init: RequestInit & { signal: AbortSignal } = {
    cache: "no-store",
    credentials: "same-origin",
    redirect: "error",
    signal: !body && readSignal && AbortSignal.any ? AbortSignal.any([readSignal, timeout]) : timeout,
    // The HttpOnly cookie is shared between tabs. Bind operations to the
    // grant that rendered this screen, even if another tab just paired.
    headers: {
      ...(identity ? { "X-Codex-Identity": identity } : {}),
      ...(body ? { "Content-Type": "application/json", "X-Codex-Remote": "1" } : {}),
    },
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  };
  // Enrollment and directory access always require the paired HTTPS origin.
  const response = path === "connect" ? await fetch("/api/connect", init) : await remoteFetch(path, identity, init);
  return readResponse<T>(response, path, !!body);
}

export async function readResponse<T>(response: Response, path: string, body: boolean): Promise<T> {
  // Older hosts and project-scoped pairings have no directory.
  if (path === "connect" && !body && [403, 404].includes(response.status)) return { enabled: false, online: false } as T;
  if (response.status === 401 && path !== "pair") throw new Unpaired(tr("请重新配对", "Pair again"));
  const data = await response.json().catch(() => { throw Error(tr("连接异常，请检查访问地址", "Check the connection URL")); });
  // A temporary FRP error page can itself be a 404. Only discard a draft on
  // the bridge's explicit missing/unauthorized conversation response.
  if (response.status === 404 && data?.error === "会话不存在或未授权") throw new ThreadUnavailable(data.error);
  if (response.status === 429 && data?.error === "连接数已达上限" && !body &&
      path.startsWith("thread?") && path.includes("&after=")) throw new HistoryWatchLimit(data.error);
  if (!response.ok) throw Error(serviceMessage(data.error) || tr("请求失败，请稍后重试", "Request failed. Retry later."));
  return data;
}

export function issue(error: unknown) {
  if (error instanceof TypeError || error instanceof DOMException) return tr("连接中断或超时，请刷新确认结果", "Connection lost or timed out. Refresh to check.");
  return error instanceof Error ? serviceMessage(error.message) : tr("请求失败", "Request failed");
}
