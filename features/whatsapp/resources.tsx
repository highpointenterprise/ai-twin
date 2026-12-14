"use client";
import { useState } from "react";
import { api } from "@/app/components/api";
import { whatsappDocs } from "@/lib/whatsapp";
const resources = {
  templates: { label: "Message templates", action: "Submit template for review", body: { name: "appointment_confirmation", category: "UTILITY", language: "en_US", components: [{ type: "BODY", text: "Your appointment is confirmed." }] }, note: "Templates require Meta approval. Sending a template does not automatically grant calling permission." },
  flows: { label: "Flow drafts", action: "Create draft", body: { name: "Customer enquiry", categories: ["CONTACT_US"] }, note: "Creates a draft only. Upload assets, validate and publish in WhatsApp Manager. Data-exchange endpoints require additional encryption and backend setup." },
  profile: { label: "Business profile", action: "Update profile", body: { about: "How can we help?", websites: ["https://example.com"] }, note: "Update your public business information. Use a real business website and contact details." },
  "calling-settings": { label: "Calling settings", action: "Update calling settings", body: { calling: { call_icon_visibility: "DEFAULT" } }, note: "Meta eligibility is required. Enable the voice agent under Agents first. US business numbers cannot initiate calls." },
};
export function WhatsAppResources({ connected }: { connected: boolean }) {
  const [kind, setKind] = useState<keyof typeof resources>("templates"), [body, setBody] = useState(JSON.stringify(resources.templates.body, null, 2)), [result, setResult] = useState<Record<string, any>>(), [busy, setBusy] = useState(false), [error, setError] = useState(""), [notice, setNotice] = useState("");
  async function run(write = false, after = "") {
    if (write && !window.confirm(`${resources[kind].action}? This changes the connected business account in Meta.`)) return;
    setBusy(true); setError(""); setNotice("");
    try {
      const data = await api<Record<string, any>>(`/whatsapp/${kind}${after ? `?after=${encodeURIComponent(after)}` : ""}`, write ? "POST" : "GET", write ? JSON.parse(body) : undefined);
      setResult(data); if (write) setNotice("Meta accepted the request. Refresh to check status.");
    } catch (e) { setError(e instanceof Error ? e.message : "Meta request failed."); }
    finally { setBusy(false); }
  }
  return <section className="surface wa-card"><h2>Business tools</h2><p className="muted">Manage the connected account with Meta’s native settings. Feature approval and eligibility remain controlled by Meta.</p>
    <label className="wa-field">Resource<select disabled={busy} value={kind} onChange={e => { const next = e.target.value as keyof typeof resources; setKind(next); setBody(JSON.stringify(resources[next].body, null, 2)); setResult(undefined); setError(""); setNotice(""); }}>{Object.entries(resources).map(([id, r]) => <option key={id} value={id}>{r.label}</option>)}</select></label><p>{resources[kind].note}</p>
    <button className="quiet" disabled={!connected || busy} onClick={() => void run()}>Fetch current {resources[kind].label.toLowerCase()}</button>
    {result && <><pre>{JSON.stringify(result, null, 2)}</pre>{result.paging?.hasNext && result.paging.cursors?.after && <button className="quiet" disabled={busy} onClick={() => void run(false, result.paging.cursors.after)}>Next page</button>}</>}
    <details className="wa-advanced"><summary>Advanced editor</summary><p className="wa-small">Review the JSON before applying. This editor uses the supported Meta resource format; invalid or unavailable settings are rejected by Meta.</p><label className="wa-field">Request body<textarea rows={12} value={body} onChange={e => setBody(e.target.value)} /></label><button disabled={!connected || busy} onClick={() => void run(true)}>{busy ? "Working…" : resources[kind].action}</button></details>
    {error && <p role="alert">{error}</p>}{notice && <p role="status">{notice}</p>}<p className="wa-small"><a href={whatsappDocs} target="_blank" rel="noreferrer">Meta API reference ↗</a> · <a href="https://business.facebook.com/wa/manage/" target="_blank" rel="noreferrer">Open WhatsApp Manager ↗</a></p>
  </section>;
}
