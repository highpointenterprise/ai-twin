"use client";
import { scopedFetch } from "@/app/components/api";
import { useEffect, useRef, useState } from "react";
import type { AgentConfig } from "../../lib/types";
import { writeCallExport } from "../../lib/dashboard-call-export";

type Picker = (options: { suggestedName: string }) => Promise<FileSystemFileHandle>;
export function CallExport({ agents, selected }: { agents: AgentConfig[]; selected: string }) {
  const [assistantId, setAssistantId] = useState("");
  const [count, setCount] = useState("100");
  const [status, setStatus] = useState("");
  const [busy, setBusy] = useState(false);
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function download(single: boolean) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    let file: FileSystemWritableFileStream | undefined;
    const chunks: Blob[] = [];
    const name = "call-logs-" + new Date().toISOString().replace(/[:.]/g, "-") + ".jsonl";
    setBusy(true);
    setStatus("Preparing download…");
    try {
      const browser = window as Window & { showSaveFilePicker?: Picker };
      const handle = await browser.showSaveFilePicker?.({ suggestedName: name });
      const read = async <T,>(path: string): Promise<T> => {
        const response = await scopedFetch("/api/backend/call-exports" + path, { signal, cache: "no-store" });
        if (!response.ok) throw new Error("Could not read call logs (HTTP " + response.status + ").");
        return response.json();
      };
      const filter = single ? { sid: selected } : { assistantId: assistantId || undefined, limit: Number(count) };
      const query = new URLSearchParams({ limit: count });
      if (assistantId) query.set("assistantId", assistantId);
      const selection = single ? [{ kind: "call" as const, id: selected }] :
        await read<{ kind: "call" | "request"; id: string }[]>("?" + query);
      if (!selection.length) { setStatus("No finished calls match this selection."); return; }
      file = await handle?.createWritable();
      const errors = await writeCallExport(selection, filter, path => read("/" + path), async chunk => {
        signal.throwIfAborted();
        if (file) await file.write(chunk);
        else if (chunk) chunks.push(new Blob([chunk]));
      }, (i, n) => setStatus(`Exporting call ${i} of ${n}…`), signal);
      if (file) { await file.close(); file = undefined; }
      else {
        const url = URL.createObjectURL(new Blob(chunks, { type: "application/x-ndjson" }));
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 60_000);
      }
      setStatus(errors ? `Downloaded with ${errors} evidence gaps. See the error records in the file.` :
        `Exported logs for ${selection.length} ${selection.length === 1 ? "call" : "calls"}.`);
    } catch (error) {
      setStatus(signal.aborted || (error instanceof DOMException && error.name === "AbortError") ? "Export cancelled." :
        error instanceof Error ? error.message : "Export failed.");
    } finally {
      if (file) await file.abort().catch(() => {});
      active.current = null;
      setBusy(false);
    }
  }
  return <section aria-labelledby="export-call-title">
    <h3 id="export-call-title">Export call logs</h3>
    <form onSubmit={e => { e.preventDefault(); void download(false); }}>
      <div className="row">
        <label>Assistant to export<select value={assistantId} disabled={busy} onChange={e => setAssistantId(e.target.value)}>
          <option value="">All assistants</option>
          {agents.map(a => <option key={a.id} value={a.id}>{a.name}</option>)}
        </select></label>
        <label>Most recent finished calls<input type="number" min="1" max="1000" required value={count} disabled={busy} onChange={e => setCount(e.target.value)} /></label>
      </div>
      <div className="action-row">
        <button type="submit" disabled={busy}>Download call logs</button>
        {selected && <button type="button" disabled={busy} onClick={() => void download(true)}>Export selected call only</button>}
        {busy && <button type="button" onClick={() => active.current?.abort()}>Cancel export</button>}
      </div>
    </form>
    {status && <p role="status">{status}</p>}
  </section>;
}
