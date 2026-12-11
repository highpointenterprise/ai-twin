import test from "node:test";
import assert from "node:assert/strict";
import { liveSettings } from "../server/voice/settings";
import { liveConfigSchema } from "../lib/live-config";
test("server registry is consistent with validation and callers cannot mutate the cache", () => {
 const a = liveSettings(1000);
 for (const model of a.models) for (const voice of a.voices) assert.ok(liveConfigSchema.safeParse({ model, voice }).success);
 assert.deepEqual(a.defaults, liveConfigSchema.parse({}));
 a.voices.length = 0;
 assert.ok(liveSettings(1001).voices.length > 0);
 assert.equal(a.voicePreviewSupported, false);
 assert.equal(a.settings.some(s => /vad|temperature|speed/i.test(s.key)), false);
});
