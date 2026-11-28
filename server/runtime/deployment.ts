import { timingSafeEqual } from "node:crypto";
import { Router } from "express";
import type Redis from "ioredis";

export function deploymentRoutes(redis: Redis, prefix: string, secret: string) {
  const router = Router();
  const key = `${prefix}:draining`;
  router.use((req, res, next) => {
    const supplied = Buffer.from(req.get("authorization")?.replace(/^Bearer /, "") ?? "");
    const expected = Buffer.from(secret);
    if (secret.length < 32 || supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) { res.sendStatus(404); return; }
    next();
  });
  const status = async () => {
    const activeCalls = await redis.eval(`local t=redis.call('TIME')
      redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', t[1]*1000+math.floor(t[2]/1000))
      return redis.call('ZCARD', KEYS[1])`, 1, `${prefix}:leases`);
    return { activeCalls, draining: !!await redis.exists(key), revision: process.env.APP_REVISION };
  };
  router.post("/drain", (_req, res) => {
    void redis.set(key, "deployment", "PX", 30 * 60_000).then(status).then(value => res.json(value), () => res.sendStatus(503));
  });
  router.get("/status", (_req, res) => { void status().then(value => res.json(value), () => res.sendStatus(503)); });
  router.post("/resume", (_req, res) => {
    void redis.del(key).then(() => redis.publish(`${prefix}:capacity`, "resume")).then(status).then(value => res.json(value), () => res.sendStatus(503));
  });
  return router;
}
