// Base UI keeps hidden inputs next to triggers for native form submission.
// Only visible tab stops participate in the loop for non-native modal panels.
export function wrapPanelTab(
  event: Pick<KeyboardEvent, "key" | "shiftKey" | "preventDefault">,
  panel: HTMLElement | null,
) {
  if (event.key !== "Tab" || !panel) return;
  const targets = Array.from(panel.querySelectorAll<HTMLElement>(
    "button, input, select, textarea, a[href], [tabindex]",
  )).filter(node =>
    node.tabIndex >= 0 &&
    !node.matches(':disabled, [aria-disabled="true"]') &&
    !node.closest("[inert], [hidden]") &&
    node.getClientRects().length > 0,
  );
  if (!targets.length) return;
  const first = targets[0];
  const last = targets[targets.length - 1];
  const active = panel.ownerDocument.activeElement;
  if (active === panel || !panel.contains(active) || active === (event.shiftKey ? first : last)) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}
