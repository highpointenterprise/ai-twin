"use client";
import { scopedFetch } from "@/app/components/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/app/components/api";
import { whatsappSendSchema } from "@/lib/whatsapp";
export function WhatsAppHistory({ path, title, refreshKey = 0 }: { path: string; title: string; refreshKey?: number }) {
  const [rows, setRows] = useState<Record<string, any>[]>([]), [cursor, setCursor] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState("");
  const generation = useRef(0);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const load = useCallback(async (after = "") => {
    const version = ++generation.current; setBusy(true); setError("");
    try {
      const response = await scopedFetch(`/api/backend/whatsapp/${path}${path.includes("?") ? "&" : "?"}limit=50${after ? `&after=${encodeURIComponent(after)}` : ""}`, { cache: "no-store" });
      if (response.status === 401) { window.location.assign("/login"); return; }
      const data = await response.json(); if (!response.ok) throw new Error(data.error || "Unable to load history.");
      if (version !== generation.current) return;
      setRows(prior => after ? [...prior, ...data.filter((r: { _id: string }) => !prior.some(p => p._id === r._id))] : data); setCursor(response.headers.get("X-Next-Cursor") ?? "");
    } catch (e) { if (version === generation.current) setError(e instanceof Error ? e.message : "Unable to load history."); }
    finally { if (version === generation.current) setBusy(false); }
  }, [path]);
  useEffect(() => { void load(); const counter = generation; return () => { counter.current++; }; }, [load, refreshKey]);
  return <section className="surface wa-card"><header className="wa-section-head"><h2>{title}</h2><button className="quiet" disabled={busy} onClick={() => void load()}>Refresh</button></header>
    {error && <p role="alert">{error}</p>}{busy && <p role="status">Loading…</p>}{!busy && !rows.length && !error && <p className="muted">No activity yet. Conversations will appear here after the number is connected.</p>}
    <div className="wa-history">{rows.map(row => <details key={row._id} onToggle={e => { const open = e.currentTarget.open; setExpanded(prior => { const next = new Set(prior); if (open) next.add(row._id); else next.delete(row._id); return next; }); }}><summary><span>{row.contact || row.event || "Agent reply"}<small>{row.direction || row.kind || row.voiceMode || "Processing"} · {new Date(row.at || row.createdAt || row.startedAt).toLocaleString()}</small></span><span className="wa-pill">{row.status || row.state || row.endedReason || "Event"}</span></summary>
      {row.content?.text?.body || row.content?.body ? <p>{row.content.text?.body || row.content.body}</p> : null}{row.error && <p role="alert">{row.error}</p>}<pre>{JSON.stringify(row, null, 2)}</pre>
      {path === "calls" && expanded.has(row._id) && <WhatsAppHistory path={`call-events?callId=${encodeURIComponent(row._id)}`} title="Call events and transcript" />}
    </details>)}</div>{cursor && <button className="quiet" disabled={busy} onClick={() => void load(cursor)}>Load older entries</button>}
  </section>;
}
const examples: Record<string, object> = {
  template: { name: "approved_template_name", language: { code: "en_US" } }, image: { link: "https://example.com/image.jpg" }, audio: { link: "https://example.com/audio.mp3" }, video: { link: "https://example.com/video.mp4" }, document: { link: "https://example.com/document.pdf", filename: "document.pdf" }, sticker: { id: "META_MEDIA_ID" },
  interactive: { type: "button", body: { text: "How can we help?" }, action: { buttons: [{ type: "reply", reply: { id: "support", title: "Get support" } }] } },
  location: { latitude: 37.7749, longitude: -122.4194, name: "Office" }, contacts: [{ name: { formatted_name: "Support", first_name: "Support" }, phones: [{ phone: "+15551234567", type: "WORK" }] }], reaction: { message_id: "RECEIVED_MESSAGE_ID", emoji: "👍" },
};
export function WhatsAppInbox({ connected }: { connected: boolean }) {
  const [to, setTo] = useState(""), [type, setType] = useState("text"), [body, setBody] = useState(""), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState(""), [refresh, setRefresh] = useState(0);
  const attempt = useRef<{ fingerprint: string; id: string } | undefined>(undefined);
  async function send() {
    setBusy(true); setError(""); setNotice("");
    try {
      const content = type === "text" ? { body } : JSON.parse(body), fingerprint = JSON.stringify({ to, type, content });
      if (attempt.current?.fingerprint !== fingerprint) attempt.current = { fingerprint, id: crypto.randomUUID() };
      const parsed = whatsappSendSchema.safeParse({ to, type, content, requestId: attempt.current!.id });
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message || "Check the message.");
      await api("/whatsapp/messages", "POST", parsed.data); setNotice("Message accepted by Meta. Delivery is tracked below."); setBody(""); attempt.current = undefined; setRefresh(v => v + 1);
    } catch (e) { setError(e instanceof Error ? e.message : "Send could not be confirmed. Check history before retrying."); }
    finally { setBusy(false); }
  }
  return <><section className="surface wa-card"><h2>Send a message</h2><p className="muted">Use an approved template outside the 24-hour service window. Only contact customers with the required consent.</p>
    <div className="wa-grid"><label className="wa-field">Customer number<input inputMode="tel" placeholder="15551234567" value={to} onChange={e => setTo(e.target.value.replace(/\D/g, ""))} /></label><label className="wa-field">Message type<select aria-label="Message type" value={type} onChange={e => { setType(e.target.value); setBody(e.target.value === "text" ? "" : JSON.stringify(examples[e.target.value], null, 2)); }}>{["text", ...Object.keys(examples)].map(t => <option key={t}>{t}</option>)}</select></label></div>
    <label className="wa-field">{type === "text" ? "Message" : "Message content (Meta JSON format)"}<textarea rows={type === "text" ? 4 : 10} maxLength={type === "text" ? 4096 : 100000} value={body} onChange={e => setBody(e.target.value)} /></label>
    {type !== "text" && <p className="wa-small">Replace example values with your own approved content. Media links must be public HTTPS URLs; Meta retrieves the media.</p>}
    <button disabled={!connected || busy || !body.trim() || !to} onClick={() => void send()}>{busy ? "Sending…" : "Send message"}</button>{notice && <p role="status">{notice}</p>}{error && <p role="alert">{error}</p>}
  </section><WhatsAppHistory path="messages" title="Message history" refreshKey={refresh} /></>;
}
