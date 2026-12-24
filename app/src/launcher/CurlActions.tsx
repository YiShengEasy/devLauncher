import { contentActions } from "./contentRegistry";
import { invoke } from "@tauri-apps/api/core";
import { useMemo, useState } from "react";
import { Button } from "../components/ui/controls";
import { t } from "../i18n";
import { curlDraft } from "./curlDraft";

export function CurlActions({ text }: { text: string }) {
  const draft = useMemo(() => curlDraft(text), [text]);
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  if (!draft) return <span role="status">{t("仅支持单条 HTTP(S) 请求和内联正文。", "Use a single HTTP(S) request with an inline body.")}</span>;

  async function open() {
    setPending(true);
    setNotice("");
    try {
      const payload = JSON.stringify({ ...draft, name: t("临时草稿", "Temporary draft") });
      if (new TextEncoder().encode(payload).length > 128 * 1024) {
        setNotice(t("请求过大，无法导入。", "Request too large to import."));
        return;
      }
      await invoke(contentActions["api-draft"].command, { draft: payload });
    } catch (error) {
      setNotice(String(error).includes("api-plugin-unavailable")
        ? t("请安装或更新官方 API Lab 至 1.2.0 并启用。", "Install or update official API Lab to 1.2.0 and enable it.")
        : t("无法打开 API Lab 草稿。", "Could not open the API Lab draft."));
    } finally { setPending(false); }
  }

  return <>
    <strong style={{ overflowWrap: "anywhere" }}>{draft.method} · {new URL(draft.url).host}</strong>
    <span role="status">{notice || t("导入网址和正文，仅保留 Accept、Content-Type。不会自动发送。",
      "Imports URL, body, Accept and Content-Type only. Send manually.")}</span>
    <Button type="button" disabled={pending} onClick={open}>{t("在 API Lab 打开临时草稿", "Open temporary draft in API Lab")}</Button>
  </>;
}
