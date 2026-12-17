import { limitedBody } from "@/lib/request-body";
import { backendFetch, sameOrigin } from "@/lib/backend";
import { backendSessionToken, backendOrganizationHeaders } from "@/lib/session";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

async function proxy(request: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  if (!["GET", "HEAD"].includes(request.method) && !sameOrigin(request)) {
    return Response.json({ error: "Cross-origin request rejected." }, { status: 403 });
  }
  const token = await backendSessionToken();
  if (!token) return Response.json({ error: "Sign in to continue." }, { status: 401 });
  const organizationHeaders = await backendOrganizationHeaders();
  const expectedOrganization = request.headers.get("x-organization-id");
  if (expectedOrganization && expectedOrganization !== organizationHeaders["X-Organization-ID"]) return Response.json({ error: "Your organization changed in another tab. Refresh this page before continuing." }, { status: 409 });
  const { path } = await params;
  if (!path.length || path.some((part) => !/^[a-zA-Z0-9_-]+$/.test(part)) || path[0] === "v1") {
    return Response.json({ error: "Not found." }, { status: 404 });
  }
  try {
    const response = await backendFetch(`/api/${path.join("/")}${new URL(request.url).search}`, {
      method: request.method,
      ...(["numbers", "integrations", "whatsapp"].includes(path[0]) ? { signal: AbortSignal.timeout(55_000) }
        : path[0] === "voices" && path[1] === "preview" ? { signal: AbortSignal.timeout(25_000) } : {}),
      headers: {
        Authorization: `Bearer ${token}`, ...organizationHeaders,
        ...(path[0] === "create-call" && request.headers.has("x-campaign-id") ? { "X-Campaign-Id": request.headers.get("x-campaign-id")! } : {}),
        ...(request.headers.has("idempotency-key") ? { "Idempotency-Key": request.headers.get("idempotency-key")! } : {}),
        ...(request.headers.has("content-type") ? { "Content-Type": request.headers.get("content-type")! } : {}),
      },
      ...(!["GET", "HEAD"].includes(request.method) ? { body: await limitedBody(request, 128 * 1024) } : {}),
    });
    const outgoing = new Headers({ "Cache-Control": "no-store" });
    for (const name of ["content-type", "content-disposition", "x-next-cursor", "x-campaign-id", "retry-after"]) {
      const value = response.headers.get(name);
      if (value) outgoing.set(name, value);
    }
    const body = response.body && response.headers.get("content-type")?.includes("application/json")
      ? await response.arrayBuffer() : response.body;
    return new Response(body, { status: response.status, headers: outgoing });
  } catch (error) {
    if (error instanceof Error && error.message === "BodyTooLarge") return Response.json({ error: "Request body is too large." }, { status: 413 });
    if (path[0] === "numbers" && path[1] === "purchase")
      return Response.json({ error: "The purchase outcome is not yet confirmed. Refresh your numbers and check Twilio before buying again." }, { status: 503 });
    return Response.json({ error: "The server is temporarily unavailable. Please try again." }, { status: 503 });
  }
}

export { proxy as GET, proxy as POST, proxy as PUT, proxy as PATCH, proxy as DELETE, proxy as HEAD };
