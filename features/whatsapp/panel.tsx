"use client";
import { useEffect, useRef, useState } from "react";
import { api } from "@/app/components/api";
import { LoadingBlock, PageLayout } from "@/components/ui/page-layout";
import { whatsappCapabilities, whatsappDocs, whatsappGuide, type WhatsAppStatus } from "@/lib/whatsapp";
import { WhatsAppConnection } from "./connection";
import { WhatsAppAgents } from "./agents";
import { WhatsAppHistory, WhatsAppInbox } from "./inbox";
import { WhatsAppResources } from "./resources";
import "./whatsapp.css";
export function WhatsAppPanel() {
  const [status, setStatus] = useState<WhatsAppStatus>(), [error, setError] = useState(""), [attempt, setAttempt] = useState(0), [guide, setGuide] = useState(false), [step, setStep] = useState(0), [saving, setSaving] = useState(false), [tab, setTab] = useState("Agents");
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    let active = true; setError("");
    void api<WhatsAppStatus>("/whatsapp/status").then(v => { if (active) { setStatus(v); setStep(v.guideStep); setGuide(!v.guideCompletedAt); } }).catch(e => { if (active) setError(e instanceof Error ? e.message : "Could not load WhatsApp."); });
    return () => { active = false; };
  }, [attempt]);
  useEffect(() => { if (guide) heading.current?.focus(); }, [step, guide]);
  async function progress(next: number, complete = false) {
    setSaving(true); setError("");
    try { await api("/whatsapp/guide", "PUT", { step: next, complete }); setStep(next); if (complete) { setGuide(false); setStatus(v => v && { ...v, guideCompletedAt: new Date().toISOString() }); } }
    catch { setError("Guide progress could not be saved. Please try again."); }
    finally { setSaving(false); }
  }
  return <PageLayout title="WhatsApp Agent" description="One connection. Two ways to be there for your customers." actions={<button className="quiet" disabled={!status} onClick={() => { setStep(0); setGuide(true); }}>Show setup guide</button>}><div className="wa-panel">
    {error && <div role="alert" className="surface wa-card">{error} <button className="quiet" onClick={() => setAttempt(v => v + 1)}>Refresh status</button></div>}
    {!status && !error && <LoadingBlock label="Loading WhatsApp…" />}
    {status && <>
      {guide && <section className="surface wa-guide" aria-label="WhatsApp setup guide"><aside><span className="eyebrow">YOUR FIRST CONVERSATION</span><h2>A little setup.<br />A closer connection.</h2><p className="muted">A guided path for your business. Progress is saved to your workspace; reopen this guide anytime.</p><ol>{whatsappGuide.map((item, i) => <li key={item.title} aria-current={step === i ? "step" : undefined}><span>{i + 1}</span>{item.title}</li>)}</ol></aside><div className="wa-guide-content"><p className="wa-small">STEP {step + 1} OF {whatsappGuide.length}</p><h2 tabIndex={-1} ref={heading}>{whatsappGuide[step].title}</h2><p>{whatsappGuide[step].text}</p><a href={whatsappDocs + whatsappGuide[step].path} target="_blank" rel="noreferrer">Read Meta’s requirements ↗</a><div className="wa-actions"><button className="quiet" disabled={saving || step === 0} onClick={() => void progress(step - 1)}>Back</button><button disabled={saving} onClick={() => void progress(Math.min(step + 1, whatsappGuide.length - 1), step === whatsappGuide.length - 1)}>{saving ? "Saving…" : step === whatsappGuide.length - 1 ? "Finish guide" : "Continue"}</button></div><button className="quiet wa-dismiss" disabled={saving} onClick={() => void progress(whatsappGuide.length - 1, true)}>Dismiss for now</button></div></section>}
      {!status.platformReady && <details className="surface wa-card wa-setup"><summary>Platform setup needed · for the platform administrator</summary><ol><li>Create a Meta business app and add WhatsApp plus Facebook Login for Business. Verify the platform business.</li><li>Create an Embedded Signup configuration with the appropriate WhatsApp messaging and management permissions. Add your frontend domains to Meta’s allowed domains.</li><li>Configure the backend variables <code>META_APP_ID</code>, <code>META_APP_SECRET</code>, <code>META_WHATSAPP_CONFIG_ID</code>, and a random <code>META_WEBHOOK_VERIFY_TOKEN</code> of at least 32 characters in your secret store.</li><li>Set the app webhook to your backend’s <code>/whatsapp/events</code> endpoint, using that verification token. Subscribe to <code>messages</code> and <code>calls</code>.</li><li>Complete Meta’s required App Review, advanced access and Tech Provider steps before onboarding external customers. Put the app in Live mode only after approval.</li><li>For incoming calls, configure a TURN relay using <code>WHATSAPP_TURN_URL</code>, <code>WHATSAPP_TURN_USERNAME</code>, and <code>WHATSAPP_TURN_CREDENTIAL</code>. Verify real audio in both modes before enabling clients.</li></ol><p className="wa-small">Customers use the guided Meta connection; they do not need to create their own developer app. Never paste API secrets into this dashboard or chat.</p></details>}
      <WhatsAppConnection status={status} onChange={setStatus} />
      <div className="wa-tabs" role="tablist" aria-label="WhatsApp sections">{["Agents", "Inbox", "Business tools", "Activity", "Features & eligibility"].map(name => <button key={name} id={`wa-tab-${name}`} role="tab" aria-selected={tab === name} aria-controls="wa-content" onClick={() => setTab(name)}>{name}</button>)}</div>
      <div id="wa-content" role="tabpanel" aria-labelledby={`wa-tab-${tab}`} className="wa-content">
        {tab === "Agents" && <WhatsAppAgents status={status} onChange={setStatus} />}
        {tab === "Inbox" && <WhatsAppInbox connected={status.connected} />}
        {tab === "Business tools" && <WhatsAppResources connected={status.connected} />}
        {tab === "Activity" && <><WhatsAppHistory path="activity" title="Text agent activity" /><WhatsAppHistory path="calls" title="WhatsApp calls" /></>}
        {tab === "Features & eligibility" && <section className="surface wa-card"><h2>Know what your account can do.</h2><p className="muted">This catalog distinguishes implemented features from additional Meta setup and unavailable capabilities. Eligibility is account- and country-specific.</p><div className="wa-history">{whatsappCapabilities.map(([name, availability, note]) => <details key={name}><summary><span>{name}</span><span className="wa-small">{availability}</span></summary><p>{note}</p></details>)}</div><p className="wa-small">Reviewed December 14, 2026. Meta can change eligibility. Production calling currently requires a daily messaging limit of at least 2,000 unique recipients; test numbers have different rules. <a href={whatsappDocs + "/calling"} target="_blank" rel="noreferrer">Check current requirements ↗</a></p></section>}
      </div>
    </>}
  </div></PageLayout>;
}
