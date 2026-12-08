import "server-only";
import { headers } from "next/headers";
import { backendUrl } from "./backend-origin";
export { backendUrl } from "./backend-origin";

export class BackendError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter?: string, readonly code?: string) {
    super(message);
  }
}

export async function backendFetch(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(backendUrl(path), {
    ...init,
    cache: "no-store",
    redirect: "manual",
    signal: init.signal ?? AbortSignal.timeout(15_000),
  });
}

export async function authRequest<T>(path: string, data: unknown): Promise<T> {
  const secret = process.env.AUTH_API_SECRET;
  if (!secret || secret.length < 32) throw new Error("AUTH_API_SECRET must contain at least 32 characters.");
  const incoming = await headers();
  const clientIp = process.env.VERCEL === "1"
    ? incoming.get("x-forwarded-for")?.split(",")[0].trim() || "unknown"
    : "local";
  const response = await backendFetch(`/api/v1/auth/${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-auth-client-secret": secret,
      "x-auth-client-ip": clientIp,
      "x-auth-client-agent": (incoming.get("user-agent") || "").slice(0, 200),
    },
    body: JSON.stringify(data),
  });
  const body = await response.json();
  if (!response.ok) throw new BackendError(response.status, body.error || "Authentication failed.", response.headers.get("retry-after") ?? undefined, body.code);
  return body as T;
}

export function sameOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  const expected = process.env.NEXTAUTH_URL;
  return origin === new URL(expected || request.url).origin;
}
