"use client";
import { useEffect, useState } from "react";
import { api, apiList } from "@/app/components/api";
import type { AgentConfig } from "@/lib/types";
import type { WhatsAppSettings, WhatsAppStatus } from "@/lib/whatsapp";
export function WhatsAppAgents({ status, onChange }: { status: WhatsAppStatus; onChange(value: WhatsAppStatus): void }) {
  const [agents, setAgents] = useState<AgentConfig[]>([]), [value, setValue] = useState(status.settings), [error, setError] = useState(""), [notice, setNotice] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { let active = true; void apiList<AgentConfig>("/agents").then(v => { if (active) setAgents(v); }).catch(() => { if (active) setError("Could not load assistants. Refresh this page to retry."); }); return () => { active = false; }; }, []);
  useEffect(() => setValue(status.settings), [status.settings]);
  const change = <K extends keyof WhatsAppSettings>(key: K, next: WhatsAppSettings[K]) => { setValue(v => ({ ...v, [key]: next })); setNotice(""); };
  async function save() {
    setBusy(true); setError("");
    try { onChange(await api<WhatsAppStatus>("/whatsapp/settings", "PUT", value)); setNotice("Agent settings saved."); }
    catch (e) { setError(e instanceof Error ? e.message : "Settings could not be saved."); }
    finally { setBusy(false); }
  }
  return <div><div className="wa-grid">{(["voice", "text"] as const).map(kind => {
    const idKey = kind === "voice" ? "voiceAssistantId" : "textAssistantId", enabledKey = kind === "voice" ? "voiceEnabled" : "textEnabled", selected = agents.find(a => a.id === value[idKey]);
    return <section className="surface wa-card" key={kind}><span className="eyebrow">{kind.toUpperCase()} AGENT</span><h2>{kind === "voice" ? "A familiar voice, on WhatsApp." : "Helpful replies, around the clock."}</h2>
      <label className="wa-toggle"><input type="checkbox" checked={value[enabledKey]} disabled={!status.connected || busy || (kind === "voice" && !status.callingTransportReady)} onChange={e => change(enabledKey, e.target.checked)} /> Enable {kind} agent</label>
      <label className="wa-field">Assistant<select disabled={busy} value={value[idKey] ?? ""} onChange={e => change(idKey, e.target.value || null)}><option value="">Choose an assistant</option>{agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
      {selected && <p className="wa-small">{kind === "voice" ? `Mode: ${selected.voiceMode === "live" ? "Live" : "Classic"}. Voice and prompt come from this assistant.` : `Model: ${selected.model}. Uses this assistant’s system prompt.`}</p>}
      <a href="/dashboard?view=assistants">Open assistant builder ↗</a>
      {kind === "text" ? <><label className="wa-toggle"><input type="checkbox" checked={value.markRead} onChange={e => change("markRead", e.target.checked)} /> Mark messages read</label><label className="wa-toggle"><input type="checkbox" checked={value.typingIndicator} onChange={e => change("typingIndicator", e.target.checked)} /> Show typing indicator</label><p className="wa-small">Media appears as attachments. Automated media interpretation and text-tool execution are not enabled.</p></> : <p className="wa-small">{!status.callingTransportReady && "Platform media relay setup is still needed. "}Meta calling eligibility is required. Incoming calls only; telephone transfer and keypad tools are not supported here.</p>}
    </section>;
  })}</div><div className="wa-actions"><button disabled={busy || !status.connected} onClick={() => void save()}>{busy ? "Saving…" : "Save agent settings"}</button>{notice && <span role="status">{notice}</span>}{error && <span role="alert">{error}</span>}</div></div>;
}
