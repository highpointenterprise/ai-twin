import { Router } from "express";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import type { Db } from "mongodb";
import { callProjection, evidencePage, legSummary } from "./evidence";
import type { CallRequestDocument } from "../api/v1/repositories/call-requests";
import { asyncRoute, notFound } from "../api/v1/http/errors";
import type { StoredCall, MongoCallRepository } from "../storage/calls";
import type { ObjectStore } from "../storage/objects";
import { campaignUuid, memberId, type Campaigns } from "./campaigns";
import { privateText } from "./privacy";

const ordinal = z.coerce.number().int().nonnegative();
type RequestRow = CallRequestDocument & { _id: string; removed?: string; diagnosticSid?: string };
type CallRow = StoredCall & { _id: string; userId?: string };
export function diagnosticRoutes(campaigns: Campaigns, db: Db, traces: MongoCallRepository, objects: ObjectStore) {
  const router = Router();
  const orgId = campaigns.orgId;
  const calls = db.collection<CallRow>("calls");
  const requests = db.collection<RequestRow>("call_requests");
  const campaign = (id: string) => campaigns.get(campaignUuid.parse(id));
  router.get("/:id", asyncRoute(async (req, res) => {
    const { _id, count, createdAt, revision, rejection, submissionAttempts, lastSubmittedAt } = await campaign(req.params.id);
    res.json({ schemaVersion: 1, id: _id, orgId, count, createdAt, revision, rejection, submissionAttempts, lastSubmittedAt });
  }));

  async function member(params: Record<string, string>) {
    const index = ordinal.parse(params.index);
    const batch = await campaigns.get(campaignUuid.parse(params.id), index);
    if (index >= batch.count) throw notFound("Member not found");
    const slot = batch.slots?.[index];
    const id = slot?.requestId ?? memberId(batch._id, index);
    const request = await requests.findOne({ _id: id, orgId }, { projection: { customer: 0, brief: 0, tools: 0,
      assistantOverrides: 0, transientAssistant: 0, idempotencyKey: 0, agent: 0, from: 0 } });
    const primary = request && !request.removed ? await calls.findOne({ userId: orgId, ...(request.providerCallSid
      ? { _id: request.providerCallSid } : { requestId: id }) }, { projection: callProjection }) : null;
    return { batch, index, slot, id, request, primary };
  }
  router.get("/:id/members/:index", asyncRoute(async (req, res) => {
    const { batch, slot, index, id, request, primary } = await member(req.params);
    const legs = primary ? [primary, ...await calls.find({ userId: orgId, parentCallSid: primary.sid }, { projection: callProjection })
      .sort({ createdAt: 1, _id: 1 }).limit(1001).toArray()] : [];
    if (legs.length > 1001) throw new Error("Related call limit exceeded");
    const summaries = [];
    for (const leg of legs) summaries.push(await legSummary(db, orgId, traces, leg, request?.recordingEnabled));
    const responseStatus = slot?.rejection ?? batch.rejection;
    const rejected = request ? request.failure?.reason === "call.start.error-queue-full" : !!responseStatus && responseStatus !== 500;
    const phase = request?.removed ?? request?.phase ?? (rejected ? "rejected" : "unresolved");
    const terminal = primary ? summaries.every(leg => leg.terminal) : rejected || ["failed", "deleted", "cancelled"].includes(phase);
    res.json({ index, id, requestId: request?.id ?? null, campaignId: batch._id, phase, terminal, admission: rejected ? "rejected" : request ? "accepted" : "unresolved",
      lastSubmissionErrorStatus: responseStatus,
      rejectionDetail: responseStatus ? slot?.rejectionDetail ?? batch.rejectionDetail : undefined,
      configDigest: request?.configDigest, rejection: rejected ? slot?.rejection ?? batch.rejection ?? 429 : undefined, submittedAt: batch.createdAt,
      assistantId: request?.assistantId ?? batch.assistantId, phoneNumberId: request?.phoneNumberId ?? batch.phoneNumberId,
      providerSid: primary?.sid ?? request?.providerCallSid ?? request?.diagnosticSid, revision: request?.revision ?? batch.revision,
      createdAt: request?.createdAt, updatedAt: request?.updatedAt, attempts: request?.attempts ?? 0,
      transitions: request?.transitions ?? [], runAt: request?.runAt, dialedAt: request?.dialedAt,
      failure: request?.failure ? { reason: request.failure.reason, message: privateText(request.failure.message) } : undefined,
      legs: summaries });
  }));

  async function authorizedLeg(params: Record<string, string>) {
    const { primary } = await member(params);
    if (primary?.sid === params.sid) return primary;
    const child = primary && await calls.findOne({ _id: params.sid, userId: orgId, parentCallSid: primary.sid }, { projection: callProjection });
    if (!child) throw notFound("Call not found");
    return child;
  }
  router.get("/:id/members/:index/:sid/recording", asyncRoute(async (req, res) => {
    const call = await authorizedLeg(req.params);
    const file = call.artifact?.recording;
    if (!file) throw notFound("Recording not found");
    const stream = await objects.read(file.key);
    res.type("application/octet-stream").set("content-length", String(file.size));
    await pipeline(stream, res);
  }));
  router.get("/:id/members/:index/:sid/:kind", asyncRoute(async (req, res) => {
    const call = await authorizedLeg(req.params);
    const kind = z.enum(["events", "transcript"]).parse(req.params.kind);
    const query = z.object({ cursor: z.string().min(1).max(1024).optional() }).strict().parse(req.query);
    res.json(await evidencePage(traces, call.sid, kind, query.cursor));
  }));
  return router;
}
