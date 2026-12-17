import { createPublicKey, verify } from "node:crypto";
import { z } from "zod";
import { AuthError } from "./store";
let cached: { keys: JsonWebKey[]; until: number } | undefined;
export async function verifyGoogleIdentity(token: string) {
  const denied = () => new AuthError(401, "Google sign-in could not be verified.");
  const audience = process.env.GOOGLE_CLIENT_ID;
  if (!audience) throw new AuthError(503, "Google sign-in is not configured.");
  const parts = token.split(".");
  if (parts.length !== 3) throw denied();
  try {
    const header = JSON.parse(Buffer.from(parts[0], "base64url").toString());
    if (header.alg !== "RS256" || typeof header.kid !== "string") throw denied();
    if (!cached || cached.until < Date.now()) {
      const response = await fetch("https://www.googleapis.com/oauth2/v3/certs", { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw denied();
      cached = { keys: (await response.json()).keys, until: Date.now() + 300000 };
    }
    const key = cached.keys.find(k => (k as JsonWebKey & { kid?: string }).kid === header.kid);
    if (!key || !verify("RSA-SHA256", Buffer.from(`${parts[0]}.${parts[1]}`), createPublicKey({ key: key as import("node:crypto").JsonWebKey, format: "jwk" }), Buffer.from(parts[2], "base64url"))) throw denied();
    const payload = z.object({ iss: z.enum(["accounts.google.com", "https://accounts.google.com"]), aud: z.literal(audience), sub: z.string().min(1).max(255), exp: z.number(), iat: z.number(), email_verified: z.literal(true), email: z.string().email().max(254), name: z.string().max(80).optional() }).parse(JSON.parse(Buffer.from(parts[1], "base64url").toString()));
    if (payload.exp * 1000 <= Date.now() || payload.iat * 1000 > Date.now() + 60000) throw denied();
    return { sub: payload.sub, email: payload.email.toLowerCase(), name: payload.name || payload.email.split("@")[0] };
  } catch (e) { if (e instanceof AuthError) throw e; throw denied(); }
}
