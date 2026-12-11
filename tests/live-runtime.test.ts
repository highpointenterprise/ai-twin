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
 return { runtime, trace, messages, spoken, ended, inputs, get stt() { return stt; }, get events() { return events; }, get closes() { return closes; } };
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
  const request = f.runtime.getUsage().requests?.find(r => r.model === "gpt-live-1.1");
  assert.equal(request?.quantity, 8); assert.equal(request?.status, "completed");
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
