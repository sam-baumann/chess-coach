import { test } from "node:test";
import assert from "node:assert/strict";
import { Turn } from "./turn.ts";

const tool = (id: string) =>
  ({ type: "tool_start", toolUseId: id, name: "Bash", summary: `step ${id}` }) as const;

test("only steps still running are replayed", () => {
  const t = new Turn();
  t.start();
  t.apply(tool("a"));
  t.apply(tool("b"));
  t.apply({ type: "tool_end", toolUseId: "a", isError: false });
  assert.deepEqual(t.events(), [tool("b")]);
});

test("a half-written reply is replayed as one piece, and not once it is stored", () => {
  const t = new Turn();
  t.start();
  t.apply({ type: "assistant_delta", blockId: "m:0", text: "You were " });
  t.apply({ type: "assistant_delta", blockId: "m:0", text: "losing" });
  assert.deepEqual(t.events(), [{ type: "assistant_delta", blockId: "m:0", text: "You were losing" }]);
  t.apply({ type: "assistant_text", blockId: "m:0", text: "You were losing." });
  assert.deepEqual(t.events(), []);
});

test("a result leaves it busy, because a queued message may follow", () => {
  const t = new Turn();
  t.start();
  t.apply(tool("a"));
  t.apply({ type: "turn_done", costUsd: null });
  assert.deepEqual([t.busy, t.events()], [true, []]);
  t.end();
  assert.equal(t.busy, false);
});
