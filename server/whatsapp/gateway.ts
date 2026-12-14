import express, { Router } from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Db } from "mongodb";
import type { WorkspaceResolver } from "../workspaces/gateway";
import { metaConfig, verifyMetaSignature } from "./meta";
export function whatsappGateway(db: Db, pool: WorkspaceResolver, request: typeof fetch = fetch) {
  const r = Router();
  r.get("/whatsapp/events", (req, res) => {
    const expected = Buffer.from(process.env.META_WEBHOOK_VERIFY_TOKEN ?? ""), supplied = Buffer.from(String(req.query["hub.verify_token"] ?? ""));
    if (expected.length < 32 || supplied.length !== expected.length || !timingSafeEqual(expected, supplied) || req.query["hub.mode"] !== "subscribe") { res.sendStatus(403); return; }
    res.type("text/plain").send(String(req.query["hub.challenge"] ?? ""));
  });
  r.post("/whatsapp/events", express.raw({ type: "application/json", limit: "1mb" }), (req, res) => {
    void (async () => {
      if (!Buffer.isBuffer(req.body) || !verifyMetaSignature(req.body, req.get("x-hub-signature-256"))) { res.sendStatus(401); return; }
      let payload; try { payload = JSON.parse(req.body.toString()); } catch { res.sendStatus(400); return; }
      if (payload?.object !== "whatsapp_business_account" || !Array.isArray(payload.entry)) { res.sendStatus(400); return; }
      const groups = new Map<string, unknown[]>();
      for (const entry of payload.entry) {
        if (typeof entry?.id !== "string" || !/^\d{5,30}$/.test(entry.id)) continue;
        const account = await db.collection<any>("whatsapp_account_owners").findOne({ _id: entry.id });
        if (typeof account?.owner !== "string") continue;
        const items = groups.get(account.owner) ?? []; items.push(entry); groups.set(account.owner, items);
      }
      for (const [owner, entry] of groups) {
        const ports = await pool.get(owner, false), body = JSON.stringify({ object: payload.object, entry });
        const response = await request(`http://127.0.0.1:${ports.public}/whatsapp/events`, { method: "POST", body,
          headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", metaConfig().secret).update(body).digest("hex")}` }, redirect: "error", signal: AbortSignal.timeout(10000) });
        await response.body?.cancel(); if (!response.ok) throw new Error("Webhook unavailable.");
      }
      res.sendStatus(200);
    })().catch(() => { if (!res.headersSent) res.sendStatus(503); });
  });
  return r;
}
