import { liveConfigSchema, liveModels, liveVoices } from "../../lib/live-config";
export const LIVE_SETTINGS_VERSION = "2026-12-11-live-only";
export function liveSettings(_now?: number) {
 return {
  version: LIVE_SETTINGS_VERSION, source: "verified-registry", defaults: liveConfigSchema.parse({}),
  models: [...liveModels], voices: [...liveVoices], voicePreviewSupported: false,
  settings: [
   { key: "model", label: "Speaker model", type: "select", options: [...liveModels], help: "Live audio model. Access depends on your OpenAI account." },
   { key: "voice", label: "Live voice", type: "select", options: [...liveVoices], help: "Used for conversation, openings, screening, voicemail and transfer messages." },
   { key: "backendModel", label: "Reasoner model", type: "text", maxLength: 128, help: "Enter an available GPT model ID. This model receives the reasoner prompt and executes tools." },
   { key: "reasoningEffort", label: "Reasoning effort", type: "select", options: ["auto", "none", "minimal", "low", "medium", "high", "xhigh"], help: "Auto uses the server default. Supported effort levels depend on the selected model; non-reasoning models do not use this setting." },
   { key: "classicFallback", label: "Classic startup fallback", type: "boolean", help: "Only if Live fails to start. Requires a working Classic configuration. Never used for individual Live call phases." },
   { key: "acknowledgementDelayMs", label: "Acknowledgement delay (ms)", type: "number", min: 0, max: 10000, step: 1, help: "Delay before automatic delegation acknowledgement." },
   { key: "startupTimeoutMs", label: "Startup timeout (ms)", type: "number", min: 1000, max: 15000, step: 100, help: "Application connection timeout." },
   { key: "store", label: "Store Live sessions with the provider", type: "boolean", help: "Off by default. Application recordings are separate." },
  ],
  differences: [
   "Live mode uses Live audio and transcripts throughout the call. It does not use Classic, Deepgram, or ElevenLabs for screening or voicemail.",
   "Speaker and reasoner prompts inherit the existing system prompt until you customize them. Call context and enabled call-handling instructions are included in both.",
   "Live interprets screening, voicemail and caller cues probabilistically; detection and emotional interpretation are not guaranteed.",
   "Live has no exact generation-complete event. Fixed-message completion uses the generated transcript, audio quiet period and telephone playback acknowledgement; unconfirmed voicemail is reported explicitly.",
   "Live duration, reasoner tokens and telephony are separate charges. Classic fallback is optional and applies only at startup.",
  ],
 };
}
