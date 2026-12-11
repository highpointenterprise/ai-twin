import test from "node:test";
import assert from "node:assert/strict";
import { createVoiceRuntime } from "../server/voice/factory";
import { ClassicRuntime } from "../server/voice/classic";
import { agent } from "./helpers";
import { CallTrace } from "../server/observability/trace";
import type { EngineDeps, SessionInit } from "../server/core/ports";
test("factory defaults to Classic and invokes Live only for opted-in assistants", async () => {
 const init: SessionInit = { agent: agent(), callSid: "test", streamSid: "stream", brief: "", send: () => {}, trace: new CallTrace("test") };
 const deps = {} as EngineDeps;
 let invoked = false;
 const live = () => { invoked = true; return new ClassicRuntime(init, deps); };
 assert.ok(createVoiceRuntime(init, deps, live) instanceof ClassicRuntime);
 assert.equal(invoked, false);
 createVoiceRuntime({ ...init, agent: agent({ voiceMode: "live" }) }, deps, live);
 assert.equal(invoked, true);
 const runtime = new ClassicRuntime(init, deps); runtime.dispose();
 await assert.rejects(runtime.start(), /disposed/);
});
