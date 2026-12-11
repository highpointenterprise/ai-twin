import assert from "node:assert/strict";
import test from "node:test";
import { assistantSchema } from "../lib/config";
import { personalityInstructions } from "../lib/personality";
import { buildSystemPrompt } from "../server/engine/prompt";
import { toAgentInput, toApiAssistant } from "../server/api/v1/mappers/assistant";
const base = { name: "Test", systemPrompt: "Help the caller." };
test("empty packs leave Classic prompts unchanged", () => {
  const a = { ...assistantSchema.parse(base), id: "test" };
  const { personalityPacks, speakerInstructions, ...legacy } = a;
  assert.equal(buildSystemPrompt(a, ""), buildSystemPrompt(legacy as typeof a, ""));
  assert.equal(personalityInstructions(), "");
  assert.deepEqual(personalityPacks, []);
});
test("packs reject invalid IDs and duplicates", () => {
  for (const ids of [["bad"], ["warm", "warm"], "calm"]) assert.equal(assistantSchema.safeParse({ ...base, personalityPacks: ids }).success, false);
});
test("public mapping preserves delivery settings", () => {
  const a = toAgentInput({ name: "Test", personalityPacks: ["warm", "concise"], speakerInstructions: "Be reassuring." });
  const b = toApiAssistant({ ...a, id: "test", orgId: "owner", createdAt: "now", updatedAt: "now" });
  assert.deepEqual(b.personalityPacks, a.personalityPacks);
  assert.equal(b.speakerInstructions, a.speakerInstructions);
});
