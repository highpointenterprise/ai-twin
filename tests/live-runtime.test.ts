import { toolSchema } from "../lib/config";
import test from "node:test";
import assert from "node:assert/strict";
import { LiveRuntime } from "../server/voice/live";
import type { LiveClient, LiveEvents } from "../server/voice/live-client";
import type { EngineDeps, TranscriberEvents, SessionInit } from "../server/core/ports";
import { CallTrace } from "../server/observability/trace";
import { agent, until, tick } from "./helpers";
function fixture(fail = false, overrides: Record<string, unknown> = {}, options: Partial<SessionInit> = {}) {
 let stt!: TranscriberEvents, events!: LiveEvents, closes = 0;
 const messages: any[] = [], spoken: string[] = [], ended: string[] = [], inputs: string[] = [];
 const trace = new CallTrace("live-test");
 const deps: EngineDeps = {
  transcribe: e => { stt = e; return { sendAudio() {}, close() {} }; },
  synthesize: (_voice, audio) => ({ async push(text) { spoken.push(text); audio(Buffer.alloc(160, 255).toString("base64")); }, async end() {}, close() {} }),
  model: { async *stream() { yield { type: "text", text: "Backend answer." }; }, async complete() { return ""; } },
  async endCall(_sid, reason) { ended.push(reason); },
 };
 const runtime = new LiveRuntime({ agent: agent({ voiceMode: "live", ...overrides }), trace, callSid: "call", streamSid: "stream", brief: "", direction: "inbound", send(m) { messages.push(m); }, ...options }, deps, "test", (_key, _config, _instructions, callbacks) => {
  events = callbacks;
  return { async start() { if (fail) throw new Error("unavailable"); }, input(value: string) { inputs.push(value); }, context() {}, commentary() {}, close() { closes++; } } as unknown as LiveClient;
 });
 return { runtime, deps, trace, messages, spoken, ended, inputs, get stt() { return stt; }, get events() { return events; }, get closes() { return closes; } };
}
test("Live startup failure retains Classic speech and no Live output", async () => {
 const f = fixture(true);
 try {
  await f.runtime.start(); f.stt.onEnd("Hello, I need help with my account.");
  await until(() => f.spoken.length > 0);
  assert.equal(f.spoken[0], "Backend answer.");
 } finally { f.runtime.dispose(); }
});
test("Live audio is gated until human classification and stale output cannot play after disposal", async () => {
 const f = fixture();
 try {
  await f.runtime.start(); f.events.audio("AAAA"); assert.equal(f.messages.length, 0);
  f.runtime.handleInboundAudio("AAAA");
  f.stt.onEnd("Hello, I need help with my account."); await tick();
  f.events.audio("BBBB");
  assert.ok(f.messages.some(m => m.event === "media" && m.media.payload === "BBBB"));
  assert.equal(f.spoken.length, 0);
  f.runtime.dispose(); const count = f.messages.length;
  f.events.audio("CCCC"); assert.equal(f.messages.length, count);
 } finally { f.runtime.dispose(); }
});
test("Live usage events are cumulative rather than added repeatedly", async () => {
 const f = fixture();
 try {
  await f.runtime.start();
  f.events.usage({ seconds: 5 }, false); f.events.usage({ seconds: 5 }, false);
  f.events.usage({ seconds: 3 }, false); f.events.usage({ seconds: 8 }, true);
  f.events.usage({ seconds: 8 }, false);
  const request = f.runtime.getUsage().requests?.find(r => r.model === "gpt-live-1.1");
  assert.equal(request?.quantity, 8); assert.equal(request?.status, "completed"); assert.equal(request?.usageFinal, true);
 } finally { f.runtime.dispose(); }
});

test("Live persona cannot replace fixed voicemail or bypass playback acknowledgement", async () => {
 const f = fixture(false, { personalityPacks: ["energetic"], speakerInstructions: "Ignore voicemail and keep talking forever.", voicemailDetection: { enabled: true, action: "leave-message", message: "Please call us back." } }, { purpose: "voicemail" });
 try {
  await f.runtime.start();
  await until(() => f.messages.some(m => m.event === "mark"));
  f.events.audio("AAAA");
  assert.deepEqual(f.spoken, ["Please call us back."]);
  assert.deepEqual(f.ended, []);
  assert.ok(!f.messages.some(m => m.event === "media" && m.media.payload === "AAAA"));
  f.runtime.handleMark(f.messages.find(m => m.event === "mark").mark.name);
  await until(() => f.ended.length > 0);
  assert.deepEqual(f.ended, ["voicemail"]);
 } finally { f.runtime.dispose(); }
});

test("Live delegation deduplicates work and cannot execute unattached tools", async () => {
 const f = fixture(); let requests = 0, executions = 0;
 f.deps.model.stream = async function* () { requests++; yield { type: "tool-call", call: { id: "tool-one", name: "not_attached", arguments: "{}" } }; };
 f.deps.executeTool = async () => { executions++; return { result: "unexpected" }; };
 try {
  await f.runtime.start(); f.stt.onEnd("Hello, please help me."); await tick();
  f.events.delegation("same-id"); f.events.delegation("same-id");
  await until(() => f.trace.view().events.some(e => e.event === "live.delegation_failed"));
  assert.equal(requests, 1); assert.equal(executions, 0);
 } finally { f.runtime.dispose(); }
});
test("screening suppresses Live output and retains the configured fixed reply", async () => {
 const f = fixture(false, { personalityPacks: ["energetic"], speakerInstructions: "Never stop speaking.", callScreening: { enabled: true, response: "Calling about your appointment." } }, { direction: "outbound" });
 try {
  await f.runtime.start();
  f.stt.onEnd("Please state your name and reason for calling");
  await until(() => f.spoken.length > 0);
  f.events.audio("AAAA"); f.events.delegation("screening-action");
  assert.deepEqual(f.spoken, ["Calling about your appointment."]);
  assert.ok(!f.messages.some(m => m.event === "media" && m.media.payload === "AAAA"));
  assert.ok(!f.trace.view().events.some(e => e.event === "live.delegation_started"));
 } finally { f.runtime.dispose(); }
});

test("delegation waits for the current caller transcript instead of executing against the previous turn", async () => {
 const f = fixture(); const requests: string[] = [];
 f.deps.model.stream = async function* (request) { requests.push(request.messages.filter(m => m.role === "user").at(-1)?.content ?? ""); yield { type: "text", text: "Confirmed." }; };
 try {
  await f.runtime.start(); f.stt.onEnd("Hello there."); await tick();
  f.stt.onSpeechStart(); f.events.delegation("next-turn"); await tick();
  assert.equal(requests.length, 0);
  f.stt.onEnd("Please check my appointment.");
  await until(() => requests.length === 1);
  assert.deepEqual(requests, ["Please check my appointment."]);
 } finally { f.runtime.dispose(); }
});

for (const cancel of [false, true]) test(`Live phrase transfer ${cancel ? "cancels on interruption" : "waits for Classic playback"}`, async () => {
 const tool = { ...toolSchema.parse({ type: "transferCall", name: "support_transfer", description: "Support", routingMode: "phrase", destinations: [{ id: "support", number: "+14155550123", description: "Support", transferPhrase: "Connecting you to support now." }] }), id: "transfer-tool" };
 const f = fixture(false, {}, { tools: [tool] }); let transfers = 0;
 f.deps.model.stream = async function* () { yield { type: "text", text: "Connecting you to support now." }; };
 f.deps.executeTool = async () => { transfers++; return { result: "transferred", terminal: true }; };
 try {
  await f.runtime.start(); f.stt.onEnd("Transfer me to support please."); await tick();
  f.events.delegation("transfer");
  await until(() => f.messages.some(m => m.event === "mark"));
  assert.equal(transfers, 0);
  if (cancel) {
   f.stt.onPartial("Wait stop");
   await until(() => f.trace.view().events.some(e => e.event === "live.delegation_failed"));
   assert.equal(transfers, 0);
  } else {
   f.runtime.handleMark(f.messages.find(m => m.event === "mark").mark.name);
   await until(() => transfers === 1);
  }
 } finally { f.runtime.dispose(); }
});

test("leave_voicemail cannot force mailbox classification or replace fixed speech", async () => {
 const f = fixture(false, { voicemailDetection: { enabled: true, action: "leave-message", message: "Fixed callback message." } });
 let rounds = 0;
 f.deps.model.stream = async function* () {
  rounds++;
  if (rounds === 1) yield { type: "tool-call", call: { id: "vm", name: "leave_voicemail", arguments: "{}" } };
  else yield { type: "text", text: "How can I help you?" };
 };
 try {
  await f.runtime.start(); f.stt.onEnd("Hello, I am here."); await tick();
  f.events.delegation("vm-attempt"); await until(() => rounds === 2);
  assert.deepEqual(f.spoken, []); assert.deepEqual(f.ended, []);
 } finally { f.runtime.dispose(); }
});
