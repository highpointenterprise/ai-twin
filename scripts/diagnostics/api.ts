import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";

export const uuid = z.string().uuid();
export const sid = z.string().regex(/^CA[a-f0-9]{32}$/i);
const count = z.number().int().nonnegative();
export const campaignSchema = z.object({
  schemaVersion: z.literal(1), id: uuid, orgId: z.string().min(1), count,
  createdAt: z.string(), revision: z.string().nullish(), rejection: count.optional(), submissionAttempts: count.optional(), lastSubmittedAt: z.string().optional(),
});
export const memberSchema = z.object({
  id: uuid, campaignId: uuid, index: count, phase: z.string(), admission: z.enum(["accepted", "rejected", "unresolved"]),
  terminal: z.boolean(), submittedAt: z.string(), attempts: count, revision: z.string().nullish(), providerSid: sid.nullish(),
  createdAt: z.string().optional(), updatedAt: z.string().optional(), dialedAt: z.string().optional(), runAt: count.optional(),
  transitions: z.array(z.object({ event: z.string(), at: z.string(), reason: z.string().optional() }).passthrough()),
  legs: z.array(z.object({
    sid, status: z.string(), outcome: z.string().optional(), endedReason: z.string().optional(), terminal: z.boolean(),
    createdAt: z.string(), startedAt: z.string().optional(), endedAt: z.string().optional(),
    counts: z.object({ events: count, transcript: count }),
    artifacts: z.object({
      finalized: z.boolean(), pending: z.array(z.string()), files: z.record(z.string(), z.object({ size: count, createdAt: z.string() }).passthrough()),
    }).passthrough(),
  })),
}).passthrough();
export type Member = z.infer<typeof memberSchema>;
export type Kind = "events" | "transcript";
const base = z.object({ id: z.string().min(1), at: count, producerId: uuid.optional(), sequence: count.optional(),
  droppedWrites: count.optional(), revision: z.string().nullish() });
export const eventSchema = base.extend({ event: z.string(), detail: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])) });
export const lineSchema = base.extend({ role: z.enum(["caller", "agent"]), text: z.string(), latencyMs: z.number().nullish() });
export type EvidenceEvent = z.infer<typeof eventSchema>;
export const pageSchema = (kind: Kind) => z.object({
  rows: z.array(kind === "events" ? eventSchema : lineSchema).max(250),
  nextCursor: z.string().min(1).max(1024).nullable(),
});

export class ExportError extends Error {}
export function backend(origin: string, key: string) {
  const url = new URL(origin);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || url.pathname !== "/" ||
    !(url.protocol === "https:" || local && url.protocol === "http:")) throw new ExportError("Invalid diagnostics API origin");
  if (!key) throw new ExportError("Missing DIAGNOSTICS_API_KEY");
  return async function request<T>(path: string, consume: (response: Response) => Promise<T>) {
    for (let attempt = 0; ; attempt++) {
      let retry = 0;
      try {
        const response = await fetch(url.origin + path, { headers: { Authorization: "Bearer " + key },
          redirect: "error", signal: AbortSignal.timeout(path.endsWith("/recording") ? 300000 : 30000) });
        if (response.ok) return await consume(response);
        await response.body?.cancel();
        if (![408, 425, 429, 500, 502, 503, 504].includes(response.status) || attempt >= 5)
          throw new ExportError("API returned HTTP " + response.status);
        retry = Number(response.headers.get("retry-after")) * 1000 || 0;
      } catch (error) {
        if (error instanceof ExportError) throw error;
        if (attempt >= 5) throw new ExportError("API connection or response failed after retries");
      }
      await delay(Math.min(65000, Math.max(retry, 300 * 2 ** attempt)) + Math.random() * 150);
    }
  };
}
export type RequestApi = ReturnType<typeof backend>;
