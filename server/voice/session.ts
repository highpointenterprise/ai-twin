import type { ConversationSession, EngineDeps, SessionInit } from "../core/ports";
import { createVoiceRuntime } from "./factory";
import { LiveRuntime } from "./live";
export function createRuntimeSession(init: SessionInit, deps: EngineDeps, apiKey: string): ConversationSession {
  const runtime = createVoiceRuntime(init, deps, (options, engine) => new LiveRuntime(options, engine, apiKey));
  let started = false, closed = false, bytes = 0;
  const audio: string[] = [];
  void runtime.start().then(() => {
    if (closed) return;
    started = true;
    for (const chunk of audio) runtime.handleInboundAudio(chunk);
    audio.length = 0; bytes = 0;
  }).catch(() => {
    if (closed) return;
    init.trace.log("voice.start_failed");
    void deps.endCall?.(init.callSid, "speech-provider-error");
    runtime.dispose(); closed = true;
  });
  return {
    pushAudio(chunk) {
      if (closed) return;
      if (started) { runtime.handleInboundAudio(chunk); return; }
      audio.push(chunk); bytes += Buffer.byteLength(chunk, "base64");
      while (bytes > 120000 && audio.length) bytes -= Buffer.byteLength(audio.shift()!, "base64");
    },
    handleMark(name) { if (!closed) runtime.handleMark(name); },
    handleDtmf(digit) { if (!closed) runtime.handleDtmf(digit); },
    close() { if (closed) return; closed = true; audio.length = 0; runtime.dispose(); },
  };
}
