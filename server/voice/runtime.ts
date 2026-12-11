import type { CallUsage } from "../../lib/types";
export interface VoiceRuntime {
  start(): Promise<void>;
  handleInboundAudio(base64: string): void;
  handleMark(name: string): void;
  handleDtmf(digit: string): void;
  sendDTMF(keys: string): Promise<void>;
  injectContext(text: string): void;
  endCall(reason: string): Promise<void>;
  getUsage(): CallUsage;
  dispose(): void;
}
