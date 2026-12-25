import { test } from "node:test";
import assert from "node:assert/strict";
import { isAllowedClient } from "./access.ts";

test("only this machine and the configured proxy may connect", () => {
  for (const own of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
    assert.ok(isAllowedClient(own, null), own);
  }
  assert.ok(isAllowedClient("192.168.0.86", "192.168.0.86"));
  assert.ok(isAllowedClient("::ffff:192.168.0.86", "192.168.0.86"));
  for (const other of ["192.168.0.8", "192.168.0.186", "192.168.0.866", "127.0.0.1.example", "", undefined]) {
    assert.ok(!isAllowedClient(other, "192.168.0.86"), String(other));
  }
  assert.ok(!isAllowedClient("192.168.0.86", null));
});
