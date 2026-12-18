import { t as trUi } from "../../i18n";
import { useEffect, useState, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { Cloud } from "lucide-react";
import { Button, Input } from "@/components/ui/controls";
import { CloseIcon, DeleteIcon, RenameIcon } from "@/icons/controlIcons";
import { BuiltinIcon } from "@/components/BuiltinIcon";
import { MacWindowControls } from "@/components/MacWindowControls";
import { useConfirmDialog } from "@/components/ConfirmDialog";
import { animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useReducedMotion } from "@/motion/useReducedMotion";
import { copyCurrentCode, watchCodes, type CodeBatch } from "./clock";
import { changeTokens, formChange, type Change, type Snapshot, type Token } from "./tokens";
import "./totp.css";

export function TotpApp() {
  const rootRef = useRef<HTMLDivElement>(null);
  const secretRef = useRef<HTMLInputElement>(null);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [batch, setBatch] = useState<CodeBatch | null>(null);
  const [remaining, setRemaining] = useState(30);
  const [form, setForm] = useState<{ token: Token | null }>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [codeError, setCodeError] = useState("");
  const [copiedId, setCopiedId] = useState<string>();
  const reducedMotion = useReducedMotion();
  const { confirm, dialog } = useConfirmDialog();
  const generation = useRef(0);
  const tokens = snapshot?.tokens ?? [];

  const closeForm = useCallback(() => {
    if (secretRef.current) secretRef.current.value = "";
    setForm(undefined);
  }, []);

  const hide = useCallback(() => {
    closeForm();
    setBatch(null);
    void getCurrentWindow().hide().catch(() => {});
  }, [closeForm]);

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (form) closeForm();
      else hide();
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [form, closeForm, hide]);

  const update = useCallback(async (action: () => Promise<Snapshot>) => {
    const request = ++generation.current;
    setBusy(true);
    setError("");
    try {
      const next = await action();
      if (request !== generation.current) return;
      // A running pre-upgrade host can still reply with the old array shape during HMR.
      if (!Array.isArray(next?.tokens) || typeof next.revision !== "string") {
        setError(trUi("请重启新版应用后再使用令牌功能", "Restart the updated app to use tokens"));
        return;
      }
      setSnapshot(next);
      setBatch(null);
      setCodeError("");
      closeForm();
    } catch (reason) {
      if (request === generation.current) setError(String(reason));
    } finally {
      if (request === generation.current) setBusy(false);
    }
  }, [closeForm]);

  const load = useCallback(() => {
    closeForm();
    setSnapshot(undefined);
    setBatch(null);
    setCodeError("");
    void update(() => invoke<Snapshot>("load_totp_tokens"));
  }, [closeForm, update]);

  useEffect(() => {
    const stop = listen("totp-restored", load);
    load();
    return () => {
      generation.current++;
      void stop.then(unlisten => unlisten());
    };
  }, [load]);

  useEffect(() => watchCodes(
    snapshot?.tokens.length && !form && !codeError ? () => invoke<CodeBatch>("totp_codes") : null,
    next => {
      setBatch(next);
      if (!next) setCopiedId(undefined);
    },
    setRemaining, setCodeError, closeForm,
  ), [snapshot, form, codeError, closeForm]);

  useEffect(() => {
    if (!copiedId) return;
    const timer = setTimeout(() => setCopiedId(undefined), 1200);
    return () => clearTimeout(timer);
  }, [copiedId]);

  function persist(change: Change) {
    if (busy || !snapshot) return;
    return update(() => changeTokens(snapshot, change));
  }

  async function remove(token: Token) {
    const request = generation.current;
    const confirmed = await confirm({
      title: trUi("删除令牌", "Delete token"),
      message: trUi(`将删除“${token.name}”及其保存的密钥。此操作无法撤销。`, `Permanently delete “${token.name}” and its saved key?`),
      confirmLabel: trUi("删除令牌", "Delete token"),
    });
    if (confirmed && request === generation.current) await persist({ kind: "delete", id: token.id });
  }

  async function copy(id: string) {
    try {
      if (await copyCurrentCode(batch, id)) {
        setError("");
        setCopiedId(id);
      }
    } catch {
      setError(trUi("复制失败，请重试", "Copy failed. Retry."));
    }
  }

  useGsapContext(rootRef, () => {
    if (rootRef.current) animatePanelEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  return <div className="totp-window">
    <div ref={rootRef} className="glass totp-panel">
      <header data-tauri-drag-region>
        <BuiltinIcon feature="totp" size={22} />
        <strong data-tauri-drag-region>{trUi("令牌生成器", "Authenticator")}</strong>
        {batch && <span className="totp-seconds">{remaining}s</span>}
        <MacWindowControls onClose={hide} onMinimize={() => {
          closeForm();
          void getCurrentWindow().minimize().catch(hide);
        }} closeTitle={trUi("关闭令牌生成器", "Close Authenticator")} minimizeTitle={trUi("最小化令牌生成器", "Minimize Authenticator")}/>
      </header>
      {batch && <div className="totp-progress" data-expiring={remaining <= 5}
        style={{ width: `${remaining / 30 * 100}%` }}/>}
      <div className="totp-body motion-scroll-area" aria-busy={busy}>
        {!snapshot && busy && <p role="status">{trUi("正在读取令牌…", "Loading tokens…")}</p>}
        {error && <div role="alert" className="totp-line">
          <span>{error}</span>
          <Button density="compact" onClick={load} disabled={busy}>
            {form ? trUi("取消并重载", "Cancel and reload") : trUi("重新加载", "Reload")}
          </Button>
        </div>}
        {codeError && !form && <div role="alert" className="totp-line">
          <span>{codeError}</span>
          <Button density="compact" onClick={() => setCodeError("")} disabled={busy}>{trUi("重试", "Retry")}</Button>
        </div>}
        {form && <form autoComplete="off" onSubmit={event => {
          event.preventDefault();
          const input = event.currentTarget.elements.namedItem("name") as HTMLInputElement;
          try {
            void persist(formChange(form.token, input.value, secretRef.current!.value));
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : trUi("请检查令牌名称和密钥", "Check token name and key"));
          }
        }}>
          <div className="totp-line">
            <strong>{form.token ? trUi("编辑令牌", "Edit token") : trUi("添加令牌", "Add token")}</strong>
            <Button variant="ghost" disabled={busy} density="compact" aria-label={trUi("关闭令牌表单", "Close token form")}
              onClick={() => { closeForm(); setError(""); }}><CloseIcon size={16} decorative/></Button>
          </div>
          <label>{trUi("名称", "Name")}
            <Input autoFocus name="name" placeholder={trUi("如 GitHub", "e.g. GitHub")} disabled={busy} defaultValue={form.token?.name}/>
          </label>
          <label>{trUi("密钥 (Base32)", "Key (Base32)")}
            <Input ref={secretRef} type="password" autoComplete="new-password" spellCheck={false} disabled={busy}
              placeholder={form.token ? trUi("留空保留原密钥", "Leave blank to keep") : trUi("输入 Base32 密钥", "Enter Base32 key")}/>
          </label>
          <Button type="submit" variant="primary" disabled={busy}>{form.token ? trUi("保存", "Save") : trUi("添加", "Add")}</Button>
        </form>}
        {!form && snapshot && !tokens.length && <p className="totp-empty">{trUi("暂无令牌", "No tokens")}</p>}
        {!form && tokens.map(token => {
          const candidate = batch?.codes[token.id];
          const code = typeof candidate === "string" && /^\d{6}$/.test(candidate) ? candidate : undefined;
          const copied = copiedId === token.id;
          return <article key={token.id}>
            <div className="totp-line">
              <strong title={token.name}>{token.name}</strong>
              <Button variant="ghost" density="compact" onClick={() => { setError(""); setForm({ token }); }}
                disabled={busy} title={trUi("编辑", "Edit")} aria-label={trUi(`编辑 ${token.name}`, `Edit ${token.name}`)}><RenameIcon size={16} decorative/></Button>
              <Button variant="ghost" density="compact" onClick={() => remove(token)}
                disabled={busy} title={trUi("删除", "Delete")} aria-label={trUi(`删除 ${token.name}`, `Delete ${token.name}`)}><DeleteIcon size={16} decorative/></Button>
            </div>
            {batch && !code && <p role="alert">{trUi("密钥不可用，请编辑令牌并重新输入密钥。", "Key unavailable. Edit the token to re-enter it.")}</p>}
            <div className="totp-line">
              <span className="totp-code" data-copied={copied}>{code ? code.slice(0, 3) + " " + code.slice(3) : "––– –––"}</span>
              <Button density="compact" onClick={() => copy(token.id)} disabled={busy || !code}>
                {copied ? trUi("已复制", "Copied") : trUi("复制", "Copy")}
              </Button>
            </div>
          </article>;
        })}
      </div>
      {snapshot && !form && <footer className="totp-line">
        <Cloud size={16}/><span>{trUi("令牌密钥随云端快照上传和恢复", "Token keys are uploaded and restored with cloud snapshots")}</span>
        <Button variant="primary" disabled={busy} onClick={() => { setError(""); setForm({ token: null }); }}>{trUi("添加令牌", "Add token")}</Button>
      </footer>}
    </div>
    {dialog}
  </div>;
}
