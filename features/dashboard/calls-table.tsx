"use client";
import { useState } from "react";
import { DataState } from "@/components/ui/page-layout";
import type { OverviewCall } from "./mock-data";

const columns = [
  { key: "contact", name: "Contact" }, { key: "assistant", name: "Assistant" },
  { key: "outcome", name: "Outcome" }, { key: "duration", name: "Duration" },
] as const;
type Key = (typeof columns)[number]["key"];
const pageSize = 5;

export function CallsTable({ calls, onOpenCalls }: { calls: readonly OverviewCall[]; onOpenCalls: () => void }) {
  const [query, setQuery] = useState("");
  const [outcome, setOutcome] = useState("");
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState<{ key: Key; descending: boolean } | null>(null);
  const [hidden, setHidden] = useState<Key[]>([]);
  const visible = columns.filter((column) => !hidden.includes(column.key));
  const term = query.trim().toLowerCase();
  const rows = calls.filter((call) => (!outcome || call.outcome === outcome) && [call.contact, call.assistant, call.id].some((value) => value.toLowerCase().includes(term)));
  if (sort) rows.sort((a, b) => {
    const first = a[sort.key], second = b[sort.key];
    const order = typeof first === "number" && typeof second === "number" ? first - second : String(first).localeCompare(String(second));
    return sort.descending ? -order : order;
  });
  const start = page * pageSize;
  return <section className="surface overview-table" aria-labelledby="calls-title">
    <header className="section-head"><h2 id="calls-title">Recent calls</h2><div className="action-row">
      <input aria-label="Search calls" type="search" placeholder="Search calls…" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
      <select aria-label="Filter by outcome" value={outcome} onChange={(event) => { setOutcome(event.target.value); setPage(0); }}><option value="">All outcomes</option>{[...new Set(calls.map((call) => call.outcome))].map((value) => <option key={value}>{value}</option>)}</select>
      <details className="toolbar-popover"><summary>Columns</summary><div className="surface popover-content">{columns.map(({ key, name }) => <label className="checkbox" key={key}>
        <input type="checkbox" checked={!hidden.includes(key)} disabled={visible.length === 1 && !hidden.includes(key)} onChange={() => setHidden((current) => current.includes(key) ? current.filter((value) => value !== key) : [...current, key])} />{name}
      </label>)}</div></details>
    </div></header>
    {rows.length > 0 ? <div className="table-scroll" tabIndex={0} role="region" aria-label="Recent calls table"><table><thead><tr>{visible.map(({ key, name }) => <th scope="col" key={key} aria-sort={sort?.key === key ? sort.descending ? "descending" : "ascending" : undefined}><button type="button" className="quiet" onClick={() => { setSort({ key, descending: sort?.key === key && !sort.descending }); setPage(0); }}>{name} <span aria-hidden="true">{sort?.key === key ? sort.descending ? "↓" : "↑" : "↕"}</span></button></th>)}</tr></thead>
      <tbody>{rows.slice(start, start + pageSize).map((row) => <tr key={row.id}>{visible.map(({ key }) => <td key={key}>{key === "duration" ? `${Math.floor(row.duration / 60)}m ${row.duration % 60}s` : key === "outcome" ? <span className="status-pill">{row.outcome}</span> : row[key]}</td>)}</tr>)}</tbody></table></div>
      : calls.length
        ? <DataState message="No calls match your search." action="Clear filters" onAction={() => { setQuery(""); setOutcome(""); setPage(0); }} />
        : <DataState message="Recent calls will appear here." action="Open calls" onAction={onOpenCalls} />}
    {rows.length > 0 && <footer className="table-footer"><p aria-live="polite">{start + 1}–{Math.min(start + pageSize, rows.length)} of {rows.length} calls</p><div className="action-row"><button className="quiet" disabled={page === 0} onClick={() => setPage(page - 1)}>Previous</button><button className="quiet" disabled={start + pageSize >= rows.length} onClick={() => setPage(page + 1)}>Next</button></div></footer>}
  </section>;
}
