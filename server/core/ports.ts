import type { ToolConfig } from "../../lib/config";
import type { AgentConfig } from "../../lib/types";
import type { CallTrace } from "../observability/trace";
import type { LlmUsage, UsageMeter } from "../billing/meter";

export interface AudioFormat {
  encoding: "mulaw" | "pcm_s16le";
  sampleRate: 8000 | 16000 | 24000;
}
export interface AudioOutputPort {
  audio: (base64: string) => void;
  mark: (name: string) => void;
  clear: () => void;
}

export interface TranscriberEvents {
  onSpeechStart: () => void;
  onPartial: (text: string) => void;
  onEagerEnd: (text: string) => void;
  onResume: () => void;
  onEnd: (text: string) => void;
  onError: (error: Error) => void;
}
export type ProviderTrace = Pick<CallTrace, "log"> & { usage?: UsageMeter };

export interface Transcriber {
  sendAudio: (chunk: Buffer) => void;
  close: () => void;
}

export type TranscriberFactory = (
  events: TranscriberEvents,
  config?: AgentConfig["transcriber"],
  format?: AudioFormat,
  trace?: ProviderTrace,
) => Transcriber;

export interface SpeechSynthesizer {
  push: (text: string) => Promise<void>;
  end: () => Promise<void>;
  close: () => void;
}

export type SynthesizerFactory = (
  voiceId: string,
  onAudio: (base64: string) => void,
  config?: AgentConfig["voice"],
  format?: AudioFormat,
  trace?: ProviderTrace,
) => SpeechSynthesizer;

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  toolCalls?: ToolCall[];
  toolCallId?: string;
  content: string;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}
export interface ModelTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export type ModelDelta =
  | { type: "text"; text: string }
  | { type: "tool-call"; call: ToolCall };
export interface ToolOutcome {
  result: unknown;
  terminal?: boolean;
  waitForUser?: boolean;
}
export interface ConversationSnapshot {
  mediaContextId?: string;
  handling?: import("../calls/detection").DtmfCheckpoint;
  agent: AgentConfig;
  tools: ToolConfig[];
  brief: string;
  history: ChatMessage[];
  direction: "inbound" | "outbound";
  deadline: number;
}
export interface ToolContext {
  recipientAccepted?: () => void;
  trace?: ProviderTrace;
  handoff?: (pending: boolean) => void;
  sendDtmf?: (keys: string, durationMs: number, gapMs: number) => Promise<void>;
  usage?: UsageMeter;
  snapshot?: ConversationSnapshot;
  callSid: string;
  signal: AbortSignal;
  speak: (text: string) => Promise<void>;
  playAudio: (audio: Buffer) => Promise<void>;
}
export interface ModelRequest {
  reasoningEffort?: "auto" | "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  toolChoice?: string;
  messages: ChatMessage[];
  tools?: ModelTool[];
  model: string;
  temperature: number;
  trace?: ProviderTrace;
}
export interface LanguageModel {
  stream: (
    request: ModelRequest,
    signal: AbortSignal,
  ) => AsyncIterable<ModelDelta>;
  complete: (request: ModelRequest) => Promise<string>;
}

export interface RealtimeConfig {
  trace?: ProviderTrace;
  instructions: string;
  voice: string;
  model: string;
}

export interface RealtimeEvents {
  onReady: () => void;
  onAudio: (mulawBase64: string, itemId: string) => void;
  onUserSpeechStart: () => void;
  onUserSpeechStop: () => void;
  onUserTranscript: (text: string) => void;
  onAgentTranscript: (text: string) => void;
  onResponseDone: () => void;
  onError: (message: string) => void;
}

export interface RealtimeClient {
  sendAudio: (mulawBase64: string) => void;
  say: (text: string) => void;
  truncate: (itemId: string, audioEndMs: number) => void;
  close: () => void;
}

export type RealtimeFactory = (
  config: RealtimeConfig,
  events: RealtimeEvents,
) => RealtimeClient;

export interface TelephonyNumber {
  sid: string;
  phoneNumber: string;
  label: string;
  capabilities?: { voice: boolean; sms: boolean; mms: boolean };
  voiceUrl?: string;
  voiceMethod?: string;
  voiceApplicationSid?: string;
  trunkSid?: string;
  statusCallback?: string;
  statusCallbackMethod?: string;
  country?: string;
  addressSid?: string;
  bundleSid?: string;
}

export interface Telephony {
  sendDigits?: (sid: string, keys: string, wsUrl: string, params: Record<string, string>, statusUrl: string) => Promise<void>;
  listNumbers: () => Promise<TelephonyNumber[]>;
  routeInbound: (
    numberSid: string,
    voiceUrl: string,
    statusUrl: string,
  ) => Promise<void>;
  placeCall: (request: {
    to: string;
    from: string;
    url: string;
    statusUrl: string;
    voicemail: AgentConfig["voicemailDetection"];
  }) => Promise<string>;
  transferCall: (
    sid: string,
    destination: { number: string; extension: string },
    timeout: number,
    statusUrl: string,
  ) => Promise<void>;
  endCall: (sid: string) => Promise<void>;
  getCallUsage: (sid: string) => Promise<{
  status?: string;
  startedAt?: string;
  endedAt?: string;
  duration: string | null;
  price: string | null;
  priceUnit: string | null;
}>;
  validateWebhook: (
    url: string,
    params: Record<string, string>,
    signature: string,
  ) => boolean;
  streamTwiml: (
    wsUrl: string,
    params: Record<string, string>,
    statusUrl?: string,
  ) => string;
  rejectTwiml: (message: string) => string;
}

export interface EngineDeps {
  transcribe: TranscriberFactory;
  synthesize: SynthesizerFactory;
  model: LanguageModel;
  executeTool?: (
    tool: ToolConfig,
    call: ToolCall,
    context: ToolContext,
  ) => Promise<ToolOutcome>;
  endCall?: (sid: string, reason: string) => Promise<void>;
  onScreening?: (sid: string) => void;
}

export interface ConversationSession {
  pushAudio: (base64: string) => void;
  handleDtmf?: (digit: string) => void;
  handleMark: (name: string) => void;
  close: () => void;
}

export interface SessionInit {
  mediaContextId?: string;
  holdMediaLease?: (hold: boolean) => void;
  dtmfResume?: import("../dtmf/service").DtmfResume;
  preparedOpening?: import("../speech/preparation").PreparedOpening;
  sendDtmf?: (keys: string, durationMs: number, gapMs: number, signal: AbortSignal) => Promise<void>;
  callSid: string;
  purpose?: "conversation" | "voicemail" | "warm-consultation" | "meeting";
  inputAudioFormat?: AudioFormat;
  outputAudioFormat?: AudioFormat;
  audioOutput?: AudioOutputPort;
  history?: ChatMessage[];
  deadline?: number;
  warmTransferId?: string;
  resumeTransferId?: string;
  endAfterFirstMessage?: boolean;
  fallbackEndedReason?: import("../store/contexts").CallContext["fallbackEndedReason"];
  transportClose?: () => void;
  direction?: "inbound" | "outbound";
  tools?: ToolConfig[];
  agent: AgentConfig;
  brief: string;
  streamSid: string;
  send: (message: object) => void;
  trace: CallTrace;
}

export type SessionFactory = (init: SessionInit) => ConversationSession;
