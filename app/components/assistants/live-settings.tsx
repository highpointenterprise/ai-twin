"use client";
import { useEffect, useState } from "react";
import type { AgentInput } from "@/lib/types";
import type { liveSettings } from "@/server/voice/settings";
import { api } from "../api";
type Registry = ReturnType<typeof liveSettings>;
export function LiveSettings({ value, onChange }: { value: AgentInput; onChange(value: AgentInput): void }) {
 const [registry, setRegistry] = useState<Registry>();
 const [error, setError] = useState("");
 const [attempt, setAttempt] = useState(0);
 useEffect(() => {
  if (value.voiceMode !== "live") return;
  let active = true; setError("");
  void api<Registry>("/live/settings").then(result => { if (active) setRegistry(result); }).catch(() => { if (active) setError("Cannot load Live settings."); });
  return () => { active = false; };
 }, [value.voiceMode, attempt]);
 return <section className="assistant-card" aria-label="Voice mode settings">
  <label>Voice mode<select aria-label="Voice mode" value={value.voiceMode ?? "classic"} onChange={event => onChange({ ...value, voiceMode: event.target.value as AgentInput["voiceMode"] })}>
   <option value="classic">Classic</option><option value="live">Live</option>
  </select></label>
  {value.voiceMode === "live" && <>
   {error && <p role="alert">{error} <button type="button" onClick={() => setAttempt(n => n + 1)}>Retry</button></p>}
   {!registry && !error && <p role="status">Loading Live settings…</p>}
   {registry && <>
    <div className="settings-grid">{registry.settings.map(field => {
     const key = field.key as keyof AgentInput["liveConfig"];
     const current = value.liveConfig[key];
     const update = (next: string | number | boolean) => onChange({ ...value, liveConfig: { ...value.liveConfig, [key]: next } });
     return <label key={key}>{field.label}
      {field.type === "select" ? <select aria-label={field.label} value={String(current)} onChange={event => update(event.target.value)}>{field.options?.map(option => <option key={option} value={option}>{option}</option>)}</select>
       : field.type === "boolean" ? <input aria-label={field.label} type="checkbox" checked={Boolean(current)} onChange={event => update(event.target.checked)} />
       : field.type === "number" ? <input aria-label={field.label} type="number" required min={field.min} max={field.max} step={field.step} value={Number(current)} onChange={event => { if (event.target.value !== "") update(Number(event.target.value)); }} />
       : <input aria-label={field.label} required maxLength={field.maxLength} value={String(current)} onChange={event => update(event.target.value)} />}
      <small>{field.help}</small>
     </label>;
    })}</div>
    <details open><summary>Differences from Classic</summary><ul>{registry.differences.map(text => <li key={text}>{text}</li>)}</ul><p>Registry version: {registry.version}. Voice preview is unavailable for this mode.</p></details>
   </>}
  </>}
 </section>;
}
