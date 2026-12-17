import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Folder } from "lucide-react";
import { Button } from "@/components/ui/controls";

interface Favorite { path: string; name: string }

export function FinderSidebar({ current, navigate }: { current?: string; navigate: (path: string) => void }) {
  const [items, setItems] = useState<Favorite[]>([]);
  const [status, setStatus] = useState("正在读取…");
  useEffect(() => {
    let generation = 0;
    async function refresh() {
      const id = ++generation;
      try {
        const favorites = await invoke<Favorite[]>("file_browser_finder_favorites");
        if (id !== generation) return;
        setItems(favorites); setStatus(favorites.length ? "" : "没有可用的收藏文件夹");
      } catch {
        if (id === generation) setStatus("读取失败，可用上方系统选取按钮");
      }
    }
    void refresh();
    window.addEventListener("focus", refresh);
    return () => { generation++; window.removeEventListener("focus", refresh); };
  }, []);
  return <nav className="fb-finder" aria-label="Finder 收藏">
    <h2>Finder 收藏</h2>
    {items.map(({name,path},i) => <Button key={path + i} title={path} aria-current={path === current ? "location" : undefined}
      onClick={() => navigate(path)}><Folder size={14}/><span>{name}</span></Button>)}
    {status && <small role="status">{status}</small>}
  </nav>;
}
