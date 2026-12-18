import { t } from "../i18n";
import type { Action, CapabilityValue, CompletionRule, WorkflowDefinition, WorkflowFailurePolicy, WorkflowRetryPolicy, WorkflowStep } from "@/types/actions";
import { workflowId } from "./workflow";

export type WorkflowTemplateCategory = "dev" | "test" | "release" | "monitor";

export interface WorkflowTemplateSummary {
  id: string;
  name: string;
  category: WorkflowTemplateCategory;
  description: string;
  stepCount: number;
}

export interface WorkflowTemplateStepDraft {
  referenceKey?: string;
  name: string;
  action: Action;
  completion: CompletionRule;
  delayMs?: number;
  retry?: WorkflowRetryPolicy;
  onFailure?: WorkflowFailurePolicy;
}

export interface WorkflowTemplateDefinition {
  id: string;
  name: string;
  category: WorkflowTemplateCategory;
  description: string;
  failurePolicy: WorkflowFailurePolicy;
  steps: WorkflowTemplateStepDraft[];
}

export interface WorkflowTemplatePackage {
  id: string;
  name: string;
  version: string;
  description?: string;
  templates: WorkflowTemplateDefinition[];
}

const PROJECT_DIR = "/path/to/project";
const LOCAL_BASE_URL = "http://127.0.0.1:3000";

function shellStep(name: string, content: string, completion: CompletionRule): WorkflowTemplateStepDraft {
  return {
    name,
    action: {
      type: "script",
      name,
      shell: "terminal",
      content,
    },
    completion,
  };
}

function capabilityStep(
  referenceKey: string,
  name: string,
  capabilityId: string,
  inputs: Record<string, CapabilityValue>,
): WorkflowTemplateStepDraft {
  return {
    referenceKey,
    name,
    action: {
      type: "capability",
      name,
      capabilityId,
      inputs,
    },
    completion: { type: "capability_completed" },
  };
}

const TEMPLATES: WorkflowTemplateDefinition[] = [
  {
    id: "interactive-screenshot",
    name: t("交互式截图", "Interactive screenshot"),
    category: "dev",
    description: t("等待你选择并确认截图，再把 PNG 作为可供后续步骤引用的工作流产物。", "Confirm a capture to save a PNG for later workflow steps."),
    failurePolicy: "stop",
    steps: [
      capabilityStep("capture", t("选择并确认截图", "Confirm screenshot"), "screenshot.capture", {
        copyToClipboard: true,
        timeoutSeconds: 300,
      }),
    ],
  },
  {
    id: "screenshot-ocr-translate",
    name: t("截图 OCR 并翻译", "Screenshot OCR and translation"),
    category: "dev",
    description: t("确认截图后使用系统 OCR 识别文字，翻译成中文并把译文写入剪贴板。", "Recognize text with system OCR, translate to Chinese and copy the result."),
    failurePolicy: "stop",
    steps: [
      capabilityStep("capture", t("选择并确认截图", "Confirm screenshot"), "screenshot.capture", {
        copyToClipboard: false,
        timeoutSeconds: 300,
      }),
      capabilityStep("ocr", t("识别截图文字", "Recognize text"), "ocr.recognize", {
        path: "${steps.$capture.outputs.path}",
      }),
      capabilityStep("translate", t("翻译成中文", "Translate to Chinese"), "translation.translate", {
        text: "${steps.$ocr.outputs.text}",
        targetLanguage: "zh-Hans",
      }),
      capabilityStep("copy", t("复制译文", "Copy translation"), "clipboard.write_text", {
        text: "${steps.$translate.outputs.targetText}",
      }),
    ],
  },
  {
    id: "clipboard-text-pipeline",
    name: t("剪贴板文本处理", "Process clipboard text"),
    category: "dev",
    description: t("读取剪贴板，移除“[草稿]”标记，组合结果后写回剪贴板；无需脚本。", "Remove the [Draft] tag and write the result back without a script."),
    failurePolicy: "stop",
    steps: [
      capabilityStep("read", t("读取剪贴板", "Read clipboard"), "clipboard.read_text", {}),
      capabilityStep("replace", t("移除草稿标记", "Remove draft tag"), "text.replace", {
        text: "${steps.$read.outputs.text}",
        find: t("[草稿]", "[Draft]"),
        replace: "",
      }),
      capabilityStep("template", t("组合结果", "Combine results"), "text.template", {
        template: t("整理结果：\n${steps.$replace.outputs.text}", "Result:\n${steps.$replace.outputs.text}"),
      }),
      capabilityStep("write", t("写回剪贴板", "Write clipboard"), "clipboard.write_text", {
        text: "${steps.$template.outputs.text}",
      }),
    ],
  },
  {
    id: "start-local-project",
    name: t("启动本地项目", "Start local project"),
    category: "dev",
    description: t("进入项目目录，安装依赖并启动开发服务；生成后先把路径和端口改成你的项目。", "Install dependencies and start the dev server. Set your folder and port first."),
    failurePolicy: "stop",
    steps: [
      shellStep(
        t("启动开发服务", "Start dev server"),
        `cd ${PROJECT_DIR} && npm install && npm run dev`,
        { type: "process_started", stabilizationMs: 1200, timeoutMs: 20_000 },
      ),
      shellStep(
        t("检查本地端口", "Check local port"),
        `curl -fsS ${LOCAL_BASE_URL}/ >/dev/null`,
        { type: "process_exit", successCodes: [0], timeoutMs: 30_000 },
      ),
    ],
  },
  {
    id: "test-and-build",
    name: t("测试并构建", "Test and build"),
    category: "test",
    description: t("执行前端测试和构建，适合提交前绑定到虚拟键盘。", "Run frontend tests and build before committing."),
    failurePolicy: "stop",
    steps: [
      shellStep(
        t("运行测试", "Run tests"),
        `cd ${PROJECT_DIR} && npm test`,
        { type: "process_exit", successCodes: [0], timeoutMs: 180_000 },
      ),
      shellStep(
        t("运行构建", "Build"),
        `cd ${PROJECT_DIR} && npm run build`,
        { type: "process_exit", successCodes: [0], timeoutMs: 180_000 },
      ),
    ],
  },
  {
    id: "release-preflight",
    name: t("发布前检查", "Release checks"),
    category: "release",
    description: t("检查工作区、测试、构建和基础安全扫描入口，适合发布前跑一遍。", "Check workspace, tests, build and an optional security scan before release."),
    failurePolicy: "stop",
    steps: [
      shellStep(
        t("查看 Git 状态", "Git status"),
        `cd ${PROJECT_DIR} && git status --short`,
        { type: "process_exit", successCodes: [0], timeoutMs: 20_000 },
      ),
      shellStep(
        t("运行测试", "Run tests"),
        `cd ${PROJECT_DIR} && npm test`,
        { type: "process_exit", successCodes: [0], timeoutMs: 180_000 },
      ),
      shellStep(
        t("运行构建", "Build"),
        `cd ${PROJECT_DIR} && npm run build`,
        { type: "process_exit", successCodes: [0], timeoutMs: 180_000 },
      ),
      shellStep(
        t("可选 Trivy 扫描", "Optional Trivy scan"),
        `cd ${PROJECT_DIR} && command -v trivy >/dev/null && trivy fs --scanners vuln,secret . || echo "${t("trivy 未安装，跳过扫描", "Trivy missing, skipping scan")}"`,
        { type: "process_exit", successCodes: [0], timeoutMs: 300_000 },
      ),
    ],
  },
  {
    id: "api-smoke-test",
    name: t("API Smoke 测试", "API smoke test"),
    category: "test",
    description: t("用 curl 检查健康接口，后续可替换成 Newman、Bruno CLI 或 Hurl。", "Check health using curl. You can substitute Newman, Bruno CLI or Hurl."),
    failurePolicy: "stop",
    steps: [
      shellStep(
        t("检查健康接口", "Check health"),
        `curl -fsS ${LOCAL_BASE_URL}/health`,
        { type: "process_exit", successCodes: [0], timeoutMs: 30_000 },
      ),
    ],
  },
  {
    id: "local-service-monitor",
    name: t("本地服务监控", "Monitor local service"),
    category: "monitor",
    description: t("检查本地服务 URL，失败时停止；适合作为监控/巡检工作流的起点。", "Check a local URL and stop on failure. Use as a monitoring template."),
    failurePolicy: "stop",
    steps: [
      shellStep(
        t("检查服务首页", "Check homepage"),
        `curl -fsS ${LOCAL_BASE_URL}/ >/dev/null`,
        { type: "process_exit", successCodes: [0], timeoutMs: 20_000 },
      ),
      shellStep(
        t("检查健康接口", "Check health"),
        `curl -fsS ${LOCAL_BASE_URL}/health >/dev/null`,
        { type: "process_exit", successCodes: [0], timeoutMs: 20_000 },
      ),
    ],
  },
];

export const BUILTIN_WORKFLOW_TEMPLATE_PACKAGE: WorkflowTemplatePackage = {
  id: "devlauncher.workflow-pack.devops-core",
  name: "DevOps Core Workflows",
  version: "1.0.0",
  description: t("开发、测试、发布前检查和本地服务监控工作流模板。", "Workflows for development, testing, release and local monitoring."),
  templates: TEMPLATES,
};

export const WORKFLOW_TEMPLATE_CATEGORY_LABELS: Record<WorkflowTemplateCategory, string> = {
  dev: t("开发", "Development"),
  test: t("测试", "Testing"),
  release: t("发布", "Release"),
  monitor: t("监控", "Monitoring"),
};

export function listWorkflowTemplates(): WorkflowTemplateSummary[] {
  return TEMPLATES.map((template) => ({
    id: template.id,
    name: template.name,
    category: template.category,
    description: template.description,
    stepCount: template.steps.length,
  }));
}

function stableValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, stableValue(entry)]),
    );
  }
  return value;
}

function valuesMatch(left: unknown, right: unknown): boolean {
  return JSON.stringify(stableValue(left)) === JSON.stringify(stableValue(right));
}

function materializeTemplateValue(value: unknown, stepIds: Map<string, string>): unknown {
  if (typeof value === "string") {
    return value.replace(
      /\$\{steps\.\$([^.}]+)\.outputs\./g,
      (_match, key: string) => `\${steps.${stepIds.get(key) ?? `$${key}`}.outputs.`,
    );
  }
  if (Array.isArray(value)) {
    return value.map((entry) => materializeTemplateValue(entry, stepIds));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [key, materializeTemplateValue(entry, stepIds)]),
    );
  }
  return value;
}

export function matchingOfficialTemplateId(workflow: WorkflowDefinition): string | undefined {
  return TEMPLATES.find((template) => (
    workflow.name === template.name
    && workflow.description === template.description
    && workflow.enabled
    && workflow.failurePolicy === template.failurePolicy
    && !(workflow.configFiles?.length)
    && !workflow.defaultConfigId
    && workflow.steps.length === template.steps.length
    && workflow.steps.every((step, index) => {
      const templateStep = template.steps[index];
      const templateStepIds = new Map(
        template.steps
          .map((entry, stepIndex) => entry.referenceKey
            ? [entry.referenceKey, workflow.steps[stepIndex]?.id ?? ""] as const
            : null)
          .filter((entry): entry is readonly [string, string] => Boolean(entry)),
      );
      return Boolean(
        templateStep
        && step.name === templateStep.name
        && step.enabled
        && step.condition.type === "always"
        && step.delayMs === (templateStep.delayMs ?? 0)
        && valuesMatch(step.retry, templateStep.retry)
        && step.onFailure === templateStep.onFailure
        && valuesMatch(step.action, materializeTemplateValue(templateStep.action, templateStepIds))
        && valuesMatch(step.completion, templateStep.completion)
      );
    })
  ))?.id;
}

export function createWorkflowFromTemplateDefinition(template: WorkflowTemplateDefinition): WorkflowDefinition {
  if (!template.steps.length) throw new Error(`workflow template has no steps: ${template.id}`);
  const now = new Date().toISOString();
  const generatedStepIds = template.steps.map(() => workflowId("step"));
  const templateStepIds = new Map(
    template.steps
      .map((step, index) => step.referenceKey
        ? [step.referenceKey, generatedStepIds[index]] as const
        : null)
      .filter((entry): entry is readonly [string, string] => Boolean(entry)),
  );
  return {
    id: workflowId("workflow"),
    name: template.name,
    description: template.description,
    enabled: true,
    failurePolicy: template.failurePolicy,
    steps: template.steps.map<WorkflowStep>((step, index) => ({
      id: generatedStepIds[index],
      name: step.name,
      enabled: true,
      action: materializeTemplateValue(step.action, templateStepIds) as Action,
      condition: { type: "always" },
      completion: { ...step.completion },
      delayMs: step.delayMs ?? 0,
      retry: step.retry ? { ...step.retry } : undefined,
      onFailure: step.onFailure,
    })),
    createdAt: now,
    updatedAt: now,
  };
}

export function createWorkflowFromTemplate(templateId: string): WorkflowDefinition {
  const template = TEMPLATES.find((item) => item.id === templateId);
  if (!template) throw new Error(`unknown workflow template: ${templateId}`);
  return createWorkflowFromTemplateDefinition(template);
}

export function createWorkflowsFromTemplatePackage(pkg: WorkflowTemplatePackage): WorkflowDefinition[] {
  if (!pkg.templates.length) throw new Error(t("模板包没有可导入的工作流。", "No workflows to import."));
  return pkg.templates.map(createWorkflowFromTemplateDefinition);
}
