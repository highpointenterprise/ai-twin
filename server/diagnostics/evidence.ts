import type { Db } from "mongodb";
import { callEndedReasonFor, callOutcome } from "../../lib/call-outcomes";
import type { MongoCallRepository, StoredCall } from "../storage/calls";
import { exportDetail, privateText } from "./privacy";

export const baseCallProjection = { _id: 1, sid: 1, status: 1, startedAt: 1, endedAt: 1, createdAt: 1, endedReason: 1,
  answeredBy: 1, parentCallSid: 1, transferStatus: 1, archivedAt: 1, storagePending: 1, artifact: 1,
  "assistant.server.url": 1 };
export const callProjection = { ...baseCallProjection, "cost.status": 1, "cost.calculatedAt": 1, "cost.reconciliationStatus": 1,
  "cost.warnings": 1, "cost.usage.unmetered": 1, "cost.unpricedItems": 1, "cost.totalUsd": 1, "cost.pricingVersion": 1, "cost.costBreakdown": 1 };
export async function legSummary(db: Db, orgId: string, traces: MongoCallRepository, call: StoredCall, recordingEnabled?: boolean) {
  const sid = call.sid;
  const [counts, recording, report] = await Promise.all([
    traces.evidenceCounts(sid),
    db.collection<{ _id: string; state: string }>("recording_requests").findOne({ _id: sid }, {
      projection: { _id: 0, state: 1, createdAt: 1, attempts: 1, nextCheckAt: 1 } }),
    db.collection("server_event_deliveries").findOne({ userId: orgId, callId: sid, event: "end-of-call-report" }, {
      projection: { _id: 0, state: 1, attempts: 1, statusCode: 1, dueAt: 1, deliveredAt: 1 } }),
  ]);
  const terminal = ["completed", "failed"].includes(call.status);
  const reason = terminal ? privateText(callEndedReasonFor(call)) : undefined;
  const files = Object.fromEntries(Object.entries(call.artifact ?? {}).map(([kind, file]) => [
    kind, { size: file.size, createdAt: file.createdAt, contentType: file.contentType },
  ]));
  const pending: string[] = [];
  if (!call.archivedAt || call.storagePending) pending.push("archive");
  if (call.cost?.reconciliationStatus !== "complete") pending.push("billing");
  if (call.cost?.status === "incomplete") pending.push("unpriced-usage");
  const recordingExpected = !!recording || (recordingEnabled !== false && !!call.startedAt);
  if (recordingExpected && (recording?.state !== "completed" || !files.recording)) pending.push("recording");
  if ((report || call.assistant?.server?.url) && report?.state !== "delivered") pending.push("end-of-call-report");
  return { sid, terminal, status: call.status, endedReason: reason, outcome: callOutcome(call)?.outcome,
    createdAt: call.createdAt, startedAt: call.startedAt, endedAt: call.endedAt, counts,
    artifacts: { files, pending, finalized: terminal && !pending.length, archivedAt: call.archivedAt,
      billing: call.cost ? { status: call.cost.status, calculatedAt: call.cost.calculatedAt, reconciliationStatus: call.cost.reconciliationStatus,
        totalUsd: call.cost.totalUsd, unpricedItems: call.cost.unpricedItems, pricingVersion: call.cost.pricingVersion,
        costBreakdown: call.cost.costBreakdown, warnings: call.cost.warnings?.map(privateText), usage: { unmetered: call.cost.usage?.unmetered?.map(item => ({ provider: privateText(item.provider), model: privateText(item.model), reason: privateText(item.reason) })) } } : null, recording, report, reportExpected: !!call.assistant?.server?.url } };
}

export async function evidencePage(traces: MongoCallRepository, sid: string, kind: "events" | "transcript", cursor?: string) {
  const page = await traces.evidencePage(sid, kind, cursor);
  return { ...page, rows: page.rows.map(row => "event" in row
    ? { ...row, detail: exportDetail(row.detail) } : { ...row, text: privateText(row.text) }) };
}
