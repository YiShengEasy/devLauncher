import test from "node:test";
import assert from "node:assert/strict";
import { pointerStep, followOffset } from "../../src/builtins/remotedesk/viewer/gestures.js";

test("equal velocity gives consistent pointer travel at different screen refresh rates", () => {
  const a = pointerStep(6, -4, 16, 400, 1.6, 100, 1);
  const b = pointerStep(3, -2, 8, 400, 1.6, 100, 1);
  assert.equal(a.x, b.x * 2);
  assert.equal(a.y, b.y * 2);
  assert.ok(a.x > 0 && a.y < 0);
});

test("slow strokes allow precision and zoom scales down motion in desktop pixels", () => {
  const speed = (dt, zoom, sens) => pointerStep(8, 0, dt, 400, 1.6, sens, zoom).x;
  assert.ok(speed(60, 1, 100) < speed(6, 1, 100));
  assert.equal(speed(15, 2, 100), speed(15, 1, 50));
  assert.ok(Number.isFinite(speed(0, 1, 100)));
  assert.deepEqual(pointerStep(0, 0, 0, 0, 1, 100, 1), { x: 0, y: 0 });
});

test("follow keeps the pointer visible while leaving the center stationary", () => {
  assert.equal(followOffset(-160, .5, 640, 320), -160);
  assert.equal(followOffset(-160, 0, 640, 320), 0);
  assert.equal(followOffset(-160, 1, 640, 320), -320);
  assert.equal(followOffset(0, 0, 160, 320), 80);
  for (const viewport of [90, 320, 400, 912]) {
    let left = 0;
    const content = viewport * 3;
    for (const delta of [1, -1]) {
      for (let step = 0; step <= 100; step++) {
        const position = delta === 1 ? step / 100 : 1 - step / 100;
        const next = followOffset(left, position, content, viewport);
        assert.ok(next <= 0 && next >= viewport - content);
        assert.ok(next + content * position >= 0 && next + content * position <= viewport);
        assert.ok(delta * (next - left) <= .0001);
        left = next;
      }
    }
  }
});
