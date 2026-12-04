import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import WebSocket from "ws";
import { env } from "../../lib/env";
import type { MeetingRecord } from "../../lib/meetings";
import type { AvatarRoom, MeetingDriver, MeetingDriverEvents } from "./ports";
import { ManagedMeetingApi } from "./managed-api";

export class ManagedMeetingDriver implements MeetingDriver {
  private readonly token = randomBytes(32).toString("base64url");
  private socket?: WebSocket;
  private events?: MeetingDriverEvents;
  private botId?: string;
  private botEnded = false;
  private creating?: Promise<string>;
  private closed = false;
  private closing?: Promise<void>;
  private ready?: () => void;
  private reject?: (error: Error) => void;
  private heartbeat?: NodeJS.Timeout;
  private leaseTimer?: NodeJS.Timeout;
  private leaseUpdate?: Promise<boolean>;
  private leaseId = "";
  private receivedPackets = 0;
  private sentPackets = 0;
  private lastSeen = Date.now();
  private pending = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  private marks = new Set<string>();
  constructor(private readonly api = new ManagedMeetingApi(), private readonly capacity?: {
    reserve: (id: string) => Promise<boolean>;
    release: (id: string) => Promise<void>;
  }) {}

  async join(meeting: MeetingRecord, events: MeetingDriverEvents, signal: AbortSignal): Promise<void> {
    this.events = events;
    events.onDiagnostic?.("meeting.capacity_requested", { region: env.RECALL_REGION, avatar: meeting.avatarEnabled });
    signal.throwIfAborted();
    this.leaseId = `meeting:${meeting.id}`;
    if (this.capacity) {
      this.leaseUpdate = this.capacity.reserve(this.leaseId);
      if (!await this.leaseUpdate) throw new Error("Meeting capacity is full or a deployment is in progress. Retry shortly.");
      signal.throwIfAborted();
      if (this.closed) throw new Error("Meeting join cancelled.");
      this.leaseTimer = setInterval(() => {
        this.leaseUpdate = this.capacity!.reserve(this.leaseId);
        void this.leaseUpdate.then(ok => { if (!ok) this.fail("Meeting capacity reservation expired."); }, () => this.fail("Meeting capacity service is unavailable."));
      }, 30000);
    }
    const ready = new Promise<void>((resolve, reject) => { this.ready = resolve; this.reject = reject; });
    void ready.catch(() => {});
    const abort = () => { void this.close().catch(() => {}); };
    signal.addEventListener("abort", abort, { once: true });
    try {
      const url = `${env.PUBLIC_BASE_URL.replace(/\/$/, "")}/meetings/agent/${meeting.id}#${this.token}`;
      events.onDiagnostic?.("meeting.provider_create_requested", { region: env.RECALL_REGION, joinTimeoutSeconds: meeting.joinTimeoutSeconds });
      this.creating = this.api.create(meeting, url);
      this.botId = await this.creating;
      events.onDiagnostic?.("meeting.bot_created", { botId: this.botId, provider: "recall" });
      signal.throwIfAborted();
      if (this.closed) throw new Error("Meeting join cancelled.");
      events.onWaiting();
      await ready;
    } finally { signal.removeEventListener("abort", abort); }
  }

  connect(socket: WebSocket, token: string): boolean {
    const actual = Buffer.from(token), expected = Buffer.from(this.token);
    if (this.closed || this.socket || actual.length !== expected.length || !timingSafeEqual(actual, expected)) return false;
    this.events?.onDiagnostic?.("meeting.media_connected", {});
    this.socket = socket;
    this.lastSeen = Date.now();
    socket.on("pong", () => { this.lastSeen = Date.now(); });
    socket.on("message", raw => {
      try {
        const message = JSON.parse(raw.toString()) as { type: string; audio?: string; name?: string; id?: string; ok?: boolean; stage?: string; errorName?: string };
        if (message.type === "ready") { this.events?.onDiagnostic?.("meeting.media_ready", { inputSampleRate: 16000, outputSampleRate: 24000 }); this.ready?.(); }
        else if (message.type === "audio" && typeof message.audio === "string" && message.audio.length <= 8192 && /^[A-Za-z0-9+/]+={0,2}$/.test(message.audio)) { this.receivedPackets++; if (this.receivedPackets === 1) this.events?.onDiagnostic?.("meeting.first_audio_received", {}); this.events?.onAudio(message.audio); }
        else if (message.type === "mark" && typeof message.name === "string" && this.marks.delete(message.name)) this.events?.onMark(message.name);
        else if (message.type === "ack" && message.id) {
          const request = this.pending.get(message.id);
          if (request) {
            clearTimeout(request.timer); this.pending.delete(message.id);
            if (message.ok) request.resolve(); else request.reject(new Error("Meeting media operation failed."));
          }
        } else if (message.type === "error") {
          this.events?.onDiagnostic?.("meeting.browser_error", { stage: String(message.stage ?? "unknown").slice(0, 80), errorName: String(message.errorName ?? "Error").slice(0, 80) });
          this.fail("Meeting media transport failed. See browser error event.");
        }
      } catch { this.fail("Invalid meeting media event."); }
    });
    socket.on("error", () => this.fail("Meeting media connection failed."));
    socket.on("close", code => { this.events?.onDiagnostic?.("meeting.media_closed", { code, receivedPackets: this.receivedPackets, sentPackets: this.sentPackets }); this.fail("Meeting media connection closed."); });
    this.heartbeat = setInterval(() => {
      if (Date.now() - this.lastSeen > 45000) { socket.terminate(); return; }
      this.events?.onDiagnostic?.("meeting.media_health", { receivedPackets: this.receivedPackets, sentPackets: this.sentPackets, bufferedBytes: socket.bufferedAmount, lastPongAgeMs: Date.now() - this.lastSeen });
      socket.ping();
    }, 15000);
    return true;
  }
  status(botId: string, event: string, subCode?: string): void {
    if (this.closed || botId !== this.botId) return;
    this.events?.onDiagnostic?.("meeting.provider_status", { event, subCode: subCode?.slice(0, 120) ?? "" });
    if (event === "bot.in_waiting_room") this.events?.onWaiting();
    else if (["bot.fatal", "bot.recording_permission_denied"].includes(event)) { if (event === "bot.fatal") this.botEnded = true; this.fail(`Meeting access failed${subCode ? ` (${subCode.slice(0, 120)})` : ""}. The host must allow guest agents and meeting audio access.`); }
    else if (["bot.call_ended", "bot.done"].includes(event)) { this.botEnded = true; this.events?.onEnded("The meeting ended or the agent was removed."); }
  }
  private fail(message: string): void {
    if (this.closed) return;
    this.events?.onDiagnostic?.("meeting.transport_failed", { message });
    this.reject?.(new Error(message));
    this.events?.onError(new Error(message));
  }
  private send(message: object): void {
    if (this.closed) return;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN || this.socket.bufferedAmount > 2 * 1024 * 1024) {
      this.fail("Meeting output connection is unavailable or too slow."); return;
    }
    this.socket.send(JSON.stringify(message));
  }
  output = {
    audio: (audio: string) => { this.sentPackets++; if (this.sentPackets === 1) this.events?.onDiagnostic?.("meeting.first_audio_sent", {}); this.send({ type: "audio", audio }); },
    mark: (name: string) => { this.marks.add(name); this.send({ type: "mark", name }); },
    clear: () => { this.marks.clear(); this.send({ type: "clear" }); },
  };
  private command(type: string, data = {}): Promise<void> {
    if (this.closed) return Promise.reject(new Error("Meeting ended."));
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error("Meeting media operation timed out.")); }, 35000);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ type, id, ...data });
    });
  }
  async attachAvatar(room: AvatarRoom, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    this.events?.onDiagnostic?.("meeting.avatar_connecting", {});
    await this.command("avatar", { room });
    this.events?.onDiagnostic?.("meeting.avatar_ready", {});
    signal.throwIfAborted();
  }
  avatarSpeaking(speaking: boolean): void {
    this.events?.onDiagnostic?.("meeting.avatar_audio_gate", { speaking });
    this.send({ type: "speaking", speaking });
  }
  drainAvatar(): Promise<void> { return this.command("drain"); }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    clearInterval(this.heartbeat);
    clearInterval(this.leaseTimer);
    this.reject?.(new Error("Meeting join cancelled."));
    this.socket?.close();
    for (const request of this.pending.values()) { clearTimeout(request.timer); request.reject(new Error("Meeting ended.")); }
    this.pending.clear();
    return this.closing = (async () => {
      const id = this.botId ?? await this.creating?.catch(() => undefined);
      try { if (id && !this.botEnded) await this.api.leave(id); }
      finally { await this.leaseUpdate?.catch(() => {}); if (this.capacity && this.leaseId) await this.capacity.release(this.leaseId); }
    })();
  }
}
