import { ClassicRuntime } from "./classic";
import { StandardSession } from "../engine/standard-session";
import { LiveClient, type LiveEvents, type LiveUsage } from "./live-client";
import type { EngineDeps, SessionInit } from "../core/ports";
import { personalityInstructions } from "../../lib/personality";
import type { LiveConfig } from "../../lib/live-config";

export type LiveClientFactory = (key: string, config: LiveConfig, instructions: string, events: LiveEvents) => LiveClient;
export class LiveRuntime extends ClassicRuntime {
  private client?: LiveClient;
  private active = false;
  private classicFallback = false;
  private pending?: Promise<void>;
  private generation = 0;
  private buffered: string[] = [];
  private bufferedBytes = 0;
  private delegation?: AbortController;
  private speechTurn = 0;
  private delegationSpeechTurn = 0;
  private awaitingTranscript = false;
  private readonly transcriptWaiters = new Set<() => void>();
  private transcript = "";
  private transcriptTimer?: NodeJS.Timeout;
  constructor(init: SessionInit, deps: EngineDeps, private readonly apiKey: string,
    private readonly createClient: LiveClientFactory = (...args) => new LiveClient(...args)) { super(init, deps); }
  async start(): Promise<void> {
    if (this.disposed) throw new Error("Runtime is disposed.");
    if (this.session) return;
    if (this.init.inputAudioFormat && (this.init.inputAudioFormat.encoding !== "mulaw" || this.init.inputAudioFormat.sampleRate !== 8000)) {
      await this.fallback("unsupported-audio-format"); return;
    }
    try { await this.connect(); }
    catch { await this.fallback("session-start-failed"); return; }
    if (this.disposed) return;
    this.session = new StandardSession(this.init, this.deps, {
      human: text => { this.awaitingTranscript = false; for (const ready of this.transcriptWaiters) ready(); void this.activate(text); },
      speechStart: () => { this.awaitingTranscript = true; this.speechTurn++; },
      interrupt: () => { if (!this.awaitingTranscript || this.speechTurn > this.delegationSpeechTurn) this.delegation?.abort(); },
      pause: cancel => this.pause(cancel),
      close: () => this.pause(),
    });
    this.init.trace.log("voice.runtime", { requested: "live", effective: "live", deterministicSpeechSource: "classic" });
  }
  private async fallback(reason: string): Promise<void> {
    this.pause();
    if (this.disposed) return;
    this.classicFallback = true;
    this.init.trace.log("voice.fallback", { requested: "live", effective: "classic", reason });
    await super.start();
  }
  private connect(): Promise<void> {
    if (this.pending) return this.pending;
    const generation = ++this.generation;
    const config = this.init.agent.liveConfig;
    const request = this.init.trace.usage.startRequest("openai", config.model, "live", "seconds");
    const handledDelegations = new Set<string>();
    let finalizedUsage = false;
    let previousSeconds = 0;
    let ready = false;
    const usage = (value: LiveUsage, final: boolean) => {
      if (finalizedUsage || value.seconds < previousSeconds) return;
      finalizedUsage = final;
      this.init.trace.usage.addRequestUnits(request, value.seconds - previousSeconds);
      previousSeconds = value.seconds;
      this.init.trace.usage.updateRequest(request, { reportedQuantity: value.seconds, activeSeconds: value.active_seconds ?? value.seconds, pausedSeconds: value.paused_seconds ?? 0, usageFinal: final });
      if (final) this.init.trace.usage.updateRequest(request, { status: "completed", endedAt: new Date().toISOString() });
      this.init.trace.log("live.usage", { seconds: value.seconds, activeSeconds: value.active_seconds ?? value.seconds, pausedSeconds: value.paused_seconds ?? 0, final });
    };
    const current = () => generation === this.generation && !this.disposed;
    const client = this.createClient(this.apiKey, config,
      "You are the conversational voice of a phone assistant. Delegate factual answers, business decisions and actions to the backend. Never claim an action succeeded without its result. Do not independently leave voicemail, navigate menus, screen calls or hang up; the application controls those phases. Wait for caller audio before speaking.\n" +
      personalityInstructions(this.init.agent.personalityPacks, this.init.agent.speakerInstructions), {
      audio: delta => {
        if (!current() || !this.active || !this.session?.runtimeConversationAllowed) return;
        this.session.touchRuntimeAudio();
        this.init.send({ event: "media", streamSid: this.init.streamSid, media: { payload: delta } });
      },
      transcript: delta => {
        if (!current() || !this.active || !this.session?.runtimeConversationAllowed) return;
        this.transcript += delta;
        if (this.transcript.length > 8000) this.flushTranscript();
        clearTimeout(this.transcriptTimer);
        this.transcriptTimer = setTimeout(() => this.flushTranscript(), 800);
      },
      delegation: id => {
        if (!current() || !this.active || handledDelegations.has(id)) return;
        if (handledDelegations.size >= 2048) { void this.endCall("live-delegation-limit"); return; }
        handledDelegations.add(id);
        void this.delegate(client, id, generation);
      },
      usage,
      failure: reason => {
        this.init.trace.usage.updateRequest(request, { status: "failed", endedAt: new Date().toISOString() });
        this.init.trace.usage.markMissing("openai", config.model, "Live final usage unavailable.");
        this.init.trace.log("live.failure", { reason, startup: !ready });
        if (ready && current()) void this.endCall("pipeline-error-openai-live-failed");
      },
    });
    this.client = client;
    const pending = client.start().then(() => { ready = true; });
    this.pending = pending;
    void pending.finally(() => { if (this.pending === pending) this.pending = undefined; }).catch(() => {});
    return pending;
  }
  private async activate(text: string): Promise<void> {
    let client = this.client;
    try {
      if (!this.client) { const pending = this.connect(); client = this.client; await pending; }
      if (this.pending) await this.pending;
      if (client !== this.client) return;
      if (this.disposed || !this.session?.runtimeConversationAllowed) return;
      this.active = true;
      this.client?.context(`Most recent caller transcript: ${text}`);
      for (const audio of this.buffered) this.client?.input(audio);
      this.buffered = []; this.bufferedBytes = 0;
    } catch {
      if (client !== this.client || this.disposed) return;
      this.init.trace.log("live.resume_failed");
      await this.endCall("pipeline-error-openai-live-failed");
    }
  }
  injectContext(text: string): void { super.injectContext(text); this.client?.context(text); }
  async sendDTMF(keys: string): Promise<void> { this.pause(false); await super.sendDTMF(keys); }
  handleInboundAudio(base64: string): void {
    super.handleInboundAudio(base64);
    if (this.classicFallback || this.disposed) return;
    if (this.active && this.session?.runtimeConversationAllowed) this.client?.input(base64);
    else if (this.session?.runtimeInputBufferAllowed) {
      this.buffered.push(base64); this.bufferedBytes += Buffer.byteLength(base64, "base64");
      while (this.bufferedBytes > 40000 && this.buffered.length) this.bufferedBytes -= Buffer.byteLength(this.buffered.shift()!, "base64");
    } else { this.buffered = []; this.bufferedBytes = 0; }
  }
  private async delegate(client: LiveClient, id: string, generation: number): Promise<void> {
    if (this.delegation || !this.session?.runtimeConversationAllowed) {
      client.context("A backend operation is pending, or this call phase does not permit actions. Wait."); return;
    }
    const controller = new AbortController(); this.delegation = controller; this.delegationSpeechTurn = this.speechTurn;
    const timer = setTimeout(() => controller.abort(), 30000);
    this.flushTranscript();
    this.init.trace.log("live.delegation_started", { delegationId: id });
    try {
      await this.waitForTranscript(controller.signal);
      const result = await this.session.delegateRuntime(controller.signal);
      if (generation === this.generation && !controller.signal.aborted && this.session.runtimeConversationAllowed && result.trim()) client.commentary(result, id);
      this.init.trace.log("live.delegation_completed", { delegationId: id });
    } catch {
      this.init.trace.log("live.delegation_failed", { delegationId: id, aborted: controller.signal.aborted });
      if (generation === this.generation && !controller.signal.aborted) client.commentary("The requested operation could not be completed. Do not claim success.", id);
    } finally {
      clearTimeout(timer); if (this.delegation === controller) this.delegation = undefined;
    }
  }
  private waitForTranscript(signal: AbortSignal): Promise<void> {
    if (!this.awaitingTranscript) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); this.transcriptWaiters.delete(ready); signal.removeEventListener("abort", aborted); };
      const ready = () => { cleanup(); resolve(); };
      const aborted = () => { cleanup(); reject(new Error("Delegation cancelled.")); };
      const timer = setTimeout(() => { cleanup(); reject(new Error("Current caller transcript is not ready.")); }, 2500);
      this.transcriptWaiters.add(ready); signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }
  private flushTranscript(): void {
    clearTimeout(this.transcriptTimer);
    if (this.transcript) this.session?.recordRuntimeSpeech(this.transcript);
    this.transcript = "";
  }
  private pause(cancelDelegation = true): void {
    if (!this.client && !this.active && !this.pending) return;
    const wasActive = this.active;
    this.active = false; this.generation++;
    this.flushTranscript(); if (cancelDelegation) this.delegation?.abort();
    this.client?.close(); this.client = undefined; this.pending = undefined;
    this.buffered = []; this.bufferedBytes = 0;
    if (wasActive) this.init.send({ event: "clear", streamSid: this.init.streamSid });
  }
  dispose(): void { if (this.disposed) return; this.pause(); super.dispose(); }
}
