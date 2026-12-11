import test from "node:test";
import assert from "node:assert/strict";
import WebSocket, { WebSocketServer } from "ws";
import { LiveClient, boundedLiveText, liveTextChunks, parseLiveUsage, type LiveEvents } from "../server/voice/live-client";
import { liveConfigSchema } from "../lib/live-config";
import { until } from "./helpers";
async function fixture(events: Partial<LiveEvents> = {}) {
 const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
 await new Promise<void>(resolve => server.once("listening", resolve));
 const address = server.address(); assert.equal(typeof address, "object");
 const messages: Record<string, any>[] = []; let peer!: WebSocket;
 server.on("connection", socket => { peer = socket; socket.on("message", data => messages.push(JSON.parse(data.toString()))); });
 const failures: string[] = [];
 const client = new LiveClient("test-only", liveConfigSchema.parse({ startupTimeoutMs: 1000 }), "Test instructions", {
  audio() {}, transcript() {}, delegation() {}, usage() {}, failure(reason) { failures.push(reason); }, ...events,
 }, (url, options) => {
  assert.equal(url, "wss://api.openai.com/v1/live/sessions");
  assert.equal(options.headers?.Authorization, "Bearer test-only");
  return new WebSocket(`ws://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`);
 });
 return { client, messages, failures, get peer() { return peer; }, async cleanup() {
  client.close(); for (const socket of server.clients) socket.terminate();
  await new Promise<void>(resolve => server.close(() => resolve()));
 } };
}
test("Live handshake gates audio, uses PCMU, deduplicates events and receives final usage", async () => {
 const audio: string[] = [], delegations: string[] = [], usage: unknown[] = [];
 const f = await fixture({ audio: value => audio.push(value), delegation: id => delegations.push(id), usage: (value, final) => usage.push({ value, final }) });
 try {
  const start = f.client.start(); f.client.input("AAAA");
  await until(() => f.messages.length === 1);
  assert.equal(f.messages[0].type, "session.start");
  assert.deepEqual(f.messages[0].session.audio.format, { type: "audio/pcmu", rate: 8000 });
  assert.equal(f.messages[0].session.delegation.type, "client");
  f.peer.send(JSON.stringify({ type: "session.started" })); await start;
  f.client.input("AAAA"); await until(() => f.messages.length === 2);
  assert.equal(f.messages[1].type, "session.input_audio.append");
  f.peer.send(JSON.stringify({ type: "session.output_audio.delta", delta: "AAAA" }));
  for (let i = 0; i < 2; i++) f.peer.send(JSON.stringify({ type: "session.delegation.created", event_id: "once", delegation: { id: "d1", target: "client" } }));
  await until(() => delegations.length === 1); assert.deepEqual(audio, ["AAAA"]);
  f.client.commentary("hello", "d1"); await until(() => f.messages.length === 3);
  assert.equal(f.messages[2].delegation_id, "d1");
  f.client.close(); await until(() => f.messages.length === 4);
  f.peer.send(JSON.stringify({ type: "session.output_audio.delta", delta: "BBBB" }));
  f.peer.send(JSON.stringify({ type: "session.closed", usage: { seconds: 12, active_seconds: 12, paused_seconds: 0 } }));
  await until(() => usage.length === 1);
  assert.deepEqual(audio, ["AAAA"]);
  assert.deepEqual(usage, [{ value: { seconds: 12, active_seconds: 12, paused_seconds: 0 }, final: true }]);
  assert.deepEqual(f.failures, []);
 } finally { await f.cleanup(); }
});
test("Live startup failures reject once without exposing provider error text", async () => {
 const f = await fixture();
 try {
  const start = f.client.start(); const rejected = assert.rejects(start, /provider-error/);
  await until(() => f.messages.length === 1);
  f.peer.send(JSON.stringify({ type: "error", error: { message: "sensitive-provider-detail" } }));
  await rejected; assert.deepEqual(f.failures, ["provider-error"]);
 } finally { await f.cleanup(); }
});
test("Live usage rejects invalid or inconsistent totals and context has a byte bound", () => {
 assert.equal(parseLiveUsage({ seconds: -1 }), undefined);
 assert.equal(parseLiveUsage({ seconds: 4, active_seconds: 4, paused_seconds: 1 }), undefined);
 assert.deepEqual(parseLiveUsage({ seconds: 4 }), { seconds: 4 });
 assert.ok(Buffer.byteLength(boundedLiveText("🙂".repeat(1000))) <= 480);
 assert.equal(boundedLiveText("hello"), "hello");
});

test("long Live commentary preserves all UTF-8 content across bounded commands", () => {
 const original = "Hello 🙂 customer. ".repeat(200);
 const chunks = liveTextChunks(original);
 assert.equal(chunks.join(""), original);
 assert.ok(chunks.every(chunk => Buffer.byteLength(chunk) <= 480));
});
