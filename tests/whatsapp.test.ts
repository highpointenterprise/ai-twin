import test from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import express from "express";
import { MongoClient } from "mongodb";
import { env } from "../lib/env";
import { whatsappGuide, whatsappSendSchema, whatsappSettingsSchema } from "../lib/whatsapp";
import { MetaClient, verifyMetaSignature } from "../server/whatsapp/meta";
import { WhatsAppAudioQueue } from "../server/whatsapp/audio";
import { WhatsAppService } from "../server/whatsapp/service";
import { whatsappAdmin, whatsappPublic } from "../server/whatsapp/routes";
import { whatsappGateway } from "../server/whatsapp/gateway";
import { WhatsAppVoice } from "../server/whatsapp/voice";
import { ToolRegistry } from "../server/tools/registry";
import { AgentStore } from "../server/store/agents";
import { agent, harness } from "./helpers";

const signature = (body: string, secret = "test-app-secret") => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
test("WhatsApp signatures cover exact raw bytes and fail closed", () => {
  const raw = '{"object":"whatsapp_business_account"}';
  assert.equal(verifyMetaSignature(Buffer.from(raw), signature(raw), "test-app-secret"), true);
  for (const sig of [undefined, "sha256=", signature("{}").toUpperCase(), signature("{}")]) assert.equal(verifyMetaSignature(Buffer.from(raw), sig, "test-app-secret"), false);
  assert.equal(verifyMetaSignature(Buffer.from(raw), signature(raw), ""), false);
});
test("Meta client confines requests, strips token-bearing pagination URLs and sanitizes errors", async () => {
  const client = new MetaClient("private-test-token", async (url, options) => {
    assert.equal(new URL(String(url)).hostname, "graph.facebook.com");
    assert.equal((options!.headers as any).Authorization, "Bearer private-test-token");
    return Response.json({ data: [], paging: { next: "https://graph.facebook.com?access_token=private-test-token", cursors: { after: "cursor" } } });
  });
  const result = await client.call("12345/messages"); assert.equal(JSON.stringify(result).includes("private-test-token"), false); assert.equal(result.paging.hasNext, true);
  await assert.rejects(client.call("https://attacker.example")); await assert.rejects(client.call("../oauth"));
  const failure = new MetaClient("private", async () => Response.json({ error: { code: 190, message: "private-secret-provider-text" } }, { status: 400 }));
  await assert.rejects(failure.call("12345/messages"), e => e instanceof Error && e.message.includes("190") && !e.message.includes("private-secret"));
});
test("message schemas validate recipients, text, templates and contacts", () => {
  const base = { to: "15551234567", type: "text", content: { body: "Hello" }, requestId: randomUUID() };
  assert.ok(whatsappSendSchema.safeParse(base).success);
  for (const input of [{ ...base, to: { $ne: null } }, { ...base, type: "text", content: { body: "x".repeat(4097) } }, { ...base, type: "template", content: {} }, { ...base, type: "contacts" }, { ...base, type: "image", content: { link: "http://internal" } }, { ...base, owner: "someone-else" }]) assert.equal(whatsappSendSchema.safeParse(input).success, false);
  assert.ok(whatsappSendSchema.safeParse({ ...base, type: "contacts", content: [{ name: { formatted_name: "Support" } }] }).success);
});
test("WhatsApp audio frames preserve split samples, ordered marks, clear and bounded buffers", () => {
  const queue = new WhatsAppAudioQueue(), marks: string[] = [];
  queue.push({ event: "media", media: { payload: Buffer.alloc(100, 1).toString("base64") } });
  queue.push({ event: "media", media: { payload: Buffer.alloc(100, 2).toString("base64") } });
  queue.push({ event: "mark", mark: { name: "played" } });
  const first = queue.next(m => marks.push(m)); assert.deepEqual(first, Buffer.concat([Buffer.alloc(100, 1), Buffer.alloc(60, 2)])); assert.equal(marks.length, 0);
  const second = queue.next(m => marks.push(m)); assert.deepEqual(second, Buffer.concat([Buffer.alloc(40, 2), Buffer.alloc(120, 255)])); assert.equal(marks.length, 0);
  queue.next(m => marks.push(m)); assert.deepEqual(marks, ["played"]);
  queue.push({ event: "mark", mark: { name: "cancelled" } }); queue.push({ event: "clear" }); assert.deepEqual(queue.next(m => marks.push(m)), Buffer.alloc(160, 255)); assert.deepEqual(marks, ["played"]);
  assert.throws(() => queue.push({ event: "media", media: { payload: Buffer.alloc(240001).toString("base64") } }));
});

test("WhatsApp private connection, ownership, guide, webhook, idempotency and reply workflow", { skip: !process.env.TEST_MONGODB_URI, timeout: 30000 }, async t => {
  const mongo = await new MongoClient(process.env.TEST_MONGODB_URI!).connect(), prefix = `wa_test_${randomUUID().replaceAll("-", "")}`;
  const db = mongo.db(`${prefix}_a`), otherDb = mongo.db(`${prefix}_b`), directory = mongo.db(`${prefix}_root`);
  const priorKey = env.CREDENTIAL_ENCRYPTION_KEY; env.CREDENTIAL_ENCRYPTION_KEY = randomBytes(32).toString("hex");
  const metaKeys = ["META_APP_ID", "META_APP_SECRET", "META_WHATSAPP_CONFIG_ID", "META_WEBHOOK_VERIFY_TOKEN"];
  const previous = metaKeys.map(key => process.env[key]);
  Object.assign(process.env, { META_APP_ID: "12345", META_APP_SECRET: "test-app-secret", META_WHATSAPP_CONFIG_ID: "67890", META_WEBHOOK_VERIFY_TOKEN: "a".repeat(40) });
  const agents = new AgentStore(agent()), otherAgents = new AgentStore(agent());
  const activeAgent = agents.list()[0], engineHarness = harness(), engine = engineHarness.deps; engineHarness.session.close();
  let providerSends = 0, providerCalls = 0, failSend = false, modelCalls = 0;
  engine.model.stream = async function* (request) { modelCalls++; assert.equal(request.messages[0].content.startsWith(activeAgent.systemPrompt), true); yield { type: "text", text: "A helpful reply." }; };
  const request: typeof fetch = async (url, options) => {
    providerCalls++; const path = new URL(String(url)).pathname, body = options?.body ? JSON.parse(String(options.body)) : {};
    if (path.endsWith("/oauth/access_token")) return Response.json({ access_token: "private-business-token" });
    if (path.endsWith("/phone_numbers")) return Response.json({ data: [{ id: "22222", display_phone_number: "+15551234567", verified_name: "Test business" }] });
    if (path.endsWith("/messages") && body.status !== "read") { providerSends++; if (failSend) throw new Error("Simulated connection lost after send"); return Response.json({ messages: [{ id: `wamid.out-${providerSends}` }] }); }
    return Response.json({ success: true });
  };
  const service = new WhatsAppService(db, directory, "owner-a", agents, engine, request), other = new WhatsAppService(otherDb, directory, "owner-b", otherAgents, engine, request);
  const app = express().use(express.json()).use((req, res, next) => { res.locals.user = { id: req.get("x-test-owner") }; next(); }).use("/api/whatsapp", whatsappAdmin(service));
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as any).port}/api/whatsapp`;
  t.after(async () => { await service.stop(); await other.stop(); server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await Promise.all([db.dropDatabase(), otherDb.dropDatabase(), directory.dropDatabase()]); await mongo.close(); env.CREDENTIAL_ENCRYPTION_KEY = priorKey; metaKeys.forEach((key, i) => { if (previous[i] === undefined) delete process.env[key]; else process.env[key] = previous[i]; }); });
  const start = await service.begin();
  await service.connect({ state: start.state, code: "auth-code", wabaId: "11111", phoneNumberId: "22222", pin: "123456" });
  const status = await service.status(); assert.equal(status.connected, true); assert.equal(JSON.stringify(status).includes("private-business-token"), false);
  assert.notEqual((await service.connections.findOne({ _id: "owner-a" }))!.token, "private-business-token");
  await assert.rejects(service.connect({ state: start.state, code: "same-code", wabaId: "11111", phoneNumberId: "22222", pin: "123456" }), /expired/);
  const second = await other.begin(); await assert.rejects(other.connect({ state: second.state, code: "other-code", wabaId: "11111", phoneNumberId: "22222", pin: "123456" }), /another workspace/);
  await assert.rejects(service.settings({ ...whatsappSettingsSchema.parse({}), textAssistantId: otherAgents.list()[0].id }), /not found/);
  assert.equal((await fetch(`${base}/status`)).status, 403); assert.equal((await fetch(`${base}/status`, { headers: { "x-test-owner": "owner-b" } })).status, 403);
  await service.saveGuide(whatsappGuide.length - 1, true); await service.saveGuide(0, false); assert.ok((await service.status()).guideCompletedAt); assert.equal((await other.status()).guideCompletedAt, null);
  const update = await fetch(`${base}/guide`, { method: "PUT", headers: { "x-test-owner": "owner-a", "content-type": "application/json" }, body: JSON.stringify({ step: 999, complete: true }) }); assert.equal(update.status, 400);
  await service.settings({ ...whatsappSettingsSchema.parse({}), textEnabled: true, textAssistantId: activeAgent.id });
  const inbound = (id: string, waba = "11111", phone = "22222", from: unknown = "15551234567") => ({ object: "whatsapp_business_account", entry: [{ id: waba, changes: [{ value: { metadata: { phone_number_id: phone }, messages: [{ id, from, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "Hello" } }] } }] }] });
  await service.ingest(inbound("wamid.a")); await service.ingest(inbound("wamid.a")); await service.ingest(inbound("wrong", "33333")); await service.ingest(inbound("wrong-number", "11111", "33333")); await service.ingest(inbound("injection", "11111", "22222", { $ne: null }));
  assert.equal(await service.messages.countDocuments(), 1); assert.equal(await service.events.countDocuments(), 1);
  await Promise.all([service.process(), service.process()]); assert.equal(modelCalls, 1); assert.equal(providerSends, 1); assert.equal((await service.events.findOne({ _id: "wamid.a" }))!.state, "done");
  const manual = whatsappSendSchema.parse({ to: "15551234567", type: "text", content: { body: "Human reply" }, requestId: randomUUID() });
  const sent = await service.send(manual); assert.deepEqual(await service.send(manual), sent); assert.equal(providerSends, 2);
  await assert.rejects(service.send({ ...manual, content: { body: "Different" } }), /different message/);
  await assert.rejects(service.send({ ...manual, requestId: randomUUID(), to: "15559999999" }), /service window/);
  await service.send({ ...manual, requestId: randomUUID(), to: "15559999999", type: "template", content: { name: "approved", language: { code: "en_US" } } }); assert.equal(providerSends, 3);
  failSend = true; const uncertain = { ...manual, requestId: randomUUID() }; await assert.rejects(service.send(uncertain)); await assert.rejects(service.send(uncertain), /unconfirmed/); assert.equal(providerSends, 4); failSend = false;
  await service.events.insertOne({ _id: "stale", state: "processing", leaseUntil: new Date(0), createdAt: new Date() }); await service.process(); assert.equal((await service.events.findOne({ _id: "stale" }))!.state, "failed");
  const privateResponse = await fetch(`${base}/status`, { headers: { "x-test-owner": "owner-a" } }); assert.equal(privateResponse.headers.get("cache-control"), "no-store"); assert.ok(providerCalls > 0);
  const requests = await fetch(`${base}/templates`, { method: "POST", headers: { "x-test-owner": "owner-a", "content-type": "application/json" }, body: JSON.stringify({ access_token: "injected" }) }); assert.equal(requests.status, 400);
  const worker = express().use(whatsappPublic(service)).listen(0, "127.0.0.1"); await new Promise<void>(r => worker.once("listening", r)); t.after(() => { worker.closeAllConnections(); worker.close(); });
  const workerUrl = `http://127.0.0.1:${(worker.address() as any).port}/whatsapp/events`, raw = JSON.stringify(inbound("signed"));
  assert.equal((await fetch(workerUrl, { method: "POST", headers: { "content-type": "application/json" }, body: raw })).status, 401);
  assert.equal((await fetch(workerUrl, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature(raw) }, body: raw })).status, 200);
  let reservations = 0;
  const voice = new WhatsAppVoice(service, agents, new ToolRegistry(), engine, { reserve: async () => { reservations++; return true; }, renew: async () => true, release: async () => {} });
  const call = { id: "wacid.test", from: "15551234567", event: "connect", session: { sdp_type: "offer", sdp: "PCMU/8000" } };
  await voice.event(call); await voice.event(call);
  assert.equal(reservations, 0); assert.equal(voice.activeCount, 0); assert.equal(await db.collection("whatsapp_calls").countDocuments(), 1);
  assert.equal((await db.collection<any>("whatsapp_calls").findOne({ _id: call.id }))!.status, "rejected");
  await service.messages.insertMany(Array.from({ length: 105 }, (_, i) => ({ _id: `historic-${String(i).padStart(3, "0")}`, direction: "inbound", contact: "15550000000", at: new Date(1000), content: { text: { body: "History" } } })));
  const seen = new Set<string>(); let cursor = "";
  do {
    const response = await fetch(`${base}/messages?contact=15550000000&limit=50${cursor ? `&after=${encodeURIComponent(cursor)}` : ""}`, { headers: { "x-test-owner": "owner-a" } });
    assert.equal(response.status, 200);
    for (const row of await response.json()) { assert.equal(seen.has(row._id), false); seen.add(row._id); }
    cursor = response.headers.get("x-next-cursor") ?? "";
  } while (cursor);
  assert.equal(seen.size, 105);
  const invalidCursor = await fetch(`${base}/messages?after=invalid`, { headers: { "x-test-owner": "owner-a" } }); assert.equal(invalidCursor.status, 400);
  await service.disconnect(); assert.equal((await service.status()).connected, false); assert.equal((await service.connections.findOne({ _id: "owner-a" }))!.token, undefined); assert.equal(await directory.collection("whatsapp_account_owners").countDocuments(), 0);
});

test("global Meta webhook forwards only the owning account and returns retryable failure", async t => {
  const previous = process.env.META_APP_SECRET, token = process.env.META_WEBHOOK_VERIFY_TOKEN;
  process.env.META_APP_SECRET = "test-app-secret"; process.env.META_WEBHOOK_VERIFY_TOKEN = "v".repeat(40);
  const delivered: any[] = []; let fail = false;
  const db = { collection: () => ({ findOne: async ({ _id }: { _id: string }) => _id === "11111" ? { owner: "owner-a" } : null }) } as any;
  const app = express().use(whatsappGateway(db, { get: async (owner: string) => { assert.equal(owner, "owner-a"); return { public: 12345, admin: 12346 }; } } as any, async (_url, init) => { if (fail) return new Response("", { status: 503 }); const raw = String(init?.body); assert.ok(verifyMetaSignature(Buffer.from(raw), (init?.headers as any)["x-hub-signature-256"])); delivered.push(JSON.parse(raw)); return new Response("", { status: 200 }); }));
  const server = app.listen(0, "127.0.0.1"); await new Promise<void>(r => server.once("listening", r));
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); if (previous === undefined) delete process.env.META_APP_SECRET; else process.env.META_APP_SECRET = previous; if (token === undefined) delete process.env.META_WEBHOOK_VERIFY_TOKEN; else process.env.META_WEBHOOK_VERIFY_TOKEN = token; });
  const url = `http://127.0.0.1:${(server.address() as any).port}/whatsapp/events`;
  assert.equal((await fetch(`${url}?hub.mode=subscribe&hub.verify_token=wrong`)).status, 403);
  assert.equal(await (await fetch(`${url}?hub.mode=subscribe&hub.verify_token=${"v".repeat(40)}&hub.challenge=challenge`)).text(), "challenge");
  const raw = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: "11111", changes: [] }, { id: "22222", changes: [] }] });
  const send = () => fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-hub-signature-256": signature(raw) }, body: raw });
  assert.equal((await send()).status, 200); assert.equal(delivered.length, 1); assert.deepEqual(delivered[0].entry.map((e: any) => e.id), ["11111"]);
  fail = true; assert.equal((await send()).status, 503);
});
