// Shared by the React phone app and the two standalone HTML entry points.
// Only the active dialog owns focus. Render labels as text, including model names.
let dismiss;
export function openPicker(trigger, { title, closeLabel, value, options, onValueChange }) {
  dismiss?.();
  const dialog = document.createElement("dialog");
  dialog.className = "picker-sheet";
  dialog.setAttribute("aria-label", title);
  function append(parent, tag, text) {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    parent.append(node);
    return node;
  }
  const top = append(dialog, "section");
  append(top, "strong", title);
  const close = append(top, "button");
  close.type = "button";
  close.setAttribute("aria-label", closeLabel);
  const list = append(dialog, "div");
  const buttons = [];
  let selected;
  function dispose() {
    if (dismiss !== dispose) return;
    dismiss = undefined;
    trigger.setAttribute("aria-expanded", "false");
    if (dialog.open) dialog.close();
    dialog.remove();
    if (trigger.isConnected && !trigger.disabled) trigger.focus({preventScroll:true});
  }
  dismiss = dispose;
  // Limit drag-to-dismiss to the heading so scrolling long option lists
  // never selects an item or dismisses the sheet.
  let drag;
  top.onpointerdown = event => {
    if (event.isPrimary && event.pointerType === "touch" && !close.contains(event.target)) {
      drag = { id:event.pointerId, y:event.clientY, x:event.clientX };
      top.setPointerCapture(event.pointerId);
    }
  };
  top.onpointercancel = () => { drag = undefined; };
  top.onpointerup = event => {
    if (drag?.id !== event.pointerId) return;
    const dy = event.clientY - drag.y;
    if (dy > 48 && dy > Math.abs(event.clientX - drag.x)) dispose();
    drag = undefined;
  };
  close.onclick = dispose;
  dialog.onclose = dispose;
  dialog.oncancel = e => { e.preventDefault(); dispose(); };
  dialog.onclick = e => {
    if (e.target !== dialog) return;
    const r = dialog.getBoundingClientRect();
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) dispose();
  };
  for (const item of options) {
    const button = append(list, "button");
    button.type = "button";
    button.dataset.value = item.value;
    button.disabled = !!item.disabled;
    button.setAttribute("aria-pressed", String(item.value === value));
    append(button, "span", item.label);
    if (item.detail) append(button, "small", item.detail);
    if (!button.disabled) {
      buttons.push(button);
      if (item.value === value) selected = button;
    }
    button.onclick = () => {
      dispose();
      if (item.value !== value) onValueChange(item.value);
    };
  }
  dialog.onkeydown = e => {
    if (!buttons.length || !["ArrowDown","ArrowUp","Home","End"].includes(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const i = buttons.indexOf(document.activeElement);
    const last = buttons.length - 1;
    const next = e.key === "Home" ? 0 : e.key === "End" ? last :
      e.key === "ArrowDown" ? (i === last ? 0 : i + 1) : (i <= 0 ? last : i - 1);
    buttons[next].focus();
  };
  (document.fullscreenElement || document.body).append(dialog);
  trigger.setAttribute("aria-expanded", "true");
  const initial = selected || buttons[0] || close;
  initial.autofocus = true;
  dialog.showModal();
  initial.focus({preventScroll:true});
  initial.scrollIntoView({block:"nearest"});
  return dispose;
}
