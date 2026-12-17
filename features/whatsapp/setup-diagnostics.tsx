"use client";
import { useState } from "react";
import { api } from "@/app/components/api";
import type { WhatsAppStatus } from "@/lib/whatsapp";

export function WhatsAppSetupDiagnosticsPanel({ status, onChange }: {
  status: WhatsAppStatus; onChange(value: WhatsAppStatus): void;
}) {
  const [busy, setBusy] = useState(false), [message, setMessage] = useState("");
  const diagnostics = status.setupDiagnostics;
  async function refresh() {
    setBusy(true); setMessage("");
    try {
      onChange(await api<WhatsAppStatus>("/whatsapp/status"));
      setMessage("Checked the running backend again.");
    } catch {
      setMessage("Status request failed. The checks below are from the last successful response. Check backend availability and sign-in, then retry.");
    } finally { setBusy(false); }
  }
  async function copy() {
    const report = { platformReady: status.platformReady, callingTransportReady: status.callingTransportReady,
      diagnostics: diagnostics ?? "Backend does not provide detailed diagnostics. Deploy the updated backend." };
    try { await navigator.clipboard.writeText(JSON.stringify(report, null, 2)); setMessage("Diagnostics copied. Secret values are not included."); }
    catch { setMessage("Clipboard unavailable. You can select and copy the checks below."); }
  }
  return <section className="surface wa-card" aria-label="Setup diagnostics">
    <h2>Setup diagnostics</h2>
    <p role="status">{status.platformReady ? "Meta connection setup is ready." : "Meta connection is blocked by backend configuration."}</p>
    <p className="wa-small">These checks describe settings loaded by the running backend. Saving values in AWS Secrets Manager alone does not load them into ECS; the task must reference them and be redeployed.</p>
    {diagnostics ? <>
      <p className="wa-small">Last checked: <time dateTime={diagnostics.checkedAt}>{diagnostics.checkedAt}</time></p>
      <ul>{diagnostics.checks.map(check => <li key={check.name}>
        <strong>{check.ok ? "OK" : check.scope === "connection" ? "BLOCKED" : "VOICE WARNING"} · {check.name}</strong> — {check.message}
      </li>)}</ul>
    </> : <p>The backend does not provide detailed checks yet. Deploy the updated backend to see individual missing settings.</p>}
    <p className="wa-small">Loaded settings do not verify Meta approval, webhook delivery, credentials, or audio connectivity. Temporary TURN credentials may expire.</p>
    <button className="quiet" disabled={busy} onClick={() => void refresh()}>{busy ? "Checking…" : "Refresh diagnostics"}</button>{" "}
    <button className="quiet" onClick={() => void copy()}>Copy diagnostics</button>
    {message && <p role="status">{message}</p>}
  </section>;
}
