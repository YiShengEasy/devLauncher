import { t as trUi } from "../../i18n";
import { invoke } from "@tauri-apps/api/core";
import { isTaskFavorite, type FavoriteTaskRef } from "./favorites";
import type { ProjectTasksData } from "./storage";
import { parseTaskArguments } from "./taskArguments";

export interface ProjectTask {
  id: string;
  provider: string;
  providerLabel: string;
  sourceKey: string;
  name: string;
  file: string;
  line: number;
  command: string;
  risk: string;
  runnable: boolean;
}

export interface TaskDiscovery {
  projectId: string;
  root: string;
  projectName: string;
  scannedFiles: number;
  tasks: ProjectTask[];
  warnings: string[];
}

export function taskDirectories(data: ProjectTasksData) {
  const directories = new Set<string>();
  if (data.lastRoot) directories.add(data.lastRoot);
  for (const entry of [...data.projects, ...data.projectProfiles, ...data.taskFavorites, ...data.configFavorites]) {
    if (entry.root) directories.add(entry.root);
  }
  return [...directories];
}

export function taskRows(source: TaskDiscovery, favorites: FavoriteTaskRef[], query: string) {
  const term = query.trim().toLowerCase();
  return source.tasks
    .filter(task => [task.name, task.file, task.providerLabel, task.command].some(value => value.toLowerCase().includes(term)))
    .map(task => {
      const ref = { root: source.root, file: task.file, name: task.name };
      return { task, ref, favorite: isTaskFavorite(favorites, ref) };
    })
    .sort((a, b) => Number(b.favorite) - Number(a.favorite));
}

export function taskCommand(source: TaskDiscovery, task: ProjectTask, input: string) {
  if (!task.runnable) throw new Error(trUi("任务暂不可执行，请检查任务来源", "Check the task source before running it"));
  return invoke<string>("project_task_command", {
    projectId: source.projectId, provider: task.provider, sourceKey: task.sourceKey,
    file: task.file, name: task.name, arguments: parseTaskArguments(input),
  });
}
