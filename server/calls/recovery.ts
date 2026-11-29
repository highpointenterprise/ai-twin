import type { Db } from "mongodb";
import type { Telephony } from "../core/ports";
import type { MongoCallRepository } from "../storage/calls";
import type { RedisCallState } from "../storage/redis";
import type { CallRegistry } from "../store/calls";
import type { TraceStore } from "../observability/trace";

export async function reconcileEndedCalls(deps: {
  db: Db; calls: MongoCallRepository; registry: CallRegistry; traces: TraceStore; state: RedisCallState;
  usage: (sid: string, account?: string) => ReturnType<Telephony["getCallUsage"]>;
  finalize: (sid: string) => Promise<void>;
}) {
  const now = Date.now();
  const pending = await deps.db.collection("calls").find({ status: { $nin: ["completed", "failed"] }, updatedAt: { $lt: now - 120_000 },
    $or: [{ reconcileAfter: { $exists: false } }, { reconcileAfter: { $lt: now } }] }).sort({ reconcileAfter: 1 }).limit(10).toArray();
  for (const row of pending) {
    await deps.db.collection("calls").updateOne({ _id: row._id }, { $set: { reconcileAfter: now + 60_000 } });
    try {
      const usage = await deps.usage(row.sid, row.twilioAccountSid);
      if (!usage.status || !["completed", "failed", "busy", "no-answer", "canceled"].includes(usage.status)) continue;
      await deps.registry.load(row.sid);
      deps.registry.update(row.sid, usage.status === "completed" ? "completed" : "failed");
      if (!row.endedReason) deps.registry.patch(row.sid, { endedReason: usage.status === "completed" ? "server-restarted" : usage.status });
      const trace = deps.traces.for(row.sid);
      trace.log("call.status_recovered", { providerStatus: usage.status, durationSeconds: Number(usage.duration ?? 0) });
      if (row.requestId) await deps.state.release(row.requestId);
      await deps.state.removeLiveCall(row.sid);
      await deps.registry.flush();
      const timestamps: Record<string, string> = {};
      for (const name of ["startedAt", "endedAt"] as const) {
        const value = usage[name];
        if (value && Number.isFinite(Date.parse(value))) timestamps[name] = value;
      }
      if (Object.keys(timestamps).length) {
        await deps.db.collection("calls").updateOne({ _id: row._id }, { $set: timestamps });
        await deps.registry.load(row.sid);
      }
      await deps.traces.flush();
      await deps.finalize(row.sid);
    } catch {
      deps.traces.for(row.sid).log("call.recovery_deferred", { message: "Provider status reconciliation will retry." });
    }
  }
}
