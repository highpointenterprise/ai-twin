import express, { Router, type Request, type Response, type RequestHandler } from "express";
import type { Collection } from "mongodb";
import { z } from "zod";
import { whatsappGuide, whatsappSendSchema, whatsappSettingsSchema } from "../../lib/whatsapp";
import { HttpError } from "../core/errors";
import { verifyMetaSignature } from "./meta";
import type { WhatsAppService } from "./service";
const handle = (fn: (req: Request, res: Response) => Promise<unknown>): RequestHandler => (req, res, next) => { void Promise.resolve().then(() => fn(req, res)).catch(next); };
export async function page(req: Request, res: Response, collection: Collection<any>, field: string, filter: Record<string, unknown> = {}, projection?: Record<string, number>, numeric = false) {
  const limit = z.coerce.number().int().min(1).max(100).default(50).parse(req.query.limit);
  let query = filter;
  if (req.query.after) {
    let raw; try { raw = JSON.parse(Buffer.from(z.string().max(2000).parse(req.query.after), "base64url").toString()); } catch { throw new HttpError(400, "Invalid page cursor."); }
    const cursor = z.object({ at: z.number().finite().nonnegative(), id: z.string().max(300) }).parse(raw), at = numeric ? cursor.at : new Date(cursor.at);
    query = { $and: [filter, { $or: [{ [field]: { $lt: at } }, { [field]: at, _id: { $lt: cursor.id } }] }] };
  }
  const rows = await collection.find(query, { projection }).sort({ [field]: -1, _id: -1 }).limit(limit + 1).toArray();
  if (rows.length > limit) { rows.pop(); const last = rows.at(-1)!; res.set("X-Next-Cursor", Buffer.from(JSON.stringify({ at: Number(last[field]), id: last._id })).toString("base64url")); }
  return res.json(rows);
}
export function whatsappAdmin(service: WhatsAppService) {
  const r = Router();
  r.use((_req, res, next) => { res.set("Cache-Control", "no-store"); if ((res.locals.organizationId ?? res.locals.user?.id) !== service.owner) { res.sendStatus(403); return; } next(); });
  r.get("/status", handle(async (_req, res) => res.json(await service.status())));
  r.put("/guide", handle(async (req, res) => {
    const b = z.object({ step: z.number().int().min(0).max(whatsappGuide.length - 1), complete: z.boolean() }).strict().parse(req.body);
    await service.saveGuide(b.step, b.complete); res.sendStatus(204);
  }));
  r.post("/connection/start", handle(async (_req, res) => res.json(await service.begin())));
  r.post("/connection/complete", handle(async (req, res) => {
    const id = z.string().regex(/^\d{5,30}$/);
    const b = z.object({ state: z.string().min(1).max(100), code: z.string().min(1).max(8000), wabaId: id, phoneNumberId: id, pin: z.string().regex(/^\d{6}$/) }).strict().parse(req.body);
    res.json(await service.connect(b));
  }));
  r.delete("/connection", handle(async (_req, res) => { await service.disconnect(); res.json(await service.status()); }));
  r.put("/settings", handle(async (req, res) => res.json(await service.settings(whatsappSettingsSchema.parse(req.body)))));
  r.get("/messages", handle(async (req, res) => {
    const contact = z.string().regex(/^\d{6,16}$/).optional().parse(req.query.contact);
    return page(req, res, service.messages, "at", contact ? { contact } : {});
  }));
  r.post("/messages", handle(async (req, res) => res.status(201).json(await service.send(whatsappSendSchema.parse(req.body)))));
  r.get("/activity", handle(async (req, res) => page(req, res, service.events, "createdAt", {}, { value: 0 })));
  r.get("/calls", handle(async (req, res) => page(req, res, service.db.collection("whatsapp_calls"), "startedAt", {}, { transcript: 0, events: 0 })));
  r.get("/call-events", handle(async (req, res) => {
    const callId = z.string().min(1).max(300).parse(req.query.callId);
    return page(req, res, service.db.collection("whatsapp_call_events"), "at", { callId }, undefined, true);
  }));
  const resourceBodies = {
    templates: z.object({ name: z.string().regex(/^[a-z0-9_]{1,512}$/), language: z.string().min(2).max(20), category: z.enum(["UTILITY", "MARKETING", "AUTHENTICATION"]), components: z.array(z.record(z.string(), z.unknown())).max(20), allow_category_change: z.boolean().optional() }).strict(),
    flows: z.object({ name: z.string().min(1).max(200), categories: z.array(z.string().min(1).max(100)).min(1).max(20) }).strict(),
    profile: z.object({ about: z.string().max(139).optional(), address: z.string().max(256).optional(), description: z.string().max(512).optional(), email: z.email().optional(), websites: z.array(z.url().refine(v => v.startsWith("https://"))).max(2).optional(), vertical: z.string().max(100).optional() }).strict(),
    "calling-settings": z.object({ calling: z.object({ call_icon_visibility: z.enum(["DEFAULT", "DISABLE_ALL"]).optional(), call_hours: z.record(z.string(), z.unknown()).optional(), callback_permission_status: z.enum(["ENABLED", "DISABLED"]).optional() }).strict() }).strict(),
  };
  for (const resource of ["templates", "flows", "profile", "calling-settings"] as const) {
    r.get(`/${resource}`, handle(async (req, res) => res.json(await service.resource(resource, "GET", undefined, z.string().max(2000).optional().parse(req.query.after)))));
    r.post(`/${resource}`, handle(async (req, res) => res.json(await service.resource(resource, "POST", resourceBodies[resource].parse(req.body)))));
  }
  r.use((error: unknown, _req: Request, res: Response, _next: unknown) => {
    if (error instanceof z.ZodError) { res.status(400).json({ error: "Invalid WhatsApp request.", fields: error.issues.map(i => i.path.join(".")) }); return; }
    res.status(error instanceof HttpError ? error.status : 503).json({ error: error instanceof HttpError ? error.message : "WhatsApp is temporarily unavailable. Check activity before retrying a send." });
  });
  return r;
}
export function whatsappPublic(service: WhatsAppService) {
  const r = Router();
  r.post("/whatsapp/events", express.raw({ type: "application/json", limit: "1mb" }), (req, res) => {
    if (!Buffer.isBuffer(req.body) || !verifyMetaSignature(req.body, req.get("x-hub-signature-256"))) { res.sendStatus(401); return; }
    let body; try { body = JSON.parse(req.body.toString()); } catch { res.sendStatus(400); return; }
    if (body?.object !== "whatsapp_business_account") { res.sendStatus(400); return; }
    void service.ingest(body).then(() => res.sendStatus(200), () => res.sendStatus(503));
  });
  return r;
}
