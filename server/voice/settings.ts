import { liveConfigSchema, liveModels, liveVoices } from "../../lib/live-config";
export const LIVE_SETTINGS_VERSION = "2026-12-11";
const ttlMs = 300000;
let cached: { until: number; value: ReturnType<typeof build> } | undefined;
function build() {
 return {
  version: LIVE_SETTINGS_VERSION, source: "verified-registry", defaults: liveConfigSchema.parse({}),
  models: [...liveModels], voices: [...liveVoices], voicePreviewSupported: false,
  settings: [
   { key: "model", label: "Live model", type: "select", options: [...liveModels], help: "Account access is checked when the session starts." },
   { key: "voice", label: "Live voice", type: "select", options: [...liveVoices], help: "Fixed for the duration of a session." },
   { key: "backendModel", label: "Delegated reasoning model", type: "text", maxLength: 128, help: "Uses the existing backend model routing and tool validation." },
   { key: "acknowledgementDelayMs", label: "Acknowledgement delay (ms)", type: "number", min: 0, max: 10000, step: 1, help: "Delay before automatic delegation acknowledgement. The model may still speak earlier. This application's limit is 10 seconds." },
   { key: "startupTimeoutMs", label: "Startup timeout (ms)", type: "number", min: 1000, max: 15000, step: 100, help: "Application timeout, not an OpenAI voice control." },
   { key: "store", label: "Store Live sessions with the provider", type: "boolean", help: "Off by default. Application recording settings are separate." },
   { key: "deterministicSpeechSource", label: "Deterministic speech", type: "select", options: ["classic"], help: "Classic handles voicemail, screening and transfer announcements." },
  ],
  differences: [
   "If Live cannot start, the call falls back to the saved Classic configuration. The call log records the effective mode.",
   "Live controls conversational turn-taking. Classic VAD and voice sliders do not tune Live speech.",
   "Classic handles fixed speech, IVR, screening and voicemail. Deepgram and any Classic voice usage are billed separately.",
   "Live audio has no provider playback-complete event; generated transcripts are not proof the caller heard every word.",
   "Live session time and delegated backend tokens are separate charges. Provider access depends on your account.",
  ],
 };
}
export function liveSettings(now = Date.now()) {
 if (!cached || cached.until <= now) cached = { until: now + ttlMs, value: build() };
 return structuredClone(cached.value);
}
