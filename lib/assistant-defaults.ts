import { assistantSchema } from "./config";
export function newAssistantInput() {
  return assistantSchema.parse({ name: "New assistant", systemPrompt: "You are a helpful voice assistant. Be concise and use attached tools when appropriate." });
}
