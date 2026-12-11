import { StandardSession } from "../engine/standard-session";
import type { EngineDeps, SessionInit } from "../core/ports";
import type { VoiceRuntime } from "./runtime";
export class ClassicRuntime implements VoiceRuntime {
  protected session?: StandardSession;
  protected disposed = false;
  constructor(protected readonly init: SessionInit, protected readonly deps: EngineDeps) {}
  async start(): Promise<void> {
    if (this.disposed) throw new Error("Runtime is disposed.");
    this.session ??= new StandardSession(this.init, this.deps);
  }
  handleInboundAudio(base64: string): void { this.session?.pushAudio(base64); }
  handleMark(name: string): void { this.session?.handleMark(name); }
  handleDtmf(digit: string): void { this.session?.handleDtmf(digit); }
  async sendDTMF(keys: string): Promise<void> {
    if (!this.session) throw new Error("Runtime has not started.");
    await this.session.sendRuntimeDtmf(keys);
  }
  injectContext(text: string): void { this.session?.injectRuntimeContext(text); }
  async endCall(reason: string): Promise<void> { await this.session?.endRuntimeCall(reason); }
  getUsage() { return this.init.trace.usage.snapshot(); }
  dispose(): void { if (this.disposed) return; this.disposed = true; this.session?.close(); }
}
