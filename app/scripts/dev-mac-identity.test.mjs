import test from "node:test";
import assert from "node:assert/strict";
import { chooseIdentity } from "./dev-mac-identity.mjs";

const a = "A".repeat(40), b = "B".repeat(40);
const one = '  1) ' + a + ' "Apple Development: Example"';
const two = one + '\n  2) ' + b + ' "Apple Development: Other"';

test("use only a unique Apple development identity automatically", () => {
  assert.equal(chooseIdentity(one), a);
  assert.equal(chooseIdentity(one.replace("Apple Development", "Developer ID Application")), "-");
  assert.throws(() => chooseIdentity(two), /Multiple/);
});
test("pin survives new certificates and fails closed if the key disappears", () => {
  assert.equal(chooseIdentity(two, a), a);
  assert.throws(() => chooseIdentity("", a), /unavailable/);
  assert.throws(() => chooseIdentity(one, b), /unavailable/);
  assert.equal(chooseIdentity(two, a, "Apple Development: Other"), b);
});
