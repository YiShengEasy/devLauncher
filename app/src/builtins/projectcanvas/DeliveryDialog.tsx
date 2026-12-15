import { Button, Input, Modal } from "@/components/ui/controls";
import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
import { fileName } from "./canvasModel";
import "./delivery.css";

interface Review { path: string; name: string; clean: string; size: number; stamp: string; suggestion?: string; draft: boolean }
interface Snapshot { path: string; name: string; size: number; sha256: string }
interface Delivery { package: string; recipient: string; project: string; date: string; files: Snapshot[] }
interface Props { paths: string[]; close: () => void }
const receipt = "交付签收清单.xlsx";
const key = (s: string) => s.normalize("NFC").toLowerCase();
function size(bytes: number) {
  return bytes < 1024 ? bytes + " B" : bytes < 1024 ** 2 ? (bytes / 1024).toFixed(1) + " KB" : (bytes / 1024 ** 2).toFixed(1) + " MB";
}

export function DeliveryDialog({ paths, close }: Props) {
  const [sources, setSources] = useState(paths);
  const [rows, setRows] = useState<Review[]>([]);
  const [recipient, setRecipient] = useState("");
  const [project, setProject] = useState("");
  const [clean, setClean] = useState(true);
  const [prefix, setPrefix] = useState(false);
  const [list, setList] = useState(true);
  const [edits, setEdits] = useState<Record<string,string>>({});
  const [result, setResult] = useState<Delivery>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [revision, refresh] = useState(0);
  const lock = useRef(false);
  useEffect(() => {
    let live = true;
    setError(""); setLoading(true);
    const request = invoke<Review[]>("delivery_review", { paths: sources }).then(data => { if (live) setRows(data); });
    request.catch(e => { if (live) setError(String(e)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [sources, revision]);

  const items = rows.map(row => ({
    path: row.path, stamp: row.stamp,
    name: (prefix && project.trim() ? project.trim() + "-" : "") + (edits[row.path] ?? (clean ? row.clean : row.name)),
  }));
  const names = items.map(item => key(item.name));
  if (list) names.push(key(receipt));
  const collision = new Set(names).size !== names.length;
  const invalid = items.some(item => !item.name.trim() || /[\\/:*?"<>|\u0000-\u001f]/.test(item.name) || /[. ]$/.test(item.name));

  async function deliver() {
    if (lock.current) return;
    lock.current = true; setBusy(true); setError("");
    try {
      const today = new Date();
      const date = [today.getFullYear(), String(today.getMonth()+1).padStart(2,"0"), String(today.getDate()).padStart(2,"0")].join("");
      const label = (project.trim() || "项目").replace(/[\\/:*?"<>|]/g,"_");
      const target = await save({ title: "保存交付包", defaultPath: label+"-交付-"+date+".zip", filters: [{ name:"ZIP 压缩包",extensions:["zip"] }] });
      if (!target) return;
      const exported = await invoke<{record:Delivery; warning?:string}>("delivery_export",{items,target,recipient:recipient.trim(),project:project.trim(),list});
      setResult(exported.record); setError(exported.warning || "");
    } catch (e) { setError(String(e)); }
    finally { lock.current = false; setBusy(false); }
  }
  return <Modal className="pc-delivery" aria-labelledby="pc-delivery-title" dismiss={() => { if (!busy) close(); }}>
    <header><h2 id="pc-delivery-title">{result ? "交付包已生成" : "打包交付"}</h2>
      <Button disabled={busy} onClick={close}>关闭</Button></header>
    {error && <div className="pc-delivery-error" role="alert">{error} {!result && <Button disabled={busy} onClick={()=>refresh(n=>n+1)}>重新核对</Button>}</div>}
    {loading ? <p role="status">正在读取…</p> : result ? <><strong>{fileName(result.package)}</strong><DeliveryDetails record={result} onError={setError}/></> : <fieldset disabled={busy}>
      <div className="pc-delivery-fields">
        <label>接收人或单位<Input value={recipient} onChange={e=>setRecipient(e.target.value)} autoFocus /></label>
        <label>项目编号<Input value={project} onChange={e=>setProject(e.target.value)} placeholder="可选"/></label>
      </div>
      <div className="pc-delivery-options">
        <label><Input type="checkbox" checked={clean} onChange={e=>setClean(e.target.checked)}/>清理版本后缀</label>
        <label><Input type="checkbox" checked={prefix} onChange={e=>setPrefix(e.target.checked)}/>添加项目编号</label>
        <label><Input type="checkbox" checked={list} onChange={e=>setList(e.target.checked)}/>附 Excel 签收清单</label>
      </div>
      {rows.map((row,i)=><div className="pc-delivery-row" key={row.path}>
        <small title={row.path}>{row.path} · {size(row.size)}</small>
        <label>交付名 <Input aria-label={"交付名 "+row.name} value={edits[row.path] ?? (clean ? row.clean : row.name)}
          onChange={e=>setEdits(prev=>({...prev,[row.path]:e.target.value}))}/></label>
        {prefix && project.trim() && <small>包内名称 · {items[i].name}</small>}
        {row.suggestion ? <div className="pc-delivery-hint">同目录版本候选 · {row.suggestion}
          <Button onClick={()=>{
            const next = row.path.slice(0,row.path.length-row.name.length)+row.suggestion;
            setRows([]); setLoading(true); setSources(prev=>[...new Set(prev.map(p=>p===row.path ? next : p))]);
          }}>改用此文件</Button></div> : row.draft && <small className="pc-delivery-hint">原文件名含草稿或修改标记，请核对版本。</small>}
      </div>)}
      {collision && <p role="alert">包内名称重复，请修改交付名。</p>}
      {invalid && <p role="alert">交付名为空或包含不支持的字符。</p>}
      <footer><span>{rows.length} 个文件 · {size(rows.reduce((n,r)=>n+r.size,0))}</span>
        <Button disabled={!recipient.trim() || (prefix && !project.trim()) || collision || invalid || !rows.length || busy} onClick={()=>void deliver()}>{busy ? "正在生成…" : "生成 ZIP 交付包…"}</Button></footer>
    </fieldset>}
  </Modal>;
}

function DeliveryDetails({ record, onError }: { record: Delivery; onError: (e: string) => void }) {
    return <div className="pc-delivery-record">
      <p>{record.recipient} · {record.project || "未填项目编号"} · {new Date(record.date).toLocaleString()}</p>
      <Button onClick={() => revealItemInDir(record.package).catch(e => onError(String(e)))}>定位交付包</Button>
      {record.files.map(f => <details key={f.path}><summary>{f.name} · {size(f.size)}</summary>
        <code>{f.path}</code><small>SHA-256 · {f.sha256}</small></details>)}
    </div>;
  }

export function DeliveryHistory() {
  const [records, setRecords] = useState<Delivery[]>([]);
  const [search, setSearch] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [revision, refresh] = useState(0);
  useEffect(() => {
    let live = true;
    setLoading(true); setError("");
    invoke<Delivery[]>("delivery_history").then(data => { if (live) setRecords(data); },
      reason => { if (live) setError(String(reason)); }).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [revision]);
  const filtered = records.filter(r => [r.project,r.recipient,fileName(r.package),...r.files.flatMap(f => [f.name,f.path])].some(v=>key(v).includes(key(search.trim()))));
  return <section className="pc-library pc-history" aria-labelledby="pc-history-title">
    <h1 id="pc-history-title">交付记录</h1>
    {error && <p role="alert">{error} <Button onClick={() => refresh(n => n + 1)}>重试</Button></p>}
    {loading ? <p role="status">正在读取…</p> : <>
      <Input type="search" aria-label="筛选交付记录" placeholder="搜索项目、接收人或文件" value={search} onChange={e=>setSearch(e.target.value)}/>
      {filtered.map(r=><details key={r.date+r.package}><summary>{fileName(r.package)} · {r.recipient} · {new Date(r.date).toLocaleDateString()}</summary><DeliveryDetails record={r} onError={setError}/></details>)}
      {!filtered.length && !error && <p>{records.length ? "没有匹配的交付记录" : "还没有交付记录"}</p>}
    </>}
  </section>;
}
