import { createHash, randomUUID } from "node:crypto";
import { MongoServerError, type Db } from "mongodb";
import { z } from "zod";
import { privateText } from "./privacy";
import type { Request, Response } from "express";
import { badRequest, conflict, notFound, toApiError } from "../api/v1/http/errors";

const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const uuidFrom = (text: string) => {
  const h = hash(text);
  return [h.slice(0, 8), h.slice(8, 12), "8" + h.slice(13, 16), "8" + h.slice(17, 20), h.slice(20, 32)].join("-");
};
export const memberId = (campaign: string, index: number) => uuidFrom(campaign + "/" + index);
export const campaignUuid = z.string().uuid();
const ref = (value: unknown) => typeof value === "string" && campaignUuid.safeParse(value).success ? value : undefined;

interface Campaign {
  _id: string;
  orgId: string;
  count: number;
  fingerprint: string;
  createdAt: string;
  lastSubmittedAt?: string;
  submissionAttempts?: number;
  revision?: string;
  assistantId?: string;
  phoneNumberId?: string;
  rejection?: number;
  rejectionDetail?: string;
  slots?: Record<string, { rejectionDetail?: string; rejection?: number; requestId?: string }>;
}
function rejectionDetail(error: unknown) {
  if (error instanceof z.ZodError) return error.issues.slice(0, 8).map(issue =>
    issue.path.filter(key => typeof key === "number" || /^[a-zA-Z]{1,40}$/.test(String(key))).join(".") + " " + issue.code).join(", ");
  return privateText(toApiError(error).message).slice(0, 240);
}
export interface Submission {
  id: string;
  reject(index: number, error: unknown): Promise<void>;
  link(index: number, requestId: string): Promise<void>;
}

export class Campaigns {
  private readonly rows;
  constructor(db: Db, readonly orgId: string) {
    this.rows = db.collection<Campaign>("call_campaigns");
  }
  async get(id: string, index?: number) {
    const row = await this.rows.findOne({ _id: id, orgId: this.orgId }, { projection: {
      orgId: 1, count: 1, createdAt: 1, submissionAttempts: 1, lastSubmittedAt: 1, revision: 1, rejection: 1, rejectionDetail: 1, assistantId: 1, phoneNumberId: 1,
      ...(index === undefined ? {} : { [`slots.${index}`]: 1 }),
    } });
    if (!row) throw notFound("Campaign not found");
    return row;
  }

  // Membership is a closed interval of contact ordinals, committed in one write before admission.
  // Even an interrupted submission therefore has a known denominator.
  async submit<T>(req: Request, res: Response, simple: boolean, run: (submission: Submission) => Promise<T>) {
    const body = req.body ?? {};
    const count = simple ? 1 : Math.max(1, (Array.isArray(body.customers) ? body.customers.length : 0) + Number(body.customer !== undefined));
    const key = req.get("idempotency-key");
    const fingerprint = hash(JSON.stringify([simple, body], (_key, value) =>
      value && typeof value === "object" && !Array.isArray(value)
        ? Object.fromEntries(Object.keys(value).sort().map(k => [k, value[k]])) : value));
    const supplied = req.get("x-campaign-id");
    if (supplied !== undefined && !campaignUuid.safeParse(supplied).success) throw badRequest("X-Campaign-Id must be a UUID.");
    const id = supplied?.toLowerCase() ?? (key ? uuidFrom(JSON.stringify([this.orgId, key, fingerprint])) : randomUUID());
    const filter = { _id: id, orgId: this.orgId, fingerprint };
    const doc: Campaign = { ...filter, count, createdAt: new Date().toISOString(), revision: process.env.APP_REVISION,
      assistantId: ref(body.assistantId ?? body.agentId), phoneNumberId: ref(body.phoneNumberId) };
    try {
      await this.rows.updateOne(filter, { $setOnInsert: doc, $inc: { submissionAttempts: 1 }, $set: { lastSubmittedAt: doc.createdAt } }, { upsert: true });
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
      if (!(await this.rows.updateOne(filter, { $inc: { submissionAttempts: 1 }, $set: { lastSubmittedAt: doc.createdAt } })).matchedCount) throw conflict("Campaign ID already used for another submission.");
    }
    res.setHeader("X-Campaign-Id", id);
    try {
      return await run({
        id,
        reject: async (index, error) => {
          await this.rows.updateOne(filter, { $set: { [`slots.${index}.rejection`]: toApiError(error).statusCode, [`slots.${index}.rejectionDetail`]: rejectionDetail(error) } });
        },
        link: async (index, requestId) => {
          if (requestId !== memberId(id, index))
            await this.rows.updateOne(filter, { $set: { [`slots.${index}.requestId`]: requestId } });
        },
      });
    } catch (error) {
      await this.rows.updateOne(filter, { $set: { rejection: toApiError(error).statusCode, rejectionDetail: rejectionDetail(error) } });
      throw error;
    }
  }
}
