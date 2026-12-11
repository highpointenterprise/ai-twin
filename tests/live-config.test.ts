import test from "node:test";
import assert from "node:assert/strict";
import { assistantSchema } from "../lib/config";
import { liveConfigSchema } from "../lib/live-config";
const base = { name: "Test", systemPrompt: "Help." };
test("old assistants default to Classic and retain configuration through switching", () => {
 const a = assistantSchema.parse(base);
 assert.equal(a.voiceMode, "classic");
 assert.equal(a.liveConfig.deterministicSpeechSource, "live");
 const live = assistantSchema.parse({ ...a, voiceMode: "live" });
 const classic = assistantSchema.parse({ ...live, voiceMode: "classic" });
 assert.deepEqual(classic, a);
});
test("Live config rejects invented provider controls and unsafe deterministic sources", () => {
 for (const body of [{ vadThreshold: .4 }, { voice: "invented" }, { model: "gpt-realtime" }, { deterministicSpeechSource: "unsupported" }, { startupTimeoutMs: 0 }, { acknowledgementDelayMs: -1 }]) assert.equal(liveConfigSchema.safeParse(body).success, false);
});
