import "server-only";
import { cache } from "react";
import { cookies, headers } from "next/headers";
import { getToken } from "next-auth/jwt";
import { redirect } from "next/navigation";
import type { AuthUser } from "./auth";
import { backendFetch } from "./backend";
import { safeNext } from "./navigation";

async function sessionJwt() {
  const incoming = await cookies();
  const token = await getToken({
    req: {
      headers: {},
      cookies: Object.fromEntries(incoming.getAll().map(({ name, value }) => [name, value])),
    } as Parameters<typeof getToken>[0]["req"],
    secret: process.env.NEXTAUTH_SECRET,
  });
  return token;
}

export async function backendSessionToken(): Promise<string | null> {
  const token = await sessionJwt();
  if (!token?.backendToken || !token.backendExpiresAt || Date.parse(token.backendExpiresAt) <= Date.now()) return null;
  return token.backendToken;
}

export async function backendOrganizationHeaders(): Promise<Record<string, string>> {
  const token = await sessionJwt();
  const organizationId = token?.organizationId || token?.sub;
  return organizationId ? { "X-Organization-ID": organizationId } : {};
}

export const currentUser = cache(async (): Promise<AuthUser | null> => {
  const token = await backendSessionToken();
  if (!token) return null;
  const response = await backendFetch("/api/v1/auth/session", {
    headers: { Authorization: `Bearer ${token}`, ...await backendOrganizationHeaders() },
  });
  if (response.status === 401 || response.status === 403) return null;
  if (!response.ok) throw new Error("Authentication is temporarily unavailable. Please try again.");
  return ((await response.json()) as { user: AuthUser }).user;
});

export async function requireUser(): Promise<AuthUser> {
  const user = await currentUser();
  if (!user) {
    const next = safeNext((await headers()).get("x-app-path"));
    redirect(`/login?${new URLSearchParams({ next })}`);
  }
  return user;
}
