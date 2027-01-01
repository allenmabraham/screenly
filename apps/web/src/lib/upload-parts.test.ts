import assert from "node:assert/strict";
import test from "node:test";

import {
  calculatePartSize,
  completePartList,
  expectedParts,
} from "./upload-parts";

test("recordings require every part once including a final short part", () => {
  const boundary = 10 * 1024 ** 2;
  assert.equal(expectedParts(boundary), 1);
  assert.equal(expectedParts(boundary + 1), 2);
  const first = { partNumber: 1 };
  assert.ok(completePartList(boundary + 1, [first, { partNumber: 2 }]));
  assert.equal(completePartList(boundary + 1, [first]), false);
  assert.equal(completePartList(boundary + 1, [first, first]), false);
  assert.equal(
    completePartList(boundary + 1, [first, { partNumber: 3 }]),
    false,
  );
});

test("even the largest configurable recording fits the multipart limit", () => {
  const size = 100 * 1024 ** 3;
  assert.equal(calculatePartSize(size), 11 * 1024 ** 2);
  assert.ok(expectedParts(size) <= 10_000);
});
