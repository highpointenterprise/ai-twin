import { randomUUID } from "node:crypto";
import type { MongoCallRepository } from "../storage/calls";
import { PendingWrites } from "../storage/pending";
import type {
  CallTraceView,
  TraceEvent,
  TranscriptLine,
} from "../../lib/types";
import { UsageMeter } from "../billing/meter";
import { redactText, safeDetail, writeDiagnostic } from "./diagnostics";

export type TraceRepository = Pick<MongoCallRepository, "appendEvent" | "appendTranscript"> & Partial<Pick<MongoCallRepository, "saveUsageSegment">>;

type Detail = TraceEvent["detail"];

const MAX_EVENTS = 600;
const MAX_TRACES = 100;
let eventSequence = 0;
const eventIdentity = () =>
  `${String(++eventSequence).padStart(16, "0")}-${randomUUID()}`;

export const logEvent = (event: string, detail: Detail = {}): void => {
  writeDiagnostic("system", event, detail);
};

export class CallTrace {
  private readonly events: TraceEvent[] = [];
  private readonly transcript: TranscriptLine[] = [];
  private readonly latencies: number[] = [];
  private readonly startedAt = Date.now();
  private finished = false;
  readonly usage = new UsageMeter();
  private usageTimer?: NodeJS.Timeout;
  private readonly usageProducerId = randomUUID();
  private usageRevision = 0;
  private sequences = { events: 0, transcript: 0 };
  private droppedWrites = 0;
  private persist(write: () => Promise<unknown>) {
    // Reserve a small part of the same bounded journal queue for loss notices.
    if (this.pending.size < 9900) return this.pending.enqueue(write);
    this.droppedWrites++;
    if (this.droppedWrites === 1) {
      const event = { event: "trace.backpressure", at: Date.now(), ...this.position("events"),
        detail: { buffered: this.pending.size, firstLostWrite: true } };
      writeDiagnostic(this.sid, event.event, event.detail);
      const id = eventIdentity();
      if (!this.pending.full && this.repository)
        this.pending.enqueue(() => this.repository!.appendEvent(this.sid, event, id));
    }
  }
  private position(kind: "events" | "transcript") {
    return { producerId: this.usageProducerId, sequence: ++this.sequences[kind],
      droppedWrites: this.droppedWrites, revision: process.env.APP_REVISION };
  }
  private saveUsage = () => {
    clearTimeout(this.usageTimer);
    this.usageTimer = undefined;
    const snapshot = this.usage.snapshot(),
      revision = ++this.usageRevision;
    if (this.repository?.saveUsageSegment)
      this.persist(async () =>
        this.repository!.saveUsageSegment!(
          this.sid,
          this.usageProducerId,
          snapshot,
          revision,
        ),
      );
  };

  constructor(
    private readonly sid: string,
    private readonly repository?: TraceRepository,
    private readonly pending = new PendingWrites(),
  ) {
    if (this.repository?.saveUsageSegment)
      this.usage.subscribe(() => {
        this.usageTimer ??= setTimeout(this.saveUsage, 1000);
        this.usageTimer.unref();
      });
  }

  flushUsage(): void {
    if (this.usageTimer) this.saveUsage();
  }
  async flush(): Promise<void> {
    this.flushUsage();
    await this.pending.flush();
  }

  log(event: string, detail: Detail = {}): void {
    const at = Date.now();
    detail = safeDetail(detail);
    const entry = { at, event, detail, ...this.position("events") };
    this.events.push(entry);
    const eventId = eventIdentity();
    if (this.repository)
      this.persist(async () =>
        this.repository!.appendEvent(this.sid, entry, eventId),
      );
    if (this.events.length > MAX_EVENTS) this.events.shift();
    writeDiagnostic(this.sid, event, detail);
  }

  say(role: TranscriptLine["role"], text: string, latencyMs?: number): void {
    const line = { at: Date.now(), role, text: redactText(text), latencyMs, ...this.position("transcript") };
    this.transcript.push(line);
    if (this.transcript.length > MAX_EVENTS) this.transcript.shift();
    const eventId = eventIdentity();
    if (this.repository)
      this.persist(async () =>
        this.repository!.appendTranscript(this.sid, line, eventId),
      );
    if (latencyMs !== undefined) this.latencies.push(latencyMs);
    if (this.latencies.length > MAX_EVENTS) this.latencies.shift();
    this.log(
      `transcript.${role}`,
      latencyMs === undefined ? { text } : { text, latency_ms: latencyMs },
    );
  }

  get isFinished(): boolean {
    return this.finished;
  }

  finish(): void {
    if (this.finished) return;
    this.finished = true;
    const { stats } = this.view();
    this.log("call.summary", {
      duration_s: Math.round((Date.now() - this.startedAt) / 1000),
      turns: stats.turns,
      transcriptSequence: this.sequences.transcript,
      avg_latency_ms: stats.avgLatencyMs,
      p50_latency_ms: stats.p50LatencyMs,
      max_latency_ms: stats.maxLatencyMs,
    });
  }

  view(): CallTraceView {
    const sorted = [...this.latencies].sort((a, b) => a - b);
    const total = sorted.reduce((sum, value) => sum + value, 0);
    return {
      startedAt: this.startedAt,
      stats: {
        turns: sorted.length,
        avgLatencyMs: sorted.length ? Math.round(total / sorted.length) : 0,
        p50LatencyMs: sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0,
        maxLatencyMs: sorted.length ? sorted[sorted.length - 1] : 0,
      },
      transcript: this.transcript,
      events: this.events,
    };
  }
}

export class TraceStore {
  private readonly traces = new Map<string, CallTrace>();
  private readonly pending = new PendingWrites();
  constructor(private readonly repository?: TraceRepository) {}
  async flush(): Promise<void> {
    for (const trace of this.traces.values()) trace.flushUsage();
    await this.pending.flush();
  }

  for(sid: string): CallTrace {
    const existing = this.traces.get(sid);
    if (existing) return existing;
    const created = new CallTrace(sid, this.repository, this.pending);
    this.traces.set(sid, created);
    if (this.traces.size > MAX_TRACES) {
      const old = [...this.traces].find(
        ([id, trace]) => id !== sid && trace.isFinished,
      );
      if (old) this.traces.delete(old[0]);
    }
    return created;
  }

  background(sid: string, event: string, detail: Detail = {}): void {
    const trace = this.traces.get(sid) ?? new CallTrace(sid, this.repository, this.pending);
    trace.log(event, detail);
  }

  get(sid: string): CallTrace | undefined {
    return this.traces.get(sid);
  }
}
