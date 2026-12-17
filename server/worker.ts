import { WhatsAppService } from "./whatsapp/service";
import { WhatsAppVoice } from "./whatsapp/voice";
import { whatsappAdmin, whatsappPublic } from "./whatsapp/routes";
import { createRuntimeSession } from "./voice/session";
import { dashboardCallExports } from "./diagnostics/dashboard";
import { limitedSynthesizer } from "./speech/limited";
import { reconcileEndedCalls } from "./calls/recovery";
import { OpeningPreparation } from "./speech/preparation";
import "dotenv/config";
import { readiness } from "./runtime/health";
import { ResourceMonitor } from "./runtime/resources";
import { PhoneNumbers } from "./phone-numbers/service";
import { NumberRepository } from "./phone-numbers/repository";
import { createTwilioNumberProvider } from "./providers/twilio-numbers";
import { AssistantServerEvents } from "./webhooks/service";
import { errorDetail } from "./observability/diagnostics";
import { createServer } from "node:http";
import { join } from "node:path";
import { env, missingCallConfiguration } from "../lib/env";
import { assistantSchema } from "../lib/config";
import type { EngineDeps } from "./core/ports";
import { SessionPool } from "./engine/pool";
import { StandardSession } from "./engine/standard-session";
import { attachMediaServer } from "./http/media";
import { createAdminApp, createPublicApp, type HttpDeps } from "./http/routes";
import { logEvent, TraceStore } from "./observability/trace";
import { createDeepgramTranscriber } from "./providers/deepgram";
import { MongoClient } from "mongodb";
import Redis from "ioredis";
import { MongoAgentStore, MongoToolRegistry } from "./storage/config";
import { MongoCallRepository } from "./storage/calls";
import { MongoTwilioCredentialStore } from "./storage/credentials";
import { ObjectStore } from "./storage/objects";
import {
  ArtifactQueue,
  RedisContextBackend,
  RedisCallState,
} from "./storage/redis";
import { BillingService } from "./billing/service";
import { billingRoutes } from "./billing/routes";
import {
  createElevenLabsSynthesizer,
  listElevenLabsVoices,
} from "./providers/elevenlabs";
import { createOpenAiModel } from "./providers/openai";
import { WarmTransferCoordinator } from "./transfers/coordinator";
import { createConsultationSession } from "./transfers/consultation";
import {
  createTwilioWarmTelephony,
  createTwilioTelephony,
} from "./providers/twilio";
import { CallRegistry } from "./store/calls";
import { ContextStore } from "./store/contexts";
import { ToolExecutor } from "./tools/executor";
import { DtmfService } from "./dtmf/service";
import { TwilioSettings } from "./providers/twilio-settings";
import { MongoTransferStore } from "./storage/transfers";
import { keyManagementRoutes } from "./api/v1/routes/key-management";
import { createApiV1, createRootApp } from "./api/v1";
import { CallRecordings } from "./recordings/service";
import { metrics } from "./observability/metrics";
import { MeetingService } from "./meetings/service";
import { MeetingJournal } from "./meetings/journal";
import { MeetingStore } from "./meetings/store";
import { GoogleMeetBrowserDriver } from "./meetings/browser-driver";
import { ManagedMeetingDriver } from "./meetings/managed-driver";
import { ManagedMeetingTransport } from "./meetings/managed-transport";
import express from "express";
import { createLiveAvatar } from "./meetings/liveavatar";
import { AuthStore } from "./auth/store";
import { createAuthRouter, requireUser } from "./auth/routes";
let startupStage = "configuration";
async function main(): Promise<void> {
  if (!env.WORKSPACE_USER_ID || !process.send) throw new Error("Workspace workers must be started by the gateway.");
  if (env.AUTH_API_SECRET.length < 32) throw new Error("AUTH_API_SECRET must contain at least 32 characters.");
  let draining = false;
  const resources = new ResourceMonitor(env.DATA_DIR);
  const background = new Set<Promise<unknown>>();
  const track = <T>(task: Promise<T>): Promise<T> => {
    background.add(task);
    void task.finally(() => background.delete(task)).catch(() => {});
    return task;
  };
  startupStage = "MongoDB connection";
  const mongo = new MongoClient(env.MONGODB_URI, {
    maxPoolSize: 15,
    minPoolSize: 2,
    serverSelectionTimeoutMS: 3000,
    writeConcern: { w: "majority" },
  });
  await mongo.connect();
  const db = mongo.db(env.MONGODB_DATABASE);
  const authStore = new AuthStore(mongo.db(env.AUTH_DATABASE));
  await authStore.initialize();
  startupStage = "Redis connection";
  const redis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
    lazyConnect: true,
    commandTimeout: 2000,
  });
  redis.on("error", () => logEvent("storage.redis_unavailable", {}));
  await redis.connect();
  await redis.ping();
  startupStage = "R2/MinIO bucket access";
  const objects = new ObjectStore({
    prefix: env.OBJECT_PREFIX,
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION,
    bucket: env.S3_BUCKET,
    accessKeyId: env.S3_ACCESS_KEY_ID,
    secretAccessKey: env.S3_SECRET_ACCESS_KEY,
    forcePathStyle: env.S3_FORCE_PATH_STYLE,
  });
  await objects.check();
  startupStage = "MongoDB indexes and configuration";
  const calls = new MongoCallRepository(db, () => twilioSettings.current().accountSid);
  const store = new MongoAgentStore(db, env.WORKSPACE_USER_ID);
  const tools = new MongoToolRegistry(db, env.WORKSPACE_USER_ID);
  await Promise.all([
    calls.initialize(),
    tools.initialize(),
    store.initialize(),
  ]);
  const registry = new CallRegistry(undefined, calls);
  const pool = new SessionPool(env.MAX_CONCURRENT_CALLS),
    traces = new TraceStore(calls),
    contexts = new ContextStore(
      new RedisContextBackend(redis, `${env.REDIS_PREFIX}:{contexts}`),
    );
  const callState = new RedisCallState(redis, `${env.REDIS_PREFIX}:{calls}`, `${env.GLOBAL_REDIS_PREFIX}:{calls}`, env.GLOBAL_CALL_LIMIT);
  startupStage = "credential encryption key";
  const credentials = new MongoTwilioCredentialStore(
    db,
    env.CREDENTIAL_ENCRYPTION_KEY,
  );
  await credentials.initialize();
  const twilioSettings = new TwilioSettings(credentials, (credentials) =>
    createTwilioTelephony(() => credentials).listNumbers(),
  );
  const telephony = createTwilioTelephony(twilioSettings.current);
  const phoneNumbers = new PhoneNumbers({
    repository: new NumberRepository(db, env.WORKSPACE_USER_ID),
    settings: twilioSettings,
    telephony,
    provider: createTwilioNumberProvider(twilioSettings.current),
    assistants: store,
    publicBaseUrl: env.PUBLIC_BASE_URL,
  });
  const transferStore = new MongoTransferStore(db);
  await transferStore.initialize();
  const transferRecords = await transferStore.loadActive();
  for (const transfer of transferRecords) {
    await registry.load(transfer.callerSid);
    if (transfer.operatorSid) await registry.load(transfer.operatorSid);
  }
  const warmTransfers = new WarmTransferCoordinator({
    telephony: createTwilioWarmTelephony(twilioSettings.current),
    contexts,
    registry,
    traces,
    records: transferRecords,
    persistence: transferStore,
    onCallEnded: (sid) => finalizeCall(sid),
  });
  const dtmf = new DtmfService({
    telephony, contexts, traces, publicBaseUrl: env.PUBLIC_BASE_URL,
    releaseLease: (id) => callState.release(id),
    endCall: async (sid, reason) => {
      await telephony.endCall(sid);
      registry.patch(sid, { endedReason: reason });
      registry.update(sid, "completed");
      await finalizeCall(sid);
    },
  });
  const executor = new ToolExecutor(telephony, fetch, warmTransfers, dtmf);
  const synthesize = limitedSynthesizer(createElevenLabsSynthesizer, redis, `${env.GLOBAL_REDIS_PREFIX}:{voice}:leases`, env.TTS_CONCURRENCY_LIMIT);
  const openings = new OpeningPreparation(synthesize, env.MAX_CONCURRENT_CALLS);
  const engine: EngineDeps = {
    transcribe: createDeepgramTranscriber,
    synthesize,
    model: createOpenAiModel(),
    executeTool: async (tool, call, ctx) => {
      const result = await executor.execute(tool, call, { ...ctx, usage: traces.for(ctx.callSid).usage });
      if (
        result.terminal && tool.type === "transferCall" && tool.transferMode !== "warm"
      )
        registry.patch(ctx.callSid, { transferStatus: "initiated" });
      return result;
    },
    endCall: async (sid, reason) => {
      await telephony.endCall(sid);
      registry.patch(sid, { endedReason: reason });
      registry.update(sid, "completed");
      await finalizeCall(sid);
    },
    onScreening: (sid) => registry.patch(sid, { screeningEncountered: true }),
  };
  const billing = new BillingService(db, calls, {
    getCallUsage: async (sid, accountSid) => {
      const auth = accountSid ? await credentials.forAccount(accountSid) : twilioSettings.current();
      if (!auth) throw new Error("The call's telephony account credentials are unavailable.");
      return createTwilioTelephony(() => auth).getCallUsage(sid);
    },
  });
  const serverEvents = new AssistantServerEvents({ traces, db, userId: env.WORKSPACE_USER_ID, calls, objects, baseUrl: env.PUBLIC_BASE_URL });
  await serverEvents.initialize();
  serverEvents.start();
  startupStage = "Redis job queue";
  let recordings: CallRecordings;
  const artifacts = new ArtifactQueue(
    env.REDIS_URL,
    async ({ sid, revision }) => {
      const record = await calls.get(sid);
      if (!record) throw new Error("Call is not persisted yet.");
      const recordingJob = /^recording-(RE[a-f0-9]{32})(?:-repair-\d+)?$/i.exec(revision);
      if (recordingJob) {
        const recordingSid = recordingJob[1];
        await recordings.process(sid, recordingSid);
        await artifacts.enqueue(sid, `recording-cost-${recordingSid}`, 1000);
        return;
      }
      await serverEvents.enqueueEndOfCall(sid);
      await calls.exportArtifacts(sid, objects);
      let result = await billing.finalize(sid);
      if ((await billing.pricing.forCall(sid)).hosting.storage) result = await billing.finalize(sid);
      traces.background(sid, "billing.reconciled", { status: result.cost.status ?? "unknown",
        reconciliation: result.cost.reconciliationStatus ?? "unknown", missingMeasurements: result.retryReasons.length,
        pricingVersion: result.cost.pricingVersion ?? "unknown", storageRevision: record.storageRevision ?? 0 });
      if (result.retryReasons.length)
        throw new Error(result.retryReasons.join(" "));
      await calls.markArchived(sid, record.storageRevision ?? 0);
      if (record.parentCallSid)
        await artifacts.enqueue(
          record.parentCallSid,
          `related-${sid}-${revision}`,
          1000,
        );
    },
    { prefix: env.REDIS_PREFIX, concurrency: env.ARTIFACT_CONCURRENCY },
  );
  recordings = new CallRecordings({
    traces,
    db, calls, objects, enabled: env.RECORDING_ENABLED,
    credentials: async (call) => {
      const auth = call.twilioAccountSid ? await credentials.forAccount(call.twilioAccountSid) : twilioSettings.current();
      if (!auth) throw new Error("Original recording account credentials are unavailable.");
      return auth;
    },
    enqueue: async (sid, recordingSid, retry) => {
      const revision = `recording-${recordingSid}`;
      if (retry && await artifacts.retryFailed(sid, revision)) return;
      await artifacts.enqueue(sid, retry ? `${revision}-repair-${Date.now()}` : revision);
    },
  });
  await recordings.initialize();
  await artifacts.ready();
  let dispatching = false;
  const dispatchPending = async () => {
    if (dispatching) return;
    dispatching = true;
    try {
      for (const sid of await calls.pendingArchives()) {
        const call = await calls.get(sid);
        if (call)
          await artifacts.enqueue(
            sid,
            `final-v${call.storageRevision ?? 0}`,
            5000,
          );
        await calls.markDispatched(sid);
      }
    } finally {
      dispatching = false;
    }
  };
  await dispatchPending();
  const dispatchTimer = setInterval(() => {
    void track(dispatchPending()).catch((error) =>
      logEvent("storage.dispatch_failed", {
        message: error instanceof Error ? error.message : "Unknown error",
      }),
    );
  }, 30000);
  dispatchTimer.unref();
  const finalizeCall = async (sid: string) => {
    await dtmf.callerEnded(sid);
    await registry.flush();
    await traces.flush();
    await serverEvents.enqueueEndOfCall(sid);
    const call = await calls.get(sid);
    if (call)
      await artifacts.enqueue(sid, `final-v${call.storageRevision ?? 0}`, 5000);
  };

  const meetingCapacity = new RedisCallState(redis, `${env.REDIS_PREFIX}:{meetings}`, `${env.GLOBAL_REDIS_PREFIX}:{calls}`, env.GLOBAL_CALL_LIMIT);
  const meetingTransport = new ManagedMeetingTransport(() => new ManagedMeetingDriver(undefined, {
    reserve: id => meetingCapacity.reserve(id, env.MAX_CONCURRENT_MEETINGS),
    release: id => meetingCapacity.release(id),
  }));
  const meetingJournal = new MeetingJournal(db, env.WORKSPACE_USER_ID);
  await meetingJournal.initialize();
  const meetingRecords = await meetingJournal.list();
  const meetings = new MeetingService({
    journal: meetingJournal,
    store: new MeetingStore(join(env.DATA_DIR, "meetings.json"), record => meetingJournal.save(record), meetingRecords.length ? meetingRecords : undefined),
    agents: store,
    tools,
    engine,
    drivers: () => env.MEETING_TRANSPORT === "managed" ? meetingTransport.create() : new GoogleMeetBrowserDriver(),
    avatars: createLiveAvatar,
    traces: new TraceStore(meetingJournal),
  });
  const whatsapp = new WhatsAppService(db, mongo.db(env.AUTH_DATABASE), env.WORKSPACE_USER_ID, store, engine);
  const whatsappVoice = new WhatsAppVoice(whatsapp, store, tools, { ...engine, executeTool: (tool, call, ctx) => executor.execute(tool, call, ctx) }, {
    reserve: id => !draining && resources.canDispatch ? callState.reserve(`whatsapp:${id}`, Math.min(env.MAX_CONCURRENT_CALLS, 2)) : Promise.resolve(false),
    renew: id => callState.reserve(`whatsapp:${id}`, Math.min(env.MAX_CONCURRENT_CALLS, 2)),
    release: id => callState.release(`whatsapp:${id}`),
  });
  whatsapp.onCall = async call => { void track(whatsappVoice.event(call)).catch(() => logEvent("whatsapp.call_failed", {})); };
  whatsapp.onDisconnect = () => whatsappVoice.close();
  await whatsapp.initialize();
  const deps: HttpDeps = {
    whatsappRouter: whatsappAdmin(whatsapp),
    dtmf,
    synthesize,
    health: readiness({ database: () => db.command({ ping: 1 }, { timeoutMS: 1500 }), redis: () => redis.ping(), resources: () => !draining && resources.healthy }),
    openings,
    store,
    registry,
    tools,
    pool,
    traces,
    contexts,
    telephony,
    listVoices: listElevenLabsVoices,
    pendingCalls: 0,
    warmTransfers,
    twilioSettings,
    phoneNumbers,
    calls,
    objects,
    callState,
    finalizeCall,
    serverEvents: serverEvents.outbox,
    callExportsRouter: dashboardCallExports(db, env.WORKSPACE_USER_ID, calls),
    billingRouter: billingRoutes(db, env.WORKSPACE_USER_ID, billing.pricing),
    meetings,
    retryStorage: async (sid) => {
      const call = await calls.get(sid);
      if (
        !(await artifacts.retryFailed(
          sid,
          `final-v${call?.storageRevision ?? 0}`,
        ))
      )
        await artifacts.enqueue(sid, `manual-${Date.now()}`);
    },
    recordings,
  };
  startupStage = "HTTP listeners";
  const api = await createApiV1({
    canDispatch: () => !draining && resources.canDispatch,
    openings,
    orgId: env.WORKSPACE_USER_ID,
    authDb: mongo.db(env.AUTH_DATABASE || env.MONGODB_DATABASE),
    db,
    redis,
    callState,
    calls,
    tools,
    objects,
    telephony,
    twilioSettings,
    phoneNumbers,
    registry,
    traces,
    contexts,
  });
  const publicServer = createServer(express().use(whatsappPublic(whatsapp)).use(meetingTransport.router()).use(createRootApp(api, createPublicApp(deps))));
  const meetingMedia = meetingTransport.attach(publicServer);
  const media = attachMediaServer(publicServer, {
    factory: (init) =>
      init.purpose === "warm-consultation"
        ? createConsultationSession(init, engine, warmTransfers)
        : createRuntimeSession({ ...init, preparedOpening: openings.take(init.callSid) }, engine, env.OPENAI_API_KEY),
    onResumed: (id, sid) => warmTransfers.resumed(id, sid),
    onDtmfResumed: (resume, sid) => dtmf.resumed(resume, sid),
    pool,
    registry,
    traces,
    contexts,
    callState,
    maxConcurrentCalls: env.MAX_CONCURRENT_CALLS,
    onStarted: (sid) => track(recordings.confirmStarted(sid)),
  });
  publicServer.listen(env.PORT, "127.0.0.1", () =>
    logEvent("server.public_listening", { port: env.PORT }),
  );
  await api.dispatcher.start();
  deps.enqueueCall = (input, key) => api.calls.createDashboard(input, key);
  deps.queueStatus = async () => ({ queued: await db.collection("call_requests").countDocuments({ phase: { $in: ["queued", "scheduled"] } }), active: await callState.activeCount(), limit: Math.min(env.MAX_CONCURRENT_CALLS, env.GLOBAL_CALL_LIMIT) });
  deps.createCallRouter = api.sessionCallRouter;
  deps.apiKeysRouter = keyManagementRoutes(api.keys, env.WORKSPACE_USER_ID, env.PUBLIC_BASE_URL.replace(/\/workspaces\/[^/]+\/?$/, ""));
  const adminApp = createAdminApp(deps, {
    router: createAuthRouter(authStore, env.AUTH_API_SECRET),
    requireUser: requireUser(authStore, env.WORKSPACE_USER_ID),
    audit: (user, action, item) => authStore.organizations.audit(env.WORKSPACE_USER_ID, user, action, item),
  });
  adminApp.get("/metrics", (_req, res) => {
    void metrics.render().then((body) => res.type("text/plain; version=0.0.4").send(body));
  });
  const admin = adminApp.listen(env.ADMIN_PORT, env.ADMIN_HOST, () =>
    logEvent("server.admin_listening", { port: env.ADMIN_PORT }),
  );
  await Promise.all([publicServer, admin].map(server => server.listening ? Promise.resolve() : new Promise<void>(resolve => server.once("listening", resolve))));
  process.send?.({ type: "ready", public: (publicServer.address() as { port: number }).port, admin: (admin.address() as { port: number }).port });
  logEvent("configuration", {
    calling_ready: !missingCallConfiguration(twilioSettings.current()).length,
    missing: missingCallConfiguration(twilioSettings.current()).join(", "),
  });
  logEvent("server.endpoints", {
    publicBaseUrl: env.PUBLIC_BASE_URL || "(not set)",
    inbound: `${env.PUBLIC_BASE_URL}/twilio/voice/inbound`,
    media: `${env.PUBLIC_BASE_URL.replace(/^https/, "wss")}/media`,
    storage: "mongodb/redis/s3",
  });
  void track(warmTransfers.recoverAfterRestart()).catch((error) =>
    logEvent("transfer.recovery_failed", {
      message: error instanceof Error ? error.message : "Unknown error",
    }),
  );
  let reconciling = false;
  const recoverRecordings = () => {
    if (!reconciling) {
      reconciling = true;
      void track(reconcileEndedCalls({ db, calls, registry, traces, state: callState, finalize: finalizeCall,
        usage: async (sid, account) => {
          const auth = account ? await credentials.forAccount(account) : twilioSettings.current();
          if (!auth) throw new Error("Original telephony credentials are unavailable.");
          return createTwilioTelephony(() => auth).getCallUsage(sid);
        },
      })).catch(() => logEvent("call.recovery_failed", {})).finally(() => { reconciling = false; });
    }
    void track(recordings.recover()).catch(() => logEvent("recording.recovery_failed", { message: "Recording recovery could not access durable storage." }));
  };
  recoverRecordings();
  const recordingTimer = setInterval(recoverRecordings, 30_000);
  recordingTimer.unref();
  const workspaceBusy = async () => {
    const [recordingPending, webhooksPending, queued, pending, whatsappPending] = await Promise.all([
      db.collection("recording_requests").findOne({ state: { $in: ["requested", "starting", "started", "processing"] } }),
      serverEvents.outbox.pending(),
      db.collection("call_requests").findOne({ phase: { $in: ["queued", "scheduled", "dialing"] } }),
      db.collection("calls").findOne({ $or: [{ storagePending: true }, { status: { $nin: ["completed", "failed"] } }] }),
      db.collection("whatsapp_events").findOne({ state: { $in: ["pending", "processing"] } }),
    ]);
    return !!whatsappPending || whatsapp.busy || whatsappVoice.activeCount > 0 || !!recordingPending || webhooksPending || !!queued || !!pending || background.size > 0 || registry.activeCount > 0 || deps.pendingCalls > 0 || pool.size > 0 || meetings.list().some(m => !["ended", "failed", "needs-login"].includes(m.phase));
  };
  const activityTimer = setInterval(() => {
    void workspaceBusy().then(busy => process.send?.({ type: "activity", busy })).catch(() => {});
  }, 10_000);
  activityTimer.unref();
  let shutdownTask: Promise<void> | undefined;
  const shutdown = (): Promise<void> =>
    (shutdownTask ??= (async () => {
      draining = true;
      resources.close();
      clearInterval(dispatchTimer);
      clearInterval(recordingTimer);
      recordings.stopRecovery();
      clearInterval(activityTimer);
      await api.dispatcher.stop();
      // Stop admitting requests first, then allow accepted callbacks and socket close
      // handlers to finish before draining their writes and closing storage clients.
      const closeHttp = (server: typeof publicServer) =>
        new Promise<void>((resolve, reject) => {
          server.close((error) => (error ? reject(error) : resolve()));
          server.closeIdleConnections();
        });
      const publicClosed = closeHttp(publicServer);
      const adminClosed = closeHttp(admin);
      await whatsapp.stop();
      await whatsappVoice.close();
      await meetings.shutdown();
      meetingMedia.close();
      warmTransfers.shutdown();
      dtmf.shutdown();
      openings.close();
      pool.closeAll();
      for (const client of media.clients) client.terminate();
      const mediaClosed = new Promise<void>((resolve, reject) => {
        media.close((error) => (error ? reject(error) : resolve()));
      });
      await Promise.all([publicClosed, adminClosed, mediaClosed]);
      await Promise.allSettled([...background]);
      // Aborted model streams record their partial usage in promise finalizers.
      await new Promise<void>((resolve) => setImmediate(resolve));
      await warmTransfers.flush();
      await registry.flush();
      await traces.flush();
      await artifacts.close();
      await serverEvents.close();
      // Worker completion can race the first drain and emit additional trace data.
      await registry.flush();
      await traces.flush();
      await redis.quit();
      await mongo.close();
      objects.close();
    })());
  process.on("message", (message: { type?: string }) => {
    if (message.type === "stop-if-idle") void workspaceBusy().then(async busy => {
      if (!busy) { await shutdown(); process.exit(0); }
    }).catch(() => {});
  });
  process.once("disconnect", () => void shutdown().finally(() => process.exit(0)));
  process.once("SIGTERM", () => void shutdown().then(() => process.exit(0), () => process.exit(1)));
  process.once("SIGINT", () => void shutdown().then(() => process.exit(0), () => process.exit(1)));
}
void main().catch((error) => {
  console.error(
    "storage.startup_failed",
    { stage: startupStage, ...errorDetail(error), httpStatus: error?.$metadata?.httpStatusCode ?? null },
  );
  process.exit(1);
});
