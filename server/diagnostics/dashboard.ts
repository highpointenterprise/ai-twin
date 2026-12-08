import { Router } from "express";
import type { Db, Filter } from "mongodb";
import { z } from "zod";
import { asyncRoute, apiErrorHandler, notFound } from "../api/v1/http/errors";
import type { CallRequestDocument } from "../api/v1/repositories/call-requests";
import type { MongoCallRepository, StoredCall } from "../storage/calls";
import { baseCallProjection, evidencePage, legSummary } from "./evidence";
import { privateText } from "./privacy";

const selector = z.object({
  assistantId: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/).optional(),
  limit: z.coerce.number().int().min(1).max(1000),
}).strict();
const identifier = z.string().regex(/^[A-Za-z0-9_-]{1,80}$/);
type Call = StoredCall & { _id: string; userId: string };
type Submission = CallRequestDocument & { _id: string; removed?: string };
const requestProjection = { _id: 0, id: 1, phase: 1, removed: 1, createdAt: 1, updatedAt: 1, assistantId: 1,
  phoneNumberId: 1, failure: 1, attempts: 1, transitions: 1, revision: 1, configDigest: 1, campaignId: 1, recordingEnabled: 1 };

// Usage and cost documents can also contain legacy measurement shapes.
function safeMeasurements(value: unknown): unknown {
  if (typeof value === "string") return privateText(value);
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(safeMeasurements);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
    /credential|authorization|secret|password|cookie|signature|api.?key|^token$|url|argument|payload|headers|^from$|^to$/i.test(key)
      ? "[redacted]" : safeMeasurements(item)]));
}

export function dashboardCallExports(db: Db, orgId: string, repository: MongoCallRepository) {
  const router = Router();
  const calls = db.collection<Call>("calls");
  const requests = db.collection<Submission>("call_requests");
  const withoutSid: Filter<Submission> = { orgId, providerCallSid: { $exists: false }, $or: [{ phase: "failed" }, { removed: "cancelled" }] };
  router.get("/", asyncRoute(async (req, res) => {
    const { assistantId, limit } = selector.parse(req.query);
    const assistant = assistantId ? { assistantId } : {};
    const [ended, failed] = await Promise.all([
      calls.find({ userId: orgId, ...assistant, status: { $in: ["completed", "failed"] }, parentCallSid: { $exists: false } },
        { projection: { _id: 0, sid: 1, createdAt: 1, requestId: 1 } }).sort({ createdAt: -1, sid: -1 }).limit(limit).toArray(),
      requests.find({ ...withoutSid, ...assistant }, { projection: { _id: 0, id: 1, createdAt: 1 } })
        .sort({ createdAt: -1, id: -1 }).limit(limit).toArray(),
    ]);
    const linkedRequests = new Set(ended.map(call => call.requestId));
    const selected = [
      ...ended.map(call => ({ kind: "call", id: call.sid, createdAt: call.createdAt })),
      ...failed.filter(row => !linkedRequests.has(row.id))
        .map(row => ({ kind: "request", id: row.id, createdAt: row.createdAt })),
    ].sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)).slice(0, limit);
    res.json(selected);
  }));
  router.get("/request/:id", asyncRoute(async (req, res) => {
    const row = await requests.findOne({ ...withoutSid, _id: identifier.parse(req.params.id) }, { projection: requestProjection });
    if (!row) throw notFound("Request not found");
    res.json({ request: safeMeasurements(row), legs: [] });
  }));
  router.get("/call/:id", asyncRoute(async (req, res) => {
    const sid = identifier.parse(req.params.id);
    const fields = { ...baseCallProjection, cost: 1, direction: 1, assistantId: 1, phoneNumberId: 1, requestId: 1,
      transferId: 1, operatorCallSid: 1, screeningEncountered: 1 };
    const root = await calls.findOne({ _id: sid, userId: orgId }, { projection: fields });
    if (!root) throw notFound("Call not found");
    const request = await requests.findOne({ orgId, ...(root.requestId ? { _id: root.requestId } : { providerCallSid: sid }) },
      { projection: requestProjection });
    const legs = [];
    async function describe(call: Call) {
      const summary = await legSummary(db, orgId, repository, call, request?.recordingEnabled);
      const usage = await repository.getUsage(call.sid) ?? call.cost?.usage ?? await repository.getBillingUsage(call.sid);
      return { ...summary, direction: call.direction, assistantId: call.assistantId, phoneNumberId: call.phoneNumberId,
        parentCallSid: call.parentCallSid, transferId: call.transferId, operatorCallSid: call.operatorCallSid,
        answeredBy: call.answeredBy, screeningEncountered: call.screeningEncountered,
        usage: safeMeasurements(usage ?? null), reconciledCost: safeMeasurements(call.cost ?? null) };
    }
    legs.push(await describe(root));
    for await (const child of calls.find({ userId: orgId, parentCallSid: sid }, { projection: fields }).sort({ createdAt: 1 }))
      legs.push(await describe(child));
    res.json({ request: safeMeasurements(request), legs });
  }));
  router.get("/call/:id/:kind", asyncRoute(async (req, res) => {
    const sid = identifier.parse(req.params.id);
    const kind = z.enum(["events", "transcript"]).parse(req.params.kind);
    const { cursor } = z.object({ cursor: z.string().min(1).max(1024).optional() }).strict().parse(req.query);
    if (!await calls.findOne({ _id: sid, userId: orgId }, { projection: { _id: 1 } })) throw notFound("Call not found");
    res.json(await evidencePage(repository, sid, kind, cursor));
  }));
  router.use(apiErrorHandler);
  return router;
}
