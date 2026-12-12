import {isWebChat} from './web-chat';

/** One clock for a requested answer, separate from whether its implementation is still healthy. */
export const PROMPT_ANSWER_REMINDER_MS=2*60_000;
export const PROMPT_ANSWER_OVERDUE_MS=3*60_000;

/**
 * Whether a recipient can act on the two-minute "answer the question now" reminder. A web chat
 * (ChatGPT, the Gemini app) has no tools, so it cannot run the reply command the reminder names;
 * its whole turn is its answer, and a reminder delivered as a new message would be typed into his
 * private chat as a second prompt. On 2026-12-12 one such reminder for an already answered request
 * reached a ChatGPT session, was refused before sending, and surfaced to Tejas as a misleading
 * "ChatGPT retry stopped" alert. Both reminder routes (this instance's requests and a peer's
 * deliveries) ask this one function, so a web chat never receives one, nor does a consultation-only
 * copy, which likewise answers with its turn and has no reply command; its overdue notice still
 * goes to the asker at three minutes.
 */
export function receivesQuestionReminder(session:{provider_id:string|null}|null|undefined,interactionPolicy?:string|null):boolean {
  return !!session?.provider_id&&!isWebChat(session.provider_id)&&interactionPolicy!=='consultation-only';
}
