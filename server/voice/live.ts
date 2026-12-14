import { audioRms } from "../speech/audio";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ChatMessage, EngineDeps, ModelTool, SessionInit, ToolCall } from "../core/ports";
import type { VoiceRuntime } from "./runtime";
import { ClassicRuntime } from "./classic";
import { LiveClient, type LiveEvents } from "./live-client";
import type { LiveConfig } from "../../lib/live-config";
import { liveReasonerHistory } from "./live-history";
import { livePrompts, liveTools } from "./live-prompts";
import { modelTools } from "../tools/definitions";
import { allowsOutboundTransfer } from "../engine/turn-policy";

export type LiveClientFactory = (key: string, config: LiveConfig, instructions: string, events: LiveEvents) => LiveClient;
const states = ["conversation", "ringing", "ivr", "screening", "voicemail"] as const;
const emptyArgs = z.object({}).strict();
const normalize = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
export class LiveRuntime implements VoiceRuntime {
 private client?: LiveClient;
 private fallback?: ClassicRuntime;
 private disposed = false;
 private ending = false;
 private started = false;
 private startPromise?: Promise<void>;
 private readonly life = new AbortController();
 private operation?: AbortController;
 private executingTool = false;
 private decisionTimer?: NodeJS.Timeout;
 private analyzedRevision = -1;
 private queuedDelegation?: { id: string; replyId: string | null };
 private recipientAccepted = false;
 private waitingForCaller = false;
 private readonly history: ChatMessage[];
 private readonly handled = new Set<string>();
 private readonly executed = new Map<string, unknown>();
 private selections = 0;
 private readonly menus = new Map<string, number>();
 private state: typeof states[number] = "conversation";
 private stateSince = Date.now();
 private lastActivity = Date.now();
 private lastAudio = 0;
 private lastMark = "";
 private acknowledgedMark = "";
 private outputText = "";
 private blockedAudio = false;
 private watchdog?: NodeJS.Timeout;
 private transcriptTimer?: NodeJS.Timeout;
 private transcriptRole?: "user" | "assistant";
 private transcriptText = "";
 private inputRevision = 0;
 private exchanged = false;
 private readonly deadline: number;
 constructor(private readonly init: SessionInit, private readonly deps: EngineDeps, private readonly apiKey: string,
  private readonly createClient: LiveClientFactory = (...args) => new LiveClient(...args)) {
  this.history = structuredClone(init.history ?? []);
  this.selections = init.dtmfResume?.handling.selections ?? 0;
  for (const [key, count] of init.dtmfResume?.handling.menus ?? []) this.menus.set(key, count);
  this.deadline = init.deadline ?? Date.now() + init.agent.maxDurationSeconds * 1000;
  for (const message of this.history) if (message.role === "tool" && message.toolCallId) {
   try { this.executed.set(message.toolCallId, JSON.parse(message.content)); } catch { /* Unparseable legacy results are not executable instructions. */ }
  }
 }
 start(): Promise<void> { return this.startPromise ??= this.open(); }
 private async open(): Promise<void> {
  if (this.disposed) throw new Error("Runtime is disposed.");
  this.init.preparedOpening?.cancel();
  try {
   if (this.init.inputAudioFormat && (this.init.inputAudioFormat.encoding !== "mulaw" || this.init.inputAudioFormat.sampleRate !== 8000)) throw new Error("Live telephone audio requires PCMU at 8 kHz.");
   const request = this.init.trace.usage.startRequest("openai", this.init.agent.liveConfig.model, "live", "seconds");
   let seconds = 0, final = false;
   this.client = this.createClient(this.apiKey, this.init.agent.liveConfig, livePrompts(this.init).speaker, {
    inputTranscript: text => { if (!this.disposed && !this.ending) this.transcript("user", text); },
    transcript: text => { if (!this.disposed && !this.blockedAudio) { this.outputText = (this.outputText + text).slice(-24000); this.transcript("assistant", text); } },
    audio: audio => {
     if (this.disposed || this.blockedAudio) return;
     this.init.send({ event: "media", streamSid: this.init.streamSid, media: { payload: audio } });
     // Live sends continuous PCMU, including silence; transport activity is not speech.
     if (audioRms(Buffer.from(audio, "base64")) > 64) {
      this.lastActivity = this.lastAudio = Date.now(); this.exchanged = true;
      this.lastMark = `live-${randomUUID()}`;
      this.init.send({ event: "mark", streamSid: this.init.streamSid, mark: { name: this.lastMark } });
     }
    },
    delegation: id => { if (this.started && !this.disposed && !this.ending) void this.delegate(id); },
    usage: (value, done) => {
     if (final || value.seconds < seconds) return;
     this.init.trace.usage.addRequestUnits(request, value.seconds - seconds); seconds = value.seconds; final = done;
     this.init.trace.usage.updateRequest(request, { reportedQuantity: seconds, activeSeconds: value.active_seconds ?? seconds, pausedSeconds: value.paused_seconds ?? 0, usageFinal: done, ...(done ? { status: "completed", endedAt: new Date().toISOString() } : {}) });
     this.init.trace.log("live.usage", { seconds, final: done });
    },
    failure: reason => {
     this.init.trace.usage.updateRequest(request, { status: "failed", endedAt: new Date().toISOString() });
     this.init.trace.usage.markMissing("openai", this.init.agent.liveConfig.model, "Live final usage unavailable.");
     this.init.trace.log("live.failure", { reason, startup: !this.started });
     if (this.started && !this.disposed) void this.endCall("pipeline-error-openai-live-failed");
    },
   });
   await this.client.start();
  } catch {
   this.client?.close(); this.client = undefined;
   if (this.disposed) return;
   if (!this.init.agent.liveConfig.classicFallback) { this.init.trace.log("voice.start_failed", { fallbackEnabled: false }); throw new Error("Live startup failed and Classic fallback is disabled."); }
   this.init.trace.log("voice.fallback", { requested: "live", effective: "classic", reason: "session-start-failed" });
   this.fallback = new ClassicRuntime(this.init, this.deps); await this.fallback.start(); return;
  }
  if (this.disposed) { this.client?.close(); return; }
  this.started = true;
  this.init.trace.log("voice.runtime", { requested: "live", effective: "live", speechSource: "live", transcriptionSource: "live" });
  if (this.history.length) this.client.context(`Conversation before this session resumed: ${JSON.stringify(this.history.slice(-30)).slice(-12000)}`);
  this.watchdog = setInterval(() => {
   const now = Date.now();
   if (now >= this.deadline) { void this.endCall("max-duration"); return; }
   const seconds = this.state === "conversation" ? this.init.agent.silenceTimeoutSeconds
    : this.state === "screening" ? this.init.agent.callScreening.waitSeconds
    : this.state === "ivr" ? this.init.agent.callHandling.ivrWaitSeconds
    : this.init.agent.callHandling.transferWaitSeconds;
   const since = this.state === "conversation" ? this.lastActivity : this.stateSince;
   if (!this.operation && now - since >= seconds * 1000) void this.endCall("silence-timeout");
  }, 250); this.watchdog.unref();
  if (this.init.resumeTransferId) {
   this.client.context("The warm transfer failed and the original caller is back. Explain the transfer outcome now using the supplied return message. Do not repeat the greeting or retry the transfer without a new explicit request.");
   this.init.trace.log("warm.live_return_message", { transferId: this.init.resumeTransferId, endAfterMessage: !!this.init.endAfterFirstMessage });
   try {
    await this.speak(this.init.agent.firstMessage, this.life.signal, false);
    if (this.init.endAfterFirstMessage) await this.endCall(this.init.fallbackEndedReason ?? "warm-transfer-fallback-ended");
   } catch {
    if (!this.disposed) {
     this.init.trace.log("warm.live_return_message_unconfirmed", { transferId: this.init.resumeTransferId });
     if (this.init.endAfterFirstMessage) await this.endCall("speech-provider-error");
    }
   }
  }
  else if (this.init.dtmfResume || this.history.length) { this.client.context("This is a resumed call. Do not repeat the opening. Wait for the next caller or menu response."); }
  else if (this.init.agent.firstMessageMode === "assistant-speaks-first") this.client.commentary(this.init.agent.firstMessage, null);
  else if (this.init.agent.firstMessageMode === "assistant-speaks-first-with-model-generated-message") { this.injectContext("Generate the opening greeting now, using the assistant instructions and call context."); void this.delegate(`opening-${randomUUID()}`, null); }
 }
 handleInboundAudio(audio: string): void { if (this.fallback) this.fallback.handleInboundAudio(audio); else if (this.started && !this.disposed && !this.init.endAfterFirstMessage) this.client?.input(audio); }
 handleMark(name: string): void { if (this.fallback) this.fallback.handleMark(name); else if (name === this.lastMark) { this.acknowledgedMark = name; } }
 handleDtmf(digit: string): void { if (this.fallback) this.fallback.handleDtmf(digit); else if (!this.init.endAfterFirstMessage && /^[0-9A-D*#]$/.test(digit)) { this.injectContext(`Caller pressed keypad ${digit}.`); void this.delegate(`keypad-${randomUUID()}`, null); } }
 injectContext(text: string): void {
  if (this.fallback) { this.fallback.injectContext(text); return; }
  if (text.length > 4000) throw new Error("Runtime context is too long.");
  if (this.disposed) return;
  this.flushTranscript(); this.history.push({ role: "system", content: text }); this.client?.context(text);
 }
 private transcript(role: "user" | "assistant", text: string): void {
  if (!text) return;
  this.lastActivity = Date.now();
  if (role === "user") {
   this.waitingForCaller = false; this.inputRevision++;
   if (!this.executingTool && !this.recipientAccepted) this.operation?.abort();
   clearTimeout(this.decisionTimer);
   if (this.init.tools?.length) this.decisionTimer = setTimeout(() => {
    if (this.inputRevision <= this.analyzedRevision || this.disposed || this.ending || this.waitingForCaller) return;
    this.init.trace.log("live.tool_decision_requested", { revision: this.inputRevision, source: "settled-transcript" });
    void this.delegate(`transcript-${this.inputRevision}`, null);
   }, 650);
  }
  if (this.transcriptRole !== role) this.flushTranscript();
  this.transcriptRole = role; this.transcriptText += text;
  if (this.transcriptText.length > 8000) this.flushTranscript();
  clearTimeout(this.transcriptTimer); this.transcriptTimer = setTimeout(() => this.flushTranscript(), 350);
 }
 private flushTranscript(): void {
  clearTimeout(this.transcriptTimer);
  if (!this.transcriptText || !this.transcriptRole) return;
  const previous = this.history.at(-1);
  if (previous?.role === this.transcriptRole && !previous.toolCalls?.length) previous.content += this.transcriptText;
  else this.history.push({ role: this.transcriptRole, content: this.transcriptText });
  this.init.trace.say(this.transcriptRole === "user" ? "caller" : "agent", this.transcriptText);
  this.transcriptText = ""; this.transcriptRole = undefined;
  if (this.history.length > 100) { const at = this.history.findIndex((m, i) => i > 30 && m.role === "user"); if (at > 0) this.history.splice(0, at); }
 }
 private async delegate(id: string, replyId: string | null = id): Promise<void> {
  if (id.startsWith("transcript-") && this.inputRevision <= this.analyzedRevision) return;
  if (this.init.endAfterFirstMessage || this.handled.has(id) || this.disposed || this.ending || this.waitingForCaller) return;
  if (this.handled.size >= 2048) { await this.endCall("pipeline-error-live-delegation-limit"); return; }
  this.handled.add(id);
  if (this.operation) { this.queuedDelegation = { id, replyId }; this.client?.context("An operation is pending. Wait for its result; do not claim success."); return; }
  const controller = new AbortController(); this.operation = controller;
  let timer = setTimeout(() => controller.abort(), 30000);
  this.recipientAccepted = false;
  this.flushTranscript();
  this.init.trace.log("live.delegation_started", { delegationId: id, model: this.init.agent.liveConfig.backendModel });
  try {
   const { agent } = this.init;
   const caller = this.history.findLast(m => m.role === "user")?.content ?? "";
   const attached = liveTools(this.init.tools).filter(t => t.type !== "transferCall" || this.init.direction !== "outbound" || allowsOutboundTransfer(caller, this.history.findLast(m => m.role === "assistant")?.content ?? "", this.exchanged));
   const definitions: ModelTool[] = modelTools(attached);
   const reserved = ["end_call", "leave_voicemail", "set_call_state"];
   for (const name of reserved) if (attached.some(t => t.name === name)) throw new Error("Attached tool name conflicts with a Live control.");
   definitions.push({ name: "end_call", description: "End the call after the final spoken response has played. Do not call before sending a farewell through the speaker.", parameters: { type: "object", properties: {}, additionalProperties: false } },
    { name: "set_call_state", description: "Report the current call state observed in Live audio. Do not infer voicemail from silence.", parameters: { type: "object", properties: { state: { type: "string", enum: [...states] } }, required: ["state"], additionalProperties: false } });
   if (agent.voicemailDetection.enabled) definitions.push({ name: "leave_voicemail", description: "The greeting finished and the mailbox is ready to record. Speak the configured message with Live voice, then end the call. No custom message arguments.", parameters: { type: "object", properties: {}, additionalProperties: false } });
   for (let round = 0; round < 6; round++) {
    clearTimeout(timer); timer = setTimeout(() => controller.abort(), 30000);
    controller.signal.throwIfAborted(); this.flushTranscript();
    const revision = this.inputRevision;
    let text = ""; const calls: ToolCall[] = [];
    for await (const delta of this.deps.model.stream({ model: agent.liveConfig.backendModel, reasoningEffort: agent.liveConfig.reasoningEffort, temperature: agent.temperature, messages: [{ role: "system", content: livePrompts(this.init).reasoner + (id.startsWith("transcript-") && round === 0 ? "\nEvaluate whether this settled caller turn requires an attached tool or call-state action. If no action is needed, return empty text; the Live speaker handles ordinary conversation. Never repeat a completed action found in the tool results." : "") }, ...liveReasonerHistory(this.history)], tools: definitions, trace: this.init.trace }, controller.signal)) {
     if (delta.type === "text") text += delta.text; else calls.push(delta.call);
    }
    controller.signal.throwIfAborted(); if (revision !== this.inputRevision) return;
    if (!calls.length) {
     this.analyzedRevision = revision;
     if (text.trim()) this.client?.commentary(text, replyId);
     return;
    }
    this.history.push({ role: "assistant", content: text, toolCalls: calls });
    for (const call of calls) {
     let result: unknown;
     try {
      controller.signal.throwIfAborted();
      if (this.ending || this.disposed || this.waitingForCaller || !definitions.some(t => t.name === call.name)) throw new Error("Tool is not permitted in this call state.");
      const tool = attached.find(t => t.name === call.name);
      const timeout = tool?.type === "function" && this.init.purpose !== "warm-consultation" ? tool.server.timeoutSeconds * 1000 + 5000 : 90000;
      clearTimeout(timer); timer = setTimeout(() => controller.abort(), Math.max(1, Math.min(timeout, this.deadline - Date.now())));
      this.executingTool = true;
      result = await this.execute(call, controller.signal);
     }
     catch (error) {
      result = { error: "Tool failed or was interrupted. The operation may have reached the remote service; do not retry automatically or claim success." };
      this.init.trace.log("live.tool_failed", { name: call.name, toolCallId: call.id, aborted: controller.signal.aborted, category: toolFailureCategory(error) });
      this.executed.set(call.id, result);
     }
     finally { this.executingTool = false; }
     this.history.push({ role: "tool", toolCallId: call.id, content: JSON.stringify(result) });
    }
    controller.signal.throwIfAborted();
    this.analyzedRevision = revision;
    if (this.ending || this.disposed || this.waitingForCaller || revision !== this.inputRevision) return;
   }
   throw new Error("Live tool round limit reached.");
  } catch {
   this.init.trace.log("live.delegation_failed", { delegationId: id, aborted: controller.signal.aborted });
   if (!controller.signal.aborted && !this.disposed) this.client?.commentary("The operation failed. Do not claim it succeeded. Ask the caller how they want to proceed.", replyId);
  } finally {
   clearTimeout(timer); if (this.operation === controller) this.operation = undefined;
   const queued = this.queuedDelegation; this.queuedDelegation = undefined;
   if (queued && this.inputRevision > this.analyzedRevision && !this.disposed && !this.ending) { this.handled.delete(queued.id); void this.delegate(queued.id, queued.replyId); }
  }
 }
 private async execute(call: ToolCall, signal: AbortSignal): Promise<unknown> {
  signal.throwIfAborted();
  if (this.executed.has(call.id)) return this.executed.get(call.id);
  const args = JSON.parse(call.arguments);
  let result: unknown;
  this.init.trace.log("live.tool_started", { name: call.name, toolCallId: call.id });
  if (call.name === "set_call_state") {
   const parsed = z.object({ state: z.enum(states) }).strict().parse(args);
   if (parsed.state === "voicemail" && !this.init.agent.voicemailDetection.enabled) throw new Error("Voicemail is disabled.");
   if (parsed.state === "screening" && !this.init.agent.callScreening.enabled) throw new Error("Screening is disabled.");
   if (this.state !== parsed.state) { this.state = parsed.state; this.stateSince = Date.now(); }
   if (this.state === "screening") this.deps.onScreening?.(this.init.callSid);
   result = { state: this.state };
  } else if (call.name === "end_call") {
   emptyArgs.parse(args); await this.waitPlayback(signal); await this.endCall("assistant-ended-call"); result = { ended: true };
  } else if (call.name === "leave_voicemail") {
   emptyArgs.parse(args);
   if (!this.init.agent.voicemailDetection.enabled || this.state !== "voicemail") throw new Error("Voicemail readiness must be reported first.");
   if (this.init.agent.voicemailDetection.action === "leave-message") {
    try { await this.speak(this.init.agent.voicemailDetection.message, signal); this.init.trace.usage.addVoicemailPlayback(); }
    catch { await this.endCall("voicemail-message-unconfirmed"); throw new Error("Live voicemail playback was not confirmed."); }
   }
   await this.endCall("voicemail"); result = { ended: true };
  } else {
   const tool = this.init.tools?.find(t => t.name === call.name);
   if (!tool || !this.deps.executeTool) throw new Error("Tool is not attached.");
   if (tool.type === "dtmf") {
    const parsed = z.object({ keys: z.string().regex(/^[0-9A-D*#wW]{1,32}$/) }).strict().parse(args);
    const key = this.history.findLast(m => m.role === "user")?.content.slice(-2000) ?? parsed.keys;
    const repeats = this.menus.get(key) ?? 0;
    const limits = { ...this.init.agent.callHandling, ...tool.navigation };
    if (this.selections >= limits.maxMenuSelections || repeats >= limits.maxRepeatedMenuSelections) throw new Error("IVR selection limit reached.");
    this.selections++; this.menus.set(key, repeats + 1);
    this.blockedAudio = true; this.init.send({ event: "clear", streamSid: this.init.streamSid }); }
   try {
    const outcome = await this.deps.executeTool(tool, call, {
     callSid: this.init.callSid, signal, trace: this.init.trace, usage: this.init.trace.usage,
     recipientAccepted: () => { if (this.init.purpose === "warm-consultation") this.recipientAccepted = true; },
     snapshot: { handling: { started: this.init.dtmfResume?.handling.started ?? this.stateSince, selections: this.selections, menus: [...this.menus], lastMenu: "", screeningEncountered: this.state === "screening", replies: 0 }, mediaContextId: this.init.mediaContextId, agent: this.init.agent, tools: this.init.tools ?? [], brief: this.init.brief, history: structuredClone(this.history), direction: this.init.direction ?? "inbound", deadline: this.deadline },
     handoff: pending => this.init.holdMediaLease?.(pending),
     speak: text => this.speak(text, signal, false),
     playAudio: async audio => { this.lastMark = `live-${randomUUID()}`; this.init.send({ event: "media", streamSid: this.init.streamSid, media: { payload: audio.toString("base64") } }); this.init.send({ event: "mark", streamSid: this.init.streamSid, mark: { name: this.lastMark } }); await this.waitPlayback(signal); },
     sendDtmf: this.init.sendDtmf ? (keys, duration, gap) => this.init.sendDtmf!(keys, duration, gap, signal) : undefined,
    });
    result = outcome.result;
    if (outcome.waitForUser || tool.type === "dtmf") { this.waitingForCaller = true; this.client?.context("Wait silently for the next caller or menu response before taking further action."); }
    if (outcome.terminal) { this.ending = true; clearInterval(this.watchdog); this.client?.close(); }
   } finally { this.blockedAudio = false; }
  }
  this.executed.set(call.id, result); this.init.trace.log("live.tool_completed", { name: call.name, toolCallId: call.id }); return result;
 }
 private async speak(text: string, signal: AbortSignal, exact = true): Promise<void> {
  if (!text.trim()) return;
  this.outputText = ""; const before = this.lastMark;
  this.client?.context("Deliver the following fixed message exactly as written, then remain silent and wait for the backend action.");
  this.client?.commentary(text, null);
  this.init.trace.log("live.playback_wait_started", { exact, characters: text.length });
  await this.waitPlayback(signal, () => this.lastMark !== before && (exact ? normalize(this.outputText).includes(normalize(text)) : this.outputText.trim().length > 0));
 }
 private waitPlayback(signal: AbortSignal, ready = () => true): Promise<void> {
  return new Promise((resolve, reject) => {
   const began = Date.now();
   let settled = false;
   const finish = (error?: Error) => {
    if (settled) return; settled = true;
    this.init.trace.log(error ? "live.playback_unconfirmed" : "live.playback_completed", {
     waitMs: Date.now() - began, textReady: ready(), markAcknowledged: this.lastMark === this.acknowledgedMark,
     speechQuietMs: this.lastAudio ? Date.now() - this.lastAudio : 0, cancelled: signal.aborted || this.life.signal.aborted,
    });
    clearInterval(timer); signal.removeEventListener("abort", abort); this.life.signal.removeEventListener("abort", abort); error ? reject(error) : resolve(); };
   const abort = () => finish(new Error("Playback cancelled."));
   const timer = setInterval(() => {
    if (Date.now() - began > 30000) finish(new Error("Live playback could not be confirmed."));
    else if (ready() && this.lastMark === this.acknowledgedMark && Date.now() - this.lastAudio >= 1000) finish();
   }, 100);
   signal.addEventListener("abort", abort, { once: true }); this.life.signal.addEventListener("abort", abort, { once: true });
   if (signal.aborted || this.life.signal.aborted) abort();
  });
 }
 async sendDTMF(keys: string): Promise<void> {
  if (this.fallback) return this.fallback.sendDTMF(keys);
  const tool = this.init.tools?.find(t => t.type === "dtmf"); if (!tool) throw new Error("No keypad tool is attached.");
  await this.execute({ id: randomUUID(), name: tool.name, arguments: JSON.stringify({ keys }) }, this.life.signal);
 }
 async endCall(reason: string): Promise<void> {
  if (this.fallback) return this.fallback.endCall(reason);
  if (this.ending || this.disposed) return; this.ending = true;
  this.init.trace.log("call.ending", { reason, state: this.state, initiator: "assistant" });
  try { await this.deps.endCall?.(this.init.callSid, reason); } finally { this.dispose(); }
 }
 getUsage() { return this.init.trace.usage.snapshot(); }
 dispose(): void {
  if (this.disposed) return; this.disposed = true;
  clearInterval(this.watchdog); clearTimeout(this.decisionTimer); this.flushTranscript(); this.operation?.abort(); this.life.abort(); this.client?.close();
  if (this.fallback) this.fallback.dispose(); else this.init.transportClose?.();
 }
}

function toolFailureCategory(error: unknown): string {
 const message = error instanceof Error ? error.message : "";
 if (message.includes("FUNCTION_ALLOWED_HOSTS")) return "function-host-not-allowed";
 if (message.includes("credential binding")) return "function-credential-missing";
 if (message.includes("Invalid function arguments") || error instanceof z.ZodError || error instanceof SyntaxError) return "invalid-arguments";
 if (message.includes("playback")) return "playback-unconfirmed";
 if (message.includes("not attached") || message.includes("not permitted")) return "tool-not-permitted";
 if (message.includes("selection limit")) return "ivr-selection-limit";
 if (message.includes("keypad delivery")) return "keypad-transport-unavailable";
 if (message.includes("Warm transfer service")) return "warm-transfer-unavailable";
 return "execution-failed";
}
