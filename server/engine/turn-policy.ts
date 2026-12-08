const MAX_HOLD_MS = 900;

export const isPresenceCheck = (text: string): boolean =>
  /^(?:(?:hi|hey|hello)[\s,.!?]*)?(?:hello|hi|hey|are you (?:still )?there|can you hear me|anyone there)[\s.!?]*$/i.test(text.trim());

export function mayBePresenceCheck(text: string): boolean {
  const words = text.toLowerCase().replace(/[,.!?]/g, " ").trim().replace(/\s+/g, " ");
  const rest = words.replace(/^(?:hello|hi|hey) /, "");
  return isPresenceCheck(text) || ["are you there", "are you still there", "can you hear me", "anyone there"]
    .some(phrase => phrase.startsWith(rest + " "));
}

export function allowsOutboundTransfer(caller: string, lastAssistant: string, exchanged: boolean): boolean {
  const text = caller.replace(/’/g, "'");
  if (/\b(?:do not|don't|never|no need to|didn't ask|did not ask)\b.{0,35}\b(?:transfer|connect|speak|talk|put me through)\b/i.test(text)) return false;
  if (/\b(?:transfer|connect|put you through)\b[^?]*\?\s*$/i.test(lastAssistant)) {
    if (/^(?:no|nope|not now|not yet|no thanks)\b/i.test(text.trim())) return false;
    if (/^(?:yes|yeah|sure|please do|go ahead)\b/i.test(text.trim())) return true;
  }
  if (exchanged) return true;
  if (/\b(?:(?:can|could|may) I|I(?:'d like| would like| want| need) to) (?:please )?(?:speak|talk) (?:to|with)\s+\S/i.test(text)) return true;
  return /^(?:(?:hey|hi|hello)[\s,.!]+)?(?:please\s+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:(?:transfer|connect) (?:me\b|(?:this call )?to\s+\S)|put me through\b|(?:speak|talk) (?:with|to)\s+\S)/i.test(text.trim());
}

const DANGLING_TAIL =
  /\b(?:and|but|or|so|because|if|that|which|who|with|to|for|of|the|a|an|my|our|your|at|in|on|about|then|also|plus|like|um+|uh+|er+|hmm+)[\s,.…-]*$/i;
const TRAILING_FILLER = /\b(?:um+|uh+|er+|hmm+)[\s,.…-]*$/i;
const ELLIPSIS_TAIL = /(?:\.{3}|…|,|-)\s*$/;
const NUMBER_REQUEST =
  /\b(?:phone|number|digits?|account|zip|postal|code|card|pin|extension)\b/i;
const DIGIT_WORDS =
  /\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine)\b/gi;

const spokenDigitCount = (text: string): number =>
  (text.match(/\d/g)?.length ?? 0) + (text.match(DIGIT_WORDS)?.length ?? 0);

const isComplete = (text: string): boolean => /[?!]\s*$/.test(text);

export function isUnfinishedUtterance(text: string): boolean {
  return text.trim().split(/\s+/).length <= 4 && !text.includes("?") && !isComplete(text) &&
    (DANGLING_TAIL.test(text) || ELLIPSIS_TAIL.test(text) ||
    /\b(?:am|is|are|would|could|should)\s*$/i.test(text));
}

export const continuationHoldMs = (
  transcript: string,
  lastAgentText: string,
): number => {
  const text = transcript.trim();
  if (!text || isComplete(text)) return 0;
  if (TRAILING_FILLER.test(text)) return MAX_HOLD_MS;
  if (DANGLING_TAIL.test(text)) return 700;
  if (ELLIPSIS_TAIL.test(text)) return 600;
  const digits = spokenDigitCount(text);
  if (digits > 0 && digits < 7 && NUMBER_REQUEST.test(lastAgentText)) return 800;
  return 0;
};
