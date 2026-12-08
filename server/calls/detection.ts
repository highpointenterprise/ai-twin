import { createHash } from "node:crypto";
import type { AgentConfig } from "../../lib/types";
import type { ProviderTrace } from "../core/ports";
import type { RingbackObservation } from "./ringback";

export type CallKind = "unknown" | "human" | "voicemail" | "screening" | "ivr";
export type HandlingState =
  CallKind | "screening-wait" | "ivr-wait" | "transfer-wait" | "ringing" | "voicemail-speaking" | "ended";
export type HandlingAction =
  | "none"
  | "conversation"
  | "listen"
  | "wait"
  | "screen"
  | "menu"
  | "retry-recording"
  | "leave-message"
  | "hangup";
export interface Decision {
  kind: CallKind;
  confidence: number;
  evidence: string;
}
export interface HandlingResult {
  action: HandlingAction;
  reason?: string;
  text?: string;
  digit?: string;
}
export interface DtmfCheckpoint {
  started: number;
  selections: number;
  menus: [string, number][];
  lastMenu: string;
  screeningEncountered: boolean;
  replies: number;
  mailboxRetry?: true;
}
const menuFingerprint = (text: string) => createHash("sha256")
  .update(text.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim())
  .digest("hex");

const menuCue =
  /\b(?:press|dial|enter|select)\s+(?:the )?(\d+|zero|one|two|three|four|five|six|seven|eight|nine|pound|star|hash|[#*]|your (?:extension|account|pin))(?=\W|$)/gi;
const screenCue =
  /(?:state|say|tell|record|provide|leave).{0,40}(?:your name|name and).{0,65}(?:reason|purpose|why|after (?:the )?(?:tone|beep))|(?:call screening|screening (?:this|the|your) call)|(?:name and (?:the )?reason)|(?:if you tell me).{0,50}(?:name|calling)/i;
const holdCue =
  /\b(?:please (?:hold|wait)|one moment|try to connect|connect(?:ing)? you|let.{0,20}know|stay on the line|please stand by|all (?:our )?(?:agents|representatives).{0,20}busy)\b/i;
const transferCue = /\b(?:(?:your|the) call (?:is (?:now )?being|will (?:now )?be|has been) (?:transferred|forwarded|connected)|(?:i(?:'m| am)|we(?:'re| are)) (?:now )?(?:transferring|connecting) you|(?:transferring|connecting) (?:your|the) call)\b/i;
const humanCue =
  /^(?:(?:well|yes|okay)[,.! ]+)?(?:hello|hi|hey|yes\??$|how (?:can|may) I help|who(?:'s| is) (?:this|calling)|what.{0,15}calling|(?:this is |it's |it is )?[\p{L} '-]{1,35} speaking\b|I (?:need|want|can|am|was|would|don't|do not)|can (?:you|I)|sorry|thanks|thank you for (?:waiting|holding))/iu;
const recordingInvitation = /\b(?:leave|record) (?:(?:me|us) )?(?:(?:your|a|an|the) )?(?:short |brief |voice |additional )?message\b/i;
const optionalMailboxMenu = /\b(?:more options|call\s?back number|(?:review|re-?record|delete|send|save) (?:your |the |this )?message|(?:finished|done) recording)\b/i;
const mailboxUnavailable = /\b(?:voice\s?mail(?:box)?|mailbox)(?:\s+that)?\s+(?:(?:is|is currently|is temporarily|is now)\s+(?:full|(?:not |un)available)|(?:isn't|is not|hasn't been|has not (?:yet )?been)\s+set up|cannot accept|can't accept)\b/i;
const missingRecording = /\b(?:we (?:didn't|did not) (?:get|receive) your message|(?:voice messaging (?:system|service)|we) (?:has|have) not (?:received|detected) a message)\b/i;
const postRecordingMenu = /\b(?:to (?:replay|review|re-?record|delete|send) (?:this |your |the )?message|to send,? (?:simply )?hang up)\b/i;
const mailboxOption = /\b(?:options?|menu|message|voice\s?mail|mailbox|record(?:ing)?|call\s?back number|fax)\b/i;
const contactDetails = /\b(?:please |kindly )?leave (?:(?:me|us) )?your name\b.{0,50}\b(?:number|phone|contact details)\b/i;
const returnCall = /\b(?:call you back|(?:return|get back to) (?:your|the) call|get back to you)\b/i;
const unavailableToAnswer = /\b(?:(?:missed|couldn't (?:take|answer)|cannot (?:take|answer)|can't (?:take|answer)) (?:your|the) call|(?:unavailable|away from (?:my|the) phone))\b/i;
const callbackPromise = /\b(?:I|we)(?:'ll| will)\b.{0,32}\b(?:call (?:you )?back|call\s?back|return (?:your|the) call|get back to you)\b/i;
const digitWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
export const UNLISTED_MENU_KEY = "The requested key was not offered in this menu.";
function keypadValue(word: string): string {
  const digit = digitWords.indexOf(word.toLowerCase());
  if (digit >= 0) return String(digit);
  if (/^(?:hash|pound)$/i.test(word)) return "#";
  return /^star$/i.test(word) ? "*" : word;
}

// Only enforce an enumerated menu when all its numeric cues are explicit choices.
function contradictsMenu(text: string, keys: string): boolean {
  const choices = Array.from(text.matchAll(menuCue), match => keypadValue(match[1]));
  if (!choices.length || choices.includes(keys.replace(/[wW]/g, ""))) return false;
  const remainder = text.replace(menuCue, " ");
  if (/\b(?:extension|account|code|pin|number|password|digits?|followed by)\b/i.test(text) ||
      /\d|[#*]|\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|star|hash|pound)\b/i.test(remainder)) return false;
  return true;
}

function offeredRecordDigit(text: string): string | undefined {
  const digit = /\bto record (?:a |your )?message[, ]+press (\d|zero|one|two|three|four|five|six|seven|eight|nine)\b(?![ -]+(?:\d|zero|one|two|three|four|five|six|seven|eight|nine)\b)/i.exec(text)?.[1].toLowerCase();
  return digit && keypadValue(digit);
}

function hasRoutingOption(transcript: string): boolean {
  const text = transcript.slice(-4000);
  for (const key of text.matchAll(menuCue)) {
    const before = text.slice(Math.max(0, key.index - 120), key.index);
    const after = text.slice(key.index + key[0].length, key.index + key[0].length + 120);
    const leading = /(?:^|[.!?,;]|\b(?:or|and))\s*(?:for|to (?:reach|speak to|speak with))\s+([^.!?,;]{1,90}?)\s*,?\s*$/i.exec(before)?.[1];
    const trailing = /^\s*(?:for|to (?:reach|speak to|speak with))\s+([^.!?,;]{1,90}?)(?=[.!?,;]|\s+(?:or|and)\s+(?:press|dial|select|for|to)\b|$)/i.exec(after)?.[1];
    if ([leading, trailing].some(label => label && !mailboxOption.test(label))) return true;
  }
  return false;
}

function directRecordingGreeting(value: string): boolean {
  if (/^(?:can|could|would|did) you\b|\b(?:said|says|heard|mentioned|discuss|talk about).{0,80}(?:voicemail|leave|record|message|tone|beep)/i.test(value)) return false;
  const instruction = value.split(/\b(?:when|once) you(?:'ve| have| are)? (?:finished|done)|\byou (?:may|can) hang up/i)[0];
  return instruction.split(/[.!?]/).some(sentence =>
    recordingInvitation.test(sentence) && /\b(?:after|at) (?:the )?(?:tone|beep)\b/i.test(sentence) &&
    !(sentence.match(menuCue)?.length),
  );
}

export function classifyAnswer(text: string, screening = false): Decision {
  const value = text.slice(-4000).trim().replace(/’/g, "'");
  if (!value) return { kind: "unknown", confidence: 0, evidence: "empty" };
  const menus = value.match(menuCue)?.length ?? 0;
  const quotedAnnouncement = /\b(?:said|says|heard|mentioned|discuss|talk about)\b/i.test(value);
  if (!quotedAnnouncement && mailboxUnavailable.test(value))
    return { kind: "voicemail", confidence: 0.99, evidence: "mailbox-unavailable" };
  if (screening && /^(?:thanks|thank you)(?:[,! .]+[\p{L}'-]+){0,3}[.! ]*$/iu.test(value))
    return { kind: "unknown", confidence: 0.9, evidence: "screening-acknowledgement" };
  if (!quotedAnnouncement && /\b(?:your|the) call (?:has been|is being|will be) (?:forwarded|sent|transferred) to (?:a |the )?voice[\s.\-–—]*$/i.test(value))
    return { kind: "voicemail", confidence: 0.78, evidence: "truncated-voicemail-forwarding" };
  if (!quotedAnnouncement && !menus && !/^(?:can|could|would|did) you\b/i.test(value) &&
      contactDetails.test(value) && returnCall.test(value))
    return { kind: "voicemail", confidence: 0.98, evidence: "contact-details-and-callback" };
  if (
    screenCue.test(value) ||
    (screening && /who(?:'s| is) calling/i.test(value))
  )
    return {
      kind: "screening",
      confidence: 0.98,
      evidence: "identity-and-purpose-prompt",
    };
  if (directRecordingGreeting(value))
    return { kind: "voicemail", confidence: 0.98, evidence: "recording-invitation-before-optional-menu" };
  if (!quotedAnnouncement && !menus && !/^(?:can|could|would|did) you\b/i.test(value) && contactDetails.test(value))
    return { kind: "voicemail", confidence: 0.78, evidence: "contact-details-invitation" };
  if (menus && !/^(?:can|could|would) you\b/i.test(value))
    return {
      kind: "ivr",
      confidence: menus > 1 ? 0.98 : 0.91,
      evidence: "keypad-menu",
    };
  const message = recordingInvitation.test(value);
  const tone = /\b(?:after|at) (?:the )?(?:tone|beep)\b/i.test(value);
  const mailbox =
    /\b(?:you(?:'ve| have) reached.{0,70}(?:voice\s?mail|mailbox)|(?:mailbox|voicemail).{0,25}(?:full|not (?:set up|available))|(?:your|the) call has been (?:forwarded|sent).{0,45}(?:voice\s?mail|voice message|messaging system))\b/i.test(
      value,
    );
  const unavailable =
    /\b(?:not available|(?:cannot|can't|unable to) (?:take|answer).{0,15}call|not here|away from (?:my|the) phone)\b/i.test(
      value,
    );
  const quoted =
    /\b(?:said|says|say|heard|mentioned|discuss|talk about).{0,15}(?:voicemail|leave.{0,5}message)\b/i.test(
      value,
    );
  if ((mailbox && !quotedAnnouncement) || (message && (tone || unavailable) && !quoted))
    return {
      kind: "voicemail",
      confidence: 0.98,
      evidence: mailbox
        ? "mailbox-announcement"
        : "message-invitation-and-greeting",
    };
  if (!quotedAnnouncement && !menus && unavailableToAnswer.test(value) && callbackPromise.test(value) &&
      !/\?|\b(?:returning your call|calling you back)\b/i.test(value))
    return { kind: "voicemail", confidence: 0.78, evidence: "unavailability-and-callback" };
  if (
    message &&
    !quoted &&
    !/\b(?:would you|could you|can you|did you)\b/i.test(value)
  )
    return {
      kind: "voicemail",
      confidence: 0.78,
      evidence: "message-invitation",
    };
  if (transferCue.test(value) && !/\b(?:said|says|heard|mentioned)\b/i.test(value))
    return { kind: "unknown", confidence: 0.95, evidence: "transfer-announcement" };
  if (holdCue.test(value))
    return { kind: "unknown", confidence: 0.8, evidence: "connection-hold" };
  if (
    tone ||
    unavailable ||
    /\b(?:thank you for calling|you have reached|welcome to|automated|recorded message)\b/i.test(
      value,
    )
  )
    return {
      kind: "unknown",
      confidence: 0.65,
      evidence: "incomplete-automated-greeting",
    };
  if (humanCue.test(value))
    return {
      kind: "human",
      confidence: 0.94,
      evidence: "conversational-greeting",
    };
  return { kind: "human", confidence: 0.7, evidence: "conversational-speech" };
}

export class CallHandling {
  state: HandlingState = "unknown";
  screeningEncountered = false;
  private stateSince: number;
  private started: number;
  private initialResolved = false;
  private replies = 0;
  private selections = 0;
  private readonly menus = new Map<string, number>();
  private menuText = "";
  private menuPrefix = "";
  private menuFinalAt?: number;
  private lastVoiceAt = -Infinity;
  private speaking = false;
  private lastSpeechAt = -Infinity;
  private connectionSince?: number;
  private lastRingAt = -Infinity;
  private deferredTimeout = "";
  private voicemailCandidateAt = -Infinity;
  private dtmfInFlight = false;
  private lastUnknown = "";
  private lastBeepAt = -Infinity;
  private lastDecision = "";
  private lastSelectionMenu = "";
  private awaitingDtmfResponse = false;
  private mailboxRetry?: "awaiting-prompt" | "awaiting-beep" | "playing";
  private recordDigit?: string;

  constructor(
    private readonly agent: AgentConfig,
    private readonly trace: ProviderTrace,
    private readonly outbound: boolean,
    private readonly hasDtmf: boolean,
    now = Date.now(),
    private readonly enabled = true,
  ) {
    this.started = this.stateSince = now;
  }
  get sendingDtmf(): boolean {
    return this.dtmfInFlight;
  }
  checkpoint(): DtmfCheckpoint {
    return {
      started: this.started, selections: this.selections, menus: [...this.menus],
      lastMenu: this.lastSelectionMenu, screeningEncountered: this.screeningEncountered,
      replies: this.replies,
      ...(this.mailboxRetry === "awaiting-beep" ? { mailboxRetry: true as const } : {}),
    };
  }
  resume(checkpoint: DtmfCheckpoint, now = Date.now()): void {
    this.started = checkpoint.started;
    this.selections = checkpoint.selections;
    this.replies = checkpoint.replies;
    this.screeningEncountered = checkpoint.screeningEncountered;
    for (const [key, count] of checkpoint.menus) this.menus.set(key, count);
    this.lastSelectionMenu = checkpoint.lastMenu;
    this.awaitingDtmfResponse = !checkpoint.mailboxRetry;
    this.initialResolved = true;
    this.state = checkpoint.mailboxRetry ? "voicemail" : "ivr-wait";
    if (checkpoint.mailboxRetry) this.mailboxRetry = "awaiting-beep";
    this.stateSince = now;
    this.trace.log("ivr.resumed", { selections: this.selections, rememberedMenus: this.menus.size });
  }
  get automated(): boolean {
    return !["unknown", "human"].includes(this.state);
  }
  get canSpeculate(): boolean {
    return (
      !this.enabled ||
      this.state === "human" ||
      (!this.outbound && !this.automated)
    );
  }
  get connecting(): boolean {
    return this.state === "transfer-wait" || this.state === "ringing";
  }
  get canListenForRingback(): boolean {
    return this.enabled && this.outbound && !this.dtmfInFlight &&
      ["unknown", "human", "ivr-wait", "transfer-wait", "ringing"].includes(this.state);
  }
  ringback(observation: RingbackObservation, now = Date.now()): HandlingResult {
    if (!this.canListenForRingback) return { action: "none" };
    this.trace.log("call.ringback_detected", { ...observation, source: "audio-cadence", state: this.state });
    this.lastRingAt = now;
    this.voicemailCandidateAt = -Infinity;
    return this.waitForConnection("ringing", "ringback-cadence", now);
  }
  private waitForConnection(state: "transfer-wait" | "ringing", evidence: string, now: number): HandlingResult {
    if (!this.connecting) {
      this.connectionSince = now;
      this.trace.log("call.connection_wait_started", { evidence, waitSeconds: this.agent.callHandling.transferWaitSeconds });
    }
    this.initialResolved = true;
    this.menuFinalAt = undefined;
    this.menuPrefix = "";
    this.lastBeepAt = -Infinity;
    this.transition(state, { kind: "unknown", confidence: 0.95, evidence }, now);
    return { action: "wait" };
  }
  private deferForGreeting(deadline: number, reason: string, now: number): boolean {
    const graceMs = 30_000;
    const speech = (this.speaking || this.state === "voicemail") && now - Math.max(this.lastVoiceAt, this.lastSpeechAt) <= 1500;
    const candidate = now - this.voicemailCandidateAt <= 10000;
    if ((!speech && !candidate) || now >= deadline + graceMs) return false;
    const key = `${reason}:${deadline}`;
    if (this.deferredTimeout !== key) {
      this.deferredTimeout = key;
      this.trace.log("call.timeout_deferred", { reason, state: this.state, evidence: speech ? "incoming-speech" : "voicemail-candidate", graceRemainingMs: deadline + graceMs - now });
    }
    return true;
  }
  get awaitingBeep(): boolean {
    return this.state === "voicemail" || this.voicemailCandidateAt !== -Infinity;
  }
  speechStart(now = Date.now()): void {
    this.speaking = true;
    this.lastSpeechAt = this.lastVoiceAt = now;
    this.menuFinalAt = undefined;
  }
  audio(voiced: boolean, now = Date.now()): void {
    if (voiced) this.lastVoiceAt = now;
  }
  beep(now = Date.now()): HandlingResult {
    if ((this.dtmfInFlight && this.mailboxRetry) || this.state === "ended") return { action: "none" };
    this.lastBeepAt = now;
    if (this.state !== "voicemail" && now - this.voicemailCandidateAt <= 10000 &&
      this.agent.voicemailDetection.confidenceThreshold <= 0.99) {
      this.trace.log("voicemail.confirmed", { evidence: "message-invitation-and-beep", scoreType: "rule-evidence" });
      this.transition("voicemail", { kind: "voicemail", confidence: 0.99, evidence: "message-invitation-and-beep" }, now);
      if (this.agent.voicemailDetection.action === "hangup") return this.finish("voicemail", now);
    }
    if (this.state !== "voicemail") return { action: "none" };
    if (this.mailboxRetry === "awaiting-prompt") return { action: "none" };
    this.initialResolved = true;
    this.lastUnknown = "";
    if (this.mailboxRetry) this.mailboxRetry = "playing";
    this.transition(
      "voicemail-speaking",
      {
        kind: "voicemail",
        confidence: 0.99,
        evidence: "confirmed-greeting-and-beep",
      },
      now,
    );
    return { action: "leave-message" };
  }
  private observeMailbox(text: string, final: boolean, decision: Decision, now: number): HandlingResult | undefined {
    const rejected = missingRecording.test(text.replace(/’/g, "'"));
    if (final && (rejected || this.mailboxRetry === "awaiting-prompt")) {
      if (rejected) {
        this.trace.log("voicemail.remote_message_missing", { state: this.state });
        if (this.mailboxRetry === "playing") return this.finish("voicemail-message-unconfirmed", now);
        if (!this.mailboxRetry) {
          this.mailboxRetry = "awaiting-prompt";
          this.stateSince = now;
          this.lastBeepAt = -Infinity;
          this.transition("voicemail", { kind: "voicemail", confidence: 0.99, evidence: "remote-reported-no-message" }, now);
        }
      }
      if (this.mailboxRetry === "awaiting-prompt") {
        this.recordDigit = offeredRecordDigit(text);
        if (this.recordDigit) this.menuFinalAt = now;
        else if (!text.match(menuCue) && (directRecordingGreeting(text) ||
          /\b(?:start|begin) recording your message after the (?:tone|beep)\b/i.test(text))) this.mailboxRetry = "awaiting-beep";
      }
      if (rejected || this.recordDigit) return { action: "wait" };
    }
    if (decision.kind === "ivr") {
      if (final && hasRoutingOption(text)) return;
      if (final && postRecordingMenu.test(text) && !directRecordingGreeting(text))
        return this.finish("voicemail-message-unconfirmed", now);
      this.trace.log("voicemail.optional_menu_ignored", { final, state: this.state, reason: "follow-configured-voicemail-action" });
      return { action: this.state === "voicemail-speaking" ? "none" : "wait" };
    }
    if (optionalMailboxMenu.test(text) || /^(?:thank you|thanks|goodbye)[.! ]*$/i.test(text))
      return { action: this.state === "voicemail-speaking" ? "none" : "wait" };
  }
  observe(text: string, final: boolean, now = Date.now()): HandlingResult {
    if (!text.trim()) return { action: "none" };
    if (!this.enabled) return { action: final ? "conversation" : "none" };
    if (this.state === "ended") return { action: "wait" };
    this.lastSpeechAt = now;
    this.speaking = !final;
    let decision = classifyAnswer(
      text,
      this.screeningEncountered && this.state.startsWith("screening"),
    );
    if (this.state === "human" && (decision.evidence === "unavailability-and-callback" ||
        decision.evidence === "contact-details-and-callback") && !directRecordingGreeting(text)) {
      decision = { kind: "human", confidence: 0.7, evidence: "callback-during-conversation" };
    }
    if (final && decision.evidence === "truncated-voicemail-forwarding") {
      decision = { ...decision, confidence: 0.9 };
    }
    if (decision.evidence === "mailbox-unavailable" && this.outbound && this.agent.voicemailDetection.enabled)
      return final ? this.finish("voicemail-unavailable", now) : { action: "wait" };
    if (decision.evidence === "screening-acknowledgement") return { action: "wait" };
    if (this.state === "unknown" && now - this.voicemailCandidateAt <= 10000 &&
        /^(?:thanks|thank you|goodbye)[.! ]*$/i.test(text.trim()))
      return { action: "wait" };
    if (final && decision.evidence === "transfer-announcement") this.voicemailCandidateAt = -Infinity;
    if (this.state === "voicemail" || this.state === "voicemail-speaking") {
      const action = this.observeMailbox(text, final, decision, now);
      if (action) return action;
    }
    if (
      this.state === "ivr" &&
      this.menuPrefix &&
      (decision.kind === "ivr" ||
        (decision.kind === "human" && decision.confidence < 0.9))
    ) {
      text = `${this.menuPrefix} ${text}`.slice(-4000);
      decision = classifyAnswer(text);
    }
    const fingerprint = `${decision.kind}:${decision.evidence}:${final}`;
    if (fingerprint !== this.lastDecision) {
      this.trace.log("call.detection", {
        ...decision,
        final,
        elapsedMs: now - this.started,
        scoreType: "rule-evidence",
      });
      this.lastDecision = fingerprint;
    }
    if (decision.kind === "voicemail" && this.outbound && this.agent.voicemailDetection.enabled &&
      (this.state === "unknown" || this.connecting || this.state.startsWith("ivr"))) {
      this.voicemailCandidateAt = now;
      if (now - this.lastBeepAt < 1500) return this.beep(now);
    }
    if (
      this.outbound && !this.dtmfInFlight && !this.state.startsWith("screening") &&
      !this.state.startsWith("voicemail") &&
      (decision.evidence === "transfer-announcement" ||
        (decision.evidence === "connection-hold" && (final || this.automated)))
    ) return this.waitForConnection(this.state === "ringing" ? "ringing" : "transfer-wait", decision.evidence, now);
    if (
      decision.kind === "screening" &&
      this.outbound &&
      this.agent.callScreening.enabled &&
      decision.confidence >= this.agent.callScreening.confidenceThreshold
    ) {
      this.screeningEncountered = true;
      this.initialResolved = true;
      this.transition("screening", decision, now);
      if (!final) return { action: "wait" };
      this.transition("screening-wait", decision, now);
      if (this.replies++ >= this.agent.callScreening.maxResponses)
        return this.finish("screening-timeout", now);
      return { action: "screen" };
    }
    if (
      decision.kind === "ivr" &&
      decision.confidence >= this.agent.callHandling.ivrConfidenceThreshold
    ) {
      this.initialResolved = true;
      this.mailboxRetry = undefined;
      this.recordDigit = undefined;
      this.menuText = text;
      if (final) this.menuPrefix = text;
      this.transition("ivr", decision, now);
      this.menuFinalAt = final ? now : undefined;
      return { action: "wait" };
    }
    if (
      decision.kind === "voicemail" &&
      this.outbound &&
      this.agent.voicemailDetection.enabled &&
      decision.confidence >= this.agent.voicemailDetection.confidenceThreshold
    ) {
      this.initialResolved = true;
      if (this.state === "voicemail-speaking") return { action: "none" };
      this.transition("voicemail", decision, now);
      if (this.agent.voicemailDetection.action === "hangup")
        return this.finish("voicemail", now);
      if (now - this.lastBeepAt < 1500) return this.beep(now);
      return { action: "wait" };
    }
    if (decision.kind === "human" && final) {
      if (this.automated && decision.confidence < 0.9)
        return {
          action: this.state === "voicemail-speaking" ? "none" : "wait",
        };
      this.initialResolved = true;
      this.mailboxRetry = undefined;
      this.recordDigit = undefined;
      if (this.awaitingDtmfResponse) {
        this.trace.log("dtmf.remote_response", { observation: "human-greeting", remoteRecognition: "inferred-from-speech" });
        this.awaitingDtmfResponse = false;
      }
      this.transition("human", decision, now);
      this.menuFinalAt = undefined;
      return { action: "conversation" };
    }
    if (
      (decision.kind === "unknown" ||
        (decision.kind === "voicemail" &&
          this.agent.voicemailDetection.enabled) ||
        (decision.kind === "screening" && this.agent.callScreening.enabled) ||
        decision.kind === "ivr") &&
      this.outbound
    ) {
      if (this.state === "voicemail-speaking") return { action: "none" };
      if (final) this.lastUnknown = text;
      if (this.state === "human" && decision.evidence !== "connection-hold")
        return { action: final ? "conversation" : "none" };
      return { action: "wait" };
    }
    return { action: final && !this.automated ? "conversation" : "none" };
  }
  tick(now = Date.now()): HandlingResult {
    if (!this.enabled) return { action: "none" };
    if (now - this.voicemailCandidateAt > 10000) this.voicemailCandidateAt = -Infinity;
    if (this.state === "voicemail" && this.mailboxRetry === "awaiting-prompt" && this.hasDtmf && this.recordDigit &&
      this.menuFinalAt !== undefined && !this.speaking && now - Math.max(this.menuFinalAt, this.lastVoiceAt) >= this.agent.callHandling.menuSilenceMs) {
      this.menuFinalAt = undefined;
      return { action: "retry-recording", digit: this.recordDigit };
    }
    if (
      this.hasDtmf &&
      this.state === "ivr" &&
      this.menuFinalAt !== undefined &&
      !this.speaking &&
      now - Math.max(this.lastVoiceAt, this.menuFinalAt) >=
        this.agent.callHandling.menuSilenceMs
    ) {
      this.menuFinalAt = undefined;
      this.stateSince = now;
      if (this.awaitingDtmfResponse) {
        const fingerprint = menuFingerprint(this.menuText);
        this.trace.log("dtmf.remote_response", {
          observation: fingerprint === this.lastSelectionMenu ? "same-menu-repeated" : "different-menu-heard",
          menuFingerprint: fingerprint.slice(0, 16), remoteRecognition: "unconfirmed",
        });
        this.awaitingDtmfResponse = false;
      }
      return { action: "menu", text: this.menuText };
    }
    if (
      this.state === "voicemail" && !(this.dtmfInFlight && this.mailboxRetry) &&
      now - this.stateSince >=
        this.agent.voicemailDetection.beepWaitSeconds * 1000
    ) {
      if (this.deferForGreeting(this.stateSince + this.agent.voicemailDetection.beepWaitSeconds * 1000, "voicemail-beep-timeout", now)) return { action: "none" };
      if (this.mailboxRetry) return this.finish("voicemail-message-unconfirmed", now);
      if (
        this.agent.voicemailDetection.beepTimeoutAction === "leave-message" &&
        !this.speaking &&
        now - this.lastVoiceAt >= this.agent.callHandling.menuSilenceMs
      ) {
        this.trace.log("voicemail.beep_timeout", { action: "leave-message", quietMs: now - this.lastVoiceAt });
        this.transition(
          "voicemail-speaking",
          {
            kind: "voicemail",
            confidence: 0.85,
            evidence: "configured-beep-timeout-fallback",
          },
          now,
        );
        return { action: "leave-message" };
      }
      return this.finish("voicemail-beep-timeout", now);
    }
    if (this.connecting) {
      const deadline = this.connectionSince! + this.agent.callHandling.transferWaitSeconds * 1000;
      if (now >= deadline && !this.deferForGreeting(deadline, "transfer-wait-timeout", now))
        return this.finish("transfer-wait-timeout", now);
      if (this.state === "ringing" && now - this.lastRingAt > 9000) {
        this.trace.log("call.ringback_stopped", { sinceLastPatternMs: now - this.lastRingAt });
        this.transition("transfer-wait", { kind: "unknown", confidence: 0.5, evidence: "ringback-no-longer-confirmed" }, now);
      }
    }
    if (
      this.state.startsWith("screening") &&
      now - this.stateSince >= this.agent.callScreening.waitSeconds * 1000
    )
      return this.finish("screening-timeout", now);
    if (
      this.state.startsWith("ivr") &&
      !this.dtmfInFlight &&
      now - this.stateSince >= this.agent.callHandling.ivrWaitSeconds * 1000 &&
      !this.deferForGreeting(this.stateSince + this.agent.callHandling.ivrWaitSeconds * 1000, "ivr-timeout", now)
    )
      return this.finish("ivr-timeout", now);
    if (
      this.outbound &&
      this.state === "unknown" && !this.initialResolved &&
      now - this.started >=
        this.agent.voicemailDetection.detectionTimeoutSeconds * 1000
    ) {
      this.initialResolved = true;
      if (
        this.agent.voicemailDetection.enabled &&
        this.agent.voicemailDetection.unknownAction === "hangup"
      )
        return this.finish("answer-detection-ended", now);
      const text = this.lastUnknown;
      this.lastUnknown = "";
      const candidate = text ? classifyAnswer(text).kind : "unknown";
      const awaitingFreshSpeech = candidate === "voicemail" || candidate === "ivr" || candidate === "screening";
      this.trace.log("call.detection_fallback", {
        action: "continue",
        awaitingFreshSpeech,
        elapsedMs: now - this.started,
      });
      if (awaitingFreshSpeech) return { action: "listen" };
      return text ? { action: "conversation", text } : { action: "none" };
    }
    return { action: "none" };
  }
  beginDtmf(now = Date.now(), keys?: string, retryRecording = false): string | undefined {
    if (this.dtmfInFlight) return "A keypad operation is already in progress.";
    const mailboxKey = this.state === "voicemail" && this.mailboxRetry === "awaiting-prompt" &&
      retryRecording && !!keys && this.recordDigit === keys;
    if (
      (retryRecording ? !mailboxKey : this.state !== "ivr") ||
      this.speaking ||
      now - this.lastVoiceAt < this.agent.callHandling.menuSilenceMs
    )
      return "Wait for a complete, quiet phone menu before sending keypad tones.";
    if (!mailboxKey && keys && contradictsMenu(this.menuText, keys))
      return UNLISTED_MENU_KEY;
    const key = menuFingerprint(this.menuText);
    const repeats = this.menus.get(key) ?? 0;
    if (
      this.selections >= this.agent.callHandling.maxMenuSelections ||
      repeats >= this.agent.callHandling.maxRepeatedMenuSelections
    )
      return "IVR selection limit reached.";
    this.menuPrefix = "";
    this.dtmfInFlight = true;
    this.selections++;
    if (mailboxKey) {
      this.mailboxRetry = "awaiting-beep";
      this.stateSince = now;
      this.recordDigit = undefined;
      this.trace.log("voicemail.record_option_requested", { selection: keys!, remoteRecognition: "unconfirmed" });
      return;
    }
    this.menus.set(key, repeats + 1);
    this.lastSelectionMenu = key;
    this.awaitingDtmfResponse = true;
    this.trace.log("dtmf.menu_selection", {
      selectionNumber: this.selections, repeatedMenuAttempt: repeats + 1,
      menuFingerprint: key.slice(0, 16), quietMs: now - this.lastVoiceAt,
    });
    this.transition(
      "ivr-wait",
      { kind: "ivr", confidence: 1, evidence: "keypad-selection-requested" },
      now,
    );
    return undefined;
  }
  dtmfCompleted(now = Date.now()): void {
    if (!this.dtmfInFlight) return;
    this.dtmfInFlight = false;
    if (this.state === "ivr-wait") this.stateSince = now;
  }
  close(): void {
    this.state = "ended";
    this.voicemailCandidateAt = -Infinity;
  }
  private finish(reason: string, now: number): HandlingResult {
    this.trace.log("call.handling_ended", {
      reason,
      state: this.state,
      stateAgeMs: now - this.stateSince,
      selections: this.selections,
      speaking: this.speaking,
      quietMs: now - this.lastVoiceAt,
      dtmfInFlight: this.dtmfInFlight,
      ...(this.connectionSince === undefined ? {} : { connectionWaitMs: now - this.connectionSince }),
    });
    this.transition(
      "ended",
      { kind: "unknown", confidence: 0, evidence: reason },
      now,
    );
    return { action: "hangup", reason };
  }
  private transition(
    state: HandlingState,
    decision: Decision,
    now: number,
  ): void {
    if (state === this.state) return;
    const previous = this.state;
    if (state !== "ringing" && state !== "transfer-wait") this.connectionSince = undefined;
    if (state === "human" || state === "ivr" || state.startsWith("screening") || state.startsWith("voicemail") || state === "ended") this.voicemailCandidateAt = -Infinity;
    this.state = state;
    this.stateSince = now;
    this.trace.log("call.state", {
      previous,
      state,
      ...decision,
      elapsedMs: now - this.started,
    });
  }
}
