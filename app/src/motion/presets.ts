import gsap from "gsap";
import { motionDuration, motionEase } from "./tokens";

// Keep hit targets and text on their final pixel grid from the first frame.
// In particular, don't hide the webview while it is acquiring keyboard focus.
function reveal(target: gsap.TweenTarget, reduced: boolean, duration: number) {
  if (reduced) return;
  return gsap.fromTo(target, { opacity: 0.72 }, {
    opacity: 1, duration, ease: motionEase.standard, overwrite: "auto", clearProps: "opacity",
  });
}

export function animatePanelEnter(target: gsap.TweenTarget, reduced: boolean) {
  return reveal(target, reduced, motionDuration.micro);
}

export function animateDialogEnter(target: gsap.TweenTarget, reduced: boolean) {
  return reveal(target, reduced, motionDuration.quick);
}

export function animateListEnter(targets: gsap.TweenTarget, reduced: boolean) {
  if (reduced) return;
  // Avoid replaying the entire history or allocating a tween per offscreen row.
  const items = gsap.utils.toArray<Element>(targets).slice(0, 6);
  if (!items.length) return;
  return gsap.from(items, {
    opacity: 0.65, duration: motionDuration.micro, stagger: 0.012,
    ease: motionEase.standard, overwrite: "auto",
  });
}
