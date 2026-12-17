"use client";
import { useEffect, useState } from "react";
import type { AgentInput } from "@/lib/types";
import type { liveSettings } from "@/server/voice/settings";
import { api } from "../api";
type Registry = ReturnType<typeof liveSettings>;
export function LiveSettings({ value, onChange, settingsReadOnly = false, promptsReadOnly = false }: { settingsReadOnly?: boolean; promptsReadOnly?: boolean; value: AgentInput; onChange(value: AgentInput): void }) {
 const [models, setModels] = useState<string[]>([]);
 const [registry, setRegistry] = useState<Registry>();
 const [error, setError] = useState("");
 const [attempt, setAttempt] = useState(0);
 useEffect(() => {
  if (value.voiceMode !== "live") return;
  let active = true; setError("");
  void api<{ models: string[] }>("/live/reasoner-models").then(result => { if (active) setModels(result.models); }).catch(() => {});
  void api<Registry>("/live/settings").then(result => { if (active) setRegistry(result); }).catch(() => { if (active) setError("Cannot load Live settings."); });
  return () => { active = false; };
 }, [value.voiceMode, attempt]);
 return <section className="assistant-card" aria-label="Voice mode settings">
  <label>Voice mode<select disabled={settingsReadOnly} aria-label="Voice mode" value={value.voiceMode ?? "classic"} onChange={event => onChange({ ...value, voiceMode: event.target.value as AgentInput["voiceMode"] })}>
   <option value="classic">Classic</option><option value="live">Live</option>
  </select></label>
  {value.voiceMode === "live" && <>
   {error && <p role="alert">{error} <button type="button" onClick={() => setAttempt(n => n + 1)}>Retry</button></p>}
   {!registry && !error && <p role="status">Loading Live settings…</p>}
   {registry && <div className="live-editor-layout">
    <div className="live-prompt-fields">
     {(["speakerPrompt", "reasonerPrompt"] as const).map(key => <label key={key}>{key === "speakerPrompt" ? "Speaker prompt" : "Reasoner prompt"}
      <textarea disabled={promptsReadOnly} aria-label={key === "speakerPrompt" ? "Speaker prompt" : "Reasoner prompt"} rows={12} maxLength={16000} value={value.liveConfig[key]} placeholder={value.systemPrompt} onChange={event => onChange({ ...value, liveConfig: { ...value.liveConfig, [key]: event.target.value } })} />
      <small>{key === "speakerPrompt" ? "Role, conversation goals, delivery and how to respond to callers." : "Business rules, reasoning, factual context and tool decisions."} Empty overrides inherit the saved system prompt.</small>
     </label>)}
    </div><aside aria-label="Live model settings">
    <fieldset disabled={settingsReadOnly} className="settings-grid">{registry.settings.map(field => {
     const key = field.key as keyof AgentInput["liveConfig"];
     const current = value.liveConfig[key];
     const update = (next: string | number | boolean) => onChange({ ...value, liveConfig: { ...value.liveConfig, [key]: next } });
     return <div key={key}><label>{field.label}
      {field.type === "select" ? <select aria-label={field.label} value={String(current)} onChange={event => update(event.target.value)}>{field.options?.map(option => <option key={option} value={option}>{option}</option>)}</select>
       : field.type === "boolean" ? <input aria-label={field.label} type="checkbox" checked={Boolean(current)} onChange={event => update(event.target.checked)} />
       : field.type === "number" ? <input aria-label={field.label} type="number" required min={field.min} max={field.max} step={field.step} value={Number(current)} onChange={event => { if (event.target.value !== "") update(Number(event.target.value)); }} />
       : <input list={key === "backendModel" ? "live-reasoner-models" : undefined} aria-label={field.label} required maxLength={field.maxLength} value={String(current)} onChange={event => update(event.target.value)} />}
      <small>{field.help}</small>
     </label>{key === "voice" && <LiveOpening value={value} onChange={onChange} />}</div>;
    })}</fieldset>
    <datalist id="live-reasoner-models">{models.map(model => <option key={model} value={model} />)}</datalist>
    </aside></div>}
   {registry && <>
    <details open><summary>Differences from Classic</summary><ul>{registry.differences.map(text => <li key={text}>{text}</li>)}</ul><p>Registry version: {registry.version}. Voice preview is unavailable for this mode.</p></details>
   </>}
  </>}
 </section>;
}

function LiveOpening({ value, onChange }: { value: AgentInput; onChange(value: AgentInput): void }) {
 return <div className="live-opening"><label>First message mode<select aria-label="First message mode" value={value.firstMessageMode} onChange={e => onChange({ ...value, firstMessageMode: e.target.value as AgentInput["firstMessageMode"] })}>
  <option value="assistant-speaks-first">Assistant speaks first</option><option value="assistant-waits-for-user">Wait for caller</option><option value="assistant-speaks-first-with-model-generated-message">Generate opening from prompts</option>
 </select></label>{value.firstMessageMode === "assistant-speaks-first" && <label>Opening message<textarea aria-label="Opening message" rows={4} maxLength={1500} required value={value.firstMessage} onChange={e => onChange({ ...value, firstMessage: e.target.value })} /></label>}</div>;
}
