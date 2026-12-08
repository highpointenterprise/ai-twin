import type { EvidenceEvent, Member } from "./api";

export const metrics = ["queueWait", "answerDelay", "sttEndpointing", "modelFirstOutput", "ttsFirstAudio", "playbackAck"] as const;
export type Metric = typeof metrics[number];
type Rating = "confirmed technical failure" | "suspected issue requiring review" | "insufficient evidence" |
  "expected non-success outcome" | "no detected technical issue";
type Citation = { id: string; at: number };
type Finding = {
  requestId: string; providerSid?: string | null; assessment: Rating; evidence: Citation[];
  expected: string; observed: string; confidence: "high" | "medium" | "low"; missing: string; module: string; audioReview: boolean;
  occurrences: number;
};
const failures: Record<string, string> = {
  "playback.timeout": "server/speech/output", "stt.error": "server/providers/deepgram",
  "llm.failed": "server/engine/standard-session", "speech.failed": "server/speech/output",
  "dtmf.provider_rejected": "server/dtmf/service", "webhook.failed": "server/webhooks/service",
  "recording.processing_failed": "server/recordings/service", "warm.error": "server/transfers/coordinator",
};
const timing: Record<string, [Metric, string]> = {
  "stt.final": ["sttEndpointing", "lastVoicedFrameToFinalMs"], "llm.first_token": ["modelFirstOutput", "ms"],
  "tts.first_audio": ["ttsFirstAudio", "ms"], "playback.mark_latency": ["playbackAck", "ms"],
};

export function assess(member: Member, events: (sid: string) => Iterable<EvidenceEvent>, gaps: (sid: string) => boolean,
  sample: (metric: Metric, ms: number) => void) {
  const opportunities: Record<Metric, number> = { queueWait: member.attempts, answerDelay: 0, sttEndpointing: 0,
    modelFirstOutput: 0, ttsFirstAudio: 0, playbackAck: 0 };
  const observed = { ...opportunities, queueWait: 0 };
  const starts: Record<string, Metric> = { "stt.final": "sttEndpointing", "llm.requested": "modelFirstOutput",
    "tts.connecting": "ttsFirstAudio", "playback.mark_sent": "playbackAck" };
  const findings = new Map<string, Finding>();
  const issues = new Set<string>();
  const add = (providerSid: string | null | undefined, assessment: Rating, evidence: Citation[], expected: string,
    observed: string, confidence: Finding["confidence"], missing: string, module: string, audioReview = false) => {
    const key = providerSid + "/" + observed;
    const found = findings.get(key);
    if (found) { found.occurrences++; return; }
    findings.set(key, { requestId: member.id, providerSid, assessment, evidence: evidence.map(({ id, at }) => ({ id, at })),
      expected, observed, confidence, missing, module, audioReview, occurrences: 1 });
  };
  const measure = (name: Metric, duration: unknown) => {
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) { observed[name]++; sample(name, duration); }
  };
  const dispatches = member.transitions.filter(t => t.event === "dispatch.started");
  if (dispatches.length < member.attempts) issues.add("Missing dispatch history");
  for (const t of dispatches) {
    // Earliest eligible time of THIS attempt is captured by the atomic dispatch claim.
    if (typeof t.runAt === "number") measure("queueWait", Date.parse(t.at) - t.runAt);
  }
  for (const leg of member.legs) {
    let vm: EvidenceEvent | undefined, digit: EvidenceEvent | undefined;
    let final: EvidenceEvent | undefined, acknowledged = false, caller = false;
    const citeDtmf = () => {
      if (digit) add(leg.sid, "insufficient evidence", [digit], "A subsequent remote response helps assess menu navigation.",
        "Keypad operation has no observed remote response.", "high", "IVR response or external confirmation", "server/dtmf/service", true);
      digit = undefined;
    };
    const citeVm = (end?: EvidenceEvent) => {
      if (vm) add(leg.sid, end ? "suspected issue requiring review" : "insufficient evidence", end ? [vm, end] : [vm],
        "The configured message reaches its playback acknowledgement.", end ? "Voicemail playback interrupted or failed." : "Voicemail message has no playback acknowledgement.",
        "high", "Remote mailbox recording and message retention", "server/speech/output", true);
      vm = undefined;
    };
    opportunities.answerDelay++;
    if (leg.startedAt) measure("answerDelay", Date.parse(leg.startedAt) - Date.parse(leg.createdAt));
    if (!leg.counts.events || gaps(leg.sid)) issues.add("Missing events or producer sequence gap for " + leg.sid);
    for (const e of events(leg.sid)) {
      if (Object.hasOwn(starts, e.event) && !e.detail.preparedOpening) opportunities[starts[e.event]]++;
      const metric = Object.hasOwn(timing, e.event) ? timing[e.event] : undefined;
      if (metric && !e.detail.preparedOpening) measure(metric[0], e.detail[metric[1]]);
      if (e.droppedWrites) issues.add("Producer reported dropped writes for " + leg.sid);
      if (Object.hasOwn(failures, e.event))
        add(leg.sid, "confirmed technical failure", [e], "Operation completes successfully.", e.event,
          "high", "Root cause and effect on the conversation require review.", failures[e.event]);
      switch (e.event) {
        case "dtmf.requested": citeDtmf(); digit = e; break;
        case "dtmf.sending": case "dtmf.provider_accepted": digit = e; break;
        case "dtmf.remote_response":
          if (digit && e.detail.observation === "same-menu-repeated")
            add(leg.sid, "suspected issue requiring review", [digit, e], "A valid selection usually advances the menu.",
              "The same menu was heard again after keypad selection.", "medium", "Remote acceptance and intended menu branch",
              "server/calls/detection", true);
          digit = undefined;
          break;
        case "voicemail.message_requested": citeVm(); vm = e; break;
        case "voicemail.playback_acknowledged": vm = undefined; break;
        case "voicemail.message_interrupted": case "voicemail.playback_failed": citeVm(e); break;
        case "voicemail.remote_message_missing":
          add(leg.sid, "suspected issue requiring review", [e], "The mailbox accepts the offered message.",
            "The remote prompt reported that it received no message.", "high", "Whether a later recording attempt was retained",
            "server/calls/detection", true);
          break;
        case "call.handling_ended":
          if (e.detail.reason === "voicemail-message-unconfirmed")
            add(leg.sid, "insufficient evidence", [e], "Recording completes before the mailbox closes its recording window.",
              "The call ended with voicemail delivery unconfirmed.", "high", "Mailbox receipt", "server/calls/detection", true);
          break;
        case "playback.acknowledged": acknowledged = true; break;
        case "transcript.caller": caller = true; break;
        case "twilio.status":
          if (e.detail.status === leg.outcome) final = e;
          break;
        case "call.summary":
          if (Number(e.detail.transcriptSequence) > leg.counts.transcript) issues.add("Missing transcript entries for " + leg.sid);
          break;
      }
    }
    citeDtmf(); citeVm();
    if (["busy", "no-answer"].includes(leg.outcome ?? "")) {
      if (!final) issues.add("Missing matching provider disposition for " + leg.sid);
      else add(leg.sid, "expected non-success outcome", [final], "A busy or unanswered destination may end without conversation.",
        leg.endedReason ?? leg.status, "high", "None for provider disposition", "server/http/routes");
    } else if (leg.terminal && !(acknowledged && caller && leg.counts.transcript))
      issues.add("Limited conversation or playback evidence for " + leg.sid);
  }
  if (member.phase === "deleted" || member.phase === "unresolved" || member.phase === "placed" && !member.legs.length)
    issues.add("Missing request or call evidence");
  const failure = member.transitions.findLast(t => t.event === "dispatch.failed");
  if (failure && member.phase === "failed" && typeof failure.id === "string")
    add(member.providerSid, "suspected issue requiring review", [{ id: failure.id, at: Date.parse(failure.at) }],
      "An eligible request is placed or receives a documented refusal.", failure.reason ?? "Dispatch failed.",
      "medium", "Provider or queue evidence explaining the failure", "server/calls/dispatcher");
  const priority: Rating[] = ["confirmed technical failure", "suspected issue requiring review", "insufficient evidence", "expected non-success outcome"];
  const values = [...findings.values()];
  const rating = priority.find(r => values.some(f => f.assessment === r)) ??
    (issues.size || !member.legs.length || !member.terminal ? "insufficient evidence" : "no detected technical issue");
  const missingSamples = Object.fromEntries(metrics.map(metric => [metric, Math.max(0, opportunities[metric] - observed[metric])]));
  return { assessment: rating, missingSamples, findings: values, gaps: [...issues], traceCompleteness: issues.size ? "incomplete" : "unverified" };
}
