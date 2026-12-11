import { z } from "zod";
export const liveModels = ["gpt-live-1.1", "gpt-live-1"] as const;
export const liveVoices = ["alloy", "ash", "ballad", "beacon", "bossa", "cedar", "cinder", "coral", "delta", "echo", "gleam", "marin", "meridian", "quartz", "ripple", "sage", "shida", "shimmer", "stone", "tempo", "verse", "vesper", "willow"] as const;
export const liveConfigSchema = z.object({
  model: z.enum(liveModels).default("gpt-live-1.1"),
  voice: z.enum(liveVoices).default("marin"),
  deterministicSpeechSource: z.enum(["live", "classic"]).default("live"),
  speakerPrompt: z.string().trim().max(16000).default(""),
  reasonerPrompt: z.string().trim().max(16000).default(""),
  classicFallback: z.boolean().default(false),
  reasoningEffort: z.enum(["auto", "none", "minimal", "low", "medium", "high", "xhigh"]).default("auto"),
  backendModel: z.string().trim().min(1).max(128).default("gpt-4.1"),
  acknowledgementDelayMs: z.number().int().min(0).max(10000).default(400),
  store: z.boolean().default(false),
  startupTimeoutMs: z.number().int().min(1000).max(15000).default(5000),
}).strict();
export type LiveConfig = z.infer<typeof liveConfigSchema>;
export type VoiceMode = "classic" | "live";
