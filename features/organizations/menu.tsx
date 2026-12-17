"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import type { AuthUser } from "@/lib/auth";
import { organizationSchema, type OrganizationContext } from "@/lib/organizations";
import { organizationApi as api } from "./client";
import { LogoutButton } from "@/app/components/logout-button";
import { Dialog } from "@/components/ui/dialog";
import { switchOrganization } from "./client";
export function OrganizationMenu({ user, appearance, canLeave }: { user: AuthUser; appearance: React.ReactNode; canLeave: () => boolean }) {
  const [organizations, setOrganizations] = useState<OrganizationContext[]>([]), [open, setOpen] = useState(false), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  const [name, setName] = useState(""), [email, setEmail] = useState(user.email);
  useEffect(() => { void api<{ organizations: OrganizationContext[] }>("/organizations").then(r => setOrganizations(r.organizations)).catch(e => setError(e.message)); }, []);
  async function select(id: string) { if (busy || !canLeave()) return; setBusy(true); setError(""); try { await switchOrganization(id); } catch (e) { setError(e instanceof Error ? e.message : "Could not switch organization."); setBusy(false); } }
  async function create(e: React.FormEvent) {
    e.preventDefault(); if (busy) return;
    const parsed = organizationSchema.safeParse({ name, billingEmail: email });
    if (!parsed.success) { setError(parsed.error.issues[0].message); return; }
    setBusy(true); setError("");
    try { const result = await api<{ id: string }>("/organizations", { method: "POST", body: JSON.stringify(parsed.data) }); await switchOrganization(result.id); } catch (e) { setError(e instanceof Error ? e.message : "Could not create organization."); setBusy(false); }
  }
  return <><details className="organization-menu"><summary title={user.email}><strong>{user.email}</strong><small>{user.organization?.name || "Your organization"}</small></summary><div className="surface organization-options">
    <p className="muted">Switch organization</p>
    {organizations.length ? organizations.map(o => <button type="button" key={o.id} className="quiet" disabled={busy} aria-current={o.id === user.organization?.id ? "true" : undefined} onClick={() => void select(o.id)}>{o.id === user.organization?.id ? "✓ " : ""}{o.name}</button>) : <p role="status">Loading organizations…</p>}
    <button type="button" className="quiet" disabled={busy} onClick={() => { if (canLeave()) setOpen(true); }}>Create new organization</button>
    <Link href="/dashboard/settings">Account settings</Link><Link href="/dashboard?view=help">Help</Link>{appearance}<LogoutButton />
  </div></details>
  {error && !open && <p role="alert" className="field-error">{error}</p>}
  <Dialog open={open} title="Create organization" onClose={() => { if (!busy) setOpen(false); }}><form onSubmit={create} className="auth-form" aria-busy={busy}><label>Organization name<input autoFocus required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label><label>Billing email<input required type="email" maxLength={254} value={email} onChange={e => setEmail(e.target.value)} /></label><p className="muted">No card or payment required.</p>{error && <p role="alert">{error}</p>}<button className="primary" disabled={busy}>{busy ? "Creating…" : "Create organization"}</button></form></Dialog>
  </>;
}
