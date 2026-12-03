import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { MeetingJournal } from "../server/meetings/journal";
import { MeetingStore } from "../server/meetings/store";
import { TraceStore } from "../server/observability/trace";
import { loadCallTrace } from "../lib/call-trace";
import { meetingInputSchema, type MeetingRecord } from "../lib/meetings";
import { meetingProviderError } from "../server/meetings/provider-error";

test("meeting provider validation details redact credentials and media URLs", async () => {
  const detail = await meetingProviderError(Response.json({ automatic_leave: { activate_after: ["Ensure this value is greater than or equal to 1."] }, token: "private", message: "Rejected https://example.com/agent#capability", authorization: "private" }, { status: 400 }));
  assert.match(detail, /greater than or equal to 1/);
  assert.doesNotMatch(detail, /private|capability|example.com/);
  assert.match(await meetingProviderError(new Response("<html>private</html>")), /non-JSON/);
});

const uri = process.env.MONGODB_TEST_URI ?? process.env.TEST_MONGODB_URI;
test("meeting logs survive restart beyond memory limits and remain owner scoped", { skip: !uri }, async () => {
  const client = await new MongoClient(uri!).connect();
  const db = client.db(`meeting_test_${randomUUID().replaceAll("-", "")}`);
  try {
    const journal = new MeetingJournal(db, "owner-a");
    await journal.initialize();
    const record: MeetingRecord = { ...meetingInputSchema.parse({ agentId: randomUUID(), meetingUrl: "https://meet.google.com/abc-defg-hij" }), id: randomUUID(), displayName: "Agent", phase: "joining", createdAt: Date.now(), updatedAt: Date.now() };
    const store = new MeetingStore(undefined, value => journal.save(value));
    store.create(record);
    const traces = new TraceStore(journal), trace = traces.for(record.id);
    for (let i = 0; i < 1205; i++) trace.log("meeting.test", { sequence: i, token: "secret-value" });
    trace.say("agent", "Hello", 200);
    await traces.flush(); await journal.flush();
    const restarted = new MeetingJournal(db, "owner-a");
    const all = await loadCallTrace(async query => {
      const params = new URLSearchParams(query);
      const page = await restarted.trace(record.id, { limit: Number(params.get("limit")), eventsCursor: params.get("eventsCursor") ?? undefined, transcriptCursor: params.get("transcriptCursor") ?? undefined });
      assert.ok(page);
      return page;
    });
    assert.equal(all.events.length, 1206);
    assert.equal(all.transcript.length, 1);
    assert.equal(all.stats.avgLatencyMs, 200);
    assert.equal(new Set(all.events.map(row => row.id)).size, 1206);
    assert.doesNotMatch(JSON.stringify(all), /secret-value/);
    const other = new MeetingJournal(db, "owner-b");
    assert.deepEqual(await other.list(), []);
    assert.equal(await other.trace(record.id), undefined);
    const restored = new MeetingStore(undefined, value => restarted.save(value), await restarted.list());
    assert.equal(restored.get(record.id).phase, "failed");
    await restarted.flush();
    assert.equal((await restarted.get(record.id))?.phase, "failed");
    await assert.rejects(restarted.trace(record.id, { eventsCursor: "bad" }), /cursor/);
  } finally { await db.dropDatabase(); await client.close(); }
});
