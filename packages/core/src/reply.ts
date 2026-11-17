// Overheard messages: in a group the bot reads everything, but most of it is
// the family talking to each other. The model answers those with a marker and
// the interface posts nothing.

/** What the model answers when an overheard message needs nothing from it. */
export const SILENT_REPLY = "[silent]";

/** Appended to the system prompt for a message that did not address the bot. */
export const OVERHEARD_RULE = [
  "The latest message was NOT addressed to you: nobody called you by name or replied to you. You read everything in this chat, but most of it is the family talking to each other.",
  "Act only if the message is plainly shopping business: something to buy or that ran out, something already bought, or a question about the shopping list, the basket, prices or what the family buys. Then use the tools and confirm in one short line, as usual.",
  `In every other case (small talk, plans, jokes, news, anything you are unsure about) do not answer and do not ask a clarifying question: reply with exactly ${SILENT_REPLY} and nothing else. It is a code, not a word: write it in these exact characters and never translate it.`,
].join("\n");

/**
 * Is `text` the silent marker? Tolerates the case, quotes and full stop a
 * model may add, and a marker it translated ("[беззвучно]"): a reply that is
 * nothing but one short bracketed phrase is never a real answer.
 */
export function isSilentReply(text: string): boolean {
  if (text.toLowerCase().includes(SILENT_REPLY)) return true;
  if (/^\s*\[[^[\]\n]{1,30}\][\s.]*$/u.test(text)) return true;
  return text.replace(/[^\p{L}]/gu, "").toLowerCase() === "silent";
}

export interface TurnEnd {
  addressed: boolean;
  /** The model's final text, trimmed; empty when it produced none. */
  text: string;
  /** The model call failed and `text` is the error line. */
  failed: boolean;
  /** A tool ran this turn. Some change things at once (basket_remove), so none may pass without a trace. */
  acted: boolean;
  /** Shop actions waiting for a tap; their buttons need a message to hang under. */
  pending: number;
  roundsExhausted: boolean;
}

/**
 * The text a turn ends with, and whether it ends without a reply. Only an
 * overheard message can end silent, and never once a tool ran or while
 * buttons wait for a tap.
 */
export function settleReply(end: TurnEnd): { text: string; silent: boolean } {
  const marker = isSilentReply(end.text);
  if (!end.addressed && !end.acted && end.pending === 0 && (marker || end.failed || !end.text)) return { text: "", silent: true };
  if (end.text && !marker) return { text: end.text, silent: false };
  return {
    text: end.roundsExhausted ? "I did several steps but did not reach a final answer. What exactly should I do next?" : "…",
    silent: false,
  };
}
