import { createHmac, timingSafeEqual } from "node:crypto";
import { HttpError } from "../core/errors";
export const metaConfig = () => ({ appId: process.env.META_APP_ID ?? "", secret: process.env.META_APP_SECRET ?? "", configId: process.env.META_WHATSAPP_CONFIG_ID ?? "", version: /^v\d+\.0$/.test(process.env.META_GRAPH_VERSION ?? "") ? process.env.META_GRAPH_VERSION! : "v27.0" });
export const platformReady = () => { const c = metaConfig(); return !!(c.appId && c.secret && c.configId && (process.env.META_WEBHOOK_VERIFY_TOKEN?.length ?? 0) >= 32); };
export const transportReady = () => /^turns?:/.test(process.env.WHATSAPP_TURN_URL ?? "") && !!process.env.WHATSAPP_TURN_USERNAME && !!process.env.WHATSAPP_TURN_CREDENTIAL;
export function verifyMetaSignature(body: Buffer, signature: string | undefined, secret = metaConfig().secret) {
  return !!secret && !!signature && /^sha256=[a-f0-9]{64}$/.test(signature) && timingSafeEqual(Buffer.from(signature.slice(7), "hex"), createHmac("sha256", secret).update(body).digest());
}
async function readJson(response: Response) {
  const reader = response.body?.getReader(); if (!reader) throw new HttpError(502, "Empty Meta response.");
  const parts: Uint8Array[] = []; let size = 0;
  try {
    while (true) { const part = await reader.read(); if (part.done) break; size += part.value.byteLength; if (size > 2_000_000) { await reader.cancel(); throw new HttpError(502, "Meta response too large."); } parts.push(part.value); }
    try { return JSON.parse(Buffer.concat(parts).toString()) as Record<string, any>; } catch { throw new HttpError(502, "Invalid Meta response."); }
  } finally { reader.releaseLock(); }
}
export class MetaClient {
  constructor(private readonly token: string, private readonly request: typeof fetch = fetch) {}
  async call(path: string, method = "GET", body?: unknown) {
    if (!/^[\w/-]+(?:\?[^#]*)?$/.test(path) || path.includes("..")) throw new HttpError(400, "Invalid Meta resource.");
    const c = metaConfig(), url = new URL(`https://graph.facebook.com/${c.version}/${path}`);
    if (c.secret) url.searchParams.set("appsecret_proof", createHmac("sha256", c.secret).update(this.token).digest("hex"));
    const response = await this.request(url, { method, headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "error", signal: AbortSignal.timeout(10000) });
    const data = await readJson(response);
    if (!response.ok || data.error) throw new HttpError(response.status === 429 ? 429 : 502, `Meta request failed (code ${Number(data.error?.code) || response.status}, subcode ${Number(data.error?.error_subcode) || 0}). Check permissions, eligibility and input.`);
    if (data.paging) data.paging = { cursors: data.paging.cursors, hasNext: !!data.paging.next };
    return data;
  }
}
export async function exchangeCode(code: string, request: typeof fetch = fetch) {
  if (!platformReady()) throw new HttpError(503, "Platform Meta setup is incomplete.");
  const c = metaConfig(), url = new URL(`https://graph.facebook.com/${c.version}/oauth/access_token`);
  url.searchParams.set("client_id", c.appId); url.searchParams.set("client_secret", c.secret); url.searchParams.set("code", code);
  const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(10000) }), data = await readJson(response);
  if (!response.ok || typeof data.access_token !== "string") throw new HttpError(400, "Meta sign-in failed. Start the connection again.");
  return data.access_token;
}
