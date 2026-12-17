"use client";
import { useEffect, useState } from "react";
import { organizationApi as api } from "./client";
import { useDashboardShell } from "@/features/dashboard/shell";
interface Entry { id: string; userId: string; userName: string; action: string; item: string; createdAt: string }
export function ActivityPanel() {
  const { user } = useDashboardShell(), org = user.organization!;
  const [entries, setEntries] = useState<Entry[]>([]), [members, setMembers] = useState<{ userId: string; name: string }[]>([]), [actor, setActor] = useState(""), [action, setAction] = useState(""), [page, setPage] = useState(1), [more, setMore] = useState(false), [loading, setLoading] = useState(true), [error, setError] = useState(""), [retry, setRetry] = useState(0);
  useEffect(() => { if (org.role !== "admin") return; void api<{ members: typeof members }>(`/organizations/${org.id}/team`).then(r => setMembers(r.members)).catch(() => {}); }, [org.id, org.role]);
  useEffect(() => {
    if (org.role !== "admin") return;
    let active = true; setLoading(true); setError("");
    const query = new URLSearchParams({ page: String(page), ...(actor ? { userId: actor } : {}), ...(action ? { action } : {}) });
    void api<{ entries: Entry[]; hasMore: boolean }>(`/organizations/${org.id}/activity?${query}`).then(r => { if (active) { setEntries(r.entries); setMore(r.hasMore); } }).catch(e => { if (active) setError(e.message); }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [org.id, org.role, actor, action, page, retry]);
  if (org.role !== "admin") return <p>Only administrators can view organization activity.</p>;
  return <section className="workspace-main organization-panel"><h1>Activity</h1><p className="muted">Changes in {org.name}. Secret values and prompt content are never included.</p><div className="action-row"><label>Member<select value={actor} onChange={e => { setActor(e.target.value); setPage(1); }}><option value="">All members</option>{members.map(m => <option key={m.userId} value={m.userId}>{m.name}</option>)}</select></label><label>Action<select value={action} onChange={e => { setAction(e.target.value); setPage(1); }}><option value="">All actions</option>{["organization.created", "assistant.created", "assistant.updated", "assistant.deleted", "prompt.updated", "settings.updated", "tool.created", "tool.updated", "tool.deleted", "apikey.created", "apikey.updated", "apikey.revoked", "invitation.created", "invitation.accepted", "invitation.resent", "invitation.revoked", "member.updated", "member.removed"].map(a => <option key={a}>{a}</option>)}</select></label></div>
  {error ? <p role="alert">{error} <button onClick={() => setRetry(n => n + 1)}>Retry</button></p> : loading ? <p role="status">Loading activity…</p> : !entries.length ? <p className="surface">No activity matches these filters.</p> : <div className="organization-table"><table><thead><tr><th>Member</th><th>Action</th><th>Item</th><th>Time</th></tr></thead><tbody>{entries.map(e => <tr key={e.id}><td>{e.userName}<small>{e.userId}</small></td><td>{e.action}</td><td>{e.item}</td><td><time dateTime={e.createdAt}>{new Date(e.createdAt).toLocaleString()}</time></td></tr>)}</tbody></table></div>}
  <div className="action-row"><button disabled={loading || page === 1} onClick={() => setPage(p => p - 1)}>Previous</button><span>Page {page}</span><button disabled={loading || !more} onClick={() => setPage(p => p + 1)}>Next</button></div></section>;
}
