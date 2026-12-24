import { nativeMessage } from "../nativeMessage";
import { invoke } from "@tauri-apps/api/core";
import type { WorkflowCapabilityDescriptor } from "@/types/actions";

function localize<T extends { title: string; description: string }>(field: T): T {
  return { ...field, title: nativeMessage(field.title), description: nativeMessage(field.description) };
}

export async function listWorkflowCapabilities(): Promise<WorkflowCapabilityDescriptor[]> {
  const items = await invoke<WorkflowCapabilityDescriptor[]>("list_workflow_capabilities");
  return items.map(item => ({
    ...localize(item),
    inputs: item.inputs.map(localize),
    outputs: item.outputs.map(localize),
  }));
}
