import {
  callHandlingSchema,
  screeningSchema,
  voicemailSchema,
} from "../../lib/config";
import { randomUUID } from "node:crypto";
import type { HybridConversation } from "../voice/hybrid-contract";
import type {
  ChatMessage,
  ConversationSession,
  EngineDeps,
  SessionInit,
  ToolCall,
  Transcriber,
} from "../core/ports";
import { SpeechOutput, type SpeechStream } from "../speech/output";
import { audioRms } from "../speech/audio";
import { TurnGate } from "../speech/gate";
import { SpeechSegmenter } from "../speech/segmenter";
import { containsPhrase, delay, normalizePhrase, shouldInterrupt } from "../speech/timing";
import { allowsOutboundTransfer, continuationHoldMs, isPresenceCheck, isUnfinishedUtterance, mayBePresenceCheck } from "./turn-policy";
import { CallHandling, UNLISTED_MENU_KEY, type HandlingResult } from "../calls/detection";
import { BeepDetector } from "../calls/beep";
import { RingbackDetector } from "../calls/ringback";
import { errorDetail } from "../observability/diagnostics";

import {
  modelTools,
  phraseTransfer,
  transferInstructions,
} from "../tools/definitions";

import { buildSystemPrompt, IVR_RULES, isIvrMenu, TOOL_RULES } from "./prompt";

export class StandardSession implements ConversationSession {
  private readonly output: SpeechOutput;
  private readonly transcriber?: Transcriber;
  private readonly handling: CallHandling;
  private readonly beep: BeepDetector;
  private readonly ringback: RingbackDetector;
  private readonly handlingTimer: NodeJS.Timeout;
  private readonly began = Date.now();
  private menuPending = false;
  private readonly history: ChatMessage[] = [];
  private turn?: AbortController;
  private pendingReplyGate?: TurnGate;
  private overlap?: { text: string; lastVoicedAt?: number };
  private verifiedTransfer?: AbortSignal;
  private exchangedWithHuman = false;
  private running: Promise<void> = Promise.resolve();
  private closed = false;
  private ending = false;
  private dtmfHandoff = false;
  private backoffUntil = 0;
  private voicedMs = 0;
  private lastTurnVoiceAt?: number;
  private waitingForScreener = false;
  private idleTimer?: NodeJS.Timeout;
  private readonly deadline: number;
  private readonly durationTimer: NodeJS.Timeout;
  private readonly executed = new Map<string, unknown>();
  private speculation?: {
    text: string;
    gate: TurnGate;
    controller: AbortController;
  };
  private pendingHold?: { text: string; timer: NodeJS.Timeout };
  private carry = "";
  private eotAt = 0;
  private firstAudioLatencyMs?: number;

  constructor(
    private readonly init: SessionInit,
    private readonly deps: EngineDeps,
    private readonly hybrid?: HybridConversation,
  ) {
    init = {
      ...init,
      agent: {
        ...init.agent,
        callHandling: callHandlingSchema.parse(init.agent.callHandling ?? {}),
        callScreening: screeningSchema.parse(init.agent.callScreening ?? {}),
        voicemailDetection: voicemailSchema.parse(
          init.agent.voicemailDetection ?? {},
        ),
      },
    };
    const keypad = init.tools?.find((tool) => tool.type === "dtmf");
    if (keypad?.type === "dtmf" && keypad.navigation) {
      init = {
        ...init,
        agent: {
          ...init.agent,
          callHandling: { ...init.agent.callHandling, ...keypad.navigation },
        },
      };
    }
    this.init = init;
    init.trace.log("session.tools", {
      tools: JSON.stringify(
        (init.tools ?? []).map((t) => ({
          id: t.id,
          name: t.name,
          type: t.type,
        })),
      ),
      navigation: JSON.stringify(init.agent.callHandling),
    });
    init.trace.log("session.initializing", {
      agentId: init.agent.id,
      voiceId: init.agent.voiceId,
      model: init.agent.model,
      firstMessageMode: init.agent.firstMessageMode,
      startSpeakingWaitMs: init.agent.startSpeakingPlan.waitSeconds * 1000,
      purpose: init.purpose ?? "conversation",
      direction: init.direction ?? "unknown",
      inputFormat: init.inputAudioFormat?.encoding ?? "mulaw",
      outputFormat: init.outputAudioFormat?.encoding ?? "mulaw",
    });
    this.history.push(...structuredClone(init.history ?? []));
    for (const message of this.history) {
      if (message.role === "tool" && message.toolCallId) {
        try { this.executed.set(message.toolCallId, JSON.parse(message.content)); } catch {}
      }
    }
    this.deadline =
      init.deadline ?? Date.now() + init.agent.maxDurationSeconds * 1000;
    this.output = new SpeechOutput(init, deps.synthesize);
    this.handling = new CallHandling(
      init.agent,
      init.trace,
      init.direction === "outbound",
      (init.tools ?? []).some((tool) => tool.type === "dtmf"),
      Date.now(),
      !init.purpose || init.purpose === "conversation",
    );
    if (init.dtmfResume) this.handling.resume(init.dtmfResume.handling);
    this.beep = new BeepDetector(init.inputAudioFormat);
    this.ringback = new RingbackDetector(init.inputAudioFormat);
    this.handlingTimer = setInterval(
      () => { if (!this.dtmfHandoff) this.handleDecision(this.handling.tick()); },
      100,
    );
    this.handlingTimer.unref();
    this.durationTimer = setTimeout(
      () => void this.end("max-duration"),
      Math.max(0, this.deadline - Date.now()),
    );
    if (init.purpose !== "voicemail" && !init.endAfterFirstMessage) {
      this.transcriber = deps.transcribe(
        {
          onSpeechStart: () => {
            if (this.dtmfHandoff || this.closed) return;
            this.hybrid?.speechStart();
            this.lastTurnVoiceAt = undefined;
            init.trace.log("stt.speech_started");
            this.handling.speechStart();
            if (this.menuPending) {
              this.interrupt("menu-speech-started");
              this.menuPending = false;
            }
            this.voicedMs = 0;
            this.resumeHeldTurn();
            if (this.speculating) this.cancelSpeculation();
            if (!this.turn) this.armIdle();
          },
          onPartial: (text) => {
            if (this.dtmfHandoff || this.closed) return;
            if (this.announcingConnection) {
              if (this.recipientInterrupts(text)) this.interrupt("recipient-interrupted-connection");
              return;
            }
            if (text.trim()) this.ringback.reset();
            if (!this.handling.automated && shouldInterrupt(text, init.agent.stopSpeakingPlan)) this.hybrid?.interrupt();
            const decision = this.handling.observe(text, false);
            this.handleDecision(decision);
            if (
              this.turn &&
              !this.speculating &&
              !this.handling.automated &&
              shouldInterrupt(text, init.agent.stopSpeakingPlan) &&
              (!this.pendingReplyGate || !mayBePresenceCheck(text) ||
                init.agent.stopSpeakingPlan.interruptionPhrases.some(p => containsPhrase(text, p)))
            )
              this.interrupt("partial-transcript");
          },
          onEagerEnd: (text) => this.maybeSpeculate(text),
          onResume: () => {
            if (this.dtmfHandoff || this.closed) return;
            init.trace.log("stt.turn_resumed");
            if (
              this.handling.state === "voicemail-speaking" ||
              this.handling.sendingDtmf || this.announcingConnection || this.pendingReplyGate
            )
              return;
            if (this.speculating) this.cancelSpeculation();
            else if (this.turn) this.interrupt("transcriber-turn-resumed");
          },
          onEnd: (text) => {
            const last = this.lastTurnVoiceAt;
            this.lastTurnVoiceAt = undefined;
            init.trace.log("stt.final", { characters: text.length, ...(last ? { lastVoicedFrameToFinalMs: Date.now() - last } : {}) });
            this.accept(text, !init.purpose || init.purpose === "conversation" ? last ?? Date.now() : undefined);
          },
          onError: (error) => {
            if (this.dtmfHandoff || this.closed) return;
            init.trace.log("stt.error", { message: error.message });
            void this.end("transcriber-error");
          },
        },
        init.agent.transcriber,
        init.inputAudioFormat,
        init.trace,
      );
    }
    init.trace.log("session.started", {
      agent: init.agent.name,
      purpose: init.purpose ?? "conversation",
    });
    queueMicrotask(() => {
      if (this.closed || this.handling.automated) return;
      init.trace.log("session.opening", {
        mode: init.agent.firstMessageMode,
        characters: init.agent.firstMessage.length,
      });
      if (init.purpose === "voicemail")
        this.run(async (signal) => {
          await this.voicemailMessage(signal);
          await this.end("voicemail");
        });
      else if (init.agent.firstMessageMode === "assistant-waits-for-user")
        this.armIdle();
      else if (
        init.agent.firstMessageMode ===
        "assistant-speaks-first-with-model-generated-message"
      )
        this.run((signal) =>
          this.respond(signal, {
            opening:
              "Generate the opening of this call from the system prompt and call context. Do not invent a prior conversation. Use no tools for the opening.",
            allowTools: false,
          }),
        );
      else
        this.run(async (signal) => {
          await this.speak(init.agent.firstMessage, signal, true);
          if (init.endAfterFirstMessage)
            await this.end(init.fallbackEndedReason ?? "warm-transfer-fallback-ended");
        });
    });
  }
  private get speculating(): boolean {
    return (
      !!this.speculation &&
      this.turn === this.speculation.controller &&
      !this.speculation.gate.isCommitted
    );
  }
  pushAudio(payload: string): void {
    if (this.closed || this.ending || this.dtmfHandoff || this.init.endAfterFirstMessage) return;
    const chunk = Buffer.from(payload, "base64");
    const format = this.init.inputAudioFormat ?? {
      encoding: "mulaw",
      sampleRate: 8000,
    };
    const voiced = audioRms(chunk, format.encoding) > 600;
    this.handling.audio(voiced);
    if (this.handling.canListenForRingback) {
      const ringing = this.ringback.push(chunk);
      if (ringing) this.handleDecision(this.handling.ringback(ringing));
    } else this.ringback.reset();
    if (
      this.init.direction === "outbound" &&
      this.init.agent.voicemailDetection.enabled &&
      (this.handling.awaitingBeep || this.handling.state === "unknown")
    ) {
      if (this.beep.push(chunk)) {
        this.init.trace.log("call.beep_detected");
        this.handleDecision(this.handling.beep());
      }
    } else this.beep.reset();
    if (voiced) {
      this.lastTurnVoiceAt = Date.now();
      this.voicedMs +=
        (chunk.length * 1000) /
        (format.sampleRate * (format.encoding === "mulaw" ? 1 : 2));
      if (!this.turn) this.armIdle();
    } else this.voicedMs = 0;
    if (
      this.turn &&
      !this.speculating &&
      voiced &&
      !this.pendingReplyGate && !this.announcingConnection &&
      !this.handling.automated &&
      this.init.agent.stopSpeakingPlan.numWords === 0 &&
      this.voicedMs >= this.init.agent.stopSpeakingPlan.voiceSeconds * 1000
    )
      this.interrupt("audio-voice-threshold");
    this.transcriber?.sendAudio(chunk);
  }
  injectRuntimeContext(text: string): void {
    if (this.closed || !text.trim()) return;
    if (text.length > 4000) throw new Error("Runtime context is too long.");
    this.history.push({ role: "system", content: text });
  }
  async sendRuntimeDtmf(keys: string): Promise<void> {
    if (this.closed || this.ending) throw new Error("Call is closed.");
    if (!/^[0-9A-D*#wW]{1,32}$/.test(keys)) throw new Error("Invalid DTMF sequence.");
    const tool = this.init.tools?.find(t => t.type === "dtmf");
    if (!tool) throw new Error("No keypad tool is attached.");
    await this.execute({ id: randomUUID(), name: tool.name, arguments: JSON.stringify({ keys }) }, new AbortController().signal);
  }
  get runtimeInputBufferAllowed(): boolean {
    return !this.closed && !this.ending && !this.dtmfHandoff && !this.handling.automated && !this.output.active;
  }
  get runtimeConversationAllowed(): boolean {
    return !this.closed && !this.ending && !this.dtmfHandoff && !this.handling.automated &&
      this.handling.state === "human" && !this.output.active && !this.turn;
  }
  touchRuntimeAudio(): void { if (this.runtimeConversationAllowed) { this.exchangedWithHuman = true; this.armIdle(); } }
  recordRuntimeSpeech(text: string): void {
    if (!this.runtimeConversationAllowed || !text.trim()) return;
    this.history.push({ role: "assistant", content: text });
    this.trimHistory();
    this.init.trace.say("agent", text);
    this.armIdle();
  }
  async delegateRuntime(signal: AbortSignal): Promise<string> {
    if (!this.runtimeConversationAllowed) return "";
    const caller = this.history.findLast(m => m.role === "user")?.content ?? "";
    const attached = this.init.tools ?? [];
    const restrict = this.init.direction === "outbound" && !allowsOutboundTransfer(caller, this.lastAgentText(), this.exchangedWithHuman);
    const tools = restrict ? attached.filter(t => t.type !== "transferCall") : attached;
    const definitions = modelTools(tools);
    const aliases = new Map<string, string>();
    for (const [type, name] of [["dtmf", "send_dtmf"], ["transferCall", "transfer_call"]] as const) {
      const matches = tools.filter(t => t.type === type);
      if (matches.length === 1 && !definitions.some(d => d.name === name && d.name !== matches[0].name)) {
        const definition = definitions.find(d => d.name === matches[0].name);
        if (definition) { aliases.set(name, matches[0].name); definition.name = name; }
      }
    }
    if (!definitions.some(d => d.name === "end_call")) definitions.push({ name: "end_call", description: "End the human conversation when the caller is finished or requests it.", parameters: { type: "object", properties: {}, additionalProperties: false } });
    if (this.init.agent.voicemailDetection.enabled && !definitions.some(d => d.name === "leave_voicemail")) definitions.push({ name: "leave_voicemail", description: "Request the configured voicemail message. Only permitted after application-confirmed mailbox readiness; never use this to force classification or supply custom speech.", parameters: { type: "object", properties: {}, additionalProperties: false } });
    for (let round = 0; round < 6; round++) {
      signal.throwIfAborted();
      if (!this.runtimeConversationAllowed) return "";
      let text = "";
      const calls: ToolCall[] = [];
      for await (const delta of this.deps.model.stream({
        model: this.init.agent.liveConfig.backendModel, temperature: this.init.agent.temperature,
        messages: [{ role: "system", content: this.systemContent("", tools) }, ...this.history],
        tools: definitions, trace: this.init.trace,
      }, signal)) {
        signal.throwIfAborted();
        if (delta.type === "text") text += delta.text;
        else calls.push(delta.call);
      }
      if (!calls.length) {
        const route = phraseTransfer(tools, text);
        if (!route) return text;
        this.hybrid?.pause(false);
        await this.speak(route.spoken, signal, false, 0);
        const call: ToolCall = { id: randomUUID(), name: route.tool.name, arguments: JSON.stringify({ destinationId: route.destinationId }) };
        this.history.push({ role: "assistant", content: "", toolCalls: [call] });
        await this.execute(call, signal, true, route.tool.id);
        return "";
      }
      this.history.push({ role: "assistant", content: text, toolCalls: calls });
      for (const call of calls) {
        signal.throwIfAborted();
        if (!this.runtimeConversationAllowed) return "";
        if (call.name === "end_call" && !attached.some(t => t.name === "end_call")) {
          const args = JSON.parse(call.arguments);
          if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) throw new Error("Invalid end_call arguments.");
          this.hybrid?.pause(); await this.end("assistant-ended-call"); return "";
        }
        if (call.name === "leave_voicemail" && !attached.some(t => t.name === "leave_voicemail")) {
          const args = JSON.parse(call.arguments);
          if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length) throw new Error("Invalid leave_voicemail arguments.");
          if (!this.init.agent.voicemailDetection.enabled || this.handling.state !== "voicemail-speaking") {
            this.history.push({ role: "tool", toolCallId: call.id, content: JSON.stringify({ error: "Mailbox readiness is not confirmed. The application controls voicemail detection and fixed-message delivery." }) });
            continue;
          }
          this.hybrid?.pause(false);
          await this.leaveVoicemail(signal); return "";
        }
        const name = aliases.get(call.name) ?? call.name;
        if (!tools.some(t => t.name === name)) throw new Error("Tool is unavailable in this call state.");
        const tool = tools.find(t => t.name === name)!;
        if (tool.type === "transferCall" || tool.type === "dtmf") this.hybrid?.pause(false);
        const result = await this.execute({ ...call, name }, signal);
        if (result.terminal || result.waitForUser) return "";
      }
      this.trimHistory();
    }
    throw new Error("Live delegation tool round limit reached.");
  }
  async endRuntimeCall(reason: string): Promise<void> { await this.end(reason); }
  handleMark(name: string): void {
    this.output.mark(name);
  }
  handleDtmf(digit: string): void {
    if (this.init.endAfterFirstMessage) return;
    if (!/^[0-9A-D*#]$/.test(digit)) return;
    this.init.trace.log("dtmf.received", { digit });
    this.accept(`[Caller pressed keypad ${digit}]`);
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.hybrid?.close();
    clearTimeout(this.idleTimer);
    clearTimeout(this.durationTimer);
    clearInterval(this.handlingTimer);
    this.handling.close();
    this.init.preparedOpening?.cancel();
    clearTimeout(this.pendingHold?.timer);
    this.turn?.abort();
    this.transcriber?.close();
    this.init.trace.log("session.closed");
    this.init.transportClose?.();
  }
  private interrupt(reason = "speech-detected"): void {
    if (!this.turn || this.ending || this.dtmfHandoff) return;
    this.init.trace.log("barge_in", {
      reason,
      state: this.handling.state,
      voicedMs: this.voicedMs,
      outputActive: this.output.active,
      menuPending: this.menuPending,
    });
    this.turn.abort();
    this.turn = undefined;
    this.pendingReplyGate = undefined;
    this.overlap = undefined;
    this.output.clear();
    this.backoffUntil =
      Date.now() + this.init.agent.stopSpeakingPlan.backoffSeconds * 1000;
  }

  private get phoneConversation(): boolean {
    return !this.init.purpose || this.init.purpose === "conversation";
  }

  private get announcingConnection(): boolean {
    return !!this.verifiedTransfer && this.turn?.signal === this.verifiedTransfer && !this.verifiedTransfer.aborted;
  }

  private recipientInterrupts(text: string): boolean {
    return /\b(?:no|nope|stop|wait|hold on|actually|cancel|do not|don't|cannot|can't|not ready)\b/i.test(text.replace(/’/g, "'")) ||
      this.init.agent.stopSpeakingPlan.interruptionPhrases.some(p => containsPhrase(text, p));
  }

  private lastAgentText(): string {
    return (
      this.history.findLast((m) => m.role === "assistant" && m.content)
        ?.content ?? ""
    );
  }

  private speculationBlocker(draft: string): string | undefined {
    const { agent } = this.init;
    if (!draft) return "empty";
    if (!this.handling.canSpeculate) return "answer-classification";
    if (this.closed || this.ending || this.dtmfHandoff) return "closed";
    if (this.turn) return "turn-active";
    if (this.output.active) return "audio-active";
    if (this.speculation) return "already-speculating";
    if (this.init.purpose && this.init.purpose !== "conversation")
      return "purpose";
    if (this.init.endAfterFirstMessage) return "fallback-session";
    if (
      (this.init.tools ?? []).some((t) => t.type === "dtmf") &&
      isIvrMenu(draft)
    )
      return "ivr-menu";
    if (Date.now() < this.backoffUntil) return "backoff";
    if (
      agent.stopSpeakingPlan.acknowledgementPhrases.some(
        (p) => normalizePhrase(p) === normalizePhrase(draft),
      )
    )
      return "acknowledgement";
    if (continuationHoldMs(draft, this.lastAgentText()) > 0)
      return "incomplete-utterance";
    return undefined;
  }

  private maybeSpeculate(text: string): void {
    if (this.hybrid) return;
    const draft = text.trim();
    const blocker = this.speculationBlocker(draft);
    if (blocker) {
      this.init.trace.log("speculation.skipped", { reason: blocker });
      return;
    }
    const gate = new TurnGate();
    this.init.trace.log("speculation.started", { characters: draft.length });
    this.run((signal) => this.respond(signal, { draft, gate }));
    this.speculation = {
      text: normalizePhrase(draft),
      gate,
      controller: this.turn!,
    };
  }

  private cancelSpeculation(): void {
    const speculation = this.speculation;
    if (!speculation) return;
    this.speculation = undefined;
    this.init.trace.log("speculation.cancelled");
    speculation.controller.abort();
    if (this.turn === speculation.controller) this.turn = undefined;
  }

  private resumeHeldTurn(): void {
    if (!this.pendingHold) return;
    clearTimeout(this.pendingHold.timer);
    this.carry = this.pendingHold.text;
    this.pendingHold = undefined;
    this.init.trace.log("turn.continued");
  }

  private accept(transcript: string, lastVoicedAt?: number): void {
    const text = transcript.trim();
    if (!text || this.closed || this.ending || this.dtmfHandoff) return;
    this.init.trace.say("caller", text);
    if (this.announcingConnection) {
      const incidental = isPresenceCheck(text) || isUnfinishedUtterance(text) ||
        /^(?:yes|thanks|thank you|okay|ok|sure)[.! ]*$/i.test(text) ||
        this.init.agent.stopSpeakingPlan.acknowledgementPhrases.some(p => normalizePhrase(text) === normalizePhrase(p));
      if (incidental && !this.recipientInterrupts(text)) return;
      this.interrupt("recipient-interrupted-connection");
    }
    this.ringback.reset();
    const wasAutomated = this.handling.automated;
    const wasScreening = this.handling.state.startsWith("screening");
    const decision = this.handling.observe(text, true);
    if (wasAutomated && decision.action === "conversation") this.interrupt("human-confirmed");
    if (wasScreening && decision.action === "conversation") {
      this.history.push({ role: "system", content: "The call screener has connected a person. The previous introduction was addressed to the automated screener. The person picking up may not have heard it." });
      this.init.trace.log("screening.human_pickup");
    }
    if (decision.action !== "conversation") {
      this.handleDecision(decision, text);
      return;
    }
    if (this.pendingReplyGate && !this.output.active && isPresenceCheck(text)) {
      this.pendingReplyGate.expeditePlayback();
      this.init.trace.log("turn.presence_check", { action: "release-pending-reply" });
      return;
    }
    if (
      !wasAutomated &&
      !this.speculating &&
      this.output.active &&
      !shouldInterrupt(text, this.init.agent.stopSpeakingPlan)
    ) {
      if (this.phoneConversation) {
        this.overlap = { text: [this.overlap?.text, text].filter(Boolean).join(" ").slice(-4000), lastVoicedAt };
        this.init.trace.log("turn.speech_during_playback", { characters: text.length });
      }
      return;
    }
    this.eotAt = Date.now();
    const merged = [this.carry, this.overlap?.text, text].filter(Boolean).join(" ");
    this.overlap = undefined;
    const continued = merged !== text;
    this.carry = "";
    const hold = continued
      ? 0
      : continuationHoldMs(merged, this.lastAgentText());
    if (hold > 0) {
      this.init.trace.log("turn.hold", { ms: hold });
      this.pendingHold = {
        text: merged,
        timer: setTimeout(() => {
          this.pendingHold = undefined;
          this.waitingForScreener = false;
          this.menuPending = false;
          this.commit(merged, lastVoicedAt);
        }, hold),
      };
      return;
    }
    this.waitingForScreener = false;
    this.menuPending = false;
    this.commit(merged, lastVoicedAt);
  }

  private commit(text: string, lastVoicedAt?: number): void {
    if (this.closed || this.ending) return;
    if (this.hybrid) {
      this.history.push({ role: "user", content: text });
      this.trimHistory();
      this.hybrid.human(text);
      this.armIdle();
      return;
    }
    const speculation = this.speculation;
    if (
      speculation &&
      speculation.text === normalizePhrase(text) &&
      this.turn === speculation.controller &&
      !speculation.controller.signal.aborted
    ) {
      this.speculation = undefined;
      this.history.push({ role: "user", content: text });
      this.init.trace.log("speculation.adopted");
      speculation.gate.commit(lastVoicedAt);
      if (this.phoneConversation && this.handling.state === "human") this.pendingReplyGate = speculation.gate;
      return;
    }
    if (speculation) this.cancelSpeculation();
    const gate = TurnGate.open(lastVoicedAt);
    this.run(async (signal) => {
      this.history.push({ role: "user", content: text });
      if (Date.now() < this.backoffUntil)
        await delay(this.backoffUntil - Date.now(), signal);
      await this.respond(signal, { gate });
    });
    if (this.phoneConversation && this.handling.state === "human") this.pendingReplyGate = gate;
  }

  private handleDecision(
    decision: HandlingResult,
    text = decision.text ?? "",
  ): void {
    if (this.closed || this.ending || this.dtmfHandoff || decision.action === "none") return;
    if (this.handling.automated) this.hybrid?.pause();
    if (this.handling.screeningEncountered)
      this.deps.onScreening?.(this.init.callSid);
    if (decision.action === "listen") {
      this.armIdle(false);
      return;
    }
    if (decision.action === "hangup") {
      this.interrupt("call-ending");
      void this.end(decision.reason ?? "answer-detection-ended");
      return;
    }
    if (decision.action === "wait") {
      if (this.handling.sendingDtmf) return;
      if (this.speculating) this.cancelSpeculation();
      this.interrupt("automated-greeting");
      clearTimeout(this.pendingHold?.timer);
      this.pendingHold = undefined;
      this.carry = "";
      if (this.handling.automated) clearTimeout(this.idleTimer);
      return;
    }
    if (decision.action === "screen") {
      this.menuPending = false;
      this.run(async (signal) => {
        if (text) this.history.push({ role: "user", content: text });
        await this.speak(this.init.agent.callScreening.response, signal, true, 0);
      }, true);
    } else if (decision.action === "leave-message") {
      this.menuPending = false;
      this.run(signal => this.leaveVoicemail(signal));
    } else if (decision.action === "retry-recording" && decision.digit) {
      const keypad = this.init.tools?.find(tool => tool.type === "dtmf");
      if (!keypad) return;
      const digit = decision.digit;
      this.menuPending = true;
      this.run(async signal => {
        const call = { id: randomUUID(), name: keypad.name, arguments: JSON.stringify({ keys: digit }) };
        this.history.push({ role: "assistant", content: "", toolCalls: [call] });
        await this.execute(call, signal, false, keypad.id, digit);
      });
    } else if (decision.action === "menu") {
      this.menuPending = true;
      this.init.trace.log("ivr.menu_ready", {
        elapsedMs: Date.now() - this.began,
      });
      this.commit(text);
    } else if (decision.action === "conversation" && text) {
      this.menuPending = false;
      this.waitingForScreener = false;
      this.commit(text);
    }
  }

  private run(
    action: (signal: AbortSignal) => Promise<void>,
    screening = false,
  ): void {
    this.turn?.abort();
    this.pendingReplyGate = undefined;
    this.overlap = undefined;
    clearTimeout(this.idleTimer);
    const controller = new AbortController();
    this.turn = controller;
    this.running = this.running
      .then(async () => {
        controller.signal.throwIfAborted();
        await action(controller.signal);
      })
      .catch(async (error) => {
        if (controller.signal.aborted || this.closed) return;
        if (this.speculation?.controller === controller) {
          this.speculation = undefined;
          this.init.trace.log("speculation.failed", errorDetail(error));
          return;
        }
        this.init.trace.log("turn.failed", errorDetail(error));
        if (this.handling.automated) {
          if (this.handling.state === "voicemail-speaking")
            await this.end("speech-provider-error");
          return;
        }
        if (this.init.purpose === "warm-consultation") {
          await this.end("consultation-provider-error");
          return;
        }
        if (this.init.purpose === "meeting") {
          await this.end("meeting-provider-error");
          return;
        }
        if (this.init.endAfterFirstMessage) {
          await this.end("warm-transfer-fallback-error");
          return;
        }
        try {
          await this.speak(
            "Sorry, I couldn't complete that. Please try again.",
            controller.signal,
          );
        } catch (recoveryError) {
          this.init.trace.log(
            "speech.recovery_failed",
            errorDetail(recoveryError),
          );
          if (!controller.signal.aborted)
            await this.end("speech-provider-error");
        }
      })
      .finally(() => {
        if (this.speculation?.controller === controller)
          this.speculation = undefined;
        if (this.turn === controller) {
          this.turn = undefined;
          this.pendingReplyGate = undefined;
          const overlap = this.overlap;
          this.overlap = undefined;
          if (overlap && !this.closed && !this.ending && !this.dtmfHandoff && !this.handling.automated) {
            const acknowledgement = this.init.agent.stopSpeakingPlan.acknowledgementPhrases.some(p => normalizePhrase(p) === normalizePhrase(overlap.text));
            if (!acknowledgement || this.lastAgentText().trimEnd().endsWith("?")) {
              this.commit(overlap.text, overlap.lastVoicedAt);
              return;
            }
          }
          this.armIdle(screening);
        }
      });
  }

  private async leaveVoicemail(signal: AbortSignal): Promise<void> {
    if (this.handling.state !== "voicemail-speaking") throw new Error("Mailbox readiness is not confirmed.");
    await this.voicemailMessage(signal);
    signal.throwIfAborted();
    await this.end("voicemail");
  }

  private async voicemailMessage(signal: AbortSignal) {
    const message = this.init.agent.voicemailDetection.message;
    this.init.trace.log("voicemail.message_requested", { characters: message.length });
    try {
      await this.speak(message, signal, true, 0);
      signal.throwIfAborted();
      if (message.trim()) {
        this.init.trace.usage.addVoicemailPlayback();
        this.init.trace.log("voicemail.playback_acknowledged");
      }
    } catch (error) {
      this.init.trace.log(signal.aborted ? "voicemail.message_interrupted" : "voicemail.playback_failed");
      throw error;
    }
  }

  private async speak(
    text: string,
    signal: AbortSignal,
    cache = false,
    waitMs = this.init.agent.startSpeakingPlan.waitSeconds * 1000,
  ): Promise<void> {
    if (!text.trim()) return;
    signal.throwIfAborted();
    const began = Date.now();
    await this.output.speak(text, signal, waitMs, cache, stream => this.recordInterrupted(stream));
    signal.throwIfAborted();
    this.history.push({ role: "assistant", content: text });
    this.init.trace.say("agent", text);
    this.init.trace.log("playback.done", { ms: Date.now() - began });
  }

  private markFirstAudio(at: number): void {
    this.pendingReplyGate = undefined;
    if (!this.eotAt) return;
    this.firstAudioLatencyMs = at - this.eotAt;
    this.init.trace.log("turn.latency", {
      eot_to_first_audio_ms: this.firstAudioLatencyMs,
    });
    this.eotAt = 0;
  }

  private async finishSpeech(
    stream: SpeechStream,
    signal: AbortSignal,
    record: boolean,
  ): Promise<void> {
    const began = Date.now();
    try {
      const { spoken } = await stream.finish();
      if (!spoken || !record) return;
      this.history.push({ role: "assistant", content: spoken });
      this.init.trace.say("agent", spoken, this.firstAudioLatencyMs);
      this.firstAudioLatencyMs = undefined;
      this.init.trace.log("playback.done", { ms: Date.now() - began });
    } catch (error) {
      if (signal.aborted && record) this.recordInterrupted(stream);
      throw error;
    }
  }

  private readonly recorded = new WeakSet<SpeechStream>();

  private recordInterrupted(stream: SpeechStream): void {
    if (this.recorded.has(stream)) return;
    this.recorded.add(stream);
    const heard = stream.heardText();
    if (!heard) return;
    this.history.push({
      role: "assistant",
      content: `${heard} [interrupted; estimated partial playback]`,
    });
    this.init.trace.say("agent", `${heard} [interrupted]`);
  }

  private systemContent(ivrRule: string, tools: NonNullable<SessionInit["tools"]>): string {
    return (
      buildSystemPrompt(this.init.agent, this.init.brief) +
      "\n" +
      TOOL_RULES +
      "\n" +
      transferInstructions(tools) +
      ivrRule
    );
  }

  private async respond(
    signal: AbortSignal,
    options: {
      opening?: string;
      allowTools?: boolean;
      draft?: string;
      gate?: TurnGate;
    } = {},
  ): Promise<void> {
    const { opening, draft, gate: turnGate } = options;
    const phoneConversation = this.phoneConversation;
    const unconfirmedAnswer = phoneConversation && this.init.direction === "outbound" && this.handling.state === "unknown";
    const allowTools = (options.allowTools ?? true) && !unconfirmedAnswer;
    const replyGate = turnGate ?? TurnGate.open();
    let retryingEmptyReply = false;
    let reconsideredMenu = false;
    const { agent } = this.init;

    const attached = this.init.tools ?? [];
    const caller = draft ?? this.history.findLast(m => m.role === "user")?.content ?? "";
    const restrictTransfers = phoneConversation && this.init.direction === "outbound" &&
      attached.some(t => t.type === "transferCall") &&
      !allowsOutboundTransfer(caller, this.lastAgentText(), this.exchangedWithHuman);
    const tools = restrictTransfers ? attached.filter(t => t.type !== "transferCall") : attached;
    const buffered =
      allowTools &&
      tools.some(
        (t) => t.type === "transferCall" && t.routingMode === "phrase",
      );
    for (let round = 0; round < 6; round++) {
      signal.throwIfAborted();
      this.trimHistory();
      const gate = round === 0 || phoneConversation ? replyGate : TurnGate.open();

      const hasDtmf = allowTools && tools.some((t) => t.type === "dtmf");
      const ivrTurn =
        allowTools && hasDtmf && this.handling.state.startsWith("ivr");
      const ivrRule = hasDtmf
        ? "\n" +
          IVR_RULES +
          (ivrTurn
            ? `\nThe latest message is an automated phone menu. Call ${tools.find((t) => t.type === "dtmf")!.name} now. Do not speak.`
            : "")
        : "";

      const messages: ChatMessage[] = [
        {
          role: "system",
          content: this.systemContent(ivrRule, tools),
        },
        ...this.history,
        ...(round === 0 && draft
          ? [{ role: "user" as const, content: draft }]
          : []),
      ];
      if (opening) messages.push({ role: "system", content: opening });
      let text = "";
      const calls: ToolCall[] = [];
      const began = Date.now();
      let first = true;
      const requestId = randomUUID();
      const streaming = !buffered && !ivrTurn;
      const segmenter = new SpeechSegmenter();
      const stream = this.output.open(signal, {
        preconnect: !ivrTurn,
        gate,
        floorMs: agent.startSpeakingPlan.waitSeconds * 1000,
        onFirstAudio: (at) => this.markFirstAudio(at),
      });
      let toolRound = false;
      try {
        this.init.trace.log("llm.requested", {
          requestId,
          model: agent.model,
          round,
          opening: !!opening,
          speculative: !gate.isCommitted,
          messageCount: messages.length,
          toolCount: allowTools ? tools.length : 0,
          toolNames: allowTools ? tools.map((t) => t.name).join(",") : "",
          state: this.handling.state,
          forcedTool: ivrTurn ? tools.find((t) => t.type === "dtmf")!.name : "",
        });
        for await (const delta of this.deps.model.stream(
          {
            messages,
            model: agent.model,
            temperature: agent.temperature,
            tools: allowTools
              ? modelTools(
                  ivrTurn ? tools.filter((t) => t.type === "dtmf") : tools,
                )
              : [],
            toolChoice: ivrTurn
              ? tools.find((t) => t.type === "dtmf")!.name
              : undefined,
            trace: this.init.trace,
          },
          signal,
        )) {
          signal.throwIfAborted();
          if (first) {
            first = false;
            this.init.trace.log("llm.first_token", { requestId, ms: Date.now() - began });
          }
          if (delta.type === "text") {
            text += delta.text;
            if (streaming)
              for (const segment of segmenter.push(delta.text))
                stream.write(segment);
          } else calls.push(delta.call);
        }
        signal.throwIfAborted();
        if (streaming)
          for (const segment of segmenter.flush()) stream.write(segment);
        this.init.trace.log("llm.completed", {
          requestId,
          ms: Date.now() - began,
          characters: text.length,
          toolCalls: calls.length,
        });
        if (!calls.length) {
          if (!text.trim() && round === 0 && !opening && this.handling.state === "human" && phoneConversation) {
            stream.dispose();
            await gate.until(signal);
            signal.throwIfAborted();
            this.init.trace.log("llm.empty_reply_retry", { requestId, state: this.handling.state });
            retryingEmptyReply = true;
            continue;
          }
          if (!text.trim() && retryingEmptyReply && round === 1 && this.handling.state === "human") {
            const last = this.history.at(-1);
            const greeting = last?.role === "user" && /^(?:hello|hi|hey)[?.! ]*$/i.test(last.content);
            const intro = this.handling.screeningEncountered ? agent.callScreening.response : agent.firstMessage;
            this.init.trace.log("llm.empty_reply_recovery", { requestId, usedIntroduction: !!(greeting && intro) });
            stream.dispose();
            await this.speak((greeting && intro) || "I'm here. Could you say that another way?", signal, false, 0);
            return;
          }
          if (!text.trim())
            throw new Error("OpenAI returned no speech text or tool calls.");
          if (ivrTurn) {
            this.init.trace.log("ivr.speech_suppressed", {
              characters: text.length,
            });
            return;
          }
          const route = allowTools ? phraseTransfer(tools, text) : undefined;
          if (!route) {
            if (!streaming) stream.write(text);
            await this.finishSpeech(stream, signal, true);
            if (!opening && this.handling.state === "human" && stream.firstAudioAt) this.exchangedWithHuman = true;
            return;
          }
          stream.write(route.spoken);
          await gate.until(signal);
          await this.finishSpeech(stream, signal, true);
          const call: ToolCall = {
            id: randomUUID(),
            name: route.tool.name,
            arguments: JSON.stringify({ destinationId: route.destinationId }),
          };
          this.history.push({
            role: "assistant",
            content: "",
            toolCalls: [call],
          });
          await this.execute(call, signal, true, route.tool.id);
          return;
        }

        if (!allowTools)
          throw new Error(unconfirmedAnswer && !opening ? "Tools require a confirmed answer or menu." : "Tools cannot execute during the opening.");
        toolRound = true;
        await gate.until(signal);
        this.history.push({
          role: "assistant",
          content: text,
          toolCalls: calls,
        });
        if (calls.length > 1) {
          for (const call of calls)
            this.history.push({
              role: "tool",
              toolCallId: call.id,
              content: JSON.stringify({ error: "Request one tool at a time." }),
            });
          await this.finishSpeech(stream, signal, false);
          continue;
        }
        const [call] = calls;
        if (restrictTransfers && attached.some(t => t.type === "transferCall" && t.name === call.name)) {
          this.init.trace.log("transfer.selection_blocked", { reason: "missing-conversation-evidence" });
          this.history.push({ role: "tool", toolCallId: call.id, content: "Transfer unavailable. Continue the conversation with the caller." });
          if (round === 0) continue;
          stream.dispose();
          await this.speak("I'm here. How can I help?", signal, false, 0);
          return;
        }
        const concurrent =
          tools.find((t) => t.name === call.name)?.type === "function";
        let outcome: { terminal?: boolean; waitForUser?: boolean; unlistedKey?: boolean };
        if (concurrent) {
          const [, result] = await Promise.all([
            this.finishSpeech(stream, signal, false),
            this.execute(call, signal),
          ]);
          outcome = result;
        } else {
          await this.finishSpeech(stream, signal, false);
          outcome = await this.execute(call, signal);
        }
        if (ivrTurn && outcome.unlistedKey && !reconsideredMenu) {
          reconsideredMenu = true;
          continue;
        }
        if (outcome.terminal || outcome.waitForUser) return;
      } catch (error) {
        if (this.dtmfHandoff && this.closed) return;
        this.init.trace.log(signal.aborted ? "llm.cancelled" : "llm.failed", {
          requestId,
          round,
          ms: Date.now() - began,
          state: this.handling.state,
          toolCalls: calls.length,
          message: signal.aborted
            ? "Turn interrupted"
            : error instanceof Error
              ? error.message
              : "Model failed",
        });
        if (signal.aborted && !toolRound) this.recordInterrupted(stream);
        throw error;
      } finally {
        stream.dispose();
      }
    }
    throw new Error("Tool execution round limit reached.");
  }

  private async execute(
    call: ToolCall,
    signal: AbortSignal,
    announced = false,
    explicitId?: string,
    recordDigit?: string,
  ): Promise<{ terminal?: boolean; waitForUser?: boolean; unlistedKey?: boolean }> {
    const tool = (this.init.tools ?? []).find((t) =>
      explicitId ? t.id === explicitId : t.name === call.name,
    );
    let outcome: { result: unknown; terminal?: boolean; waitForUser?: boolean };
    try {
      signal.throwIfAborted();
      if (!tool || !this.deps.executeTool)
        throw new Error("Tool is not attached to this assistant.");
      this.pendingReplyGate = undefined;
      if (this.handling.automated && !(tool.type === "dtmf" && (this.handling.state === "ivr" || recordDigit)))
        throw new Error("This tool cannot run during an automated greeting or recording.");
      if (tool.type === "dtmf" && !this.executed.has(call.id)) {
        const args = JSON.parse(call.arguments);
        if (
          !args ||
          typeof args.keys !== "string" ||
          !/^[0-9A-D*#wW]{1,32}$/.test(args.keys) ||
          !/[0-9A-D*#]/.test(args.keys)
        )
          throw new Error("Invalid DTMF sequence.");
        this.init.trace.log("dtmf.requested", {
          tool: tool.name,
          toolCallId: call.id,
          digitCount: args.keys.length,
          selection: args.keys.length === 1 ? args.keys : "[redacted sequence]",
          state: this.handling.state,
        });
        const denied = this.handling.beginDtmf(Date.now(), args.keys, !!recordDigit);
        if (denied) {
          this.init.trace.log("ivr.selection_blocked", { reason: denied });
          if (denied === "IVR selection limit reached.")
            await this.end("ivr-navigation-limit");
          this.history.push({
            role: "tool",
            toolCallId: call.id,
            content: JSON.stringify({ error: denied }),
          });
          return { waitForUser: true, unlistedKey: denied === UNLISTED_MENU_KEY };
        }
        this.menuPending = false;
        this.init.trace.log("dtmf.sending", {
          toolCallId: call.id,
          ...(tool.transport === "audio" ? { toneDurationMs: tool.toneDurationMs, gapMs: tool.gapMs } : { timing: "provider-managed" }),
          transport: this.init.sendDtmf ? "out-of-band" : tool.transport === "audio" ? "in-band-audio" : "provider",
        });
      }
      if (this.executed.has(call.id))
        outcome = {
          result: this.executed.get(call.id),
          ...(tool.type === "dtmf" ? { waitForUser: true } : {}),
        };
      else {
        this.init.trace.log("tool.started", {
          tool: tool.name,
          type: tool.type,
          toolCallId: call.id,
        });
        outcome = await this.deps.executeTool(tool, call, {
          callSid: this.init.callSid,
          trace: this.init.trace,
          snapshot: {
            mediaContextId: this.init.mediaContextId,
            handling: this.handling.checkpoint(),
            agent: this.init.agent,
            tools: this.init.tools ?? [],
            brief: this.init.brief,
            history: structuredClone(this.history),
            direction: this.init.direction ?? "inbound",
            deadline: this.deadline,
          },
          signal,
          ...(this.init.purpose === "warm-consultation" ? { recipientAccepted: () => {
            signal.throwIfAborted();
            this.verifiedTransfer = signal;
          } } : {}),
          handoff: (pending) => {
            this.dtmfHandoff = pending;
            this.init.holdMediaLease?.(pending);
          },
          speak: async (text) => {
            if (announced) return;
            await this.output.speak(text, signal);
            if (text) this.init.trace.say("agent", text);
          },
          playAudio: (audio) => this.output.play(audio, signal),
          sendDtmf: this.init.sendDtmf
            ? (keys, duration, gap) =>
                this.init.sendDtmf!(keys, duration, gap, signal)
            : undefined,
        });
        this.executed.set(call.id, outcome.result);
      }
      if (tool.type === "dtmf" && !outcome.terminal)
        this.init.trace.log("dtmf.tool_returned", {
          toolCallId: call.id,
          status: typeof outcome.result === "object" && outcome.result && "error" in outcome.result ? "failed" : "transport-completed",
          remoteRecognition: "unconfirmed",
        });
      this.init.trace.log("tool.completed", {
        tool: tool.name,
        toolCallId: call.id,
      });
    } catch (error) {
      if (this.verifiedTransfer === signal) this.verifiedTransfer = undefined;
      outcome = {
        ...(tool?.type === "dtmf" ? { waitForUser: true } : {}),
        result: {
          error: signal.aborted
            ? "Interrupted; the operation may already have reached the remote service. Do not retry automatically."
            : error instanceof Error
              ? error.message
              : "Tool failed",
        },
      };
      this.init.trace.log("tool.failed", {
        aborted: signal.aborted,
        message: error instanceof Error ? error.message : "Tool failed",
        tool: call.name,
        toolCallId: call.id,
      });
    }
    if (tool?.type === "dtmf") this.handling.dtmfCompleted();
    this.history.push({
      role: "tool",
      toolCallId: call.id,
      content: JSON.stringify(outcome.result),
    });
    if (outcome.terminal) {
      this.ending = true;
      clearTimeout(this.idleTimer);
    }
    signal.throwIfAborted();
    return outcome;
  }
  private trimHistory(): void {
    // Trim complete conversational groups, preserving assistant/tool-result adjacency.
    if (this.history.length < 80) return;
    const boundary = this.history.findIndex(
      (m, i) => i > 30 && m.role === "user",
    );
    if (boundary > 0) this.history.splice(0, boundary);
  }
  private armIdle(screening = this.waitingForScreener): void {
    this.waitingForScreener = screening;
    clearTimeout(this.idleTimer);
    if (this.closed || this.ending || this.handling.automated) return;
    const seconds = screening
      ? this.init.agent.callScreening.waitSeconds
      : this.init.agent.silenceTimeoutSeconds;
    this.idleTimer = setTimeout(
      () => void this.end(screening ? "screening-timeout" : "silence-timeout"),
      seconds * 1000,
    );
  }
  private async end(reason: string): Promise<void> {
    if (this.closed || this.ending) return;
    this.ending = true;
    this.init.trace.log("call.ending", { reason, state: this.handling.state, initiator: "assistant" });
    try {
      await this.deps.endCall?.(this.init.callSid, reason);
    } catch (error) {
      this.init.trace.log("call.end_failed", {
        message: error instanceof Error ? error.message : "unknown",
      });
    } finally {
      this.close();
    }
  }
}
