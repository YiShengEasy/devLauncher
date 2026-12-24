import { t as trUi } from "../../i18n";
import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { invoke } from "@tauri-apps/api/core";
import { connectConsole } from "./session";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { MacWindowControls } from "@/components/MacWindowControls";
import { animatePanelEnter } from "@/motion/presets";
import { useGsapContext } from "@/motion/useGsapContext";
import { useKeyboardStore } from "@/store/useKeyboardStore";
import { useReducedMotion } from "@/motion/useReducedMotion";
import "@xterm/xterm/css/xterm.css";

function makeSessionId(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2);
}

export function TerminalApp() {
  const rootRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useReducedMotion();
  const light = useKeyboardStore(state => state.theme.keyboardSkin === "silver");

  useGsapContext(rootRef, () => {
    if (!rootRef.current) return;
    animatePanelEnter(rootRef.current, reducedMotion);
  }, [reducedMotion]);

  useEffect(() => {
    const sessionId = "console-" + makeSessionId();
    const container = containerRef.current!;

    // ── xterm setup ────────────────────────────────────────────────────────────
    const term = new Terminal({
      fontSize: 14,
      fontFamily: "'Cascadia Code', 'Consolas', 'Courier New', monospace",
      allowTransparency: true,
      theme: {
        background: "rgba(0,0,0,0.12)",
        foreground: "#d0d0d0",
        cursor: "#00ff9f",
        cursorAccent: "#0e101c",
        selectionBackground: "rgba(255,255,255,0.15)",
        black: "#1c1e2a",
        red: "#ff5f7e",
        green: "#5fffaf",
        yellow: "#ffe06b",
        blue: "#5fafff",
        magenta: "#d78fff",
        cyan: "#5fd7ff",
        white: "#d0d0d0",
        brightBlack: "#4a4c5e",
        brightRed: "#ff8fa0",
        brightGreen: "#87ffca",
        brightYellow: "#ffee99",
        brightBlue: "#87cfff",
        brightMagenta: "#e4aaff",
        brightCyan: "#87e7ff",
        brightWhite: "#ffffff",
      },
      cursorBlink: true,
      scrollback: 5000,
    });

    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    fitAddon.fit();
    term.focus();

    const connection = connectConsole(term, sessionId);
    term.onData(data => void connection.input(data));

    // ── Resize ────────────────────────────────────────────────────────────────
    const ro = new ResizeObserver(() => {
      fitAddon.fit();
      invoke("terminal_resize", {
        sessionId,
        cols: term.cols,
        rows: term.rows,
      }).catch(console.error);
    });
    ro.observe(container);

    // ── Keyboard shortcuts ────────────────────────────────────────────────────
    const keyHandler = (e: KeyboardEvent) => {
      if (e.key === "Escape" || (e.ctrlKey && e.key.toLowerCase() === "w")) {
        e.preventDefault();
        getCurrentWindow().hide().catch(() => {});
      }
    };
    window.addEventListener("keydown", keyHandler);

    // ── Cleanup ───────────────────────────────────────────────────────────────
    return () => {
      ro.disconnect();
      window.removeEventListener("keydown", keyHandler);
      connection.dispose();
      term.dispose();
    };
  }, []);

  return (
    <div
      ref={rootRef}
      className="theme-window-surface"
      style={{
        width: "100vw",
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        background: "var(--theme-bg, rgba(14,16,28,0.96))",
        overflow: "hidden",
      }}
      data-tauri-drag-region
    >
      {/* Title bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "6px 12px",
          background: "var(--dl-panel)",
          borderBottom: "1px solid var(--dl-border)",
          flexShrink: 0,
          userSelect: "none",
        }}
        data-tauri-drag-region
      >
        <span style={{ fontSize: 12, color: "var(--dl-muted)", fontFamily: "var(--dl-font)" }}>
          {trUi("终端", "Terminal")}
        </span>
        <MacWindowControls
          onClose={() => getCurrentWindow().hide().catch(() => {})}
          onMinimize={() => getCurrentWindow().minimize().catch(() => getCurrentWindow().hide().catch(() => {}))}
          closeTitle={trUi("关闭终端 (Esc / Ctrl+W)", "Close terminal (Esc / Ctrl+W)")}
          minimizeTitle={trUi("最小化终端", "Minimize terminal")}
        />
      </div>

      {/* Terminal container */}
      <div
        ref={containerRef}
        style={{
          flex: 1,
          padding: "4px 8px",
          overflow: "hidden",
          // Keep the ANSI palette readable without restarting an active console on theme changes.
          background: light ? "#17191e" : undefined,
        }}
      />
    </div>
  );
}
