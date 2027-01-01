import assert from "node:assert/strict";
import test from "node:test";

import { canRemoveMember } from "./member-policy";

test("owners can remove admins and members; admins can only remove members", () => {
  for (const actor of ["owner", "admin", "member"] as const) {
    assert.equal(canRemoveMember(actor, "owner"), false);
    assert.equal(canRemoveMember(actor, "admin"), actor === "owner");
    assert.equal(canRemoveMember(actor, "member"), actor !== "member");
  }
});
