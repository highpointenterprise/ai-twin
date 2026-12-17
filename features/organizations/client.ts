import { getCsrfToken } from "next-auth/react";
import { api } from "@/app/components/api";
export async function switchOrganization(id: string) {
  await api("/organizations/switch", "POST", { id });
  const response = await fetch("/api/auth/session", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ csrfToken: await getCsrfToken(), data: {} }) });
  if (!response.ok) throw new Error("Could not switch session. Sign in again.");
  const session = await response.json();
  if (session?.user?.organizationId !== id) throw new Error("Organization switch was not confirmed. Try again.");
  window.location.assign("/dashboard");
}

export function organizationApi<T>(path: string, init?: { method: string; body?: string }): Promise<T> { return api<T>(path, init?.method, init?.body ? JSON.parse(init.body) : undefined); }
