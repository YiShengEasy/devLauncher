import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createWorkflow, createWorkflowStep } from "@/api/workflow";
import { WorkflowPanel } from "@/components/WorkflowPanel";
import { ProjectWorkflowEditor } from "./ProjectWorkflowEditor";

describe("embedded launch steps", () => {
  const first = createWorkflow("不相关的任务");
  const workflow = { ...createWorkflow("本地服务"), steps: [
    createWorkflowStep({ type: "url", name: "打开前端", target: "http://localhost" }),
  ] };

  it("focuses on just the project steps, with a single-step action and no runtime dashboard", () => {
    const html = renderToStaticMarkup(<WorkflowPanel
      workflowId={workflow.id} workflows={[first, workflow]} preview={false}
      onSave={vi.fn()} onClose={vi.fn()} />);
    expect(html).toContain("启动步骤 · 本地服务");
    expect(html).toContain("单步调试");
    expect(html).toContain("打开前端");
    expect(html).toContain("保存步骤");
    expect(html).not.toMatch(/不相关的任务|选择工作流|新建工作流|官方模板|停止工作流|复制日志/);
  });

  it("provides management only without a project and never substitutes a missing target", () => {
    const props = { preview: true, onSaved: vi.fn(), onClose: vi.fn() };
    const management = renderToStaticMarkup(<ProjectWorkflowEditor {...props} />);
    expect(management).toContain("选择工作流");
    expect(management).toContain("新建工作流");
    const missing = renderToStaticMarkup(<ProjectWorkflowEditor {...props} workflowId="missing" />);
    expect(missing).toContain("找不到关联的工作流");
    expect(missing).not.toMatch(/选择工作流|添加步骤|单步调试/);
    expect(props.onSaved).not.toHaveBeenCalled();
  });
});
