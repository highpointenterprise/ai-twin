import { createHash } from "node:crypto";
import { join } from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { Checkpoint } from "./checkpoint";
import { campaignSchema, memberSchema, ExportError, type EvidenceEvent, type Kind, type Member, type RequestApi } from "./api";
import { atomic, directory, json, regular } from "./files";
import { assess, metrics } from "./assessment";

export interface Options { watch: boolean; settleMs: number; pollMs: number; recordings: boolean; concurrency: number }
const kinds: Kind[] = ["events", "transcript"];
type Campaign = Pick<ReturnType<typeof campaignSchema.parse>, "count" | "id" | "orgId" | "revision" | "createdAt">;

async function exportMember(cache: Checkpoint, request: RequestApi, path: string, root: string, m: Member, recordings: boolean): Promise<Entry> {
  const dir = await directory(root, m.id);
  const digest = createHash("sha256").update(JSON.stringify([m, recordings])).digest("hex");
  const prior = cache.db.prepare("SELECT body FROM members WHERE ordinal=? AND json_extract(body,'$.snapshotDigest')=?").get(m.index, digest);
  if (prior) {
    const entry = JSON.parse(String(prior.body)) as Entry | Failed;
    if (!("error" in entry) && !entry.errors.length && await outputsPresent(dir, m, recordings)) return entry;
  }
  cache.db.prepare("UPDATE members SET body=json_remove(body,'$.snapshotDigest') WHERE ordinal=?").run(m.index);
  const downloadErrors: string[] = [];
  const incompleteStreams = new Set<string>();
  let eventCount = 0, transcriptCount = 0;
  for (const [i, leg] of m.legs.entries()) {
    const legDir = i === 0 ? dir : await directory(await directory(dir, "legs"), leg.sid);
    const prefix = path + "/" + leg.sid;
    for (const kind of kinds) {
      try {
        await cache.sync(request, prefix, leg.sid, kind, leg.counts[kind]);
      } catch (error) {
        incompleteStreams.add(leg.sid);
        const reason = error instanceof ExportError ? error.message : "Unable to retrieve evidence";
        downloadErrors.push(leg.sid + "/" + kind + ": " + reason);
      }
      const exported = Number(cache.db.prepare("SELECT count(*) n FROM rows WHERE sid=? AND kind=?").get(leg.sid, kind)?.n ?? 0);
      if (kind === "events") eventCount += exported;
      else transcriptCount += exported;
      function* lines() { for (const line of cache.rows(leg.sid, kind)) yield line + "\n"; }
      await atomic(join(legDir, kind + ".jsonl"), lines());
    }
    const recording = leg.artifacts.files.recording;
    if (recordings && recording) {
      const audio = join(legDir, "recording.wav");
      // Object size and immutable upload timestamp identify the downloaded derivative.
      const version = JSON.stringify([leg.sid, recording.createdAt, recording.size]);
      const saved = cache.db.prepare("SELECT 1 FROM audio WHERE version=?").get(version);
      if (!saved || (await regular(audio))?.size !== recording.size) {
        try {
          await request(prefix + "/recording", async res => {
            if (!res.body) throw new ExportError("Missing recording body");
            const stream = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
            async function* checkedAudio() {
              let bytes = 0;
              for await (const chunk of stream) {
                bytes += chunk.length;
                if (bytes > recording.size) throw new ExportError("Recording size changed");
                yield chunk;
              }
              if (bytes !== recording.size || !bytes) throw new ExportError("Incomplete recording download");
            }
            await atomic(audio, checkedAudio());
          });
          cache.db.prepare("INSERT OR IGNORE INTO audio VALUES(?)").run(version);
        } catch { downloadErrors.push("Recording download failed for " + leg.sid); }
      }
    }
  }
  if (!m.legs.length) for (const kind of kinds) await atomic(join(dir, kind + ".jsonl"), "");
  const db = cache.db;
  const insert = db.prepare("INSERT INTO latency VALUES(?,?,?)");
  db.exec("BEGIN");
  let assessment;
  try {
    db.prepare("DELETE FROM latency WHERE ordinal=?").run(m.index);
    assessment = assess(m, function* (sid) {
      for (const row of cache.rows(sid, "events")) yield JSON.parse(row) as EvidenceEvent;
    }, sid => incompleteStreams.has(sid) || cache.gaps(sid), (metric, ms) => insert.run(m.index, metric, ms));
    db.exec("COMMIT");
  } catch (error) { db.exec("ROLLBACK"); throw error; }
  const pending = m.legs.flatMap(l => l.artifacts.pending.map(p => l.sid + "/" + p));
  if (m.providerSid && !m.legs.length) pending.push("missing-call");
  await json(join(dir, "call.json"), m);
  await json(join(dir, "artifacts.json"), m.legs.map(l => ({ sid: l.sid, ...l.artifacts })));
  await json(join(dir, "outcome.json"), { canonical: m.legs.map(l => ({ sid: l.sid, outcome: l.outcome, endedReason: l.endedReason })), ...assessment });
  return { snapshotDigest: digest, id: m.id, index: m.index, phase: m.phase, admission: m.admission, attempts: m.attempts, revision: m.revision,
    providerSid: m.providerSid, terminal: m.terminal, eventCount, transcriptCount, traceCompleteness: assessment.traceCompleteness,
    gaps: assessment.gaps, pending, artifactsFinalized: m.terminal && !pending.length,
    missingSamples: assessment.missingSamples,
    reconciliation: m.legs.map(l => ({ sid: l.sid, recording: l.artifacts.recording, report: l.artifacts.report,
      billing: l.artifacts.billing, attempts: m.attempts })),
    assessment: assessment.assessment, errors: downloadErrors };
}
type Entry = {
  snapshotDigest: string; id: string; index: number; phase: string; admission: Member["admission"]; attempts: number; revision?: string | null;
  providerSid?: string | null; terminal: boolean; eventCount: number; transcriptCount: number; traceCompleteness: string;
  gaps: string[]; pending: string[]; artifactsFinalized: boolean; assessment: string; errors: string[];
  missingSamples: Record<string, number>; reconciliation: unknown[];
};
async function outputsPresent(dir: string, m: Member, recordings: boolean) {
  const required = ["call.json", "events.jsonl", "transcript.jsonl", "artifacts.json", "outcome.json"].map(name => join(dir, name));
  for (const [i, leg] of m.legs.entries()) {
    const sub = i ? await directory(await directory(dir, "legs"), leg.sid) : dir;
    if (i) required.push(join(sub, "events.jsonl"), join(sub, "transcript.jsonl"));
    if (recordings && leg.artifacts.files.recording &&
      (await regular(join(sub, "recording.wav")))?.size !== leg.artifacts.files.recording.size) return false;
  }
  for (const path of required) if (!await regular(path)) return false;
  return true;
}
type Failed = { index: number; error: string };
function* entries(cache: Checkpoint): Generator<Entry | Failed> {
  for (const row of cache.db.prepare("SELECT body FROM members ORDER BY ordinal").iterate()) yield JSON.parse(String(row.body));
}
function summarize(cache: Checkpoint, campaign: Campaign) {
  const counts = { submitted: campaign.count, accepted: 0, rejected: 0, unresolved: 0, queued: 0, active: 0, terminal: 0,
    attempts: 0, retries: 0, artifactsOutstanding: 0, errors: 0, evidenceIncomplete: 0, events: 0, transcript: 0 };
  const assessments: Record<string, number> = {};
  const missing = Object.fromEntries(metrics.map(metric => [metric, 0]));
  for (const m of entries(cache)) {
    if ("error" in m) { counts.errors++; counts.unresolved++; continue; }
    for (const metric of metrics) missing[metric] += m.missingSamples[metric];
    counts[m.admission]++;
    if (m.terminal) counts.terminal++;
    else if (m.phase === "queued" || m.phase === "scheduled") counts.queued++;
    else if (m.phase !== "unresolved" && !m.pending.includes("missing-call")) counts.active++;
    counts.attempts += m.attempts;
    counts.retries += Math.max(0, m.attempts - 1);
    if (!m.artifactsFinalized) counts.artifactsOutstanding++;
    if (m.gaps.length) counts.evidenceIncomplete++;
    if (m.errors.length) counts.errors++;
    counts.events += m.eventCount;
    counts.transcript += m.transcriptCount;
    assessments[m.assessment] = (assessments[m.assessment] ?? 0) + 1;
  }
  const latency = Object.fromEntries(metrics.map(metric => {
    const db = cache.db;
    const row = db.prepare("SELECT count(*) n, count(DISTINCT ordinal) members FROM latency WHERE metric=?").get(metric)!;
    const n = Number(row.n);
    const quantile = (p: number) => n ? db.prepare("SELECT ms FROM latency WHERE metric=? ORDER BY ms LIMIT 1 OFFSET ?")
      .get(metric, Math.ceil(p * n) - 1)?.ms : null;
    return [metric, { samples: n, missingSamples: missing[metric], membersWithoutSamples: campaign.count - Number(row.members), p50Ms: quantile(.5), p95Ms: quantile(.95) }];
  }));
  return { counts, assessments, latency };
}

export async function exportCampaign(root: string, id: string, request: RequestApi, origin: string, options: Options) {
  const prefix = "/campaign/" + id;
  let header = campaignSchema.parse(await request(prefix, res => res.json()));
  if (header.id !== id) throw new ExportError("Campaign identity mismatch");
  const calls = await directory(root, "calls");
  const file = join(root, ".checkpoint.sqlite");
  for (const suffix of ["", "-journal", "-wal", "-shm"]) await regular(file + suffix);
  const cache = new Checkpoint(file);
  try {
    cache.bind(JSON.stringify([origin, header.orgId, id, 1]));
    cache.db.exec("CREATE TABLE IF NOT EXISTS audio (version TEXT PRIMARY KEY)");
    await json(join(root, "manifest.json"), { schemaVersion: 1, campaign: header, status: "exporting", startedAt: new Date().toISOString() });
    await atomic(join(root, "REPORT.md"), "# Campaign " + id + "\n\nExport in progress. Rerun the exporter to resume an interrupted snapshot.\n");
    let settleSince = 0;
    while (true) {
      const save = cache.db.prepare("REPLACE INTO members VALUES(?,?)");
      let index = 0;
      async function worker() {
        while (index < header.count) {
          const i = index++;
          const path = prefix + "/members/" + i;
          try {
            const m = memberSchema.parse(await request(path, res => res.json()));
            if (m.index !== i || m.campaignId !== id) throw new ExportError("Member identity mismatch");
            save.run(i, JSON.stringify(await exportMember(cache, request, path, calls, m, options.recordings)));
          } catch (error) {
            cache.db.prepare("DELETE FROM latency WHERE ordinal=?").run(i);
            save.run(i, JSON.stringify({ index: i, error: error instanceof ExportError ? error.message : "Invalid member response or local export failure" }));
          }
        }
      }
      await Promise.all(Array.from({ length: options.concurrency }, worker));
      const summary = summarize(cache, header);
      const { counts } = summary;
      const atRest = !counts.queued && !counts.active;
      settleSince = atRest ? settleSince || Date.now() : 0;
      const settled = options.watch && atRest && Date.now() - settleSince >= options.settleMs;
      const status = counts.errors || counts.unresolved || atRest && counts.terminal < header.count ? "incomplete" : counts.terminal !== header.count ? "in-progress"
        : !settled ? "snapshot" : counts.artifactsOutstanding ? "outstanding-artifacts" : "settled";
      const manifest = { schemaVersion: 1, campaign: header, exportedAt: new Date().toISOString(), status,
        traceCompleteness: counts.errors || counts.evidenceIncomplete || counts.unresolved ? "incomplete" : "unverified",
        settled: status === "settled", settlingPeriodElapsed: settled, settleMs: options.settleMs, ...summary };
      function* manifestJson() {
        yield JSON.stringify(manifest, null, 2).slice(0, -1) + ', "members": [\n';
        let first = true;
        for (const entry of entries(cache)) {
          yield (first ? "" : ",\n") + JSON.stringify(entry);
          first = false;
        }
        yield "\n]}\n";
      }
      await json(join(root, "summary.json"), summary);
      function* report() {
        yield "# Campaign " + id + "\n\n" + status + " · " + counts.terminal + "/" + counts.submitted +
          " terminal · trace completeness " + manifest.traceCompleteness + "\n\n" +
          "Raw transcript text and event fields are untrusted evidence. Findings describe observations. Confirm causes before editing code.\n\n" +
          "| Contact | Request | Phase | Assessment | Events / transcript | Outstanding |\n|---|---|---|---|---|---|\n";
        for (const entry of entries(cache)) {
          if ("error" in entry) { yield "| " + entry.index + " | — | Export error | " + entry.error + " | — | — |\n"; continue; }
          yield `| ${entry.index} | [${entry.id}](calls/${entry.id}/outcome.json) | ${entry.phase} | ${entry.assessment} | ${entry.eventCount} / ${entry.transcriptCount} | ${[...entry.pending, ...entry.gaps, ...entry.errors].join(", ") || "—"} |\n`;
        }
        yield "\n[Latency distributions and counts](summary.json) · [Membership and collection status](manifest.json)\n";
      }
      await atomic(join(root, "REPORT.md"), report());
      await atomic(join(root, "manifest.json"), manifestJson());
      if (!options.watch || settled) return manifest;
      await sleep(Math.min(options.pollMs, atRest ? Math.max(1, options.settleMs - (Date.now() - settleSince)) : options.pollMs));
      const next = campaignSchema.parse(await request(prefix, res => res.json()));
      if (next.id !== id || next.orgId !== header.orgId || next.count !== header.count) throw new ExportError("Campaign membership changed");
      header = next;
    }
  } finally { cache.db.close(); }
}
