import test from "node:test";
import assert from "node:assert/strict";
import { trackpad } from "../../src/builtins/remotedesk/viewer/gestures.js";

function setup(t, n) {
  let now = 0, next = 1;
  const events = [], frames = new Map();
  t.mock.method(performance, "now", () => now);
  globalThis.requestAnimationFrame = cb => { frames.set(next, cb); return next++; };
  globalThis.cancelAnimationFrame = id => frames.delete(id);
  t.after(() => {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  });
  const pad = trackpad(Object.fromEntries(["click","move","scroll","drag","gesture"]
    .map(type => [type,(...args) => events.push([type,...args])])));
  const each = cb => { for (let i=0; i<n; i++) cb(i); };
  each(i => pad.down(i, i*50, 20));
  return {
    pad, events, frames,
    slide: (dx,dy) => each(i => pad.move(i,i*50+dx,20+dy)),
    lift: () => each(i => pad.up(i)),
    advance(dt) {
      now += dt;
      const batch = [...frames.values()];
      frames.clear();
      batch.forEach(cb => cb(now));
    }
  };
}

test("tap, double tap, movement and cancel", t => {
  const {pad,events,lift}=setup(t,1);
  pad.move(0,1,20);
  lift();
  pad.down(0,0,20);
  lift();
  pad.down(0,0,20);
  pad.move(0,8,18);
  pad.cancel();
  lift();
  assert.deepEqual(events,[["click",0],["click",0],["move",8,-2]]);
});

test("two-finger tap emits one right click, remaining finger suppressed", t => {
  const {pad,events}=setup(t,2);
  pad.up(1);
  pad.move(0,65,120);
  pad.up(0);
  assert.deepEqual(events,[["click",2]]);
});

test("parallel scroll keeps direction, coasts and stops on touch", t => {
  const {pad,events,frames,slide,advance,lift}=setup(t,2);
  advance(32);
  slide(0,-48);
  lift();
  assert.deepEqual(events,[["scroll",0,-48]]);
  advance(16);
  assert(events[1][2]<0 && events[1][2]>-48);
  pad.down(5,42,42);
  assert.equal(frames.size,0);
});

test("slow horizontal scroll never navigates; cancellation stops inertia", t => {
  const {events,pad,frames,slide,advance,lift}=setup(t,2);
  advance(230);
  slide(80,0);
  advance(20);
  slide(105,0);
  lift();
  assert(events.every(([type])=>type==="scroll"));
  assert.equal(events.reduce((acc,event)=>acc+event[1],0),105);
  assert.equal(frames.size,1);
  pad.cancel();
  assert.equal(frames.size,0);
});

for (const [name,n,x,y] of [
  ["back",2,80,0],["forward",2,-80,0],["left",3,-70,0],["right",3,70,0],
  ["mission",3,0,-70],["windows",3,0,70],
]) test(name+" fires once without scroll or extra tap", t=>{
  const {events,advance,slide,lift}=setup(t,n);
  advance(60);
  slide(x,y);
  slide(2*x,2*y);
  lift();
  assert.deepEqual(events,[["gesture",name]]);
});

test("pinch out and in without pan", t=>{
  const {pad,events,lift}=setup(t,2);
  pad.move(0,-20,20);
  pad.move(1,70,20);
  pad.move(0,0,20);
  pad.move(1,50,20);
  lift();
  assert.deepEqual(events,[["gesture","zoomIn"],["gesture","zoomOut"]]);
});

test("hold then drag releases on cancel", async t=>{
  const {events,pad,slide,lift}=setup(t,3);
  await new Promise(resolve=>setTimeout(resolve,330));
  slide(36,0);
  pad.cancel();
  lift();
  assert.deepEqual(events,[["drag",true],["move",12,0],["move",12,0],["move",12,0],["drag",false]]);
});

test("four-finger spread shows desktop; no accidental three-finger gesture", t=>{
  const {events,pad,lift}=setup(t,4);
  [-52,28,122,202].forEach((x,i)=>pad.move(i,x,20));
  lift();
  assert.deepEqual(events,[["gesture","desktop"]]);
});
