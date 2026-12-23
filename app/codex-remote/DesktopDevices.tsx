import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, Monitor, Star, X } from "lucide-react";
import { api, issue } from "./api";
import { targetOrigin, type Directory } from "./connect-directory";
import { t } from "./locale";
import "./desktop-devices.css";

export function DesktopDevices({ identity, close }: { identity: string; close: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [state, update] = useState<Directory>();
  const [problem, report] = useState("");
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    let active = true;
    api<Directory>("connect", undefined, identity).then(
      data => { if (active) update(data); },
      error => { if (active) report(issue(error)); },
    );
    return () => { active = false; node.close(); };
  }, [identity]);

  const members = state?.enabled && state.id && state.online && !state.pending ? state.devices ?? [] : [];
  const current = members.find(peer => peer.id === state?.hostId);
  const saved = members.flatMap(peer => {
    if (peer.id === state?.id || peer.id === state?.hostId || peer.expiresAt <= Date.now()) return [];
    try {
      const url = targetOrigin(localStorage.getItem("devlauncher.connect.target." + identity + "." + peer.id) || "", location.origin);
      return url ? [{ peer, url }] : [];
    } catch { return []; }
  }).sort((a, b) => Number(b.peer.favorite) - Number(a.peer.favorite));
  return <dialog ref={dialog} className="desk-devices" aria-labelledby="desk-devices-title"
    onCancel={close} onClick={event => { if (event.target === dialog.current) close(); }}>
    <div>
      <div className="desk-devices-head">
        <strong id="desk-devices-title">{t("我的设备", "My devices")}</strong>
        <button type="button" aria-label={t("关闭", "Close")} onClick={close}><X size={19} /></button>
      </div>
      <div className="desk-current"><Monitor size={19} /><bdi>{current?.name || location.host}</bdi>
        <small>{t("当前电脑", "Current Mac")}</small></div>
      {problem ? <p role="alert">{problem}</p> : !state ? <p role="status">{t("正在获取设备…", "Loading devices…")}</p> :
        saved.length ? <>
          {saved.map(({ peer, url }) => <a key={peer.id} href={url} target="_blank" rel="noopener noreferrer" onClick={close}>
            {peer.favorite ? <Star size={18} /> : <Monitor size={18} />}
            <span><bdi>{peer.name}</bdi><small>{url}</small></span><ArrowUpRight size={18} />
          </a>)}
          <p>{t("在新标签页打开已保存的地址，首次连接需单独配对。", "Saved addresses open in a new tab. Pair on your first visit.")}</p>
        </> : <p>{t("在「我的 → 我的设备」为其他电脑保存地址后，就能从这里打开。", "Save a computer address under Me → My devices to open it here.")}</p>}
    </div>
  </dialog>;
}
