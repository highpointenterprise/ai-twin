import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { MongoClient } from "mongodb";
import { reconcileEndedCalls } from "../server/calls/recovery";
import { MongoCallRepository } from "../server/storage/calls";
import { CallRegistry } from "../server/store/calls";
import { TraceStore } from "../server/observability/trace";
import type { RedisCallState } from "../server/storage/redis";

test("restart recovery preserves provider timestamps and never ends a still-active call", { skip: !process.env.TEST_MONGODB_URI }, async t => {
  const mongo = await new MongoClient(process.env.TEST_MONGODB_URI!).connect();
  const db = mongo.db(`recovery_${randomUUID().replaceAll("-", "")}`);
  t.after(async () => { await db.dropDatabase(); await mongo.close(); });
  const calls = new MongoCallRepository(db); await calls.initialize();
  const registry = new CallRegistry(undefined, calls), traces = new TraceStore(calls);
  for (const sid of ["finished", "active"]) {
    await calls.create({ sid, agentId: "assistant", direction: "outbound", from: "+14155550100", to: "+14155550101", status: "in-progress" });
    await db.collection("calls").updateOne({ sid }, { $set: { requestId: sid, updatedAt: Date.now() - 300_000 } });
  }
  const released: string[] = [], finalized: string[] = [];
  const state = { release: async (id: string) => { released.push(id); }, removeLiveCall: async () => {} } as unknown as RedisCallState;
  const startedAt = "2026-11-27T21:30:00.000Z", endedAt = "2026-11-27T21:31:00.000Z";
  const recover = () => reconcileEndedCalls({ db, calls, registry, traces, state,
    usage: async sid => ({ status: sid === "finished" ? "completed" : "in-progress", duration: "60", price: null, priceUnit: null, startedAt, endedAt }),
    finalize: async sid => { finalized.push(sid); assert.equal((await calls.get(sid))?.endedAt, endedAt); } });
  await recover(); await recover();
  assert.deepEqual(released, ["finished"]); assert.deepEqual(finalized, ["finished"]);
  assert.equal((await calls.get("finished"))?.startedAt, startedAt);
  assert.equal((await calls.get("finished"))?.status, "completed");
  assert.equal((await calls.get("active"))?.status, "in-progress");
  assert.equal((await calls.get("active"))?.endedAt, undefined);
});
