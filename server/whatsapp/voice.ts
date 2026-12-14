import { randomBytes } from "node:crypto";
import type { EngineDeps, ConversationSession } from "../core/ports";
import type { AgentRepository } from "../store/agents";
import type { ToolRepository } from "../tools/registry";
import { createRuntimeSession } from "../voice/session";
import { CallTrace } from "../observability/trace";
import { env } from "../../lib/env";
import { WhatsAppAudioQueue } from "./audio";
import { transportReady } from "./meta";
import type { WhatsAppService } from "./service";
interface Admission { reserve(id: string): Promise<boolean>; renew(id: string): Promise<boolean>; release(id: string): Promise<void> }
export class WhatsAppVoice {
  private active = new Map<string, { abort: AbortController; stop?: (reason: string) => Promise<void> }>();
  get activeCount() { return this.active.size; }
  constructor(private readonly service: WhatsAppService, private readonly agents: AgentRepository, private readonly tools: ToolRepository, private readonly engine: EngineDeps, private readonly admission: Admission) {}
  async event(call: Record<string, any>) {
    if (typeof call.id !== "string" || call.id.length > 300) return;
    if (call.event === "terminate") {
      const active = this.active.get(call.id); active?.abort.abort(); await active?.stop?.("remote-ended");
      if (!active) await this.service.db.collection<any>("whatsapp_calls").updateOne({ _id: call.id, status: { $in: ["connecting", "connected"] } }, { $set: { status: "ended", endedReason: "remote-ended", endedAt: new Date() } });
      return;
    }
    if (call.event !== "connect" || this.active.has(call.id) || typeof call.from !== "string") return;
    const entry = { abort: new AbortController(), stop: undefined as ((reason: string) => Promise<void>) | undefined }; this.active.set(call.id, entry);
    try { await this.start(call, entry); }
    finally { if (!entry.stop) this.active.delete(call.id); }
  }
  private async start(call: Record<string, any>, entry: { abort: AbortController; stop?: (reason: string) => Promise<void> }) {
    const c = await this.service.connection(); if (!c) return;
    const client = this.service.client(c), action = (action: string, session?: object) => client.call(`${c.phoneNumberId}/calls`, "POST", { messaging_product: "whatsapp", call_id: call.id, action, ...(session ? { session } : {}) });
    const records = this.service.db.collection<any>("whatsapp_calls");
    try { await records.insertOne({ _id: call.id, contact: call.from, assistantId: c.settings.voiceAssistantId, status: "connecting", startedAt: new Date(), leaseUntil: new Date(Date.now() + 90000) }); }
    catch (e) { if ((e as { code?: number }).code === 11000) return; throw e; }
    if (entry.abort.signal.aborted || !c.settings.voiceEnabled || !c.settings.voiceAssistantId || !transportReady() || call.session?.sdp_type !== "offer" || typeof call.session.sdp !== "string" || call.session.sdp.length > 64000 || !/PCMU\/8000/i.test(call.session.sdp)) {
      await action("reject").catch(() => {}); await records.updateOne({ _id: call.id }, { $set: { status: "rejected", endedReason: "agent-disabled-capacity-or-codec", endedAt: new Date() } }); return;
    }
    let admitted = false;
    try { admitted = await this.admission.reserve(call.id); } catch { /* Fail closed when shared capacity is unavailable. */ }
    if (!admitted) { await action("reject").catch(() => {}); await records.updateOne({ _id: call.id }, { $set: { status: "rejected", endedReason: "capacity-unavailable", endedAt: new Date() } }); return; }
    let closeMedia: (() => Promise<void>) | undefined, session: ConversationSession | undefined;
    let pacing: NodeJS.Timeout | undefined, renewal: NodeJS.Timeout | undefined, deadline: NodeJS.Timeout | undefined;
    let stopTask: Promise<void> | undefined;
    const journal = this.service.db.collection<any>("whatsapp_call_events");
    const trace = new CallTrace(call.id, {
      appendEvent: async (_sid, event, id) => { await journal.updateOne({ _id: id }, { $setOnInsert: { callId: call.id, kind: "event", ...event } }, { upsert: true }); },
      appendTranscript: async (_sid, line, id) => { await journal.updateOne({ _id: id }, { $setOnInsert: { callId: call.id, kind: "transcript", ...line } }, { upsert: true }); },
    });
    const stop = (reason: string): Promise<void> => stopTask ??= Promise.resolve().then(async () => {
      entry.abort.abort(); clearInterval(pacing); clearInterval(renewal); clearTimeout(deadline); session?.close();
      try {
        await closeMedia?.().catch(() => {});
        if (reason !== "remote-ended") await action("terminate").catch(() => {});
        trace.log("whatsapp.call_ended", { reason }); trace.finish(); await trace.flush();
        await records.updateOne({ _id: call.id }, { $set: { status: "ended", endedReason: reason, endedAt: new Date(), usage: trace.usage.snapshot() } });
      } finally { this.active.delete(call.id); await this.admission.release(call.id); }
    });
    entry.stop = stop;
    const fail = (reason: string) => { void stop(reason).catch(() => {}); };
    try {
      const { RTCPeerConnection, RTCRtpCodecParameters, MediaStreamTrack, RtpPacket, RtpHeader } = await import("werift");
      if (entry.abort.signal.aborted) { await stop("remote-ended"); return; }
      const peer = new RTCPeerConnection({ codecs: { audio: [new RTCRtpCodecParameters({ mimeType: "audio/PCMU", clockRate: 8000, channels: 1, payloadType: 0 })] }, iceTransportPolicy: "relay", iceServers: [{ urls: process.env.WHATSAPP_TURN_URL!, username: process.env.WHATSAPP_TURN_USERNAME!, credential: process.env.WHATSAPP_TURN_CREDENTIAL! }] });
      closeMedia = () => peer.close();
      const sender = peer.addTrack(new MediaStreamTrack({ kind: "audio" }));
      peer.connectionStateChange.subscribe(state => { if (state === "failed" || state === "closed") fail("media-disconnected"); });
      peer.onTrack.subscribe(track => track.onReceiveRtp.subscribe(packet => { if (!entry.abort.signal.aborted && packet.header.payloadType === 0) session?.pushAudio(packet.payload.toString("base64")); }));
      deadline = setTimeout(() => fail("connection-timeout"), 30000); deadline.unref();
      renewal = setInterval(() => { void this.admission.renew(call.id).then(async ok => { if (!ok) fail("capacity-lost"); else await records.updateOne({ _id: call.id, status: { $in: ["connecting", "connected"] } }, { $set: { leaseUntil: new Date(Date.now() + 90000) } }); }).catch(() => fail("capacity-unavailable")); }, 20000); renewal.unref();
      const agent = await this.agents.get(c.settings.voiceAssistantId), attached = (await Promise.all(agent.toolIds.map(id => this.tools.get(id)))).filter(t => t.type === "function");
      await peer.setRemoteDescription({ type: "offer", sdp: call.session.sdp }); await peer.setLocalDescription(await peer.createAnswer());
      if (entry.abort.signal.aborted) { await stop("remote-ended"); return; }
      const answer = { sdp_type: "answer", sdp: peer.localDescription?.sdp };
      if (!answer.sdp || !/PCMU\/8000/i.test(answer.sdp)) throw new Error("Codec not negotiated.");
      trace.log("whatsapp.pre_accept", { codec: "PCMU" }); await action("pre_accept", answer);
      if (peer.connectionState !== "connected") await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { cleanup(); reject(new Error("Media connection timed out.")); }, 20000);
        const abort = () => { cleanup(); reject(new Error("Call ended.")); };
        const subscription = peer.connectionStateChange.subscribe(state => { if (state === "connected") { cleanup(); resolve(); } });
        const cleanup = () => { clearTimeout(timer); subscription.unSubscribe(); entry.abort.signal.removeEventListener("abort", abort); };
        entry.abort.signal.addEventListener("abort", abort, { once: true }); if (entry.abort.signal.aborted) abort();
      });
      if (entry.abort.signal.aborted) return;
      await action("accept", answer);
      if (entry.abort.signal.aborted) return;
      clearTimeout(deadline); deadline = setTimeout(() => fail("max-duration"), Math.min(agent.maxDurationSeconds, 7200) * 1000); deadline.unref();
      await records.updateOne({ _id: call.id }, { $set: { status: "connected", voiceMode: agent.voiceMode } });
      trace.log("whatsapp.connected", { voiceMode: agent.voiceMode, codec: "PCMU", playbackAcknowledgement: "local-transport" });
      const queue = new WhatsAppAudioQueue();
      session = createRuntimeSession({ agent, tools: attached, callSid: call.id, streamSid: call.id, trace, direction: "inbound", brief: "Incoming WhatsApp call. Telephone transfer and keypad tools are not available on this channel.", send: raw => { if (!entry.abort.signal.aborted) { try { queue.push(raw); } catch { fail("audio-backpressure"); } } } }, { ...this.engine, onScreening: undefined, endCall: async (_id, reason) => stop(reason) }, env.OPENAI_API_KEY);
      let sending = false, sequence = randomBytes(2).readUInt16BE(), timestamp = randomBytes(4).readUInt32BE();
      pacing = setInterval(() => {
        if (sending || entry.abort.signal.aborted) return;
        const audio = queue.next(mark => session?.handleMark(mark)); sequence = (sequence + 1) & 65535; timestamp = (timestamp + 160) >>> 0; sending = true;
        void sender.sendRtp(new RtpPacket(new RtpHeader({ payloadType: 0, sequenceNumber: sequence, timestamp, ssrc: sender.ssrc }), audio)).catch(() => fail("audio-send-failed")).finally(() => { sending = false; });
      }, 20); pacing.unref();
    } catch { await stop("connection-failed"); }
  }
  async close() { await Promise.all([...this.active.values()].map(async entry => { entry.abort.abort(); await entry.stop?.("server-shutdown"); })); }
}
