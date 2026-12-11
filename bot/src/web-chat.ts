/**
 * Web chats thnkr.ing types into on the server's signed-in Chrome: ChatGPT and the Gemini app.
 * They have no tools and no project folder, take one message at a time, cannot be stopped, and the
 * whole turn is their reply. Which providers those are comes from the provider contract; code that
 * is true of a web chat asks `isWebChat`, and only what belongs to ChatGPT's own site (thinking
 * levels, Pro limits, answer duties, files) still names it.
 *
 * The Gemini app joined on 2026-12-10 (Tejas: "we need the, be able to like pick Gemini as a
 * provider … especially if you're … resuming a conversation or … creating anyone")
 * [decision: google-ai-chats-two-way-through-server-browser]. Its provider id is `gemini-web`;
 * `gemini` stays the imported Gemini record it can continue.
 */
import { PROVIDER_CONTRACT } from "./provider-contract";

export function isWebChat(provider: string | null | undefined): boolean {
  return !!provider && (PROVIDER_CONTRACT as Record<string, { runsIn: string } | undefined>)[provider]?.runsIn === "capability-host";
}

/** For queries: the same providers as a quoted SQL list. */
export const WEB_CHAT_SQL = Object.entries(PROVIDER_CONTRACT).filter(([, contract]) => contract.runsIn === "capability-host")
  .map(([provider]) => `'${provider}'`).join(",");

/** The Gemini app picks its own model; sessions record this one name. */
export const GEMINI_WEB_MODEL = "gemini-app";
/** The one Google account signed in to the server's Chrome; thnkr.ing refuses any other binding. */
export const GEMINI_WEB_ACCOUNT_SCOPE = "gemini:tejastej.dc@gmail.com";

/** The Gemini app chat an imported record is of, when it is one that can be continued. AI Mode
 * threads (`conversation:ai-mode:…`) and loose Takeout activity are not. */
export function geminiChatId(source: { provider?: unknown; nativeId?: unknown } | null | undefined): string | null {
  if (source?.provider !== "gemini" || typeof source.nativeId !== "string") return null;
  return /^conversation:(c_[0-9a-f]{8,32})$/.exec(source.nativeId)?.[1] ?? null;
}
