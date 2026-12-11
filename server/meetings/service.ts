import type { MeetingJournal } from "./journal";
import type { TraceOptions } from "../storage/calls";
import { AvatarCatalog } from "./avatar-catalog";
import { meetingLink } from "../../lib/meeting-links";
import { randomUUID } from "node:crypto";
import { env } from "../../lib/env";
import {
  meetingInputSchema,
  type MeetingRecord,
  type MeetingReadiness,
  type MeetingPhase,
  type MeetingInput,
} from "../../lib/meetings";
import type {
  ConversationSession,
  EngineDeps,
  SessionFactory,
} from "../core/ports";
import type { AgentRepository } from "../store/agents";
import type { ToolRepository } from "../tools/registry";
import type { AgentConfig } from "../../lib/types";
import type { ToolConfig } from "../../lib/config";
import { HttpError } from "../core/errors";
import { StandardSession } from "../engine/standard-session";
import { effectiveAssistant } from "../engine/settings";
import { TraceStore } from "../observability/trace";
import type {
  MeetingDriver,
  MeetingDriverFactory,
  AvatarFactory,
  AvatarSession,
} from "./ports";
import { MeetingOutput } from "./output";
import { MeetingStore, terminalMeeting } from "./store";
import { chromiumAvailable, MeetingLoginRequired } from "./browser-driver";
interface ActiveMeeting {
  controller: AbortController;
  driver: MeetingDriver;
  output: MeetingOutput;
  session?: ConversationSession;
  avatar?: AvatarSession;
  timer?: NodeJS.Timeout;
  joinTimer?: NodeJS.Timeout;
  stopPromise?: Promise<void>;
}
export class MeetingService {
  private readonly active = new Map<string, ActiveMeeting>();
  private closed = false;
  private readonly avatarCatalog = new AvatarCatalog();
  listAvatars() { return this.avatarCatalog.list(); }
  constructor(
    private readonly deps: {
      store: MeetingStore;
      journal?: MeetingJournal;
      agents: AgentRepository;
      tools: ToolRepository;
      engine: EngineDeps;
      drivers: MeetingDriverFactory;
      avatars: AvatarFactory;
      traces: TraceStore;
      browserReady?: () => boolean;
      sessionFactory?: SessionFactory;
    },
  ) {}
  readiness(): MeetingReadiness {
    const missing: string[] = [];
    for (const name of [
      "DEEPGRAM_API_KEY",
      "OPENAI_API_KEY",
      "ELEVENLABS_API_KEY",
    ] as const)
      if (!env[name]) missing.push(name);
    if (env.MEETING_TRANSPORT === "managed" && !this.deps.browserReady) {
      if (!env.RECALL_API_KEY) missing.push("RECALL_API_KEY");
      if (!env.RECALL_WEBHOOK_SECRET) missing.push("RECALL_WEBHOOK_SECRET");
      if (!env.PUBLIC_BASE_URL.startsWith("https://")) missing.push("PUBLIC_BASE_URL (HTTPS)");
    }
    if ((env.MEETING_TRANSPORT === "browser" || this.deps.browserReady) && !(this.deps.browserReady ?? chromiumAvailable)())
      missing.push(
        "Chromium (install Playwright Chromium or set CHROMIUM_EXECUTABLE_PATH)",
      );
    return {
      transport: env.MEETING_TRANSPORT,
      missing,
      avatarMissing: env.LIVEAVATAR_API_KEY ? [] : ["LIVEAVATAR_API_KEY"],
      defaultAvatarId: env.LIVEAVATAR_AVATAR_ID,
      maxConcurrentMeetings: env.MAX_CONCURRENT_MEETINGS,
    };
  }
  list(): MeetingRecord[] {
    return this.deps.store.list();
  }
  get(id: string): MeetingRecord {
    return this.deps.store.get(id);
  }
  trace(id: string) {
    this.get(id);
    const trace = this.deps.traces.get(id);
    if (!trace)
      throw new HttpError(
        404,
        "No trace is available after this backend restart.",
      );
    return trace.view();
  }
  async persistedTrace(id: string, options: TraceOptions = {}) {
    this.get(id);
    if (!this.deps.journal) return this.trace(id);
    await this.deps.journal.flush();
    await this.deps.traces.flush();
    return this.deps.journal.trace(id, options);
  }
  join(value: unknown): MeetingRecord {
    const input = meetingInputSchema.parse(value);
    const agent = this.deps.agents.get(input.agentId);
    if (agent instanceof Promise) {
      void agent.catch(() => {});
      throw new HttpError(503, "Use asynchronous joining with database-backed assistants.");
    }
    const tools = this.deps.tools.resolve(agent.toolIds);
    if (tools instanceof Promise) {
      void tools.catch(() => {});
      throw new HttpError(503, "Use asynchronous joining with database-backed tools.");
    }
    return this.joinPrepared(input, agent, tools);
  }
  async joinAsync(value: unknown): Promise<MeetingRecord> {
    const input = meetingInputSchema.parse(value);
    if (input.avatarEnabled && !(await this.listAvatars()).some(avatar => avatar.id === input.avatarId))
      throw new HttpError(422, "Select an active avatar from the meeting avatar catalog.");
    const agent = await this.deps.agents.get(input.agentId);
    const tools = await this.deps.tools.resolve(agent.toolIds);
    return this.joinPrepared(input, agent, tools);
  }
  private joinPrepared(input: MeetingInput, config: AgentConfig, definitions: ToolConfig[]): MeetingRecord {
    if (this.closed)
      throw new HttpError(503, "Meeting workers are shutting down.");
    if (env.MEETING_TRANSPORT === "browser" && meetingLink(input.meetingUrl).platform !== "google_meet")
      throw new HttpError(422, "Zoom and Teams require managed meeting transport.");
    const agent = effectiveAssistant(config);
    if (agent.voiceMode === "live") throw new HttpError(400, "Live voice mode currently supports telephone calls. Select a Classic assistant for meetings; Live assistants are never silently switched to Classic.");
    const tools = structuredClone(definitions).filter((t) => t.type === "function");
    const readiness = this.readiness(),
      missing = [...readiness.missing];
    const avatarId = input.avatarId || env.LIVEAVATAR_AVATAR_ID;
    if (!agent.voiceId) missing.push("Assistant ElevenLabs voice ID");
    if (input.avatarEnabled) {
      missing.push(...readiness.avatarMissing);
      if (!avatarId) missing.push("HeyGen LiveAvatar ID");
    }
    if (missing.length)
      throw new HttpError(
        503,
        `Meeting is not configured: ${missing.join(", ")}`,
      );
    if (this.active.size >= env.MAX_CONCURRENT_MEETINGS)
      throw new HttpError(503, "Concurrent meeting limit reached.");
    if (
      this.list().some(
        (r) => !terminalMeeting(r.phase) && r.meetingUrl === input.meetingUrl,
      )
    )
      throw new HttpError(
        409,
        "An agent is already joining or attending this meeting.",
      );
    const now = Date.now(),
      id = randomUUID();
    const record: MeetingRecord = {
      ...input,
      avatarId,
      displayName: input.displayName ?? `${agent.name} (AI assistant)`,
      id,
      phase: "joining",
      createdAt: now,
      updatedAt: now,
    };
    const controller = new AbortController(),
      driver = this.deps.drivers();
    const output = new MeetingOutput(
      driver,
      (name) => this.active.get(id)?.session?.handleMark(name),
      (error) => {
        void this.stop(id, error.message, "failed");
      },
    );
    const active: ActiveMeeting = { controller, driver, output };
    this.active.set(id, active);
    this.deps.store.create(record);
    const trace = this.deps.traces.for(id);
    trace.log("meeting.joining", { avatar: input.avatarEnabled });
    active.joinTimer = setTimeout(() => {
      void this.stop(id, "Meeting admission timed out.", "failed");
    }, input.joinTimeoutSeconds * 1000);
    void (async () => {
      await this.deps.journal?.flush();
      controller.signal.throwIfAborted();
      await driver.join(
        record,
        {
          onWaiting: () => { if (this.get(id).phase === "joining") this.phase(id, "waiting"); },
          onDiagnostic: (event, detail) => trace.log(event, detail),
          onAudio: (audio) => {
            if (this.get(id).phase === "active")
              active.session?.pushAudio(audio);
          },
          onMark: (name) => active.session?.handleMark(name),
          onEnded: (reason) => {
            void this.stop(id, reason);
          },
          onError: (error) => {
            void this.stop(id, error.message, "failed");
          },
        },
        controller.signal,
      );
      controller.signal.throwIfAborted();
      clearTimeout(active.joinTimer);
      // Provider sessions begin only after admission, keeping waiting-room time
      // separate from speech processing and avatar usage.
      if (record.avatarEnabled) {
        this.phase(id, "starting-avatar");
        const avatar = await this.deps.avatars(
          record.avatarId,
          { ...output.events, onDiagnostic: (event, detail) => trace.log(event, detail) },
          controller.signal,
        );
        if (controller.signal.aborted) {
          await avatar.stop();
          return;
        }
        active.avatar = avatar;
        output.setAvatar(avatar);
        await driver.attachAvatar(avatar.room, controller.signal);
      }
      controller.signal.throwIfAborted();
      const duration = Math.min(
        agent.maxDurationSeconds,
        input.maxDurationSeconds,
      );
      active.timer = setTimeout(() => {
        void this.stop(id, "Maximum meeting duration reached.");
      }, duration * 1000);
      const init = {
        agent: { ...agent, silenceTimeoutSeconds: input.idleTimeoutSeconds },
        tools,
        callSid: id,
        streamSid: id,
        purpose: "meeting" as const,
        direction: "inbound" as const,
        brief: `You are participating in an online meeting as ${record.displayName}. Help the customers in real time. Keep spoken responses concise, listen when people interrupt, and do not claim to see screen shares or people: only meeting audio is provided.\n${input.context}`,
        deadline: Date.now() + duration * 1000,
        inputAudioFormat: {
          encoding: "pcm_s16le" as const,
          sampleRate: 16000 as const,
        },
        outputAudioFormat: {
          encoding: "pcm_s16le" as const,
          sampleRate: 24000 as const,
        },
        audioOutput: output,
        send: () => {},
        trace,
      };
      const engine: EngineDeps = {
        ...this.deps.engine,
        onScreening: undefined,
        endCall: async (_id, reason) => {
          await this.stop(
            id,
            reason,
            reason.includes("error") ? "failed" : "ended",
          );
        },
      };
      active.session = this.deps.sessionFactory
        ? this.deps.sessionFactory(init)
        : new StandardSession(init, engine);
      this.phase(id, "active");
    })().catch((error) => {
      if (!controller.signal.aborted)
        void this.stop(
          id,
          error instanceof Error ? error.message : "Meeting setup failed.",
          error instanceof MeetingLoginRequired ? "needs-login" : "failed",
        );
    });
    return record;
  }
  async stop(
    id: string,
    reason = "Agent left the meeting.",
    phase: MeetingPhase = "ended",
  ): Promise<void> {
    this.get(id);
    const active = this.active.get(id);
    if (!active) return;
    if (active.stopPromise) return active.stopPromise;
    this.phase(id, "leaving");
    // Set stopPromise before cancellation can synchronously trigger callbacks.
    active.stopPromise = Promise.resolve().then(async () => {
      clearTimeout(active.timer);
      clearTimeout(active.joinTimer);
      active.controller.abort();
      const results = await Promise.allSettled(
        [
          () => active.output.close(),
          () => active.session?.close(),
          () => active.driver.close(),
          () => active.avatar?.stop(),
        ].map((cleanup) => Promise.resolve().then(cleanup)),
      );
      results.forEach((result, index) => {
        if (result.status === "rejected") this.deps.traces.for(id).log("meeting.cleanup_failed", {
          component: ["output", "conversation", "transport", "avatar"][index],
          message: result.reason instanceof Error ? result.reason.message : "Cleanup failed",
        });
      });
      const cleanupFailed = results.some((r) => r.status === "rejected");
      this.deps.store.update(
        id,
        cleanupFailed ? "failed" : phase,
        cleanupFailed
          ? `${reason} Media cleanup failed; the provider may take time to expire the session.`
          : reason,
      );
      this.deps.traces.for(id).log("meeting.ended", { reason, cleanupFailed });
      this.deps.traces.for(id).finish();
      this.active.delete(id);
      await this.deps.traces.flush();
      await this.deps.journal?.flush();
    });
    return active.stopPromise;
  }
  private phase(id: string, phase: MeetingPhase): void {
    const current = this.get(id).phase;
    if (terminalMeeting(current) || current === "leaving") return;
    this.deps.store.update(id, phase);
    this.deps.traces.for(id).log(`meeting.${phase}`);
  }
  async shutdown(): Promise<void> {
    this.closed = true;
    await Promise.all(
      [...this.active.keys()].map((id) =>
        this.stop(id, "Server shutting down."),
      ),
    );
    await this.deps.traces.flush();
    await this.deps.journal?.flush();
  }
}
