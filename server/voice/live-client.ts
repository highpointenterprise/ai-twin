import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import type { LiveConfig } from "../../lib/live-config";
import { providerAgent } from "../providers/network";

export interface LiveUsage { seconds: number; active_seconds?: number; paused_seconds?: number }
export interface LiveEvents {
  audio(delta: string): void;
  inputTranscript?(delta: string): void;
  transcript(delta: string): void;
  delegation(id: string): void;
  usage(usage: LiveUsage, final: boolean): void;
  failure(reason: string): void;
}
export type LiveSocketFactory = (url: string, options: WebSocket.ClientOptions) => WebSocket;
export class LiveClient {
  private socket?: WebSocket;
  private ready = false;
  private closing = false;
  private finalized = false;
  private startupTimer?: NodeJS.Timeout;
  private closeTimer?: NodeJS.Timeout;
  private rejectStart?: (error: Error) => void;
  private seen = new Set<string>();
  private startPromise?: Promise<void>;
  constructor(
    private readonly key: string,
    private readonly config: LiveConfig,
    private readonly instructions: string,
    private readonly events: LiveEvents,
    private readonly connect: LiveSocketFactory = (url, options) => new WebSocket(url, options),
  ) {}
  start(): Promise<void> {
    if (this.closing) return Promise.reject(new Error("Live session is closed."));
    if (this.startPromise) return this.startPromise;
    this.startPromise = new Promise((resolve, reject) => {
      this.rejectStart = reject;
      if (!this.key) { this.fail("missing-api-key"); return; }
      try {
        const socket = this.connect("wss://api.openai.com/v1/live/sessions", {
          headers: { Authorization: `Bearer ${this.key}` }, agent: providerAgent(),
          maxPayload: 1024 * 1024, handshakeTimeout: this.config.startupTimeoutMs,
        });
        this.socket = socket;
        this.startupTimer = setTimeout(() => this.fail("startup-timeout"), this.config.startupTimeoutMs);
        socket.on("open", () => {
          if (this.closing) return;
          this.send({ type: "session.start", session: {
            model: this.config.model, instructions: this.instructions,
            audio: { format: { type: "audio/pcmu", rate: 8000 }, output: { voice: this.config.voice } },
            delegation: { type: "client", acknowledgement_delay_ms: this.config.acknowledgementDelayMs }, store: this.config.store,
          } }, true);
        });
        socket.on("message", data => {
          try {
            const event = JSON.parse(data.toString());
            if (!event || typeof event.type !== "string") return;
            if (typeof event.event_id === "string") {
              if (this.seen.has(event.event_id)) return;
              this.seen.add(event.event_id);
              if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value!);
            }
            if (event.type === "session.started" && !this.closing) {
              clearTimeout(this.startupTimer); this.ready = true; this.rejectStart = undefined; resolve();
            } else if (event.type === "session.usage.updated" || event.type === "session.closed") {
              const usage = parseLiveUsage(event.usage);
              if (usage) this.events.usage(usage, event.type === "session.closed");
              if (event.type === "session.closed") {
                const expected = this.closing;
                this.finalized = true; this.closing = true; this.ready = false;
                clearTimeout(this.closeTimer); clearTimeout(this.startupTimer);
                this.rejectStart?.(new Error("Live session closed before startup.")); this.rejectStart = undefined;
                socket.close();
                if (!expected) this.events.failure("session-closed");
              }
            } else if (event.type === "error") this.fail("provider-error");
            else if (this.ready && !this.closing) {
              if (event.type === "session.output_audio.delta" && typeof event.delta === "string" && /^[A-Za-z0-9+/]*={0,2}$/.test(event.delta)) this.events.audio(event.delta);
              if (event.type === "session.input_transcript.delta" && typeof event.delta === "string") this.events.inputTranscript?.(event.delta);
              if (event.type === "session.output_transcript.delta" && typeof event.delta === "string") this.events.transcript(event.delta);
              if (event.type === "session.delegation.created" && event.delegation?.target === "client" && typeof event.delegation.id === "string") this.events.delegation(event.delegation.id);
            }
          } catch { this.fail("invalid-provider-event"); }
        });
        socket.on("error", () => this.fail("connection-error"));
        socket.on("close", () => {
          if (!this.finalized) this.fail("connection-lost");
        });
      } catch { this.fail("connection-error"); }
    });
    return this.startPromise;
  }
  input(audio: string): void { this.send({ type: "session.input_audio.append", audio }); }
  commentary(content: string, delegationId: string | null): void {
    for (const chunk of liveTextChunks(content)) this.send({ type: "session.commentary.append", content: chunk, delegation_id: delegationId });
  }
  context(content: string): void {
    for (const chunk of liveTextChunks(content)) this.send({ type: "session.thinking.append", content: chunk, delegation_id: null });
  }
  close(): void {
    if (this.closing) return;
    this.send({ type: "session.close" });
    this.closing = true; this.ready = false;
    clearTimeout(this.startupTimer);
    this.rejectStart?.(new Error("Live startup cancelled.")); this.rejectStart = undefined;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) { this.socket?.terminate(); return; }
    this.closeTimer = setTimeout(() => {
      this.fail("final-usage-timeout");
    }, 15000);
    this.closeTimer.unref();
  }
  private send(event: Record<string, unknown>, starting = false): void {
    if (this.closing || (!starting && !this.ready) || this.socket?.readyState !== WebSocket.OPEN) return;
    if (this.socket.bufferedAmount > 512000) { this.fail("send-backpressure"); return; }
    this.socket.send(JSON.stringify({ ...event, event_id: randomUUID() }));
  }
  private fail(reason: string): void {
    if (this.finalized) return;
    this.finalized = true; this.ready = false; this.closing = true;
    clearTimeout(this.startupTimer); clearTimeout(this.closeTimer);
    this.rejectStart?.(new Error(`Live session failed: ${reason}.`)); this.rejectStart = undefined;
    this.socket?.terminate();
    this.events.failure(reason);
  }
}
export function parseLiveUsage(value: unknown): LiveUsage | undefined {
  if (!value || typeof value !== "object") return;
  const v = value as Record<string, unknown>;
  const valid = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (!valid(v.seconds)) return;
  if (v.active_seconds !== undefined || v.paused_seconds !== undefined) {
    if (!valid(v.active_seconds) || !valid(v.paused_seconds) || v.active_seconds + v.paused_seconds !== v.seconds) return;
    return { seconds: v.seconds, active_seconds: v.active_seconds, paused_seconds: v.paused_seconds };
  }
  return { seconds: v.seconds };
}
export function boundedLiveText(text: string): string {
  // UTF-8 bytes bound even non-English text below the 500-token command limit.
  let result = "", bytes = 0;
  for (const char of text) { bytes += Buffer.byteLength(char); if (bytes > 480) break; result += char; }
  return result;
}

export function liveTextChunks(text: string): string[] {
  const chunks: string[] = []; let remaining = text;
  while (remaining) { const chunk = boundedLiveText(remaining); chunks.push(chunk); remaining = remaining.slice(chunk.length); }
  return chunks;
}
