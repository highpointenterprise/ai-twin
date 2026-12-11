import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { MongoCallRepository } from "../server/storage/calls";
import { authFixture } from "./auth-fixture";
import { agent } from "./helpers";
import { priceCall } from "../server/billing/cost";
import { UsageMeter } from "../server/billing/meter";
import { defaultRates } from "../server/billing/pricing";
const uri = process.env.TEST_MONGODB_URI;
test("call filters and totals include all matching pages and remain workspace-local", { skip: !uri }, async () => {
 const client = await new MongoClient(uri!).connect();
 const db = client.db(`live_report_${randomUUID().replaceAll("-", "")}`);
 const other = client.db(`live_report_${randomUUID().replaceAll("-", "")}`);
 try {
  const repo = new MongoCallRepository(db), isolated = new MongoCallRepository(other);
  await repo.initialize(); await isolated.initialize();
  const assistant = agent({ voiceMode: "live" });
  const input = { agentId: assistant.id, assistant, direction: "outbound" as const, from: "+15555550100", to: "+15555550101", status: "completed" as const };
  await repo.create({ ...input, sid: "A", createdAt: "2026-12-10T00:00:00.000Z" });
  await repo.create({ ...input, sid: "B", createdAt: "2026-12-11T00:00:00.000Z" });
  await repo.create({ ...input, assistant: agent(), sid: "C", createdAt: "2026-12-11T00:00:00.000Z" });
  await isolated.create({ ...input, sid: "secret-other-workspace" });
  const meter = new UsageMeter(); meter.addLlm("gpt-4.1", { promptTokens: 1000, completionTokens: 100, cachedTokens: 0 });
  await repo.saveCost("A", priceCall(meter, { direction: "outbound", to: input.to, durationSec: 0, amd: false }, defaultRates, { monthlyUsd: 0, expectedMinutesPerMonth: 1, egressUsdPerGb: 0, configured: true }));
  const filter = { voiceMode: "live" as const, from: "2026-12-01T00:00:00.000Z", to: "2026-12-12T00:00:00.000Z" };
  const first = await repo.list({ ...filter, limit: 1 });
  const second = await repo.list({ ...filter, limit: 1, cursor: first.nextCursor! });
  assert.deepEqual([...first.items, ...second.items].map(c => c.sid), ["B", "A"]);
  const total = await repo.costTotals(filter);
  assert.equal(total.calls, 2); assert.equal(total.pendingCalls, 1); assert.ok(total.knownSubtotalUsd > 0);
  assert.deepEqual((await repo.list({ ...filter, costStatus: "pending" })).items.map(c => c.sid), ["B"]);
  assert.equal((await isolated.costTotals({})).calls, 1);
 } finally { await db.dropDatabase(); await other.dropDatabase(); await client.close(); }
});
test("Live settings and call cost reports reject unauthenticated requests", { skip: !uri }, async () => {
 const fixture = await authFixture();
 try {
  for (const path of ["/api/live/settings", "/api/call-cost-summary", "/api/calls?voiceMode=live"]) {
   assert.equal((await fetch(fixture.url + path)).status, 401);
  }
 } finally { await fixture.close(); }
});
