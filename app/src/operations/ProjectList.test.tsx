import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ProjectList } from "./ProjectList";
import { PREVIEW_DESKTOP, PREVIEW_WORKFLOWS, previewStatuses } from "./preview";

it("exposes all project environments directly and keeps the current project independent", () => {
  const projects = PREVIEW_DESKTOP.projects;
  const html = renderToStaticMarkup(<ProjectList projects={projects} workflows={PREVIEW_WORKFLOWS}
    statuses={previewStatuses()} selected={projects[0].id} loading={false} locked={false}
    onAdd={vi.fn()} onSelect={vi.fn()} />);
  const group = html.match(/<div class="ops-environments".*?<\/div>/)?.[0] ?? "";
  expect(group).toContain('aria-label="按环境筛选"');
  expect(group.match(/aria-pressed="true"/g)).toHaveLength(1);
  expect(group.match(/aria-pressed="false"/g)).toHaveLength(3);
  expect(html.match(/aria-current="true"/g)).toHaveLength(1);
});
