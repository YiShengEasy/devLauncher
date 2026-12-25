import { useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { QrCode } from "lucide-react";
import { Button, Input } from "@/components/ui/controls";
import { t } from "../i18n";

async function readCode(file: File) {
  if (file.size > 12 * 1024 * 1024 || !/^image\/(png|jpeg|webp)$/.test(file.type)) throw Error();
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 2000 / Math.max(bitmap.width, bitmap.height));
    canvas.width = bitmap.width * scale;
    canvas.height = bitmap.height * scale;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error();
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const { default: decode } = await import("jsqr");
    const url = decode(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height)?.data;
    if (!url || url.length > 280 || !/^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/?$/i.test(url)) throw Error();
    return url;
  } finally { bitmap.close(); }
}

export function RemoteServer({ current, running }: { current?: string; running: boolean }) {
  const file = useRef<HTMLInputElement>(null);
  const [address, setAddress] = useState(current || "");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  async function scan(image: File) {
    setBusy(true);
    setAddress("");
    try {
      setAddress(await readCode(image));
      setNotice(t("已识别地址，请核对后再连接。", "Verify the scanned address before connecting."));
    } catch {
      setNotice(t("请使用控制台的服务器二维码图片，支持 12 MB 以内的 PNG、JPEG 或 WebP。", "Choose a server QR image from the console (PNG, JPEG or WebP up to 12 MB)."));
    } finally { setBusy(false); }
  }
  async function connect(save: boolean) {
    setBusy(true);
    setNotice(t("正在验证 HTTPS 和服务器配置…", "Checking HTTPS and server configuration…"));
    try {
      const result = await invoke<{origin: string; turn: boolean}>("configure_remote_server", { address, save });
      setAddress(result.origin);
      setNotice(save ? t("已保存。请完全退出并重启 DevLauncher 和远程后台。", "Saved. Quit and restart DevLauncher and the remote service.")
        : result.turn ? t("连接成功 · 高性能模式", "Connected · Performance mode") : t("连接成功 · 标准模式", "Connected · Standard mode"));
    } catch (e) {
      setNotice(e === "write" ? t("保存失败，请检查用户目录权限。", "Could not write to your home folder.")
        : e === "address" ? t("请输入 HTTPS 域名或公网 IPv4，可包含端口。", "Enter an HTTPS hostname or public IPv4 with optional port.")
        : e === "response" ? t("配置无效或服务器地址不一致。", "Invalid configuration or server address mismatch.")
        : t("连接失败，请核对地址、证书及网络。", "Check the address, TLS certificate and connection."));
    } finally { setBusy(false); }
  }
  return <section className="cr-background">
    <strong>{t("远程办公服务器", "Remote server")}</strong>
    <p>{t("输入可信服务器地址，或在输入框粘贴管理后台的二维码截图。", "Enter a trusted address or paste the console QR image in the field.")}</p>
    <Input aria-label={t("服务器地址", "Server address")} placeholder="https://desk.example.org:17443"
      disabled={busy} value={address} maxLength={280} autoCapitalize="off" spellCheck={false}
      onChange={e => { setAddress(e.target.value); setNotice(""); }}
      onPaste={e => {
        const image = e.clipboardData.files[0];
        if (image) { e.preventDefault(); void scan(image); }
      }} />
    <Input type="file" ref={file} hidden accept="image/png,image/jpeg,image/webp" onChange={e => {
      const image = e.target.files?.[0];
      e.target.value = "";
      if (image) void scan(image);
    }} />
    <div style={{display:"flex", gap:8, flexWrap:"wrap"}}>
      <Button disabled={busy} onClick={() => file.current?.click()}><QrCode size={15}/>{t("扫描二维码图片", "Scan QR image")}</Button>
      <Button disabled={busy || !address.trim()} onClick={() => void connect(false)}>{t("测试连接", "Test connection")}</Button>
      <Button variant="primary" disabled={busy || running || !address.trim()} onClick={() => void connect(true)}>{t("验证并保存", "Verify and save")}</Button>
    </div>
    {running && <p>{t("更换服务器前请先停止正在运行的远程服务。", "Stop the remote service before switching servers.")}</p>}
    {notice && <p role="status">{notice}</p>}
  </section>;
}
