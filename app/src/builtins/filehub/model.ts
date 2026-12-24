import { t as trUi } from "../../i18n";
import type { HubFile } from "./api";

export const sections = {
  recent: trUi("最近生成", "Recently created"), used: trUi("最近使用", "Recently used"), favorite: trUi("我的收藏", "Favorites"), temporary: trUi("暂存区", "Staging"),
  all: trUi("全部文件", "All files"), archive: trUi("已归档", "Archived"), project: trUi("项目资料", "Projects"), duplicates: trUi("重复文件", "Duplicates"),
  versions: trUi("版本组", "Versions"), missing: trUi("位置失效", "Missing"),
};
export const sorts = {
  auto: trUi("智能排序", "Smart sort"), created: trUi("生成时间", "Created"), added: trUi("收录时间", "Added"), modified: trUi("修改时间", "Modified"),
  used: trUi("使用时间", "Last used"), size: trUi("大小优先", "Largest"), uses: trUi("常用优先", "Most used"), name: trUi("文件名称", "File name"),
};
export const periods = { "": trUi("全部时间", "Any time"), today: trUi("今天", "Today"), yesterday: trUi("昨天", "Yesterday"), week: trUi("近 7 天", "Last 7 days"), month: trUi("近 30 天", "Last 30 days"), custom: trUi("日期范围", "Date range") };
export const sizes = { "": trUi("全部大小", "Any size"), small: trUi("小于 1 MB", "Under 1 MB"), medium: trUi("1 至 100 MB", "1 to 100 MB"), large: trUi("100 MB 及以上", "100 MB or more"), huge: trUi("1 GB 及以上", "1 GB or more") };
export type Section = keyof typeof sections;
export type Layout = "list" | "grid" | "timeline";
export interface Criteria {
  section: Section;
  query: string;
  kind: string;
  project: string;
  source: string;
  tag: string;
  period: keyof typeof periods;
  start: string;
  end: string;
  size: keyof typeof sizes;
  sort: keyof typeof sorts;
}
export const defaults: Criteria = {
  section: "recent", query: "", kind: "", project: "", source: "",
  tag: "", period: "", start: "", end: "", size: "", sort: "auto",
};
export const kinds = ["文档", "表格", "图片", "视频", "音频", "压缩包", "代码", "其他"];

export function initialCriteria(value: string | null): Criteria {
  if (value?.startsWith("archive:")) return { ...defaults, section: "archive", sort: "added" };
  if (value?.startsWith("project:")) return { ...defaults, section: "project", project: value.slice(8) };
  const section = value && Object.hasOwn(sections, value) ? value as Section : "recent";
  return { ...defaults, section };
}

export function archiveSelection(value: string | null): number[] {
  if (!value?.startsWith("archive:")) return [];
  return value.slice(8).split(",").map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
}

export function loadCollection(filter: string): Criteria {
  const data = JSON.parse(filter);
  const values = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof Criteria)[]) {
    if (typeof data?.[key] === typeof defaults[key]) Object.assign(values, { [key]: data[key] });
  }
  if (!Object.hasOwn(sections, values.section) || !Object.hasOwn(sorts, values.sort)
    || !Object.hasOwn(periods, values.period) || !Object.hasOwn(sizes, values.size)) {
    throw new Error(trUi("集合条件已失效，请重新创建", "Invalid collection. Create it again."));
  }
  return values;
}

export function unique(names: string[]) {
  return [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b, trUi("zh-CN", "en-US")));
}

export function fileSize(bytes: number) {
  const unit = Math.min(Math.max(0, Math.floor(Math.log2(bytes || 1) / 10)), 4);
  return Number((bytes / 1024 ** unit).toFixed(1)) + " " + ["B", "KB", "MB", "GB", "TB"][unit];
}

export function fileTime(f: HubFile, c: Criteria) {
  if (c.sort === "modified" || c.sort === "added" || c.sort === "used") return f[c.sort];
  if (c.sort === "created") return f.created || f.added;
  if (c.section === "used") return f.used;
  if (c.section === "recent") return f.created || f.added;
  return f.added;
}

export function groupDate(ms: number, now = new Date()) {
  if (!ms) return trUi("未使用", "Unused");
  const date = new Date(ms);
  if (date.toDateString() === now.toDateString()) return trUi("今天", "Today");
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return trUi("昨天", "Yesterday");
  return date.toLocaleDateString(trUi("zh-CN", "en-US"));
}

function dateRange(c: Criteria, now: Date) {
  const midnight = (days: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + days).getTime();
  if (c.period === "custom") {
    const end = new Date(c.end + "T00:00:00");
    return [c.start ? new Date(c.start + "T00:00:00").getTime() : 0, c.end ? end.setDate(end.getDate() + 1) : Infinity];
  }
  if (c.period === "yesterday") return [midnight(-1), midnight(0)];
  if (c.period) return [midnight(c.period === "week" ? -6 : c.period === "month" ? -29 : 0), midnight(1)];
  return [0, Infinity];
}

function inSection(f: HubFile, section: Section) {
  switch (section) {
    case "used": return f.used > 0;
    case "favorite": return f.favorite;
    case "temporary": return f.temporary;
    case "archive": return f.archived || f.referenced === true;
    case "project": return !!f.project;
    case "duplicates": return f.duplicate;
    case "versions": return !!f.version;
    case "missing": return f.missing;
    default: return true;
  }
}

export function filterFiles(files: HubFile[], c: Criteria, layout: Layout, now = new Date()) {
  const [from, to] = dateRange(c, now);
  const minMB = { "": 0, small: 0, medium: 1, large: 100, huge: 1024 }[c.size];
  const maxMB = c.size === "small" ? 1 : c.size === "medium" ? 100 : Infinity;
  return files.filter(f => {
    const time = fileTime(f, c);
    return inSection(f, c.section) && (!c.kind || c.kind === f.kind) && (!c.tag || f.tags.includes(c.tag))
      && (!c.source || c.source === f.source) && (!c.project || c.project === f.project || f.relatedProjects?.includes(c.project))
      && f.size >= minMB * 1048576 && f.size < maxMB * 1048576
      && time >= from && time < to;
  }).sort((a, b) => {
    if (layout === "timeline") return fileTime(b, c) - fileTime(a, c);
    if (c.sort === "name") return a.name.localeCompare(b.name, trUi("zh-CN", "en-US"), { numeric: true });
    if (c.sort === "auto" && c.query.trim() && b.score !== a.score) return b.score - a.score;
    if (c.sort === "auto" && c.section === "versions") return a.version.localeCompare(b.version) || b.modified - a.modified;
    if (c.sort === "size" || c.sort === "uses") return b[c.sort] - a[c.sort];
    return fileTime(b, c) - fileTime(a, c);
  });
}

export function selectFile(files: HubFile[], ids: number[], id: number, range: boolean, toggle: boolean) {
  if (range && ids.length) {
    const first = files.findIndex(file => file.id === ids[0]);
    const last = files.findIndex(file => file.id === id);
    if (first >= 0 && last >= 0) {
      const group = files.slice(Math.min(first, last), Math.max(first, last) + 1).map(file => file.id);
      return first > last ? group.reverse() : group;
    }
  }
  if (toggle) return ids.includes(id) ? ids.filter(i => i !== id) : [...ids, id];
  return [id];
}

const kindLabels: Record<string, string> = {
  "文档": trUi("文档", "Document"),
  "表格": trUi("表格", "Spreadsheet"),
  "图片": trUi("图片", "Image"),
  "视频": trUi("视频", "Video"),
  "音频": trUi("音频", "Audio"),
  "压缩包": trUi("压缩包", "Archive"),
  "代码": trUi("代码", "Code"),
  "其他": trUi("其他", "Other"),
};
export const kindLabel = (kind: string) => kindLabels[kind] ?? kind;
