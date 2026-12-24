import { t as trUi } from "../../i18n";
import { restoreCalloutGeometry, type StoredScreenshotAnnotation } from "../screenshotStore";

export type MarkerTone = NonNullable<StoredScreenshotAnnotation["tone"]>;
export type Annotation = StoredScreenshotAnnotation & { tone: MarkerTone; color: string };

export const toneMeta: Record<MarkerTone, { label: string; color: string }> = {
  problem: { label: trUi("问题", "Issue"), color: "#ff3b30" },
  expected: { label: trUi("期望", "Expected"), color: "#34c759" },
  focus: { label: trUi("关注", "Focus"), color: "#ffcc00" },
};

export function reportAnnotation(annotation: StoredScreenshotAnnotation): Annotation {
  const color = annotation.color?.toLowerCase();
  let tone = annotation.tone ?? "problem";
  if (color === "#34c759") tone = "expected";
  if (color === "#ffcc00" || color === "#ffd60a") tone = "focus";
  if (color === "#ff3b30" || color === "#ff6b7a") tone = "problem";
  return { ...annotation, tone, color: annotation.color || toneMeta[tone].color };
}

export function describePosition(annotation: Annotation) {
  const box = restoreCalloutGeometry(annotation, { x: 0, y: 0, w: 100, h: 100 });
  if (!box) return trUi(`坐标约 ${Math.round(annotation.x * 100)}%, ${Math.round(annotation.y * 100)}%`, `Near ${Math.round(annotation.x * 100)}%, ${Math.round(annotation.y * 100)}%`);
  const { x, y, w, h } = box.rect;
  return trUi(`框选区域约 (${Math.round(x)}%, ${Math.round(y)}%) 至 (${Math.round(x + w)}%, ${Math.round(y + h)}%)`, `Region from (${Math.round(x)}%, ${Math.round(y)}%) to (${Math.round(x + w)}%, ${Math.round(y + h)}%)`);
}

export function drawCalloutBox(
  ctx: CanvasRenderingContext2D, annotation: Annotation, width: number, height: number,
) {
  const box = restoreCalloutGeometry(annotation, { x: 0, y: 0, w: width, h: height });
  if (!box) return;
  const { rect: { x, y, w, h }, labelPos, lw } = box;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const horizontal = Math.abs(labelPos.x - cx) > Math.abs(labelPos.y - cy);
  const targetX = horizontal ? (labelPos.x >= cx ? x + w : x) : cx;
  const targetY = horizontal ? cy : (labelPos.y >= cy ? y + h : y);
  const angle = Math.atan2(targetY - labelPos.y, targetX - labelPos.x);
  const size = Math.min(14, Math.hypot(targetX - labelPos.x, targetY - labelPos.y) / 2);

  ctx.save();
  ctx.fillStyle = ctx.strokeStyle = annotation.color;
  ctx.lineWidth = lw;
  ctx.lineJoin = "round";
  ctx.beginPath();
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, 6);
  else ctx.rect(x, y, w, h);
  ctx.stroke();
  ctx.globalAlpha = 0.08;
  ctx.fill();
  ctx.globalAlpha = 1;
  ctx.beginPath();
  ctx.moveTo(labelPos.x, labelPos.y);
  ctx.lineTo(targetX, targetY);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(targetX, targetY);
  for (const side of [-0.42, 0.42]) {
    ctx.lineTo(targetX - size * Math.cos(angle + side), targetY - size * Math.sin(angle + side));
  }
  ctx.closePath();
  ctx.fill();
  ctx.restore();
}
