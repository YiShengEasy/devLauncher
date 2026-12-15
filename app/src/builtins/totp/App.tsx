import { useEffect, useState, useCallback, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { listen } from "@tauri-apps/api/event";
import { Cloud } from "lucide-react";
import { Button, Input } from "@/components/ui/controls";
import { CloseIcon, DeleteIcon, RenameIcon } from "@/icons/controlIcons";
import { BuiltinIcon } from "@/components/BuiltinIcon";
import { applyThemeFromConfig } from "@/api/theme";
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
        setError("请重启新版应用后再使用令牌功能");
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
    void applyThemeFromConfig();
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
      title: "删除令牌",
      message: `将删除“${token.name}”及其保存的密钥。此操作无法撤销。`,
      confirmLabel: "删除令牌",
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
      setError("复制失败，请重试");
    }
  }

  useGsapContext(rootRef, () => {
    if (rootRef.current) animatePanelEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  return <div className="totp-window">
    <div ref={rootRef} className="glass totp-panel">
      <header data-tauri-drag-region>
        <BuiltinIcon feature="totp" size={22} />
        <strong data-tauri-drag-region>令牌生成器</strong>
        {batch && <span className="totp-seconds">{remaining}s</span>}
        <MacWindowControls onClose={hide} onMinimize={() => {
          closeForm();
          void getCurrentWindow().minimize().catch(hide);
        }} closeTitle="关闭令牌生成器" minimizeTitle="最小化令牌生成器"/>
      </header>
      {batch && <div className="totp-progress" data-expiring={remaining <= 5}
        style={{ width: `${remaining / 30 * 100}%` }}/>}
      <div className="totp-body motion-scroll-area" aria-busy={busy}>
        {!snapshot && busy && <p role="status">正在读取令牌…</p>}
        {error && <div role="alert" className="totp-line">
          <span>{error}</span>
          <Button density="compact" onClick={load} disabled={busy}>
            {form ? "取消并重载" : "重新加载"}
          </Button>
        </div>}
        {codeError && !form && <div role="alert" className="totp-line">
          <span>{codeError}</span>
          <Button density="compact" onClick={() => setCodeError("")} disabled={busy}>重试</Button>
        </div>}
        {form && <form autoComplete="off" onSubmit={event => {
          event.preventDefault();
          const input = event.currentTarget.elements.namedItem("name") as HTMLInputElement;
          try {
            void persist(formChange(form.token, input.value, secretRef.current!.value));
          } catch (reason) {
            setError(reason instanceof Error ? reason.message : "请检查令牌名称和密钥");
          }
        }}>
          <div className="totp-line">
            <strong>{form.token ? "编辑令牌" : "添加令牌"}</strong>
            <Button variant="ghost" disabled={busy} density="compact" aria-label="关闭令牌表单"
              onClick={() => { closeForm(); setError(""); }}><CloseIcon size={16} decorative/></Button>
          </div>
          <label>名称
            <Input autoFocus name="name" placeholder="如 GitHub" disabled={busy} defaultValue={form.token?.name}/>
          </label>
          <label>密钥 (Base32)
            <Input ref={secretRef} type="password" autoComplete="new-password" spellCheck={false} disabled={busy}
              placeholder={form.token ? "留空保留原密钥" : "输入 Base32 密钥"}/>
          </label>
          <Button type="submit" variant="primary" disabled={busy}>{form.token ? "保存" : "添加"}</Button>
        </form>}
        {!form && snapshot && !tokens.length && <p className="totp-empty">暂无令牌</p>}
        {!form && tokens.map(token => {
          const candidate = batch?.codes[token.id];
          const code = typeof candidate === "string" && /^\d{6}$/.test(candidate) ? candidate : undefined;
          const copied = copiedId === token.id;
          return <article key={token.id}>
            <div className="totp-line">
              <strong title={token.name}>{token.name}</strong>
              <Button variant="ghost" density="compact" onClick={() => { setError(""); setForm({ token }); }}
                disabled={busy} title="编辑" aria-label={`编辑 ${token.name}`}><RenameIcon size={16} decorative/></Button>
              <Button variant="ghost" density="compact" onClick={() => remove(token)}
                disabled={busy} title="删除" aria-label={`删除 ${token.name}`}><DeleteIcon size={16} decorative/></Button>
            </div>
            {batch && !code && <p role="alert">密钥不可用，请编辑令牌并重新输入密钥。</p>}
            <div className="totp-line">
              <span className="totp-code" data-copied={copied}>{code ? code.slice(0, 3) + " " + code.slice(3) : "––– –––"}</span>
              <Button density="compact" onClick={() => copy(token.id)} disabled={busy || !code}>
                {copied ? "已复制" : "复制"}
              </Button>
            </div>
          </article>;
        })}
      </div>
      {snapshot && !form && <footer className="totp-line">
        <Cloud size={16}/><span>令牌密钥随云端快照上传和恢复</span>
        <Button variant="primary" disabled={busy} onClick={() => { setError(""); setForm({ token: null }); }}>添加令牌</Button>
      </footer>}
    </div>
    {dialog}
  </div>;
}
