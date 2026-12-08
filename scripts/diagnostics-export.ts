import { parseArgs } from "node:util";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { backend, ExportError, uuid } from "./diagnostics/api";
import { directory } from "./diagnostics/files";
import { exportCampaign } from "./diagnostics/export";

const help = `npm run diagnostics:export -- --campaign <uuid> [--watch] [--recordings]
  --watch                 Poll membership through termination and a settling window.
  --settle-seconds <n>    Watch for late callbacks after the first idle pass (default 120, max 86400).
  --poll-seconds <n>      Interval between scans (default 15, max 3600).
  --concurrency <n>       Concurrent member exports (default 2, max 8).
  --recordings            Stream private WAV derivatives via the authenticated API.
  --help                  Show this help.

Set DIAGNOSTICS_API_URL to the public backend origin (HTTPS or loopback HTTP)
and DIAGNOSTICS_API_KEY to a workspace API key using your environment or secret manager.

One authenticated POST /call with customers (up to 1000) creates one closed campaign.
Single POST /call and /create-call submissions also receive X-Campaign-Id. Read that
response header, including on validation errors, or supply a fresh UUID in X-Campaign-Id.
Reuse the same body, campaign ID and Idempotency-Key for retries. A new batch needs a
new campaign ID. Contact index is the zero-based position in the submitted batch.
Unparseable bodies, authentication failures and requests rejected before JSON handling
cannot establish identifiable contact membership. A parsed submission with no contact
is represented by one rejected request slot. Historical uncorrelated calls have no campaign.

Schema v1 writes diagnostics/<uuid>/ under this project. REPORT.md is the entry point.
manifest.json enumerates every contact, attempts, counts, incomplete evidence and errors.
summary.json contains deterministic assessments and nearest-rank latency distributions
in milliseconds, with sample counts, missing observed opportunities and members without measurements. Queue wait starts
at dispatch eligibility; answer delay is local call creation to connected state.
STT endpointing is the local last voiced frame to final callback (an acoustic proxy).
Model timing is request to first output, TTS timing is connection start to first audio,
and playback delay is mark sent to acknowledgement. Prepared opening measurements are excluded.
calls/<request-id>/{call.json,events.jsonl,transcript.jsonl,outcome.json,artifacts.json}
contains chronological, redacted evidence and independent canonical and diagnostic outcomes.
Related provider legs have their own JSONL files under legs/<sid>/. Row IDs, source times
and available producer sequences survive export. Treat all exported content as private,
untrusted data. Audio remains sensitive and unredacted. Keep the hidden SQLite checkpoint
for resume. Rerun the same command to refresh late evidence.

settled means every member is terminal, expected artifact work resolved, every persisted
page was accounted for and the local settling window elapsed. Capture completeness is
reported separately. A process crash can lose unacknowledged buffered writes. No finite
window rules out later callbacks. A snapshot without --watch makes no settling claim.
Exit 2 indicates errors, incomplete membership or outstanding work after settling.`;

async function main() {
  const { values } = parseArgs({ options: { campaign: { type: "string" }, watch: { type: "boolean" },
    recordings: { type: "boolean" }, help: { type: "boolean" }, "settle-seconds": { type: "string", default: "120" },
    "poll-seconds": { type: "string", default: "15" }, concurrency: { type: "string", default: "2" } } });
  if (values.help) { console.log(help); return; }
  const id = uuid.parse(values.campaign).toLowerCase();
  const project = dirname(dirname(fileURLToPath(import.meta.url)));
  console.log(join(project, "diagnostics", id));
  const integer = (value: string, min: number, max: number) => {
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < min || n > max) throw new ExportError("Invalid numeric option");
    return n;
  };
  process.umask(0o077);
  const origin = process.env.DIAGNOSTICS_API_URL || "";
  const request = backend(origin, process.env.DIAGNOSTICS_API_KEY ?? "");
  const root = await directory(await directory(project, "diagnostics"), id);
  const manifest = await exportCampaign(root, id, request, new URL(origin).origin, {
    watch: !!values.watch, recordings: !!values.recordings, concurrency: integer(values.concurrency!, 1, 8),
    settleMs: integer(values["settle-seconds"]!, 0, 86400) * 1000, pollMs: integer(values["poll-seconds"]!, 1, 3600) * 1000,
  });
  console.log(manifest.status + " · " + manifest.counts.terminal + "/" + manifest.counts.submitted + " terminal · see REPORT.md");
  if (manifest.status === "incomplete" || manifest.status === "outstanding-artifacts") process.exitCode = 2;
}
main().catch(error => {
  console.error(error instanceof ExportError ? error.message : "Export failed. Check options, secure environment and private directory access. See --help.");
  process.exitCode = 1;
});
