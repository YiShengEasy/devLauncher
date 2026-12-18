import { nativeMessage } from "@/nativeMessage";
import { t as trUi } from "../../i18n";
import { Button, Input, TextArea } from "@/components/ui/controls";
import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as dialogOpen } from "@tauri-apps/plugin-dialog";
import { AddIcon, CheckIcon, FavoriteIcon, RetryIcon } from "@/icons";
import { ThemedIcon } from "@/icons/ThemedIcon";
import {
  PROJECT_CONFIG_FAVORITES_STORAGE_KEY,
  isConfigFavorite,
  parseConfigFavorites,
  sortConfigsByFavorite,
  toggleConfigFavorite,
  type FavoriteConfigRef,
} from "./configFavorites";
import { resolveInitialConfigRoot } from "./configStartup";
import {
  LEGACY_ROOT_STORAGE_KEY,
  PROJECT_HISTORY_STORAGE_KEY,
  parseProjectHistory,
  upsertProjectHistory,
  type ScannedProject,
} from "./history";
import { loadProjectTasksData, updateProjectTasksData } from "./storage";

interface ProjectConfigFile {
  path: string;
  name: string;
  format: string;
  environment: string;
  environmentLabel: string;
  environmentSource: "filename" | "parent" | "common" | string;
  sensitiveCount: number;
  size: number;
  modifiedAt: number;
}

interface ProjectConfigDiscovery {
  root: string;
  projectName: string;
  scannedFiles: number;
  files: ProjectConfigFile[];
  warnings: string[];
}

interface ProjectConfigContent {
  path: string;
  format: string;
  environment: string;
  environmentLabel: string;
  content: string;
  maskedContent: string;
  contentHash: string;
  sensitiveCount: number;
  modifiedAt: number;
}

interface ProjectConfigValidation {
  maskedContent: string;
  sensitiveCount: number;
}

interface ProjectConfigsPanelProps {
  initialRoot: string;
  onEditingChange: (editing: boolean) => void;
}

const IS_TAURI_RUNTIME = Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
const ENVIRONMENT_ORDER = ["common", "local", "development", "test", "qa", "staging", "production"];

function environmentSourceLabel(source: string): string {
  if (source === "filename") return trUi("来自文件名", "From filename");
  if (source === "parent") return trUi("来自上一级文件夹", "From parent folder");
  return trUi("公共配置", "Shared config");
}

function formatBytes(value: number): string {
  if (value < 1024) return `${value} B`;
  return `${(value / 1024).toFixed(value < 10 * 1024 ? 1 : 0)} KB`;
}

const EMPTY_STYLE = { padding: "28px 12px", color: "var(--dl-muted)", fontSize: 11, lineHeight: 1.6 } as const;

export function ProjectConfigsPanel({ initialRoot, onEditingChange }: ProjectConfigsPanelProps) {
  const [projects, setProjects] = useState<ScannedProject[]>(() =>
    parseProjectHistory(
      localStorage.getItem(PROJECT_HISTORY_STORAGE_KEY),
      localStorage.getItem(LEGACY_ROOT_STORAGE_KEY),
    ),
  );
  const [root, setRoot] = useState(() => resolveInitialConfigRoot(initialRoot, projects));
  const [favorites, setFavorites] = useState<FavoriteConfigRef[]>(() =>
    parseConfigFavorites(localStorage.getItem(PROJECT_CONFIG_FAVORITES_STORAGE_KEY)),
  );
  const [discovery, setDiscovery] = useState<ProjectConfigDiscovery | null>(null);
  const [environment, setEnvironment] = useState("all");
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [loaded, setLoaded] = useState<ProjectConfigContent | null>(null);
  const [editorContent, setEditorContent] = useState("");
  const [editing, setEditing] = useState(false);
  const [showSensitive, setShowSensitive] = useState(false);
  const [savePreview, setSavePreview] = useState(false);
  const [pendingMaskedContent, setPendingMaskedContent] = useState("");
  const [productionConfirmed, setProductionConfirmed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<string>(trUi("选择项目后扫描配置文件", "Choose a project to scan for configs"));
  const [storageLoaded, setStorageLoaded] = useState(false);
  const scanSequence = useRef(0);
  const initialScanStarted = useRef(false);

  useEffect(() => {
    let cancelled = false;
    loadProjectTasksData()
      .then((data) => {
        if (cancelled) return;
        setProjects(data.projects);
        setFavorites(data.configFavorites);
        if (!initialRoot && data.lastRoot) setRoot(data.lastRoot);
      })
      .catch((error) => setStatus(trUi(`读取项目记录失败：${nativeMessage(error)}`, `Cannot read projects: ${nativeMessage(error)}`)))
      .finally(() => {
        if (!cancelled) setStorageLoaded(true);
      });
    return () => {
      cancelled = true;
      ++scanSequence.current;
    };
  }, []);

  const environments = useMemo(() => {
    const values = new Map<string, string>();
    for (const file of discovery?.files ?? []) values.set(file.environment, file.environmentLabel);
    return [...values.entries()].sort(([left], [right]) => {
      const leftIndex = ENVIRONMENT_ORDER.indexOf(left);
      const rightIndex = ENVIRONMENT_ORDER.indexOf(right);
      return (leftIndex < 0 ? 99 : leftIndex) - (rightIndex < 0 ? 99 : rightIndex) || left.localeCompare(right);
    });
  }, [discovery]);

  const visibleFiles = useMemo(() => {
    const filtered = (discovery?.files ?? []).filter(
      (file) => environment === "all" || file.environment === environment,
    );
    return sortConfigsByFavorite(filtered, root, favorites);
  }, [discovery, environment, favorites, root]);
  const selectedFile = (discovery?.files ?? []).find((file) => file.path === selectedPath) ?? null;
  const selectedFavorite = Boolean(
    selectedFile && isConfigFavorite(favorites, { root, path: selectedFile.path }),
  );
  const changed = Boolean(loaded && editorContent !== loaded.content);
  const production = loaded?.environment === "production";

  useEffect(() => {
    onEditingChange(editing && changed);
    return () => onEditingChange(false);
  }, [editing, changed, onEditingChange]);

  const rememberProject = (result: ProjectConfigDiscovery) => {
    setProjects((current) => {
      const existing = current.find((item) => item.root === result.root);
      const next = upsertProjectHistory(current, {
        root: result.root,
        name: result.projectName,
        taskCount: existing?.taskCount ?? 0,
        scannedFiles: existing?.scannedFiles ?? 0,
        lastScannedAt: existing?.lastScannedAt ?? Date.now(),
      });
      localStorage.setItem(PROJECT_HISTORY_STORAGE_KEY, JSON.stringify(next));
      void updateProjectTasksData({ projects: next, lastRoot: result.root })
        .catch(reason => setStatus(trUi("保存项目记录失败：", "Cannot save project: ") + String(reason)));
      return next;
    });
  };

  const toggleFavorite = (projectRoot: string, file: ProjectConfigFile) => {
    const reference = { root: projectRoot, path: file.path };
    const favorite = isConfigFavorite(favorites, reference);
    setFavorites((current) => {
      const next = toggleConfigFavorite(current, reference);
      localStorage.setItem(PROJECT_CONFIG_FAVORITES_STORAGE_KEY, JSON.stringify(next));
      void updateProjectTasksData({ configFavorites: next })
        .catch(reason => setStatus(trUi("保存配置收藏失败：", "Cannot save favorite: ") + String(reason)));
      return next;
    });
    setStatus(favorite ? trUi(`已取消收藏 ${file.path}`, `Unpinned ${file.path}`) : trUi(`已收藏并置顶 ${file.path}`, `Pinned ${file.path}`));
  };

  const openFile = async (projectRoot: string, file: ProjectConfigFile, afterScan = false) => {
    if (!afterScan && editing && changed && !window.confirm(trUi("放弃未保存的配置修改？", "Discard unsaved changes?"))) return;
    setBusy(true);
    setStatus(trUi(`正在读取 ${file.path}…`, `Reading ${file.path}…`));
    try {
      const result = await invoke<ProjectConfigContent>("read_project_config", { root: projectRoot, file: file.path });
      setSelectedPath(file.path);
      setLoaded(result);
      setEditorContent(result.content);
      setEditing(false);
      setShowSensitive(false);
      setSavePreview(false);
      setPendingMaskedContent("");
      setProductionConfirmed(false);
      setStatus(trUi(`已加载 ${file.path}`, `Loaded ${file.path}`));
    } catch (error) {
      setStatus(nativeMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const scanProject = async (value: string) => {
    if (editing && changed && !window.confirm(trUi("放弃未保存的配置修改？", "Discard unsaved changes?"))) return;
    const projectRoot = value.trim();
    if (!projectRoot) {
      setStatus(trUi("请先选择项目目录", "Choose a project folder first"));
      return;
    }
    const requestId = ++scanSequence.current;
    setRoot(projectRoot);
    setLoaded(null);
    setDiscovery(null);
    setEditing(false);
    setBusy(true);
    setStatus(trUi("正在扫描项目配置…", "Scanning project…"));
    try {
      const result = await invoke<ProjectConfigDiscovery>("discover_project_configs", { root: projectRoot });
      if (requestId !== scanSequence.current) return;
      setDiscovery(result);
      setEnvironment("all");
      setSelectedPath(null);
      setLoaded(null);
      setEditorContent("");
      rememberProject(result);
      localStorage.setItem(LEGACY_ROOT_STORAGE_KEY, result.root);
      setRoot(result.root);
      setStatus(result.files.length ? trUi(`发现 ${result.files.length} 个配置文件`, `Found ${result.files.length} config files`) : trUi("没有发现支持的配置文件", "No supported configs found"));
      const first = sortConfigsByFavorite(result.files, result.root, favorites)[0];
      if (first) await openFile(result.root, first, true);
    } catch (error) {
      if (requestId === scanSequence.current) setStatus(nativeMessage(error));
    } finally {
      if (requestId === scanSequence.current) setBusy(false);
    }
  };

  useEffect(() => {
    if (!storageLoaded || initialScanStarted.current) return;
    const projectRoot = resolveInitialConfigRoot(initialRoot, projects);
    if (!projectRoot) return;
    initialScanStarted.current = true;
    void scanProject(projectRoot);
  }, [initialRoot, projects, storageLoaded]);

  const chooseProject = async () => {
    if (!IS_TAURI_RUNTIME) return;
    const selected = await dialogOpen({ directory: true, multiple: false, title: trUi("选择项目目录", "Choose project folder") });
    if (typeof selected === "string") await scanProject(selected);
  };

  const previewSave = async () => {
    if (!loaded || !changed) return;
    setBusy(true);
    setStatus(trUi("正在校验配置语法…", "Checking syntax…"));
    try {
      const validation = await invoke<ProjectConfigValidation>("validate_project_config", {
        root,
        file: loaded.path,
        content: editorContent,
      });
      setShowSensitive(false);
      setPendingMaskedContent(validation.maskedContent);
      setSavePreview(true);
      setProductionConfirmed(false);
      setStatus(trUi("语法校验通过，请确认差异", "Syntax valid. Review changes."));
    } catch (error) {
      setStatus(nativeMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const confirmSave = async () => {
    if (!loaded || (production && !productionConfirmed)) return;
    setBusy(true);
    setStatus(trUi("正在保存配置…", "Saving config…"));
    try {
      await invoke("save_project_config", {
        root,
        file: loaded.path,
        content: editorContent,
        expectedHash: loaded.contentHash,
      });
      const refreshed = await invoke<ProjectConfigContent>("read_project_config", {
        root,
        file: loaded.path,
      });
      setLoaded(refreshed);
      setEditorContent(refreshed.content);
      setSavePreview(false);
      setPendingMaskedContent("");
      setEditing(false);
      setShowSensitive(false);
      setProductionConfirmed(false);
      setStatus(trUi(`已安全保存 ${loaded.path}`, `Saved ${loaded.path}`));
    } catch (error) {
      setStatus(nativeMessage(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="projectconfigs-layout">
      <nav className="projecttasks-project-sidebar projectconfigs-projects" aria-label={trUi("项目", "Project")}>
        <div className="projectconfigs-sidebar-heading">
          <span>{trUi("项目", "Project")}</span>
          <Button variant="plain" className="projecttasks-icon-button" type="button" onClick={() => void chooseProject()} disabled={busy || !IS_TAURI_RUNTIME} title={trUi("选择项目", "Choose project")}>
            <AddIcon size={14} decorative />
          </Button>
        </div>
        <div className="projecttasks-scroll projectconfigs-project-list">
          {projects.map((project) => (
            <Button variant="plain" key={project.root} type="button" className="projectconfigs-project" data-active={root === project.root} onClick={() => void scanProject(project.root)} disabled={busy}>
              <ThemedIcon kind="folder" size={15} />
              <span><strong>{project.name}</strong><small>{project.root}</small></span>
            </Button>
          ))}
          {!projects.length && <div style={EMPTY_STYLE}>{trUi("点击“＋”选择一个项目目录。", "Click + to choose a project folder.")}</div>}
        </div>
      </nav>

      <aside className="projecttasks-task-sidebar projectconfigs-files">
        <div className="projectconfigs-sidebar-heading">
          <span>{trUi("配置文件", "Config files")} <b>{discovery?.files.length ?? 0}</b></span>
          <Button variant="plain" className="projecttasks-icon-button" type="button" onClick={() => void scanProject(root)} disabled={busy || !root} title={trUi("重新扫描", "Rescan")}>
            <RetryIcon size={14} decorative />
          </Button>
        </div>
        <div className="projectconfigs-environments" role="tablist" aria-label={trUi("环境", "Environment")}>
          <Button density="compact" type="button" data-active={environment === "all"} onClick={() => setEnvironment("all")}>{trUi("全部", "All")}</Button>
          {environments.map(([id, label]) => (
            <Button density="compact"
              key={id}
              type="button"
              data-active={environment === id}
              data-production={id === "production"}
              onClick={() => {
                setEnvironment(id);
                const first = visibleFiles.find((file) => file.environment === id)
                  ?? sortConfigsByFavorite(
                    (discovery?.files ?? []).filter((file) => file.environment === id),
                    root,
                    favorites,
                  )[0];
                if (first) void openFile(root, first);
              }}
            >{label}</Button>
          ))}
        </div>
        <div className="projecttasks-scroll projectconfigs-file-list">
          {visibleFiles.map((file) => {
            const favorite = isConfigFavorite(favorites, { root, path: file.path });
            return (
              <div className="projectconfigs-file-row" key={file.path}>
                <Button variant="plain" className="projectconfigs-file" data-active={selectedPath === file.path} type="button" onClick={() => void openFile(root, file)} disabled={busy}>
                  <ThemedIcon kind="file" size={14} />
                  <span>
                    <strong>{file.name}</strong>
                    <small>{file.path}</small>
                    <em>{file.environmentLabel} · {file.format.toUpperCase()} · {formatBytes(file.size)}</em>
                  </span>
                  {file.sensitiveCount > 0 && <b title={trUi(`${file.sensitiveCount} 个敏感字段`, `${file.sensitiveCount} sensitive fields`)}>{trUi("敏感", "Sensitive")}</b>}
                </Button>
                <Button variant="plain"
                  className="projecttasks-favorite-toggle"
                  data-favorite={favorite}
                  type="button"
                  onClick={() => toggleFavorite(root, file)}
                  title={favorite ? trUi("取消收藏", "Unfavorite") : trUi("收藏并置顶", "Favorite and pin")}
                  aria-label={favorite ? trUi(`取消收藏 ${file.path}`, `Unfavorite ${file.path}`) : trUi(`收藏并置顶 ${file.path}`, `Favorite and pin ${file.path}`)}
                >
                  <FavoriteIcon size={13} filled={favorite} decorative />
                </Button>
              </div>
            );
          })}
          {discovery && !visibleFiles.length && <div style={EMPTY_STYLE}>{trUi("当前环境没有配置文件。", "No configs in this environment.")}</div>}
          {!discovery && <div style={EMPTY_STYLE}>{trUi("选择项目后，将按文件名和上一级文件夹归类环境。", "Environments are grouped by file and parent folder names.")}</div>}
        </div>
      </aside>

      <main className="projecttasks-detail projectconfigs-editor">
        {loaded ? (
          <>
            <div className="projectconfigs-editor-header">
              <div>
                <h2>{loaded.path}</h2>
                <p>{loaded.environmentLabel} · {environmentSourceLabel(selectedFile?.environmentSource ?? "common")} · {loaded.format.toUpperCase()}</p>
              </div>
              <div className="projectconfigs-actions">
                {selectedFile && (
                  <Button density="compact"
                    type="button"
                    data-favorite={selectedFavorite}
                    onClick={() => toggleFavorite(root, selectedFile)}
                    title={selectedFavorite ? trUi("取消收藏", "Unfavorite") : trUi("收藏并置顶", "Favorite and pin")}
                  >
                    <FavoriteIcon size={13} filled={selectedFavorite} decorative />
                    {selectedFavorite ? trUi("已收藏", "Favorited") : trUi("收藏", "Favorite")}
                  </Button>
                )}
                {loaded.sensitiveCount > 0 && !editing && (
                  <Button density="compact" type="button" onClick={() => setShowSensitive((value) => !value)}>{showSensitive ? trUi("隐藏敏感值", "Hide secrets") : trUi("显示敏感值", "Show secrets")}</Button>
                )}
                {!editing ? (
                  <Button density="compact" type="button" onClick={() => { setEditing(true); setShowSensitive(true); setSavePreview(false); }}>{trUi("编辑原文", "Edit source")}</Button>
                ) : (
                  <>
                    <Button density="compact" type="button" onClick={() => { setEditorContent(loaded.content); setEditing(false); setShowSensitive(false); setSavePreview(false); }}>{trUi("放弃修改", "Discard")}</Button>
                    <Button variant="primary" density="compact" type="button" onClick={() => void previewSave()} disabled={!changed || busy}>{trUi("检查并保存", "Check and save")}</Button>
                  </>
                )}
              </div>
            </div>
            {loaded.sensitiveCount > 0 && !showSensitive && !editing && (
              <div className="projectconfigs-sensitive-note">{trUi("已隐藏", "Hidden ")} {loaded.sensitiveCount} {trUi("个可能的密码、Token 或密钥字段。", " potential passwords, tokens or keys.")}</div>
            )}
            {editing ? (
              <TextArea className="projectconfigs-textarea" spellCheck={false} value={editorContent} onChange={(event) => { setEditorContent(event.target.value); setSavePreview(false); }} />
            ) : (
              <pre className="projectconfigs-preview">{showSensitive ? loaded.content : loaded.maskedContent}</pre>
            )}
            <div className="projectconfigs-status">{status}</div>
          </>
        ) : (
          <div className="projectconfigs-empty">
            <ThemedIcon kind="file" size={30} />
            <strong>{trUi("选择配置文件", "Choose a config")}</strong>
            <span>{status}</span>
          </div>
        )}
      </main>

      {savePreview && loaded && (
        <div className="projectconfigs-save-backdrop">
          <section className="projectconfigs-save-dialog" role="dialog" aria-modal="true" aria-label={trUi("确认配置差异", "Review changes")}>
            <header>
              <div><strong>{trUi("确认配置差异", "Review changes")}</strong><span>{loaded.path}</span></div>
              <Button type="button" onClick={() => setSavePreview(false)} disabled={busy}>{trUi("关闭", "Close")}</Button>
            </header>
            <div className="projectconfigs-diff">
              <div><b>{trUi("保存前（敏感值已隐藏）", "Before (secrets hidden)")}</b><pre>{loaded.maskedContent}</pre></div>
              <div><b>{trUi("保存后（敏感值已隐藏）", "After (secrets hidden)")}</b><pre>{pendingMaskedContent}</pre></div>
            </div>
            {production && (
              <label className="projectconfigs-production-confirm">
                <Input type="checkbox" checked={productionConfirmed} onChange={(event) => setProductionConfirmed(event.target.checked)} />
                {trUi("我确认正在修改线上环境配置", "I confirm I am editing production settings")}
              </label>
            )}
            <footer>
              <span>{production ? trUi("线上配置需要额外确认", "Production changes require confirmation") : trUi("保存会原子替换原文件", "Saving atomically replaces the file")}</span>
              <div>
                <Button type="button" onClick={() => setSavePreview(false)} disabled={busy}>{trUi("返回编辑", "Back to editor")}</Button>
                <Button variant="primary" type="button" onClick={() => void confirmSave()} disabled={busy || (production && !productionConfirmed)}>
                  <CheckIcon size={13} decorative />{trUi("确认保存", "Confirm save")}
                </Button>
              </div>
            </footer>
          </section>
        </div>
      )}
    </div>
  );
}
