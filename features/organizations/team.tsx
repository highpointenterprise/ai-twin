"use client";
import { useCallback, useEffect, useState } from "react";
import { organizationApi as api } from "./client";
import { accessSchema, invitationSchema, permissionNames, viewOnly, type Access } from "@/lib/organizations";
import { useDashboardShell } from "@/features/dashboard/shell";
const labels = { assistants: "Create/edit assistants", settings: "Change assistant settings", prompts: "Change prompts", tools: "Create/edit tools", apiKeys: "Create API keys", invite: "Can invite other people" };
function AccessEditor({ value, onChange, disabled }: { value: Access; onChange: (a: Access) => void; disabled?: boolean }) {
  return <fieldset disabled={disabled} className="access-editor"><label>Role<select value={value.role} onChange={e => onChange({ ...value, role: e.target.value as Access["role"] })}><option value="user">User</option><option value="admin">Admin</option></select></label>{value.role === "admin" ? <p className="muted">Full organization access.</p> : <><p className="muted">View only unless permissions below are enabled.</p>{permissionNames.map(p => <label className="checkbox" key={p}><input type="checkbox" checked={value.permissions[p]} onChange={e => onChange({ ...value, permissions: { ...value.permissions, [p]: e.target.checked } })} />{labels[p]}</label>)}</>}</fieldset>;
}
type Member = Access & { userId: string; name: string; email: string };
type Invite = Access & { id: string; email: string; expiresAt: string };
export function TeamPanel() {
  const { user } = useDashboardShell(); const org = user.organization!;
  const admin = org.role === "admin";
  const [members, setMembers] = useState<Member[]>([]), [invites, setInvites] = useState<Invite[]>([]), [loaded, setLoaded] = useState(false), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [email, setEmail] = useState(""), [access, setAccess] = useState<Access>(viewOnly), [allOwned, setAllOwned] = useState(false);
  const base = `/organizations/${org.id}`;
  const load = useCallback(async () => { if (!admin) { setLoaded(true); return; } const result = await api<{ members: Member[]; invitations: Invite[] }>(`${base}/team`); setMembers(result.members); setInvites(result.invitations); setLoaded(true); }, [admin, base]);
  useEffect(() => { void load().catch(e => setError(e.message)); }, [load]);
  async function run(action: () => Promise<unknown>, message: string) { if (busy) return; setBusy(true); setError(""); setNotice(""); try { await action(); await load(); setNotice(message); } catch (e) { setError(e instanceof Error ? e.message : "Request failed."); } finally { setBusy(false); } }
  if (!admin && !org.permissions.invite) return <p>You need administrator or invite permission to use this page.</p>;
  return <section className="workspace-main organization-panel"><h1>Team</h1><p className="muted">Manage access to {org.name}. New users are view only by default.</p>
    <p role="alert">{error}</p><p role="status" aria-live="polite">{notice}</p>
    <form className="surface auth-form" onSubmit={e => { e.preventDefault(); const parsed = invitationSchema.safeParse({ email, ...access, allOwned }); if (!parsed.success) { setError(parsed.error.issues[0].message); return; } void run(() => api(`${base}/invites`, { method: "POST", body: JSON.stringify(parsed.data) }), "Invitation sent."); }}><h2>Invite by email</h2><label>Email address<input type="email" required maxLength={254} value={email} onChange={e => setEmail(e.target.value)} /></label>{admin ? <AccessEditor value={access} onChange={setAccess} disabled={busy} /> : <p>Invitations grant view-only access.</p>}{org.ownerId === user.id && <label className="checkbox"><input type="checkbox" checked={allOwned} onChange={e => setAllOwned(e.target.checked)} />Grant access to all organizations I currently own</label>}<button className="primary" disabled={busy}>{busy ? "Working…" : "Send invitation"}</button></form>
    {admin && (!loaded ? <p role="status">Loading team…</p> : <><h2>Members ({members.length})</h2>{members.map(member => <MemberRow key={member.userId} member={member} owner={member.userId === org.ownerId} busy={busy} save={a => run(() => api(`${base}/members/${member.userId}`, { method: "PATCH", body: JSON.stringify(accessSchema.parse(a)) }), "Member access updated.")} remove={() => run(() => api(`${base}/members/${member.userId}`, { method: "DELETE" }), "Member removed.")} />)}
      <h2>Pending invitations</h2>{!invites.length ? <p className="muted">No pending invitations.</p> : invites.map(i => <div className="surface" key={i.id}><strong>{i.email}</strong><p>{i.role} · {Date.parse(i.expiresAt) < Date.now() ? "Expired" : `Expires ${new Date(i.expiresAt).toLocaleDateString()}`}</p><button disabled={busy} onClick={() => void run(() => api(`${base}/invites/${i.id}/resend`, { method: "POST", body: "{}" }), "Invitation resent.")}>Resend</button><button disabled={busy} onClick={() => void run(() => api(`${base}/invites/${i.id}`, { method: "DELETE" }), "Invitation revoked.")}>Revoke</button></div>)}</>)}
  </section>;
}
function MemberRow({ member, owner, busy, save, remove }: { member: Member; owner: boolean; busy: boolean; save: (a: Access) => Promise<void>; remove: () => Promise<void> }) {
  const [access, setAccess] = useState<Access>(member);
  return <details className="surface"><summary>{member.name} · {member.email} · {owner ? "Owner" : member.role}</summary>{owner ? <p>The owner always retains administrator access.</p> : <><AccessEditor value={access} onChange={setAccess} disabled={busy} /><button disabled={busy} onClick={() => void save({ role: access.role, permissions: access.permissions })}>Save permissions</button><button disabled={busy} onClick={() => { if (confirm(`Remove ${member.email} from this organization?`)) void remove(); }}>Remove member</button></>}</details>;
}
