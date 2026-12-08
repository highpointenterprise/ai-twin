import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { exportCampaign } from "../scripts/diagnostics/export";
import { ExportError, type RequestApi, type EvidenceEvent, type Member } from "../scripts/diagnostics/api";
import { assess } from "../scripts/diagnostics/assessment";
import { directory } from "../scripts/diagnostics/files";
import { memberId } from "../server/diagnostics/campaigns";
import { privateText, exportDetail } from "../server/diagnostics/privacy";

const campaign = randomUUID(), org = randomUUID(), producer = randomUUID(), sid = "CA" + "a".repeat(32);
const time = new Date(1700000000000).toISOString();
function member(index: number): Member {
  return { id: memberId(campaign, index), campaignId: campaign, index,
    admission: index === 101 ? "rejected" : "accepted", phase: index === 101 ? "rejected" : index ? "failed" : "placed",
    terminal: true, attempts: index === 101 ? 0 : 2, transitions: index === 101 ? [] : [
      { event: "dispatch.started", at: time, runAt: Date.parse(time) - 10 },
      { event: "dispatch.requeued", at: time },
      { event: "dispatch.started", at: time, runAt: Date.parse(time) - 20 },
    ], submittedAt: time, legs: index ? [] : [{ sid, terminal: true, status: "completed", outcome: "completed",
      createdAt: time, endedAt: time, counts: { events: 512, transcript: 283 },
      artifacts: { finalized: false, pending: ["recording", "end-of-call-report"], files: {} } }] };
}
const options = { watch: false, settleMs: 0, pollMs: 1, concurrency: 3, recordings: false };
test("102 contacts, independent trace pages, interrupted resume, retries and late artifacts", async t => {
  const dir = await mkdtemp(join(tmpdir(), "campaign-export-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let interrupt = true, late = false;
  const fetched: string[] = [];
  const request: RequestApi = async (path, consume) => {
    const url = new URL(path, "https://fixture.invalid");
    const [, , id, members, index, leg, kind] = url.pathname.split("/");
    assert.equal(id, campaign);
    let data;
    if (!members) data = { schemaVersion: 1, id, orgId: org, count: 102, createdAt: time };
    else if (!leg) {
      data = member(Number(index));
      if (late && data.legs.length) {
        data.legs[0].counts.events++;
        data.legs[0].artifacts = { finalized: true, pending: [], files: {}, recording: { state: "completed" }, report: { state: "delivered" } };
      }
    } else {
      const offset = Number(url.searchParams.get("cursor") ?? 0);
      fetched.push(kind + ":" + offset);
      if (interrupt && kind === "events" && offset === 250) throw new ExportError("Interrupted test download");
      const n = kind === "events" ? 512 + Number(late) : 283;
      const rows = Array.from({ length: Math.min(250, n - offset) }, (_, j) => {
        const seq = n - offset - j;
        return { id: sid + ":" + kind + seq, at: 1700000000000 + seq, producerId: producer, sequence: seq,
          ...(kind === "events" ? { event: "llm.first_token", detail: { ms: seq } } : { role: "caller", text: "example" }) };
      });
      data = { rows, nextCursor: offset + rows.length < n ? String(offset + rows.length) : null };
    }
    return consume(Response.json(data));
  };
  const interrupted = await exportCampaign(dir, campaign, request, "fixture", options);
  assert.equal(interrupted.counts.errors, 1);
  assert.equal(interrupted.counts.accepted, 101);
  assert.equal(interrupted.counts.transcript, 283);
  assert.equal(interrupted.counts.events, 250);
  interrupt = false;
  fetched.length = 0;
  const second = await exportCampaign(dir, campaign, request, "fixture", options);
  assert.deepEqual(fetched, ["events:250", "events:500"]);
  assert.equal(second.counts.accepted, 101);
  assert.equal(second.counts.rejected, 1);
  assert.equal(second.counts.retries, 101);
  assert.equal(second.counts.artifactsOutstanding, 1);
  late = true;
  const final = await exportCampaign(dir, campaign, request, "fixture", { ...options, watch: true });
  assert.equal(final.status, "settled");
  assert.equal(final.counts.terminal, 102);
  assert.equal(final.latency.modelFirstOutput.samples, 513);
  assert.equal(final.latency.queueWait.samples, 202);
  assert.equal(final.latency.queueWait.p50Ms, 10);
  const manifest = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.members.length, 102);
  assert.equal(manifest.members[101].admission, "rejected");
  assert.equal(manifest.members[0].traceCompleteness, "incomplete");
  const root = join(dir, "calls", memberId(campaign, 0));
  const lines = (await readFile(join(root, "events.jsonl"), "utf8")).trimEnd().split("\n").map(s => JSON.parse(s));
  assert.equal(new Set(lines.map(l => l.id)).size, 513);
  assert.equal(lines[0].sequence, 1);
  assert.equal(lines[512].sequence, 513);
  assert.equal((await readFile(join(root, "transcript.jsonl"), "utf8")).trimEnd().split("\n").length, 283);
  const artifacts = JSON.parse(await readFile(join(root, "artifacts.json"), "utf8"));
  assert.equal(artifacts[0].report.state, "delivered");
});
test("duplicate rows, stalled cursors and missing pages produce explicit export errors", async t => {
  for (const bad of ["duplicate", "empty", "missing"]) {
    const dir = await mkdtemp(join(tmpdir(), "campaign-page-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const req: RequestApi = (path, consume) => {
      if (path.endsWith(campaign)) return consume(Response.json({ schemaVersion: 1, id: campaign, orgId: org, count: 1, createdAt: time }));
      if (path.endsWith("/0")) return consume(Response.json(member(0)));
      const row = { id: sid + ":1", at: 1, event: "call.placed", detail: {} };
      return consume(Response.json({ rows: bad === "duplicate" ? [row, row] : [], nextCursor: bad === "empty" ? "again" : null }));
    };
    const result = await exportCampaign(dir, campaign, req, "fixture", options);
    assert.equal(result.status, "incomplete");
    assert.equal(result.counts.errors, 1);
  }
});
test("assessments cite observations without assuming remote playback or keypad acceptance", () => {
  const m = member(0);
  const run = (names: string[], status?: string) => {
    m.legs[0].outcome = status;
    const events: EvidenceEvent[] = names.map((event, i) => ({ event, at: i, id: "ev-" + i, detail: { status: status ?? "busy" } }));
    return assess(m, () => events, () => false, () => {});
  };
  const vm = run(["voicemail.confirmed", "voicemail.message_requested", "tts.completed", "voicemail.message_interrupted"]);
  assert.equal(vm.assessment, "suspected issue requiring review");
  assert.deepEqual(vm.findings[0].evidence.map(e => e.id), ["ev-1", "ev-3"]);
  const missing = run(["playback.acknowledged", "voicemail.remote_message_missing"]);
  assert.equal(missing.assessment, "suspected issue requiring review");
  assert.deepEqual(missing.findings[0].evidence.map(e => e.id), ["ev-1"]);
  const dtmf = run(["dtmf.requested", "dtmf.provider_accepted", "playback.acknowledged"]);
  assert.equal(dtmf.assessment, "insufficient evidence");
  assert.equal(dtmf.findings[0].audioReview, true);
  for (const reason of ["busy", "no-answer"]) assert.equal(run(["twilio.status"], reason).assessment, "expected non-success outcome");
  assert.equal(run([]).assessment, "insufficient evidence");
});
test("exports redact capabilities, keys and contact details and reject traversals and links", async t => {
  const sample = "Bearer abc-def https://host/a?X-Amz-Signature=private someone@example.org +12025550123 twk_0123456789012345678";
  const redacted = privateText(sample);
  for (const value of ["abc-def", "Signature", "private", "example.org", "2025550123", "twk_"]) assert.ok(!redacted.includes(value));
  assert.equal(exportDetail({ arguments: "sensitive" }).arguments, "[redacted]");
  const dir = await mkdtemp(join(tmpdir(), "campaign-filename-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await assert.rejects(directory(dir, "../escape"), /Unsafe/);
  await symlink(tmpdir(), join(dir, "link"));
  await assert.rejects(directory(dir, "link"), /Unsafe/);
});

test("a closed media session interrupts voicemail before the playback mark is acknowledged", async () => {
  const { harness, agent, until } = await import("./helpers");
  const { CallTrace } = await import("../server/observability/trace");
  const trace = new CallTrace(sid);
  const app = harness({ purpose: "voicemail", trace, agent: agent({ voicemailDetection: { message: "Test message" } }) });
  app.setAutoMark(false);
  try {
    await until(() => trace.view().events.some(e => e.event === "playback.mark_sent"));
    app.session.close();
    await until(() => trace.view().events.some(e => e.event === "voicemail.message_interrupted"));
    assert.ok(!trace.view().events.some(e => e.event === "voicemail.playback_acknowledged"));
  } finally { app.session.close(); }
});

test("watch reconciles a late recording and report, downloads the audio through the member route, and stops with outstanding work at the deadline", async t => {
  const dir = await mkdtemp(join(tmpdir(), "campaign-watch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const bytes = Buffer.from("RIFFfixtureWAVE");
  let passes = 0, audioReads = 0, available = false;
  const request: RequestApi = (path, consume) => {
    if (path.endsWith(campaign)) return consume(Response.json({ schemaVersion: 1, id: campaign, orgId: org, count: 1, createdAt: time }));
    if (path.endsWith("/recording")) { audioReads++; return consume(new Response(bytes)); }
    if (path.endsWith("/0")) {
      const m = member(0);
      m.legs[0].counts = { events: 0, transcript: 0 };
      if (available && ++passes >= 2) m.legs[0].artifacts = { finalized: true, pending: [],
        files: { recording: { size: bytes.length, createdAt: time } }, report: { state: "delivered", attempts: 2 } };
      return consume(Response.json(m));
    }
    return consume(Response.json({ rows: [], nextCursor: null }));
  };
  const first = await exportCampaign(dir, campaign, request, "fixture", { ...options, watch: true, recordings: true });
  assert.equal(first.status, "outstanding-artifacts");
  assert.equal(first.settled, false);
  available = true;
  const late = await exportCampaign(dir, campaign, request, "fixture", { ...options, watch: true, settleMs: 40, recordings: true });
  assert.equal(late.settled, true);
  assert.ok(passes >= 2);
  assert.equal(audioReads, 1);
  assert.deepEqual(await readFile(join(dir, "calls", memberId(campaign, 0), "recording.wav")), bytes);
});
