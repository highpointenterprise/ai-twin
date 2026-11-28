import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "undici";
import express from "express";
import Redis from "ioredis";
import { postServerEvent, DeliveryError } from "../server/webhooks/transport";
import { readiness, healthHandler } from "../server/runtime/health";
import { deploymentRoutes } from "../server/runtime/deployment";
import { CallQueue, QueueFullError } from "../server/storage/call-queue";
import { RedisCallState } from "../server/storage/redis";
import { limitedSynthesizer } from "../server/speech/limited";

for (const status of [200, 429, 500]) test(`streaming webhook HTTP ${status} cannot crash the worker when its body is discarded`, async t => {
  const server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "text/plain", "retry-after": "2" });
    res.write("response still streaming");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const agent = new Agent({ connect: (_options, callback) => {
    const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
    socket.once("connect", () => callback(null, socket));
    socket.once("error", error => callback(error, null));
  } });
  t.after(async () => { await agent.destroy(); server.closeAllConnections(); server.close(); });
  const send = () => postServerEvent({ url: "https://receiver.example/hook", timeoutSeconds: 1, body: "{}", id: "test-delivery" }, agent);
  if (status === 200) assert.equal(await send(), 200);
  else await assert.rejects(send(), error => error instanceof DeliveryError && error.status === status && error.retryable);
  await delay(30);
});

test("readiness returns 503 for dependency failures and timeouts instead of unconditional 200", async t => {
  let database = true, worker = true;
  const check = readiness({ database: () => { if (!database) throw new Error("private database credentials"); }, workspace: () => worker }, 0);
  const app = express(); app.get("/health", healthHandler(check));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
  assert.equal((await fetch(url)).status, 200);
  database = false;
  const failed = await fetch(url); assert.equal(failed.status, 503);
  assert.deepEqual((await failed.json()).checks, { database: false, workspace: true });
  database = true; worker = false; assert.equal((await fetch(url)).status, 503);
  worker = true; assert.equal((await fetch(url)).status, 200);
  const timeout = readiness({ stalled: () => new Promise(() => {}) }, 0);
  assert.equal((await timeout()).status, "unavailable");
});

const integration = { skip: !process.env.TEST_REDIS_URL };
async function redisFixture(t: import("node:test").TestContext) {
  const redis = new Redis(process.env.TEST_REDIS_URL!);
  const prefix = `stability-${randomUUID()}`;
  await redis.ping();
  t.after(async () => { const keys = await redis.keys(`${prefix}*`); if (keys.length) await redis.del(...keys); await redis.quit(); });
  return { redis, prefix };
}

test("50,000 queued contacts stay durable and share a four-call limit across workspaces", integration, async t => {
  const { redis, prefix } = await redisFixture(t);
  const global = `${prefix}:{calls}:global`, a = `${prefix}:{calls}:a`, b = `${prefix}:{calls}:b`;
  const queueA = new CallQueue(redis, a, global), queueB = new CallQueue(redis, b, global);
  for (let start = 0; start < 50000; start += 1000) {
    const pipeline = redis.pipeline();
    for (let i = start; i < start + 1000; i++) pipeline.zadd(`${i % 2 ? a : b}:queue`, 0, `call-${String(i).padStart(6, "0")}`);
    const results = await pipeline.exec(); assert.ok(results?.every(([err]) => !err));
  }
  const stateA = new RedisCallState(redis, a, global, 4), stateB = new RedisCallState(redis, b, global, 4);
  const options = { concurrencyLimit: 50, globalConcurrencyLimit: 4, dispatchesPerMinute: 60000, leaseTtlMs: 600000, processingTtlMs: 120000 };
  const claimed: string[] = [];
  for (let n = 0; n < 4; n++) {
    await redis.del(`${global}:next-dispatch`);
    const result = await (n % 2 ? queueA : queueB).claim(options);
    assert.equal(result.status, "claimed"); if (result.status === "claimed") claimed.push(result.id);
  }
  assert.equal(await queueA.depth() + await queueB.depth(), 49996);
  assert.equal((await queueA.claim(options)).status, "at-capacity");
  assert.equal((await queueB.claim(options)).status, "at-capacity");
  assert.equal(await stateA.reserve("inbound-over-capacity", 50), false);
  await stateB.release(claimed[0]);
  await redis.del(`${global}:next-dispatch`);
  const restarted = new CallQueue(redis, b, global);
  assert.equal((await restarted.claim(options)).status, "claimed");
  assert.equal(await redis.zcard(`${global}:leases`), 4);
  assert.equal(await queueA.depth() + await restarted.depth(), 49995);
});

test("queue smooths launches, enforces atomic backlog bounds and respects deployment drain", integration, async t => {
  const { redis, prefix } = await redisFixture(t);
  const queue = new CallQueue(redis, `${prefix}:{calls}`);
  await queue.enqueue("one", 0, false, 2); await queue.enqueue("two", 0, false, 2);
  await assert.rejects(queue.enqueue("three", 0, false, 2), QueueFullError);
  const options = { concurrencyLimit: 4, dispatchesPerMinute: 12, leaseTtlMs: 600000, processingTtlMs: 120000 };
  assert.equal((await queue.claim(options)).status, "claimed");
  const paced = await queue.claim(options); assert.equal(paced.status, "rate-limited");
  if (paced.status === "rate-limited") assert.ok(paced.retryAfterMs > 4000);
  const app = express(); app.use(deploymentRoutes(redis, `${prefix}:{calls}`, "s".repeat(40)));
  const server = app.listen(0, "127.0.0.1"); await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  assert.equal((await fetch(`${url}/drain`, { method: "POST" })).status, 404);
  const headers = { authorization: `Bearer ${"s".repeat(40)}` };
  const drain = await fetch(`${url}/drain`, { method: "POST", headers }); assert.equal((await drain.json()).activeCalls, 1);
  assert.equal((await queue.claim(options)).status, "at-capacity");
  const state = new RedisCallState(redis, `${prefix}:{calls}`);
  assert.equal(await state.reserve("one", 4), true);
  assert.equal(await state.reserve("new-inbound", 4), false);
  assert.equal((await fetch(`${url}/resume`, { method: "POST", headers })).status, 200);
  await state.release("one"); await redis.del(`${prefix}:{calls}:next-dispatch`);
  assert.equal((await queue.claim(options)).status, "claimed");
});

test("voice synthesis waits for shared provider capacity and cancellation releases it", integration, async t => {
  const { redis, prefix } = await redisFixture(t);
  let active = 0, peak = 0;
  const factory = limitedSynthesizer(() => {
    active++; peak = Math.max(peak, active); let closed = false;
    return { push: async () => {}, end: async () => {}, close: () => { if (!closed) { closed = true; active--; } } };
  }, redis, `${prefix}:voice`, 2);
  const a = factory("voice", () => {}), b = factory("voice", () => {}), c = factory("voice", () => {});
  await Promise.all([a.push("a"), b.push("b")]);
  let third = false; const pending = c.push("c").then(() => { third = true; });
  await delay(100); assert.equal(third, false);
  await a.end(); await pending; assert.equal(peak, 2);
  b.close(); c.close(); await delay(100);
  assert.equal(active, 0); assert.equal(await redis.zcard(`${prefix}:voice`), 0);
});
