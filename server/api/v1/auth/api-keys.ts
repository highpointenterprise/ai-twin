import { can, type Access } from "../../../../lib/organizations";
import { randomBytes, randomUUID } from "node:crypto";
import type { Collection, Db } from "mongodb";
import type { RequestHandler } from "express";
import { env } from "../../../../lib/env";
import type { RedisCallState } from "../../../storage/redis";
import { ApiError } from "../http/errors";
import {
  apiKeyDigest as digest,
  validApiKey,
  type ApiKeyDirectory,
} from "./key-directory";

const KEY_PREFIX = "twk_";

export interface Principal {
  actorId?: string;
  access?: Access;
  keyId: string;
  orgId: string;
  name: string;
}

interface ApiKeyDocument {
  issuedBy?: string;
  _id: string;
  orgId: string;
  name: string;
  hash: string;
  hint: string;
  createdAt: string;
  revokedAt?: string;
  authVersion?: number;
  lastUsedAt?: string;
}

export class ApiKeyStore {
  private readonly keys: Collection<ApiKeyDocument>;

  constructor(
    db: Db,
    private readonly orgId = "default",
    private readonly directory?: ApiKeyDirectory,
  ) {
    this.keys = db.collection<ApiKeyDocument>("api_keys");
  }

  async initialize(): Promise<void> {
    await Promise.all([
      this.keys.createIndex({ hash: 1 }, { unique: true }),
      this.keys.createIndex({ orgId: 1, createdAt: -1 }),
      this.keys.createIndex({ orgId: 1, _id: 1 }),
    ]);
    if (this.directory)
      for await (const key of this.keys.find({
        orgId: this.orgId,
        revokedAt: { $exists: false },
      }))
        await this.directory.register(key.hash, this.orgId, key._id, key.authVersion || 0, key.issuedBy);
  }

  async issue(name: string, issuedBy?: string): Promise<{ id: string; key: string }> {
    const key = `${KEY_PREFIX}${randomBytes(32).toString("base64url")}`;
    const id = randomUUID();
    const authVersion = await this.directory?.version(issuedBy || this.orgId) || 0;
    await this.keys.insertOne({
      authVersion,
      ...(issuedBy ? { issuedBy } : {}),
      _id: id,
      orgId: this.orgId,
      name: name.slice(0, 80),
      hash: digest(key),
      hint: key.slice(-4),
      createdAt: new Date().toISOString(),
    });
    try {
      await this.directory?.register(digest(key), this.orgId, id, authVersion, issuedBy);
    } catch (error) {
      await this.keys.deleteOne({ _id: id, orgId: this.orgId });
      throw error;
    }
    return { id, key };
  }

  async audit(actorId: string, action: string, item: string) { await this.directory?.audit(this.orgId, actorId, action, item); }

  async list(after?: string) {
    const authVersion = await this.directory?.version(this.orgId) || 0;
    const rows = await this.keys
      .find(
        { orgId: this.orgId, ...(after ? { _id: { $gt: after } } : {}) },
        { projection: { hash: 0 } },
      )
      .sort({ _id: 1 })
      .limit(101)
      .toArray();
    const versions = new Map(await Promise.all([...new Set(rows.map(key => key.issuedBy || this.orgId))].map(async id => [id, await this.directory?.version(id) || 0] as const)));
    return {
      keys: rows
        .slice(0, 100)
        .map(({ _id, orgId: _orgId, hash: _hash, ...key }) => ({
          id: _id,
          invalidated: (key.authVersion || 0) !== (versions.get(key.issuedBy || this.orgId) ?? authVersion),
          ...key,
        })),
      nextCursor: rows.length > 100 ? rows[99]._id : null,
    };
  }
  async rename(id: string, name: string): Promise<boolean> {
    return !!(
      await this.keys.updateOne(
        { _id: id, orgId: this.orgId, revokedAt: { $exists: false } },
        { $set: { name } },
      )
    ).matchedCount;
  }
  async revoke(id: string): Promise<boolean> {
    const key = await this.keys.findOneAndUpdate(
      { _id: id, orgId: this.orgId },
      { $set: { revokedAt: new Date().toISOString() } },
      { returnDocument: "before" },
    );
    if (!key) return false;
    await this.directory?.remove(key.hash, this.orgId);
    return true;
  }
  async verify(token: string): Promise<Principal | undefined> {
    if (!validApiKey(token)) return undefined;
    if (this.directory && await this.directory.owner(token) !== this.orgId) return undefined;
    const document = await this.keys.findOne({
      hash: digest(token),
      orgId: this.orgId,
      revokedAt: { $exists: false },
    });
    if (!document) return undefined;
    const identity = await this.directory?.access(token);
    if (this.directory && !identity) return undefined;
    const principal: Principal = {
      ...(identity || {}),
      keyId: document._id,
      orgId: document.orgId,
      name: document.name,
    };
    void this.keys
      .updateOne(
        { _id: document._id },
        { $set: { lastUsedAt: new Date().toISOString() } },
      )
      .catch(() => undefined);
    return principal;
  }
}

export const bearerToken = (header: string | undefined): string | undefined => {
  if (!header) return undefined;
  const [scheme, token, ...rest] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && token && !rest.length
    ? token
    : undefined;
};

const WINDOW_MS = 60_000;

export const authenticate =
  (store: ApiKeyStore, state: RedisCallState): RequestHandler =>
  async (req, res, next) => {
    try {
      const token = bearerToken(req.get("authorization"));
      const address = req.ip ?? "unknown";
      const principal = token ? await store.verify(token) : undefined;
      if (!principal) {
        const limit = await state.rateLimit(
          `auth-denied:${address}`,
          30,
          WINDOW_MS,
        );
        if (!limit.allowed)
          throw new ApiError(429, "Too many failed authentication attempts.", {
            "retry-after": String(Math.ceil(limit.retryAfterMs / 1000)),
          });
        throw new ApiError(401, "Invalid or missing API key.", {
          "www-authenticate": "Bearer",
        });
      }
      const budget = await state.rateLimit(
        `api:${principal.keyId}`,
        env.API_RATE_LIMIT_PER_MINUTE,
        WINDOW_MS,
      );
      res.setHeader("ratelimit-limit", String(env.API_RATE_LIMIT_PER_MINUTE));
      res.setHeader("ratelimit-remaining", String(budget.remaining));
      if (!budget.allowed)
        throw new ApiError(429, "Rate limit exceeded.", {
          "retry-after": String(Math.ceil(budget.retryAfterMs / 1000)),
        });
      if (principal.access && principal.access.role !== "admin" && !["GET", "HEAD"].includes(req.method)) {
        const path = req.originalUrl.split("?")[0];
        const allowed = /^\/tool(?:\/|$)/.test(path) ? can(principal.access, "tools") : /^\/assistant(?:\/|$)/.test(path) ? ["assistants", "settings", "prompts"].every(p => can(principal.access!, p as import("../../../../lib/organizations").Permission)) : false;
        if (!allowed) throw new ApiError(403, "This API key's issuer does not have permission for this operation.");
      }
      res.locals.principal = principal;
      next();
    } catch (error) {
      next(error);
    }
  };
