"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { signOut } from "next-auth/react";
import { actionTokenSchema } from "@/lib/auth";
import { organizationApi as api } from "./client";
import { switchOrganization } from "./client";
export function Invitation() {
  const [token, setToken] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => {
    const parsed = actionTokenSchema.safeParse({ token: new URLSearchParams(location.hash.slice(1)).get("token") || sessionStorage.getItem("organization-invitation") });
    if (parsed.success) { setToken(parsed.data.token); sessionStorage.setItem("organization-invitation", parsed.data.token); history.replaceState(null, "", "/invite"); }
    else setError("This invitation link is missing or invalid.");
  }, []);
  async function accept() {
    if (!token || busy) return; setBusy(true); setError("");
    try { const result = await api<{ organizationId: string }>("/organizations/accept", { method: "POST", body: JSON.stringify({ token }) }); sessionStorage.removeItem("organization-invitation"); await switchOrganization(result.organizationId); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not accept invitation."); setBusy(false); }
  }
  return <><h1>Join your team</h1><p className="muted">Sign in with the invited email address, then accept your invitation. New here? Create and verify an account first, then return here.</p><button className="primary" disabled={busy || !token} onClick={() => void accept()}>{busy ? "Joining…" : "Accept invitation"}</button><p role="alert">{error}</p><Link href="/login?next=%2Finvite">Sign in</Link><Link href="/signup">Create an account</Link><button type="button" className="quiet" onClick={() => void signOut({ callbackUrl: "/login?next=%2Finvite" })}>Sign in with another account</button><button type="button" className="quiet" onClick={() => { sessionStorage.removeItem("organization-invitation"); window.location.assign("/dashboard"); }}>Dismiss invitation</button></>;
}
