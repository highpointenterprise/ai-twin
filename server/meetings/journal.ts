import type { Collection, Db, Filter } from "mongodb";
import type { MeetingRecord } from "../../lib/meetings";
import type { TraceEvent, TranscriptLine } from "../../lib/types";
import type { TraceOptions, StoredTrace } from "../storage/calls";
import { HttpError } from "../core/errors";
import { randomUUID } from "node:crypto";
import { PendingWrites } from "../storage/pending";
interface EventDocument { _id: string; callId: string; at: number; event: string; detail: TraceEvent["detail"] }
interface TranscriptDocument { _id: string; callId: string; at: number; role: TranscriptLine["role"]; text: string; latencyMs?: number }
const limitTo = (limit: number | undefined, max: number) => Math.min(max, Math.max(1, Number.isFinite(limit) ? Math.floor(limit!) : 100));
const cursor = (at: string | number, id: string) => Buffer.from(JSON.stringify([at, id])).toString("base64url");
function decodeCursor(value: string): [string | number, string] {
  if (value.length > 1024) throw new HttpError(400, "Invalid pagination cursor.");
  try {
    const result: unknown = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(result) || result.length !== 2 ||
      !["number", "string"].includes(typeof result[0]) || typeof result[1] !== "string")
      throw new Error("Invalid cursor");
    return result as [string | number, string];
  } catch { throw new HttpError(400, "Invalid pagination cursor."); }
}
function eventFilter<T extends EventDocument | TranscriptDocument>(sid: string, value?: string): Filter<T> {
  if (!value) return { callId: sid } as Filter<T>;
  const [at, id] = decodeCursor(value);
  if (typeof at !== "number" || !Number.isFinite(at)) throw new HttpError(400, "Invalid trace cursor.");
  return { callId: sid, $or: [{ at: { $lt: at } }, { at, _id: { $lt: id } }] } as Filter<T>;
}
function withoutStorage<T extends EventDocument | TranscriptDocument>(value: T) {
  const { _id: _id, callId: _callId, ...data } = value;
  return { ...data, id: _id };
}

export class MeetingJournal {
  private readonly records: Collection<MeetingRecord & { _id: string }>;
  private readonly events: Collection<EventDocument>;
  private readonly transcripts: Collection<TranscriptDocument>;
  private readonly pending = new PendingWrites();
  constructor(db: Db, private readonly userId: string) {
    this.records = db.collection("meeting_sessions");
    this.events = db.collection("meeting_events");
    this.transcripts = db.collection("meeting_transcripts");
  }
  async initialize() {
    await Promise.all([
      this.events.createIndex({ callId: 1, at: -1, _id: -1 }),
      this.transcripts.createIndex({ callId: 1, at: -1, _id: -1 }),
      this.records.createIndex({ userId: 1, createdAt: -1 }),
    ]);
  }
  save(record: MeetingRecord) {
    const snapshot = { ...record, userId: this.userId };
    this.pending.enqueue(async () => { await this.records.updateOne({ _id: record.id, userId: this.userId }, { $set: snapshot }, { upsert: true }); });
  }
  async flush() { await this.pending.flush(); }
  async list() {
    return this.records.find({ userId: this.userId }).sort({ createdAt: -1 }).toArray();
  }
  async get(id: string) { return this.records.findOne({ _id: id, userId: this.userId }); }
  async appendEvent(sid: string, event: TraceEvent, eventId: string = randomUUID()): Promise<void> {
    await this.events.updateOne({ _id: `${sid}:${eventId}` }, {
      $setOnInsert: { callId: sid, ...event },
    }, { upsert: true });
  }
  async appendTranscript(sid: string, line: TranscriptLine, eventId: string = randomUUID()): Promise<void> {
    await this.transcripts.updateOne({ _id: `${sid}:${eventId}` }, {
      $setOnInsert: { callId: sid, ...line },
    }, { upsert: true });
  }
  async trace(sid: string, options: TraceOptions = {}): Promise<StoredTrace | undefined> {
    const call = await this.get(sid);
    if (!call) return undefined;
    const limit = limitTo(options.limit, 1000);
    const [events, transcript, stats] = await Promise.all([
      this.events.find(eventFilter<EventDocument>(sid, options.eventsCursor)).sort({ at: -1, _id: -1 }).limit(limit + 1).toArray(),
      this.transcripts.find(eventFilter<TranscriptDocument>(sid, options.transcriptCursor)).sort({ at: -1, _id: -1 }).limit(limit + 1).toArray(),
      this.transcripts.aggregate<{ turns: number; avgLatencyMs: number; maxLatencyMs: number; p50LatencyMs: number[] }>([
        { $match: { callId: sid, latencyMs: { $type: "number" } } },
        { $group: { _id: null, turns: { $sum: 1 }, avgLatencyMs: { $avg: "$latencyMs" }, maxLatencyMs: { $max: "$latencyMs" }, p50LatencyMs: { $percentile: { input: "$latencyMs", p: [0.5], method: "approximate" } } } },
      ]).toArray(),
    ]);
    const e = events.slice(0, limit), t = transcript.slice(0, limit);
    const s = stats[0];
    return {
      startedAt: call.createdAt,
      stats: { turns: s?.turns ?? 0, avgLatencyMs: Math.round(s?.avgLatencyMs ?? 0), maxLatencyMs: s?.maxLatencyMs ?? 0,
        p50LatencyMs: Math.round(s?.p50LatencyMs?.[0] ?? 0) },
      events: e.reverse().map(withoutStorage),
      transcript: t.reverse().map(withoutStorage),
      pagination: {
        eventsNextCursor: events.length > limit ? cursor(events[limit - 1].at, events[limit - 1]._id) : null,
        transcriptNextCursor: transcript.length > limit ? cursor(transcript[limit - 1].at, transcript[limit - 1]._id) : null,
      },
    };
  }
}
