import test from "node:test";
import assert from "node:assert/strict";
import { LiveRuntime } from "../server/voice/live";
import type { LiveClient, LiveEvents } from "../server/voice/live-client";
import type { EngineDeps, SessionInit } from "../server/core/ports";
import { CallTrace } from "../server/observability/trace";
import { agent, until, tick } from "./helpers";
import { toolSchema } from "../lib/config";
function fixture(overrides: Record<string, unknown> = {}, options: Partial<SessionInit> = {}, fail = false) {
 let events!: LiveEvents, instructions = "", classicStarts = 0;
 const replyIds: Array<string | null> = [];
 const sent: any[] = [], commentary: string[] = [], ended: string[] = [], input: string[] = [];
 const trace = new CallTrace("live-only-test");
 const deps: EngineDeps = {
  transcribe() { classicStarts++; return { sendAudio() {}, close() {} }; },
  synthesize() { throw new Error("Classic speech must not run in Live mode."); },
  model: { async *stream() { yield { type: "text", text: "Confirmed." }; }, async complete() { return ""; } },
  async endCall(_sid, reason) { ended.push(reason); },
 };
 const runtime = new LiveRuntime({ agent: agent({ voiceMode: "live", ...overrides }), callSid: "call", streamSid: "stream", brief: "Appointment for Taylor", trace, direction: "inbound", send(message) { sent.push(message); }, ...options }, deps, "test", (_key, _config, prompt, callbacks) => {
  events = callbacks; instructions = prompt;
  return { async start() { if (fail) throw new Error("Unavailable"); }, input(audio: string) { input.push(audio); }, context() {}, commentary(text: string, id: string | null) { commentary.push(text); replyIds.push(id); }, close() {} } as unknown as LiveClient;
 });
 return { runtime, deps, sent, commentary, replyIds, trace, ended, input, get events() { return events; }, get instructions() { return instructions; }, get classicStarts() { return classicStarts; } };
}
test("Live receives the saved prompt and context and uses neither Classic STT nor TTS", async () => {
 const f = fixture({ systemPrompt: "You are Morgan at Example Dental. Offer a Tuesday appointment." });
 try {
  await f.runtime.start(); f.runtime.handleInboundAudio("AAAA"); f.events.audio("BBBB");
  assert.match(f.instructions, /Morgan at Example Dental/); assert.match(f.instructions, /Appointment for Taylor/);
  assert.deepEqual(f.input, ["AAAA"]); assert.ok(f.sent.some(m => m.event === "media")); assert.equal(f.classicStarts, 0);
  assert.deepEqual(f.commentary, []);
 } finally { f.runtime.dispose(); }
});
test("speaker and reasoner overrides and reasoning effort reach their separate providers", async () => {
 const f = fixture({ liveConfig: { speakerPrompt: "Speak as Morgan, calmly.", reasonerPrompt: "Appointments may only be booked Tuesday.", backendModel: "gpt-5", reasoningEffort: "low" } });
 let request: any;
 f.deps.model.stream = async function* (r) { request = r; yield { type: "text", text: "Tuesday is available." }; };
 try {
  await f.runtime.start(); assert.match(f.instructions, /Speak as Morgan/);
  f.events.inputTranscript?.("Please book Tuesday."); f.events.delegation("d1");
  await until(() => f.commentary.length > 0);
  assert.match(request.messages[0].content, /only be booked Tuesday/);
  assert.ok(request.messages.some((m: any) => m.content === "Please book Tuesday."));
  assert.equal(request.reasoningEffort, "low"); assert.equal(request.model, "gpt-5");
 } finally { f.runtime.dispose(); }
});
test("Classic fallback is disabled by default and only runs when explicitly enabled at startup", async () => {
 const off = fixture({}, {}, true);
 try { await assert.rejects(off.runtime.start(), /fallback is disabled/); assert.equal(off.classicStarts, 0); } finally { off.runtime.dispose(); }
 const on = fixture({ liveConfig: { classicFallback: true } }, {}, true);
 try { await on.runtime.start(); assert.equal(on.classicStarts, 1); } finally { on.runtime.dispose(); }
});
test("speak-first uses Live commentary; mid-call errors never switch to Classic", async () => {
 const f = fixture({ firstMessageMode: "assistant-speaks-first", firstMessage: "Hello Taylor.", liveConfig: { classicFallback: true } });
 try {
  await f.runtime.start(); assert.ok(f.commentary[0].includes("Hello Taylor."));
  f.events.failure("connection-lost"); await until(() => f.ended.length > 0);
  assert.equal(f.classicStarts, 0); assert.deepEqual(f.ended, ["pipeline-error-openai-live-failed"]);
 } finally { f.runtime.dispose(); }
});
test("Live usage is cumulative and final observations cannot be downgraded", async () => {
 const f = fixture();
 try {
  await f.runtime.start(); f.events.usage({ seconds: 5 }, false); f.events.usage({ seconds: 5 }, false); f.events.usage({ seconds: 8 }, true); f.events.usage({ seconds: 8 }, false);
  const request = f.runtime.getUsage().requests?.[0]; assert.equal(request?.quantity, 8); assert.equal(request?.usageFinal, true);
 } finally { f.runtime.dispose(); }
});
test("custom function executes once with a Live transcript and no Classic dependencies", async () => {
 const tool = { ...toolSchema.parse({ type: "function", name: "lookup", description: "Look up an appointment", parameters: { type: "object", properties: {}, additionalProperties: false }, server: { url: "https://example.com/lookup" } }), id: "lookup" };
 const f = fixture({}, { tools: [tool] }); let calls = 0, rounds = 0;
 f.deps.model.stream = async function* () { if (!rounds++) yield { type: "tool-call", call: { id: "tool-1", name: "lookup", arguments: "{}" } }; else yield { type: "text", text: "Found your appointment." }; };
 f.deps.executeTool = async (_tool, _call, context) => { calls++; assert.equal(context.snapshot?.history.findLast(m => m.role === "user")?.content, "Find my appointment."); return { result: { found: true } }; };
 try {
  await f.runtime.start(); f.events.inputTranscript?.("Find my appointment."); f.events.delegation("same"); f.events.delegation("same");
  await until(() => f.commentary.length > 0); assert.equal(calls, 1); assert.equal(f.classicStarts, 0);
 } finally { f.runtime.dispose(); }
});
test("provider DTMF receives a resumable snapshot without a Classic session", async () => {
 const tool = { ...toolSchema.parse({ type: "dtmf", name: "dial", description: "Dial menu" }), id: "dtmf" };
 const f = fixture({}, { tools: [tool], mediaContextId: "context", holdMediaLease() {} }); let calls = 0;
 f.deps.executeTool = async (_tool, call, context) => { calls++; assert.equal(JSON.parse(call.arguments).keys, "2"); assert.equal(context.snapshot?.handling?.selections, 1); assert.equal(context.snapshot?.agent.voiceMode, "live"); return { result: {}, waitForUser: true }; };
 try { await f.runtime.start(); await f.runtime.sendDTMF("2"); assert.equal(calls, 1); assert.equal(f.classicStarts, 0); } finally { f.runtime.dispose(); }
});
test("Live voicemail waits for matching generated text and telephone playback acknowledgement", async () => {
 const f = fixture({ voicemailDetection: { enabled: true, action: "leave-message", message: "Please call Morgan back." } }); let round = 0;
 f.deps.model.stream = async function* () { yield { type: "tool-call", call: { id: `vm-${round}`, name: round++ === 0 ? "set_call_state" : "leave_voicemail", arguments: round === 1 ? '{"state":"voicemail"}' : "{}" } }; };
 try {
  await f.runtime.start(); f.events.inputTranscript?.("Leave your message after the tone."); f.events.delegation("vm");
  await until(() => f.commentary.some(t => t.includes("Please call Morgan back.")));
  f.events.audio("AAAA"); f.events.transcript("Please call Morgan back.");
  await tick(); assert.deepEqual(f.ended, []);
  f.runtime.handleMark(f.sent.findLast(m => m.event === "mark").mark.name);
  for (let i = 0; i < 150 && !f.ended.length; i++) await tick();
  assert.deepEqual(f.ended, ["voicemail"]); assert.equal(f.classicStarts, 0);
 } finally { f.runtime.dispose(); }
});


test("generated openings do not send invented provider delegation IDs", async () => {
 const f = fixture({ firstMessageMode: "assistant-speaks-first-with-model-generated-message" });
 try {
  await f.runtime.start(); await until(() => f.commentary.length > 0);
  assert.deepEqual(f.replyIds, [null]);
 } finally { f.runtime.dispose(); }
});
test("failed tools remain paired with results in reasoner history", async () => {
 const f = fixture(); let round = 0;
 f.deps.model.stream = async function* (request) {
  if (!round++) yield { type: "tool-call", call: { id: "unattached", name: "forbidden", arguments: "{}" } };
  else {
   assert.ok(request.messages.some(m => m.role === "tool" && m.toolCallId === "unattached" && m.content.includes("failed")));
   yield { type: "text", text: "That action is unavailable." };
  }
 };
 try {
  await f.runtime.start(); f.events.delegation("failure");
  await until(() => f.commentary.length > 0); assert.equal(round, 2);
 } finally { f.runtime.dispose(); }
});
test("DTMF waits for a new menu instead of repeating decisions on old transcripts", async () => {
 const tool = { ...toolSchema.parse({ type: "dtmf", name: "dial", description: "Dial menu" }), id: "dtmf" };
 const f = fixture({}, { tools: [tool] }); let rounds = 0, executions = 0;
 f.deps.model.stream = async function* () { rounds++; yield { type: "tool-call", call: { id: "dial-1", name: "dial", arguments: '{"keys":"2"}' } }; };
 f.deps.executeTool = async () => { executions++; return { result: { sent: true }, waitForUser: true }; };
 try {
  await f.runtime.start(); f.events.inputTranscript?.("For appointments press two."); f.events.delegation("menu");
  await until(() => executions === 1); await tick();
  assert.equal(rounds, 1); assert.equal(f.classicStarts, 0);
 } finally { f.runtime.dispose(); }
});

test("settled Live transcripts invoke attached functions even without provider delegation", async () => {
 const tool = { ...toolSchema.parse({ type: "function", name: "lookup", description: "Find an order", parameters: { type: "object", properties: {}, additionalProperties: false }, server: { url: "https://example.com/orders" } }), id: "lookup" };
 const f = fixture({}, { tools: [tool] }); let executions = 0, rounds = 0;
 f.deps.model.stream = async function* () {
  if (!rounds++) yield { type: "tool-call", call: { id: "order", name: "lookup", arguments: "{}" } };
  else yield { type: "text", text: "Order found." };
 };
 f.deps.executeTool = async () => { executions++; return { result: { found: true } }; };
 try {
  await f.runtime.start();
  assert.match(f.instructions, /lookup/); assert.match(f.instructions, /Find an order/);
  f.events.inputTranscript?.("Find my order.");
  await until(() => executions === 1);
  await until(() => f.commentary.length > 0);
  assert.equal(f.classicStarts, 0);
 } finally { f.runtime.dispose(); }
});
test("continued input retries cancelled reasoning but does not cancel an executing tool", async () => {
 const tool = { ...toolSchema.parse({ type: "function", name: "lookup", description: "Lookup", parameters: { type: "object", properties: {} }, server: { url: "https://example.com/lookup" } }), id: "lookup" };
 const f = fixture({}, { tools: [tool] }); let rounds = 0, executions = 0;
 let finish!: () => void;
 const pending = new Promise<void>(resolve => { finish = resolve; });
 let signal!: AbortSignal;
 f.deps.model.stream = async function* (_request, abort) {
  if (!rounds++) { await new Promise<void>(resolve => abort.addEventListener("abort", () => resolve(), { once: true })); abort.throwIfAborted(); }
  if (executions === 0) yield { type: "tool-call", call: { id: "lookup-once", name: "lookup", arguments: "{}" } };
  else yield { type: "text", text: "Done." };
 };
 f.deps.executeTool = async (_tool, _call, context) => { executions++; signal = context.signal; await pending; return { result: { found: true } }; };
 try {
  await f.runtime.start(); f.events.inputTranscript?.("Find"); f.events.delegation("early");
  f.events.inputTranscript?.(" my order."); await until(() => executions === 1);
  f.events.inputTranscript?.(" Thank you."); assert.equal(signal.aborted, false);
  finish(); await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(executions, 1);
 } finally { finish(); f.runtime.dispose(); }
});

for (const transferMode of ["blind", "warm"] as const) test(`Live description routing executes ${transferMode} transfers through the real tool executor`, async () => {
 const { ToolExecutor } = await import("../server/tools/executor");
 const tool = { ...toolSchema.parse({
  type: "transferCall", name: "connect_support", description: "Connect to support", routingMode: "phrase", transferMode,
  destinations: [{ id: "support", description: "Customer support", number: "+14155550123", message: "Please hold while I connect you.", transferPhrase: "Connecting to support now" }],
 }), id: "transfer" };
 const f = fixture({}, { tools: [tool] }); let calls = 0;
 const executor = new ToolExecutor({ transferCall: async () => { calls++; } } as any, fetch, {
  start(_sid: string, _tool: unknown, destination: any, snapshot: any) { assert.equal(destination.id, "support"); assert.equal(snapshot.agent.voiceMode, "live"); calls++; return "warm-1"; },
 } as any);
 f.deps.executeTool = executor.execute.bind(executor);
 f.deps.model.stream = async function* (request) {
  assert.ok(request.tools?.some(t => t.name === "connect_support"));
  yield { type: "tool-call", call: { id: "transfer-1", name: "connect_support", arguments: '{"destinationId":"support"}' } };
 };
 try {
  await f.runtime.start(); f.events.inputTranscript?.("Please connect me with support."); f.events.delegation("transfer");
  await until(() => f.commentary.length > 0);
  f.events.audio("AAAA"); f.events.transcript("One moment while I connect you.");
  f.runtime.handleMark(f.sent.findLast(m => m.event === "mark").mark.name);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.equal(calls, 1); assert.equal(f.classicStarts, 0); assert.equal(tool.type === "transferCall" && tool.routingMode, "phrase");
 } finally { f.runtime.dispose(); }
});

test("resumed Live IVR calls do not repeat the opening", async () => {
 const f = fixture({ firstMessageMode: "assistant-speaks-first", firstMessage: "Hello again." }, { history: [{ role: "user", content: "Press two for support." }] });
 try { await f.runtime.start(); assert.deepEqual(f.commentary, []); } finally { f.runtime.dispose(); }
});

test("Live function execution uses validated HTTP arguments and feeds results back to the reasoner", async () => {
 const { ToolExecutor } = await import("../server/tools/executor");
 const { env } = await import("../lib/env");
 const prior = env.FUNCTION_ALLOWED_HOSTS; env.FUNCTION_ALLOWED_HOSTS = "example.com";
 const tool = { ...toolSchema.parse({ type: "function", name: "lookup", description: "Find an order", parameters: { type: "object", properties: { order: { type: "string" } }, required: ["order"], additionalProperties: false }, server: { url: "https://example.com/orders" } }), id: "lookup" };
 const f = fixture({}, { tools: [tool] }); let requests = 0, rounds = 0;
 const executor = new ToolExecutor({} as any, (async (_url: unknown, init: RequestInit) => {
  requests++; assert.deepEqual(JSON.parse(String(init.body)).message.toolCallList[0].function.arguments, { order: "123" });
  return new Response('{"results":[{"toolCallId":"http-1","result":{"status":"shipped"}}]}', { status: 200, headers: { "content-type": "application/json" } });
 }) as typeof fetch);
 f.deps.executeTool = executor.execute.bind(executor);
 f.deps.model.stream = async function* (request) {
  if (!rounds++) yield { type: "tool-call", call: { id: "http-1", name: "lookup", arguments: '{"order":"123"}' } };
  else {
   assert.ok(request.messages.some(m => m.role === "tool" && m.content.includes("shipped")));
   yield { type: "text", text: "Your order shipped." };
  }
 };
 try {
  await f.runtime.start(); f.events.inputTranscript?.("Check order 123."); f.events.delegation("lookup");
  await until(() => f.commentary.length > 0); assert.equal(requests, 1); assert.equal(f.commentary.at(-1), "Your order shipped.");
 } finally { env.FUNCTION_ALLOWED_HOSTS = prior; f.runtime.dispose(); }
});

test("Live keypad uses provider digit transport through the real executor", async () => {
 const { ToolExecutor } = await import("../server/tools/executor");
 let keys = "";
 const tool = { ...toolSchema.parse({ type: "dtmf", name: "dial", description: "Dial menu" }), id: "dtmf" };
 const f = fixture({}, { tools: [tool], sendDtmf: async value => { keys = value; } });
 const executor = new ToolExecutor({} as any);
 f.deps.executeTool = executor.execute.bind(executor);
 f.deps.model.stream = async function* () { yield { type: "tool-call", call: { id: "digits-1", name: "dial", arguments: '{"keys":"2"}' } }; };
 try {
  await f.runtime.start(); f.events.inputTranscript?.("For support press two."); f.events.delegation("menu");
  await until(() => keys === "2"); assert.equal(f.classicStarts, 0);
 } finally { f.runtime.dispose(); }
});

test("continuous Live silence after a transfer announcement does not prevent carrier transfer", async () => {
 const { ToolExecutor } = await import("../server/tools/executor");
 const tool = { ...toolSchema.parse({
  type: "transferCall", name: "connect", description: "Connect to support",
  destinations: [{ id: "support", number: "+14155550123", description: "Support", message: "Connecting you now." }],
 }), id: "transfer" };
 const f = fixture({}, { tools: [tool] }); let transfers = 0;
 const executor = new ToolExecutor({ transferCall: async () => { transfers++; } } as any);
 f.deps.executeTool = executor.execute.bind(executor);
 f.deps.model.stream = async function* () { yield { type: "tool-call", call: { id: "continuous-transfer", name: "connect", arguments: '{"destinationId":"support"}' } }; };
 let silence: NodeJS.Timeout | undefined;
 try {
  await f.runtime.start(); f.events.inputTranscript?.("Transfer me to support."); f.events.delegation("transfer");
  await until(() => f.commentary.length > 0);
  f.events.audio(Buffer.alloc(800, 0).toString("base64")); f.events.transcript("Connecting you now.");
  const speechMark = f.sent.findLast(m => m.event === "mark").mark.name;
  silence = setInterval(() => f.events.audio(Buffer.alloc(800, 255).toString("base64")), 100);
  await new Promise(resolve => setTimeout(resolve, 1100));
  assert.equal(transfers, 0, "silent audio must not replace the speech playback acknowledgement");
  f.runtime.handleMark(speechMark);
  await until(() => transfers === 1);
  assert.equal(f.sent.filter(m => m.event === "mark").length, 1, "continuous silence must not move the acknowledgement target");
  assert.equal(f.classicStarts, 0);
 } finally { clearInterval(silence); f.runtime.dispose(); }
});

for (const endAfterFirstMessage of [false, true]) test(`Live warm return explains failure with saved history (end after message: ${endAfterFirstMessage})`, async () => {
 const f = fixture({ firstMessageMode: "assistant-speaks-first", firstMessage: "I couldn't connect the transfer." }, {
  resumeTransferId: "warm-return", endAfterFirstMessage, fallbackEndedReason: "transfer-failed",
  brief: "Caller asked about order 123. Warm transfer outcome: consultation-disconnected. Connected: false.",
  history: [{ role: "user", content: "Please help with order 123." }],
 });
 let start: Promise<void> | undefined;
 try {
  start = f.runtime.start();
  await until(() => f.commentary.length > 0);
  assert.equal(f.commentary[0], "I couldn't connect the transfer.");
  assert.match(f.instructions, /ORIGINAL caller/);
  assert.match(f.instructions, /order 123/);
  assert.deepEqual(f.ended, []);
  f.events.audio("AAAA"); f.events.transcript("I couldn't connect the transfer.");
  f.runtime.handleMark(f.sent.findLast(m => m.event === "mark").mark.name);
  await start;
  assert.deepEqual(f.ended, endAfterFirstMessage ? ["transfer-failed"] : []);
  assert.equal(f.classicStarts, 0);
 } finally { f.runtime.dispose(); await start; }
});
