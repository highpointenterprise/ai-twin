interface Selection { kind: "call" | "request"; id: string }
interface Leg { sid: string; counts: { events: number; transcript: number } }
interface Detail { request: unknown; legs: Leg[] }
interface Row { id: string; at: number; droppedWrites?: number }
interface Page { rows: Row[]; nextCursor: string | null }

export async function writeCallExport(
  selected: Selection[], filter: { assistantId?: string; limit?: number; sid?: string },
  read: <T>(path: string) => Promise<T>, write: (chunk: string) => Promise<void>,
  progress: (index: number, count: number) => void, signal: AbortSignal,
) {
  const line = (value: unknown) => JSON.stringify(value) + "\n";
  let errors = 0;
  await write(line({ type: "export", schemaVersion: 1, exportedAt: new Date().toISOString(), filter,
    selected: selected.length, traceOrder: "newest first within each leg and stream", traceCompleteness: "unverified" }));
  for (const [index, selection] of selected.entries()) {
    signal.throwIfAborted();
    progress(index + 1, selected.length);
    const ref = { id: selection.id, kind: selection.kind };
    let detail: Detail;
    try { detail = await read<Detail>(selection.kind + "/" + encodeURIComponent(selection.id)); }
    catch {
      signal.throwIfAborted();
      await write(line({ type: "error", ...ref, message: "Call detail unavailable" }));
      errors++;
      continue;
    }
    await write(line({ type: "call", ...ref, ...detail }));
    for (const leg of detail.legs) {
      for (const stream of ["events", "transcript"] as const) {
        let cursor: string | null = null, count = 0, lostWrites = false;
        let last: Row | undefined;
        try {
          do {
            const path = "call/" + encodeURIComponent(leg.sid) + "/" + stream;
            const page: Page = await read<Page>(path + (cursor ? "?cursor=" + encodeURIComponent(cursor) : ""));
            if (!Array.isArray(page.rows) || page.nextCursor !== null &&
              (typeof page.nextCursor !== "string" || !page.rows.length || page.nextCursor === cursor))
              throw new Error("Invalid cursor");
            const lines = [];
            for (const row of page.rows) {
              if (!row.id.startsWith(leg.sid + ":") || !Number.isFinite(row.at) ||
                last && (row.at > last.at || row.at === last.at && row.id >= last.id))
                throw new Error("Invalid row order");
              last = row;
              lostWrites ||= !!row.droppedWrites;
              lines.push(line({ type: stream === "events" ? "event" : "transcript", callId: selection.id, sid: leg.sid, row }));
            }
            await write(lines.join(""));
            count += lines.length;
            cursor = page.nextCursor;
          } while (cursor);
          if (count !== leg.counts[stream] || lostWrites) throw new Error("Capture gap");
        } catch {
          signal.throwIfAborted();
          errors++;
          await write(line({ type: "error", ...ref, sid: leg.sid, stream, expected: leg.counts[stream], exported: count,
            message: "Evidence was unavailable, changed during export, or contains a trace gap." }));
        }
      }
    }
  }
  await write(line({ type: "export-end", selected: selected.length, errors, status: errors ? "incomplete" : "all-persisted-pages-read" }));
  return errors;
}
