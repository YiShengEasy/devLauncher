import type { HubFile } from "./api";

export const sections = {
  recent: "最近生成", used: "最近使用", favorite: "我的收藏", temporary: "暂存区",
  all: "全部文件", archive: "已归档", project: "项目资料", duplicates: "重复文件",
  versions: "版本组", missing: "位置失效",
};
export const sorts = {
  auto: "智能排序", created: "生成时间", added: "收录时间", modified: "修改时间",
  used: "使用时间", size: "大小优先", uses: "常用优先", name: "文件名称",
};
export const periods = { "": "全部时间", today: "今天", yesterday: "昨天", week: "近 7 天", month: "近 30 天", custom: "日期范围" };
export const sizes = { "": "全部大小", small: "小于 1 MB", medium: "1 至 100 MB", large: "100 MB 及以上", huge: "1 GB 及以上" };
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
    throw new Error("集合条件已失效，请重新创建");
  }
  return values;
}

export function unique(names: string[]) {
  return [...new Set(names.filter(Boolean))].sort((a, b) => a.localeCompare(b, "zh-CN"));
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
  if (!ms) return "未使用";
  const date = new Date(ms);
  if (date.toDateString() === now.toDateString()) return "今天";
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "昨天";
  return date.toLocaleDateString("zh-CN");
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
    case "archive": return f.archived;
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
    if (c.sort === "name") return a.name.localeCompare(b.name, "zh-CN", { numeric: true });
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
