import { t } from "../i18n";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { subscribeTerminal } from "@/operations/terminalStream";
import { encodeTerminalInput } from "./workflowTerminal";
import "@xterm/xterm/css/xterm.css";

function terminalText(term: Terminal) {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let index = 0; index < buffer.length; index++) {
    const line = buffer.getLine(index);
    if (!line) continue;
    const text = line.translateToString(true);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join("\n").trimEnd();
}

export const WorkflowRunTerminal = forwardRef<{ getText: () => string }, { sessionId: string }>(
  function WorkflowRunTerminal({ sessionId }, ref) {
    const container = useRef<HTMLDivElement>(null);
    const current = useRef<Terminal | null>(null);
    useImperativeHandle(ref, () => ({ getText: () => current.current ? terminalText(current.current) : "" }), []);
    useEffect(() => {
      let active = false;
      let disposed = false;
      const term = new Terminal({
        fontSize: 12, fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", scrollback: 5000,
        theme: { background: "#0c1118", foreground: "#d7dfea", cursor: "#89ceff" },
      });
      current.current = term;
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(container.current!);
      const resize = () => {
        if (disposed || !container.current?.clientWidth) return;
        fit.fit();
        if (active) void invoke("terminal_resize", { sessionId, cols: term.cols, rows: term.rows }).catch(() => {});
      };
      const observer = new ResizeObserver(resize);
      observer.observe(container.current!);
      resize();
      const stop = subscribeTerminal(sessionId, bytes => term.write(bytes), value => {
        active = value;
        if (value) resize();
      }, () => term.writeln(t("终端输出暂时不可用", "Terminal output unavailable")));
      const input = term.onData(data => {
        if (!active) return;
        void invoke("terminal_write", { sessionId, data: encodeTerminalInput(data) })
          .catch(() => { if (!disposed) term.writeln(t("终端输入失败", "Terminal input failed")); });
      });
      return () => {
        disposed = true;
        stop();
        observer.disconnect();
        input.dispose();
        term.dispose();
        current.current = null;
      };
    }, [sessionId]);
    return <div ref={container} aria-label={t("服务终端", "Service terminal")} style={{ flex: 1, minHeight: 0, padding: "8px 12px", overflow: "hidden" }}/>;
  },
);
