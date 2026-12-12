import test from "node:test";
import assert from "node:assert/strict";
import { liveReasonerHistory } from "../server/voice/live-history";
test("Live audio arriving during tool execution cannot break model tool-result ordering", () => {
 const result = liveReasonerHistory([
  { role: "assistant", content: "", toolCalls: [{ id: "a", name: "lookup", arguments: "{}" }] },
  { role: "user", content: "Thank you." },
  { role: "assistant", content: "Checking now." },
  { role: "tool", toolCallId: "a", content: '{"found":true}' },
 ]);
 assert.deepEqual(result.map(m => m.role), ["assistant", "tool", "user", "assistant"]);
 assert.equal(result[1].toolCallId, "a");
});
test("partial resumed histories never send dangling tool calls or orphan results", () => {
 assert.deepEqual(liveReasonerHistory([
  { role: "assistant", content: "", toolCalls: [{ id: "a", name: "lookup", arguments: "{}" }] },
  { role: "tool", toolCallId: "other", content: "{}" },
 ]), []);
});
