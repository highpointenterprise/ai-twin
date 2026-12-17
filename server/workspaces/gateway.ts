import { organizationRoutes } from "../organizations/routes";
import express from "express";
import { verifyMeetingWebhook } from "../meetings/managed-auth";
import { healthHandler, type HealthReport } from "../runtime/health";
import { env } from "../../lib/env";
import type { MailQueue } from "../auth/mail";
import type { ApiKeyDirectory } from "../api/v1/auth/key-directory";
import { bearerToken } from "../api/v1/auth/api-keys";
import { ApiError, apiErrorHandler, asyncRoute } from "../api/v1/http/errors";
import { requestContext } from "../api/v1/http/middleware";
import { request as httpRequest } from "node:http";
import type { IncomingMessage, ServerResponse, Server } from "node:http";
import { connect } from "node:net";
import type { AuthStore } from "../auth/store";
import { createAuthRouter, requireUser } from "../auth/routes";
import type { WorkspacePorts } from "./pool";

export interface WorkspaceResolver { get(userId: string, create: boolean): Promise<WorkspacePorts> }

function proxy(req: IncomingMessage, res: ServerResponse, port: number, path: string, api = false) {
  const upstream = httpRequest({ hostname: "127.0.0.1", port, path, method: req.method, headers: { ...req.headers, host: `127.0.0.1:${port}` } }, (response) => {
    res.writeHead(response.statusCode || 502, { ...response.headers, "cache-control": "no-store" });
    response.pipe(res);
  });
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(503, { "Content-Type": "application/json" });
    res.end(JSON.stringify(api ? { statusCode: 503, error: "Service Unavailable", message: "Workspace is temporarily unavailable." } : { error: "Workspace is temporarily unavailable." }));
  });
  upstream.setTimeout(30_000, () => upstream.destroy(new Error("Workspace request timed out.")));
  req.on("aborted", () => upstream.destroy());
  req.pipe(upstream);
}

export function createWorkspaceGateway(auth: AuthStore, secret: string, pool: WorkspaceResolver, directory?: ApiKeyDirectory, mail?: MailQueue, checkHealth?: () => Promise<HealthReport>, operations?: import("express").Router) {
  const health = () => ({ status: "ok", ...(process.env.APP_REVISION ? { revision: process.env.APP_REVISION } : {}) });
  const admin = express();
  admin.set("trust proxy", env.TRUST_PROXY_HOPS);
  admin.disable("x-powered-by");
  admin.get("/live", (_req, res) => res.json({ status: "ok" }));
  admin.get("/health", healthHandler(checkHealth ?? (async () => ({ ...health(), status: "ok", checks: {} }))));
  admin.use("/api/v1/auth", createAuthRouter(auth, secret, mail));
  admin.use(requireUser(auth));
  admin.use("/api/organizations", organizationRoutes(auth, mail));
  admin.use(async (req, res) => {
    try {
      const ports = await pool.get(res.locals.organizationId, true);
      req.headers["x-organization-id"] = res.locals.organizationId;
      proxy(req, res, ports.admin, req.originalUrl);
    } catch {
      res.status(503).json({ error: "Workspace is temporarily unavailable. Please retry." });
    }
  });
  const publicApp = express();
  publicApp.set("trust proxy", env.TRUST_PROXY_HOPS);
  publicApp.disable("x-powered-by");
  publicApp.get("/live", (_req, res) => res.json({ status: "ok" }));
  publicApp.get(["/health", "/api/health"], healthHandler(checkHealth ?? (async () => ({ ...health(), status: "ok", checks: {} }))));
  if (operations) publicApp.use("/internal/deployment", operations);
  const apiPaths = ["/campaign", "/create-call", "/call", "/assistant", "/phone-number", "/v2/phone-number", "/tool"];
  publicApp.use(apiPaths, requestContext, asyncRoute(async (req, res) => {
    const token = bearerToken(req.get("authorization"));
    const owner = token ? await directory?.owner(token) : undefined;
    if (!owner) {
      const budget = await auth.allowAttempt(`api-auth:${req.ip}`, 30, 60_000);
      if (!budget.allowed) throw new ApiError(429, "Too many failed authentication attempts.", { "retry-after": String(budget.retryAfter) });
      throw new ApiError(401, "Invalid or missing API key.", { "www-authenticate": "Bearer" });
    }
    let ports: WorkspacePorts;
    try { ports = await pool.get(owner, false); }
    catch { throw new ApiError(503, "Workspace is temporarily unavailable. Please retry."); }
    proxy(req, res, ports.public, req.originalUrl, true);
  }));
  publicApp.use(apiPaths, apiErrorHandler);
  publicApp.post("/meetings/events", express.raw({ type: "application/json", limit: "128kb" }), async (req, res) => {
    if (!Buffer.isBuffer(req.body) || !verifyMeetingWebhook(env.RECALL_WEBHOOK_SECRET, req.headers, req.body)) { res.sendStatus(401); return; }
    try {
      const event = JSON.parse(req.body.toString());
      const owner = event?.data?.bot?.metadata?.workspaceUserId;
      if (typeof owner !== "string" || !/^[a-f0-9-]{36}$/i.test(owner)) { res.sendStatus(400); return; }
      const ports = await pool.get(owner, false);
      const upstream = httpRequest({ hostname: "127.0.0.1", port: ports.public, method: "POST", path: "/meetings/events", headers: { ...req.headers, host: `127.0.0.1:${ports.public}` } }, response => {
        res.status(response.statusCode || 502); response.pipe(res);
      });
      upstream.setTimeout(10000, () => upstream.destroy());
      upstream.on("error", () => { if (!res.headersSent) res.sendStatus(503); else res.end(); });
      upstream.end(req.body);
    } catch { res.sendStatus(503); }
  });
  publicApp.use("/workspaces/:userId", async (req, res) => {
    try {
      const ports = await pool.get(req.params.userId, false);
      proxy(req, res, ports.public, req.url);
    } catch { res.status(404).json({ error: "Not found." }); }
  });
  publicApp.use((_req, res) => res.status(404).json({ error: "Not found." }));
  return { admin, publicApp };
}

export function attachWorkspaceMedia(server: Server, pool: WorkspaceResolver) {
  server.on("upgrade", async (req, socket, head) => {
    const match = /^\/workspaces\/([a-f0-9-]{36})(\/(?:media(?:\?.*)?|meeting-media\/[a-f0-9-]{36}))$/i.exec(req.url || "");
    if (!match) { socket.destroy(); return; }
    try {
      const ports = await pool.get(match[1], false);
      if (socket.destroyed) return;
      const upstream = connect(ports.public, "127.0.0.1", () => {
        const headers = Object.entries({ ...req.headers, host: `127.0.0.1:${ports.public}` })
          .flatMap(([key, value]) => value === undefined ? [] : [`${key}: ${Array.isArray(value) ? value.join(", ") : value}`]);
        upstream.write(`${req.method} ${match[2]} HTTP/1.1\r\n${headers.join("\r\n")}\r\n\r\n`);
        if (head.length) upstream.write(head);
        socket.pipe(upstream).pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
      socket.on("error", () => upstream.destroy());
      socket.on("close", () => upstream.destroy());
    } catch { socket.destroy(); }
  });
}
