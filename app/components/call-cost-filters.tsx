"use client";
import { scopedFetch } from "@/app/components/api";
import { useEffect, useRef, useState } from "react";
import type { AgentConfig, CallRecord } from "@/lib/types";
import { callCostCsvHeader, callCostCsvRow, type CallCostTotals } from "@/lib/call-cost-report";
import { api } from "./api";
export function CallCostFilters({ agents, query, onChange }: { agents: AgentConfig[]; query: string; onChange(query: string): void }) {
 const [totals, setTotals] = useState<CallCostTotals>();
 const [error, setError] = useState("");
 const [exporting, setExporting] = useState(false);
 const [exportStatus, setExportStatus] = useState("");
 const controller = useRef<AbortController | null>(null);
 const params = new URLSearchParams(query);
 function set(key: string, value: string) {
  const next = new URLSearchParams(query);
  if (value) next.set(key, value); else next.delete(key);
  onChange(next.toString());
 }
 useEffect(() => {
  let disposed = false;
  const load = async () => {
   try { const result = await api<CallCostTotals>(`/call-cost-summary?${query}`); if (!disposed) { setTotals(result); setError(""); } }
   catch { if (!disposed) setError("Cost totals are unavailable."); }
  };
  setTotals(undefined); void load();
  const timer = setInterval(() => void load(), 30000);
  return () => { disposed = true; clearInterval(timer); };
 }, [query]);
 useEffect(() => () => controller.current?.abort(), []);
 async function download() {
  if (controller.current) return;
  const abort = new AbortController(); controller.current = abort;
  setExporting(true); setExportStatus("Exporting matching calls…");
  try {
   const rows = [callCostCsvHeader]; let cursor = "", count = 0;
   const seen = new Set<string>();
   do {
    const search = new URLSearchParams(query); search.set("limit", "100");
    if (cursor) search.set("cursor", cursor);
    const response = await scopedFetch(`/api/backend/calls?${search}`, { signal: abort.signal, cache: "no-store" });
    if (!response.ok) throw new Error("Cannot export call costs.");
    const calls = await response.json() as CallRecord[];
    for (const call of calls) {
     if (seen.has(call.sid)) continue;
     seen.add(call.sid); count++;
     if (count > 50000) throw new Error("More than 50,000 calls match. Narrow the date or assistant filters and retry.");
     rows.push(callCostCsvRow(call));
    }
    const next = response.headers.get("X-Next-Cursor") ?? "";
    if (next && next === cursor) throw new Error("Export pagination did not advance.");
    cursor = next; setExportStatus(`Exporting ${count} calls…`);
   } while (cursor);
   abort.signal.throwIfAborted();
   const url = URL.createObjectURL(new Blob(rows, { type: "text/csv;charset=utf-8" }));
   const link = document.createElement("a"); link.href = url; link.download = `call-costs-${new Date().toISOString().slice(0, 10)}.csv`; link.click();
   setTimeout(() => URL.revokeObjectURL(url), 1000);
   setExportStatus(`Exported ${count} calls. Costs reflect observations during export; pending charges may change.`);
  } catch (err) { setExportStatus(abort.signal.aborted ? "Export cancelled." : err instanceof Error ? err.message : "Export failed."); }
  finally { controller.current = null; setExporting(false); }
 }
 return <div aria-label="Call cost reporting">
  <div className="row">
   <label>Filter assistant<select aria-label="Filter assistant" value={params.get("assistantId") ?? ""} onChange={e => set("assistantId", e.target.value)}><option value="">All assistants</option>{agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}</select></label>
   <label>Filter voice mode<select aria-label="Filter voice mode" value={params.get("voiceMode") ?? ""} onChange={e => set("voiceMode", e.target.value)}><option value="">All modes</option><option value="classic">Classic</option><option value="live">Live</option></select></label>
   <label>Filter call status<select aria-label="Filter call status" value={params.get("status") ?? ""} onChange={e => set("status", e.target.value)}><option value="">All statuses</option>{["initiating", "ringing", "connected", "in-progress", "completed", "failed"].map(s => <option key={s}>{s}</option>)}</select></label>
   <label>Filter cost status<select aria-label="Filter cost status" value={params.get("costStatus") ?? ""} onChange={e => set("costStatus", e.target.value)}><option value="">All costs</option>{["pending", "incomplete", "estimated", "final"].map(s => <option key={s}>{s}</option>)}</select></label>
  </div>
  <div className="row">
   <label>From (UTC)<input type="date" value={params.get("from")?.slice(0, 10) ?? ""} onChange={e => set("from", e.target.value ? `${e.target.value}T00:00:00.000Z` : "")} /></label>
   <label>Before (UTC)<input type="date" value={params.get("to")?.slice(0, 10) ?? ""} onChange={e => set("to", e.target.value ? `${e.target.value}T00:00:00.000Z` : "")} /></label>
   <button type="button" disabled={exporting} onClick={() => void download()}>Export matching costs CSV</button>
   {exporting && <button type="button" onClick={() => controller.current?.abort()}>Cancel export</button>}
  </div>
  {error && <p role="alert">{error}</p>}
  {totals && <p>{totals.calls.toLocaleString()} matching calls · Known subtotal ${totals.knownSubtotalUsd.toFixed(4)} USD · {totals.pendingCalls} pending · {totals.incompleteCalls} incomplete. Unknown charges are excluded.</p>}
  {exportStatus && <p role="status">{exportStatus}</p>}
 </div>;
}
