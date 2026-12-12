import type { ChatMessage } from "../core/ports";

export function liveReasonerHistory(history: ChatMessage[]): ChatMessage[] {
 const results = new Map(history.filter(m => m.role === "tool" && m.toolCallId).map(m => [m.toolCallId!, m]));
 const messages: ChatMessage[] = [];
 for (const message of history) {
  if (message.role === "tool") continue;
  if (message.role === "assistant" && message.toolCalls?.length) {
   const calls = message.toolCalls.filter(call => results.has(call.id));
   if (calls.length) {
    messages.push({ ...message, toolCalls: calls });
    for (const call of calls) messages.push(results.get(call.id)!);
   } else if (message.content) messages.push({ role: "assistant", content: message.content });
  } else messages.push(message);
 }
 return messages;
}
