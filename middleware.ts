import { NextResponse, type NextRequest } from "next/server";
import { getToken } from "next-auth/jwt";
import { backendUrl } from "./lib/backend-origin";
import { safeNext } from "./lib/navigation";
import { contentSecurityPolicy } from "./lib/security-headers.mjs";

export async function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;
  const protectedPath = pathname === "/dashboard" || pathname.startsWith("/dashboard/");
  const guestPage = pathname === "/login" || pathname === "/signup";
  const next = safeNext(pathname + search);
  let destination: URL | undefined;
  if (protectedPath || guestPage) {
    const token = await getToken({
      req: request,
      secret: process.env.NEXTAUTH_SECRET,
    });
    const active = token?.backendToken && token.backendExpiresAt && Date.parse(token.backendExpiresAt) > Date.now();
    if (protectedPath && !active) {
      destination = new URL("/login", request.url);
      destination.searchParams.set("next", next);
    } else if (guestPage && active) {
      try {
        const session = await fetch(backendUrl("/api/v1/auth/session"), {
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(3000),
          headers: { Authorization: `Bearer ${token.backendToken}` },
        });
        if (session.ok) destination = new URL("/dashboard", request.url);
      } catch {
        // The page will perform the same session check if the gateway is unavailable.
      }
    }
  }

  const nonce = btoa(crypto.randomUUID());
  const csp = contentSecurityPolicy(nonce, process.env.NODE_ENV === "development");
  const headers = new Headers(request.headers);
  headers.set("x-nonce", nonce);
  headers.set("x-app-path", next);
  headers.set("Content-Security-Policy", csp);
  const response = destination ? NextResponse.redirect(destination) : NextResponse.next({ request: { headers } });
  response.headers.set("Content-Security-Policy", csp);
  if (destination) response.headers.set("Cache-Control", "private, no-store");
  return response;
}

export const config = { matcher: ["/((?!api/|_next/static|_next/image|favicon.ico).*)"] };
