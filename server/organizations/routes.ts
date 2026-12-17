import { Router, json, type ErrorRequestHandler, type RequestHandler } from "express";
import { z, ZodError } from "zod";
import { accessSchema, invitationSchema, organizationSchema } from "../../lib/organizations";
import { actionTokenSchema } from "../../lib/auth";
import { AuthError, type AuthStore } from "../auth/store";
import type { MailQueue } from "../auth/mail";
export function organizationRoutes(auth: AuthStore, mail?: MailQueue) {
  const r = Router(), store = auth.organizations;
  const handle = (f: RequestHandler): RequestHandler => (req, res, next) => { Promise.resolve(f(req, res, next)).catch(next); };
  r.use(json({ limit: "8kb" }));
  r.use(handle(async (_req, res, next) => { const budget = await auth.allowAttempt(`organizations:${res.locals.user.id}`, 120, 60000); if (!budget.allowed) throw new AuthError(429, "Too many requests."); next(); }));
  r.get("/", handle(async (_req, res) => { res.json({ organizations: await store.list(res.locals.user.id), active: res.locals.user.organization }); }));
  r.post("/", handle(async (req, res) => { const budget = await auth.allowAttempt(`org-create:${res.locals.user.id}`, 10, 86400000); if (!budget.allowed) throw new AuthError(429, "Daily organization creation limit reached."); res.status(201).json(await store.create(res.locals.user, organizationSchema.parse(req.body))); }));
  r.post("/switch", handle(async (req, res) => { const { id } = z.object({ id: z.string().uuid() }).strict().parse(req.body); res.json({ organization: await auth.switchOrganization(res.locals.user.id, id) }); }));
  r.post("/accept", handle(async (req, res) => { res.json(await store.accept(res.locals.user, actionTokenSchema.parse(req.body).token)); }));
  r.use("/:id", handle(async (req, res, next) => { res.locals.organizationId = z.string().uuid().parse(req.params.id); await store.context(res.locals.user.id, res.locals.organizationId); next(); }));
  r.post("/:id/invites", handle(async (req, res) => {
    if (!mail?.configured) throw new AuthError(503, "Email delivery is unavailable.");
    const budget = await auth.allowAttempt(`org-invite:${res.locals.user.id}`, 20, 3600000); if (!budget.allowed) throw new AuthError(429, "Invitation limit reached. Try again later.");
    const invite = await store.invite(res.locals.organizationId, res.locals.user, invitationSchema.parse(req.body));
    await mail.enqueue({ email: invite.email, token: invite.token, action: "invite" }); res.status(201).json({ id: invite.id });
  }));
  r.use("/:id", handle(async (_req, res, next) => { await store.require(res.locals.user.id, res.locals.organizationId); next(); }));
  r.get("/:id/team", handle(async (_req, res) => { res.json(await store.team(res.locals.organizationId)); }));
  r.get("/:id/activity", handle(async (req, res) => {
    const filter = z.object({ userId: z.string().uuid().optional(), action: z.string().max(80).regex(/^[a-z.]+$/).optional(), page: z.coerce.number().int().min(1).max(10000).default(1) }).strict().parse(req.query);
    res.json(await store.activity(res.locals.organizationId, filter));
  }));
  r.patch("/:id/members/:userId", handle(async (req, res) => { await store.updateMember(res.locals.organizationId, res.locals.user, z.string().uuid().parse(req.params.userId), accessSchema.parse(req.body)); res.sendStatus(204); }));
  r.delete("/:id/members/:userId", handle(async (req, res) => { await store.updateMember(res.locals.organizationId, res.locals.user, z.string().uuid().parse(req.params.userId)); res.sendStatus(204); }));
  r.post("/:id/invites/:inviteId/resend", handle(async (req, res) => {
    if (!mail?.configured) throw new AuthError(503, "Email delivery is unavailable.");
    const budget = await auth.allowAttempt(`invite-resend:${req.params.inviteId}`, 1, 60000); if (!budget.allowed) throw new AuthError(429, "Wait one minute before resending.");
    const invite = await store.renew(res.locals.organizationId, res.locals.user, z.string().uuid().parse(req.params.inviteId));
    await mail.enqueue({ ...invite, action: "invite" }); res.sendStatus(204);
  }));
  r.delete("/:id/invites/:inviteId", handle(async (req, res) => { await store.renew(res.locals.organizationId, res.locals.user, z.string().uuid().parse(req.params.inviteId), true); res.sendStatus(204); }));
  r.use(((e, _req, res, _next) => { res.status(e instanceof AuthError ? e.status : e instanceof ZodError || e?.type === "entity.parse.failed" ? 400 : e?.type === "entity.too.large" ? 413 : 503).json({ error: e instanceof AuthError ? e.message : e instanceof ZodError ? "Invalid request." : "Organization service is unavailable." }); }) as ErrorRequestHandler);
  return r;
}
