import express from "express";
import type { Server } from "node:http";
import { WebSocketServer } from "ws";
import { build } from "esbuild";
import { resolve } from "node:path";
import { env } from "../../lib/env";
import { ManagedMeetingApi } from "./managed-api";
import { ManagedMeetingDriver } from "./managed-driver";
import { verifyMeetingWebhook } from "./managed-auth";

export class ManagedMeetingTransport {
  private readonly drivers = new Map<string, ManagedMeetingDriver>();
  private bundle?: Promise<string>;
  private orphanCleanup = new Map<string, Promise<void>>();
  constructor(private readonly makeDriver: () => ManagedMeetingDriver = () => new ManagedMeetingDriver()) {}
  create(): ManagedMeetingDriver {
    const driver = this.makeDriver();
    const join = driver.join.bind(driver), close = driver.close.bind(driver);
    let id = "";
    driver.join = (meeting, events, signal) => {
      id = meeting.id; this.drivers.set(id, driver);
      return join(meeting, events, signal);
    };
    driver.close = async () => {
      this.drivers.delete(id);
      await close();
    };
    return driver;
  }
  router(): express.Router {
    const router = express.Router();
    router.get("/meetings/agent/:id", (req, res) => {
      if (!this.drivers.has(req.params.id)) { res.sendStatus(404); return; }
      res.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Content-Type-Options": "nosniff" })
        .type("html").send('<!doctype html><html><head><meta name="referrer" content="no-referrer"><title>AI meeting assistant</title></head><body style="margin:0;background:#111"><script src="../agent.js"></script></body></html>');
    });
    router.get("/meetings/agent.js", (_req, res, next) => {
      this.bundle ??= build({ entryPoints: [resolve("server/meetings/browser/managed.ts")], bundle: true, write: false, format: "iife", platform: "browser", target: "chrome120", minify: true })
        .then(result => result.outputFiles[0].text).catch(error => { this.bundle = undefined; throw error; });
      void this.bundle.then(script => { res.set("Cache-Control", "no-store").type("js").send(script); }).catch(next);
    });
    router.post("/meetings/events", express.raw({ type: "application/json", limit: "128kb" }), (req, res) => {
      if (!Buffer.isBuffer(req.body) || !verifyMeetingWebhook(env.RECALL_WEBHOOK_SECRET, req.headers, req.body)) { res.sendStatus(401); return; }
      try {
        const event = JSON.parse(req.body.toString());
        const bot = event?.data?.bot;
        if (bot?.metadata?.workspaceUserId !== env.WORKSPACE_USER_ID) { res.sendStatus(403); return; }
        if (typeof bot.id !== "string" || !/^[a-f0-9-]{36}$/i.test(bot.id)) { res.sendStatus(400); return; }
        const driver = this.drivers.get(bot.metadata.meetingId);
        if (driver) driver.status(bot.id, event.event, event.data?.data?.sub_code);
        else if (["bot.joining_call", "bot.in_waiting_room", "bot.in_call_not_recording", "bot.in_call_recording"].includes(event.event)) {
          let cleanup = this.orphanCleanup.get(bot.id);
          if (!cleanup) {
            cleanup = new ManagedMeetingApi().leave(bot.id).finally(() => { this.orphanCleanup.delete(bot.id); });
            this.orphanCleanup.set(bot.id, cleanup);
          }
          void cleanup.then(() => res.sendStatus(204), () => res.sendStatus(503));
          return;
        }
        res.sendStatus(204);
      } catch { res.sendStatus(400); }
    });
    return router;
  }
  attach(server: Server): WebSocketServer {
    const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });
    server.on("upgrade", (req, socket, head) => {
      const match = /^\/meeting-media\/([a-f0-9-]{36})$/.exec(req.url || "");
      if (!match) return;
      const driver = this.drivers.get(match[1]);
      if (!driver) { socket.destroy(); return; }
      wss.handleUpgrade(req, socket, head, ws => {
        ws.on("error", () => {});
        const timer = setTimeout(() => ws.close(1008, "Authentication required"), 5000);
        ws.once("close", () => clearTimeout(timer));
        ws.once("message", raw => {
          clearTimeout(timer);
          try {
            const auth = JSON.parse(raw.toString());
            if (auth.type !== "auth" || typeof auth.token !== "string" || !driver.connect(ws, auth.token)) { ws.close(1008, "Invalid session"); return; }
            ws.send(JSON.stringify({ type: "authenticated" }));
          } catch { ws.close(1008, "Invalid session"); }
        });
      });
    });
    return wss;
  }
}
