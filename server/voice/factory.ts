import type { EngineDeps, SessionInit } from "../core/ports";
import type { VoiceRuntime } from "./runtime";
import { ClassicRuntime } from "./classic";
export type RuntimeConstructor = (init: SessionInit, deps: EngineDeps) => VoiceRuntime;
export function createVoiceRuntime(init: SessionInit, deps: EngineDeps, live: RuntimeConstructor): VoiceRuntime {
  return init.agent.voiceMode === "live" ? live(init, deps) : new ClassicRuntime(init, deps);
}
