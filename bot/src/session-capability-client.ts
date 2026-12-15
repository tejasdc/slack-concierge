import { createHash } from "node:crypto";
import { thinkeringConfigured, thinkeringRequest } from "./thinkering-capability-target";
import { isAbsolute } from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { AgentProvider, ProviderCapabilities } from "./providers";
import type { RunResult } from "./codex";
import { ProviderDispatchError, ProviderTurnCancelledError } from "./provider-failures";
import { awaitingOutside } from "./storage-observation";

export interface CapabilityRunRef {
  operationId: string;
  sessionId: string;
  inputId: string;
  runId: string;
}

export interface SourceEvidence {
  sourceId: string;
  sourceVersion: string;
  eventId: string;
  ordinal: number;
  role: "user" | "assistant" | "tool";
  locator: string;
  textHash: string;
  text: string;
}

export interface CapabilitySource {
  id: string;
  provider: "codex" | "claude-code" | "chatgpt" | "gemini";
  scope: string;
  nativeId: string;
  synthetic: boolean;
  title: string;
  createdAt: string;
  project: string | null;
  version: string;
  branch: string;
  messages: SourceEvidence[];
  omissions: string[];
  consultation: { sourceId: string; sourceVersion: string; boundary: string; packetVersion: "dialogue-v1" } | null;
  reconstruction?: SourceRef & { packetVersion: "gemini-export-dialogue-v1"; dialogueDigest: string };
}

export interface SourceRefresh {
  accountScope: string | null;
  state: "idle" | "refreshing" | "partial" | "failed";
  inventoryComplete: boolean;
  discovered: number;
  saved: number;
  indexed: number;
  failed: number;
  reportedTotal: number | null;
  lastAttemptAt: string | null;
  lastCompleteAt: string | null;
  reason: string | null;
}

export interface SourceSearchResult {
  sources: CapabilitySource[];
  matches: SourceEvidence[];
  complete: boolean;
  reason: string | null;
  indexedAt: string | null;
  refresh: SourceRefresh[];
}

export interface SourceRef { sourceId: string; sourceVersion: string; branch: string }

export interface CapabilityMessage {
  id: string;
  role: string;
  content: string;
  tool: string | null;
  phase: string | null;
  detailKey?: string;
  submissionId?: string;
  toolCallId?: string;
  turnId?: string;
  attachments?: { id: string; name: string; contentType: string }[];
  richContent?: { version: 1; parts: Record<string, unknown>[] };
  source?: SourceEvidence;
  contentDetail?: { digest: string; bytes: number; parts: number };
}

export interface ChatGptBinding {
  accountScope: string;
  sessionId: string;
  anchor?: { sourceId: string; sourceVersion: string; messageId: string; branch: string; textHash: string };
}

export interface CapabilityAttachment {
  id: string;
  name: string;
  contentType: string;
  sha256: string;
  base64: string;
}

export interface ChatGptAdmission {
  provider: "chatgpt" | "gemini-web";
  purpose: "chat";
  inputId: string;
  runId: string;
  bindingGeneration: number;
  admittedAt: string;
  promptHash: string;
  model: string | null;
  attachments: Omit<CapabilityAttachment, "base64">[];
  policy: "standard";
  nativeBinding: ChatGptBinding | null;
}

export interface ChatGptProviderInput {
  id: string;
  prompt: string;
  purpose: "chat";
  model: string | null;
  attachments: CapabilityAttachment[];
  policy: "standard";
  nativeBinding: ChatGptBinding | null;
}

export type ChatGptPreSendFailure = { stage: string; code: string; detail?: string };
export type CapabilityFailure = { code: string; message: string; preSend?: ChatGptPreSendFailure };
export interface ChatGptResult {
  sessionId: string | null;
  turnId: string | null;
  text: string;
  state: "completed" | "failed" | "canceled" | "uncertain";
  error: CapabilityFailure | string | null;
  nativeBinding: ChatGptBinding | null;
  preSend?: ChatGptPreSendFailure;
  /**
   * The name ChatGPT itself gave this conversation, as Thinkering read it with the answer.
   * ChatGPT has no tools, so it can never run the self-title command every other provider uses;
   * its own conversation name is the only name the model actually chose. Absent on an older
   * capability host, and while ChatGPT has not titled the conversation yet.
   */
  conversationTitle?: string | null;
}

export interface ChatGptReceipt {
  runId: string;
  state: "recorded" | "running" | "completed" | "failed" | "canceled" | "uncertain";
  acknowledgedAt: string | null;
  nativeBinding: ChatGptBinding | null;
  result: ChatGptResult | null;
  error: CapabilityFailure | null;
}

export interface ChatGptEvent {
  cursor: string;
  eventId: string;
  runId: string;
  inputId: string;
  kind: "identity" | "message" | "result";
  at: string;
  payload: Record<string, unknown>;
}

export interface ChatGptObservation {
  runId: string;
  events: ChatGptEvent[];
  nextCursor: string | null;
  complete: boolean;
  result: ChatGptResult | null;
}

export type CapabilityEvidence =
  | { kind: "start" | "reconcile"; run: CapabilityRunRef; receipt: ChatGptReceipt }
  | { kind: "observe"; run: CapabilityRunRef; after: string | null; observation: ChatGptObservation }
  | { kind: "failure"; run: CapabilityRunRef; after: string | null; code: string; message: string; status: number | null; uncertain: boolean };

export interface ChatGptRunContext {
  run: CapabilityRunRef;
  admission: ChatGptAdmission;
  attachments: CapabilityAttachment[];
  onEvidence(evidence: CapabilityEvidence): void | Promise<void>;
  onNativeBinding?(binding: ChatGptBinding): void | Promise<void>;
  /** The name ChatGPT gave the conversation, reported once per terminal result that carries one. */
  onConversationTitle?(title: string): void | Promise<void>;
  signal?: AbortSignal;
  /** Taken back after a restart: the send already happened under this run id, so the run asks
   * Thinkering's capability for it (reconcile, then observe from the start) and never sends again.
   * `onLive` is called when the send was still unfinished at takeover. */
  follow?: { onLive(): void };
}

export interface ChatGptReadRef { sessionId: string; bindingGeneration: number; binding: ChatGptBinding }

export const chatGptCapabilities: ProviderCapabilities = {
  send: true, stop: false, steer: false, consultation: false, history: true,
  fork: false, forkBoundary: null, consultationFork: false,
  reason: "ChatGPT native Stop, steering, fork, outbound tools and enforced consultation are unavailable.",
};

export const geminiWebCapabilities: ProviderCapabilities = {
  send: true, stop: false, steer: false, consultation: false, history: true,
  fork: false, forkBoundary: null, consultationFork: false,
  reason: "Gemini takes words only: no Stop, steering, fork, files or outbound tools.",
};

type WebChannel = Readonly<{ id: "chatgpt" | "gemini-web"; name: string; path: string; code: "CHATGPT" | "GEMINI" }>;
const CHATGPT_CHANNEL: WebChannel = { id: "chatgpt", name: "ChatGPT", path: "/session-capabilities/v1/provider/", code: "CHATGPT" };
const GEMINI_CHANNEL: WebChannel = { id: "gemini-web", name: "Gemini", path: "/session-capabilities/v1/gemini-web/", code: "GEMINI" };

export class SessionCapabilityError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number | null = null,
    readonly uncertain = false,
  ) {
    super(message);
    this.name = "SessionCapabilityError";
  }
}

export class ChatGptDispatchError extends ProviderDispatchError {
  constructor(readonly evidence: Extract<CapabilityEvidence, { kind: "failure" }>, binding: ChatGptBinding | null, turnId: string | null) {
    super({ message: evidence.message,
      failureClass: !evidence.uncertain && /^(CHATGPT|GEMINI)_(NOT_SENT|SEND_FAILED)$/.test(evidence.code) ? "retryable" : "parked_terminal",
      terminalConfirmed: !evidence.uncertain,
      // A proven-unsent Pro limit names its reset: the turn is held until then as a usage wait
      // instead of being retried every minute while nothing can be sent (2026-11-17).
      clearsAtMs: !evidence.uncertain && /^CHATGPT_(NOT_SENT|SEND_FAILED)$/.test(evidence.code)
        ? chatGptLimitResetMs(evidence.message) : null,
      providerSessionId: binding?.sessionId, providerTurnId: turnId });
    this.name = "ChatGptDispatchError";
  }
}

/**
 * A confirmed terminal outcome of one question that ChatGPT took and that this channel kept
 * reading: the question's own result, not a fault of the shared channel or account. Its code, or
 * null. Thinkering closes an answer still unfinished three hours after Send; reading it that long
 * proves the browser, sign-in and conversation worked. On 2026-12-08 one such cutoff was reported
 * as a ChatGPT channel failure and as "the chatgpt account's work stopped" while four nearby runs,
 * three sent later, completed. CHATGPT_MODEL_MISMATCH stays a channel fault on purpose: Pro being
 * served by another model is the repair agent's to investigate.
 * A thinking level ChatGPT no longer offers (CHATGPT_THINKING_UNAVAILABLE, nothing sent) is the same
 * kind: that request's own choice, settled once with its list of offered levels; on 2026-12-15 one
 * deliberate check raised both a channel notice and an account-wide retry notice.
 */
export function chatGptQuestionOutcomeCode(error: unknown): string | null {
  if (!(error instanceof ChatGptDispatchError) || error.evidence.uncertain || error.evidence.code !== "CHATGPT_RUN_FAILED") return null;
  return /^CHATGPT_(?:ANSWER_UNFINISHED|THINKING_UNAVAILABLE)\b/.exec(error.evidence.message)?.[0] ?? null;
}

/** The reset instant Thinkering reports with CHATGPT_PRO_LIMIT_REACHED, or null. */
export function chatGptLimitResetMs(message: string): number | null {
  if (!/\bCHATGPT_PRO_LIMIT_REACHED\b/.test(message)) return null;
  const reset = /usage limit reached; resets (\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:?\d\d))/i.exec(message)?.[1];
  const ms = reset ? Date.parse(reset) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

const providerPath = CHATGPT_CHANNEL.path;
const digest = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const isHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isRecord = (value: unknown): value is Record<string, any> => !!value && typeof value === "object" && !Array.isArray(value);

function verify(condition: unknown, message: string): asserts condition {
  if (!condition) throw new SessionCapabilityError("CAPABILITY_PROTOCOL_ERROR", message);
}

function exactFields(value: object, names: string[]) {
  verify(Object.keys(value).every(key => names.includes(key)), "Capability input contains unsupported fields.");
}

function runRef(input: CapabilityRunRef): CapabilityRunRef {
  verify(nonempty(input.operationId) && nonempty(input.inputId) && nonempty(input.runId)
    && /^concierge:[1-9][0-9]*$/.test(input.sessionId), "An exact owner run reference is required.");
  return { operationId: input.operationId, sessionId: input.sessionId, inputId: input.inputId, runId: input.runId };
}

function verifyBinding(binding: unknown): asserts binding is ChatGptBinding {
  verify(isRecord(binding) && nonempty(binding.accountScope) && nonempty(binding.sessionId), "Invalid native binding.");
  exactFields(binding, ["accountScope", "sessionId", "anchor"]);
  if (binding.anchor !== undefined) {
    const anchor = binding.anchor;
    verify(isRecord(anchor) && nonempty(anchor.sourceId) && isHash(anchor.sourceVersion)
      && nonempty(anchor.messageId) && nonempty(anchor.branch) && isHash(anchor.textHash), "Invalid native source anchor.");
    exactFields(anchor, ["sourceId", "sourceVersion", "messageId", "branch", "textHash"]);
  }
}

function verifyEvidence(evidence: SourceEvidence, pin?: { sourceId: string; sourceVersion: string }) {
  verify(isRecord(evidence) && nonempty(evidence.sourceId) && isHash(evidence.sourceVersion)
    && nonempty(evidence.eventId) && Number.isSafeInteger(evidence.ordinal) && evidence.ordinal >= 0
    && ["user", "assistant", "tool"].includes(evidence.role) && nonempty(evidence.locator)
    && typeof evidence.text === "string" && digest(evidence.text) === evidence.textHash, "Source evidence bytes or identity do not match.");
  if (pin) verify(evidence.sourceId === pin.sourceId && evidence.sourceVersion === pin.sourceVersion, "Source evidence changed its pinned source/version.");
}

export function verifySource(source: unknown, pin?: SourceRef): asserts source is CapabilitySource {
  verify(isRecord(source) && nonempty(source.id) && isHash(source.version) && nonempty(source.branch)
    && typeof source.provider === "string" && ["codex", "claude-code", "chatgpt", "gemini"].includes(source.provider)
    && nonempty(source.scope) && nonempty(source.nativeId) && typeof source.synthetic === "boolean"
    && typeof source.title === "string" && nonempty(source.createdAt)
    && (source.project === null || typeof source.project === "string")
    && Array.isArray(source.messages) && Array.isArray(source.omissions)
    && source.omissions.every(item => typeof item === "string"), "Invalid retained source.");
  if (pin) verify(source.id === pin.sourceId && source.version === pin.sourceVersion && source.branch === pin.branch,
    "The capability substituted the pinned source/version/branch.");
  for (const evidence of source.messages) verifyEvidence(evidence, { sourceId: source.id, sourceVersion: source.version });
  verify(source.consultation === null || (isRecord(source.consultation)
    && source.consultation.sourceId === source.id && source.consultation.sourceVersion === source.version
    && nonempty(source.consultation.boundary) && source.consultation.packetVersion === "dialogue-v1"),
    "Consultation source pins changed.");
}

function verifyHistory(value: { messages: CapabilityMessage[]; nextCursor: string | null }, pin?: SourceRef) {
  verify(isRecord(value) && Array.isArray(value.messages) && (value.nextCursor === null || nonempty(value.nextCursor)), "Invalid history page.");
  for (const message of value.messages) {
    verify(isRecord(message) && nonempty(message.id) && nonempty(message.role) && typeof message.content === "string", "Invalid native history message.");
    if (pin) {
      verify(!!message.source, "Source history omitted its evidence pins.");
      if (message.contentDetail) {
        const detail=message.contentDetail,evidence=message.source;
        verify(isHash(detail.digest)&&Number.isSafeInteger(detail.bytes)&&detail.bytes>0
          &&Number.isSafeInteger(detail.parts)&&detail.parts>0,
          "Source preview omitted its exact full-body reference.");
        verify(isRecord(evidence)&&evidence.sourceId===pin.sourceId&&evidence.sourceVersion===pin.sourceVersion
          &&evidence.eventId===message.id&&evidence.role===message.role&&Number.isSafeInteger(evidence.ordinal)
          &&evidence.ordinal>=0&&nonempty(evidence.locator)&&isHash(evidence.textHash)
          &&evidence.text===undefined,"Source preview changed its pinned identity or carried duplicate text.");
      } else {
        const evidence=message.source;
        verify(isRecord(evidence)&&evidence.sourceId===pin.sourceId&&evidence.sourceVersion===pin.sourceVersion
          &&evidence.eventId===message.id&&evidence.role===message.role&&Number.isSafeInteger(evidence.ordinal)
          &&evidence.ordinal>=0&&nonempty(evidence.locator)&&isHash(evidence.textHash)
          &&evidence.text===undefined&&digest(message.content)===evidence.textHash,
          "Source history does not match its pinned evidence.");
      }
    }
  }
}

function verifyResult(value: ChatGptResult) {
  verify(isRecord(value) && ["completed", "failed", "canceled", "uncertain"].includes(value.state)
    && typeof value.text === "string" && (value.sessionId === null || nonempty(value.sessionId))
    && (value.turnId === null || nonempty(value.turnId)), "Invalid native result.");
  if (value.nativeBinding !== null) {
    verifyBinding(value.nativeBinding);
    verify(value.sessionId === value.nativeBinding.sessionId, "Result conversation identity does not match its binding.");
  }
  if (value.conversationTitle !== undefined && value.conversationTitle !== null) {
    verify(nonempty(value.conversationTitle.trim()), "ChatGPT reported an empty conversation name.");
  }
  if (value.preSend !== undefined) {
    verify(value.state === "failed" && isRecord(value.preSend)
      && nonempty(value.preSend.stage) && nonempty(value.preSend.code)
      && (value.preSend.detail === undefined || typeof value.preSend.detail === "string"),
      "Invalid provider pre-Send failure evidence.");
  }
}

function preSendFailureText(preSend: ChatGptPreSendFailure | undefined, fallback: string): string {
  return preSend === undefined ? fallback
    : `${preSend.code}: nothing was sent; the send stopped at ${preSend.stage}${preSend.detail ? ` (${preSend.detail})` : ""}.`;
}

function failureText(error: ChatGptResult["error"] | ChatGptReceipt["error"], fallback: string) {
  return typeof error === "string" ? error : error?.message ?? fallback;
}

/** A configured capability transport; it owns no accepted work, retries, timers or catalogue. */
export class SessionCapabilityClient {
  private readonly socketPath: string | undefined;

  /** The socket is used only when thnkr.ing's network entrance is not configured (thinkering-capability-target.ts). */
  constructor(options: { socketPath?: string }) {
    verify(thinkeringConfigured(options.socketPath), "Configure thnkr.ing's network entrance or an absolute private capability socket path.");
    verify(options.socketPath === undefined || (isAbsolute(options.socketPath) && !options.socketPath.includes("\0")), "Configure an absolute private capability socket path.");
    this.socketPath = options.socketPath;
  }
  readJournalEntry(rootId:string):Promise<unknown> {
    return awaitingOutside(()=>this.send(`/journal/entry?objectId=${encodeURIComponent(rootId)}`,undefined,undefined,"GET"));
  }
  readInterests(maxBytes: number): Promise<unknown> {
    return awaitingOutside(() => this.send("/interests", undefined, AbortSignal.timeout(1500), "GET", maxBytes));
  }

  saveCaptureNote(input:{captureId:string;text:string;title:string;capturedAt:string;inboxMessage?:string;summary?:string;addTo?:string;person?:string;journal?:'entry'|'checkin'}) {
    return this.post('/captures/note',input);
  }

  /** Every call here waits on Thinkering, another process: inside an owner request that wait is
   * recorded as `awaited_ms`, never as the owner's own time. The daily ChatGPT transcript refresh
   * waited 267 s for a rate-limited browser on 2026-10-13 and was counted as owner slowness. */
  private post<T>(path: string, body: unknown, signal?: AbortSignal): Promise<T> {
    return awaitingOutside(() => this.send<T>(path, body, signal));
  }

  private send<T>(path: string, body: unknown, signal?: AbortSignal, method="POST", maxBytes=Infinity): Promise<T> {
    return new Promise((resolve, reject) => {
      const bytes = body===undefined?"":JSON.stringify(body);
      let req: ReturnType<typeof thinkeringRequest>;
      try { req = thinkeringRequest(path, { method,
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(bytes), connection: "close" } }, res => {
        const chunks: Buffer[] = [];
        let received = 0;
        res.on("data", chunk => {
          received += chunk.length;
          if (received > maxBytes) {
            reject(new SessionCapabilityError("CAPABILITY_PROTOCOL_ERROR", "The private capability response exceeded its read bound."));
            res.destroy();
          } else chunks.push(Buffer.from(chunk));
        });
        res.on("error", () => reject(new SessionCapabilityError("CAPABILITY_DISCONNECTED", "The private capability response disconnected; no retry was attempted.", null, true)));
        res.on("end", () => {
          const status = res.statusCode ?? 0;
          let value: any;
          try { value = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
          catch { reject(new SessionCapabilityError("CAPABILITY_PROTOCOL_ERROR", "The private capability returned an invalid JSON response.", status, true)); return; }
          if (status < 200 || status >= 300) {
            reject(new SessionCapabilityError(typeof value?.error?.code === "string" ? value.error.code : "CAPABILITY_HTTP_ERROR",
              typeof value?.error?.message === "string" ? value.error.message : `The private capability refused the request (HTTP ${status}).`,
              status, status >= 500 && value?.error?.code !== "SESSION_OWNER_UNAVAILABLE"));
            return;
          }
          if (String(res.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== "application/json") {
            reject(new SessionCapabilityError("CAPABILITY_PROTOCOL_ERROR", "The private capability returned a non-JSON content type.", status, true)); return;
          }
          resolve(value as T);
        });
      }, this.socketPath); }
      catch { reject(new SessionCapabilityError("CAPABILITY_DISCONNECTED", "thnkr.ing's network entrance token could not be read; no request was sent.", null, true)); return; }
      req.on("error", () => reject(new SessionCapabilityError(signal?.aborted ? "CAPABILITY_OBSERVATION_ABORTED" : "CAPABILITY_DISCONNECTED",
        signal?.aborted ? "Local capability observation ended; native cancellation is unconfirmed." : "The private capability connection failed; no retry was attempted.", null, true)));
      const abort = () => {
        reject((signal?.reason as Error | undefined)?.name === "TimeoutError"
          ? new SessionCapabilityError("CAPABILITY_READ_TIMEOUT", "thnkr.ing did not answer this read in time (it may be restarting); read it again.", 503, true)
          : new SessionCapabilityError("CAPABILITY_OBSERVATION_ABORTED", "Local capability observation ended; native cancellation is unconfirmed.", null, true));
        req.destroy();
      };
      signal?.addEventListener("abort", abort, { once: true });
      req.once("close", () => signal?.removeEventListener("abort", abort));
      if (signal?.aborted) { abort(); return; }
      req.end(bytes);
    });
  }

  async searchSources(input: { query: string; includeTools?: boolean; limit?: number }): Promise<SourceSearchResult> {
    const value = await this.post<SourceSearchResult>("/sources/search", { query: input.query, includeTools: input.includeTools ?? false, ...(input.limit !== undefined ? { limit: input.limit } : {}) });
    verify(isRecord(value) && Array.isArray(value.sources) && Array.isArray(value.matches) && Array.isArray(value.refresh)
      && typeof value.complete === "boolean", "Invalid source search response.");
    for (const source of value.sources) verifySource(source);
    for (const evidence of value.matches) {
      const source = value.sources.find(source => source.id === evidence.sourceId && source.version === evidence.sourceVersion);
      verify(!!source, "Search evidence omitted its exact source.");
      verifyEvidence(evidence, { sourceId: source.id, sourceVersion: source.version });
    }
    return value;
  }

  async sourceContext(input: SourceRef & { eventId?: string; limit?: number }) {
    const value = await this.post<{ source: CapabilitySource; evidence: SourceEvidence[]; hasMore: boolean }>("/sources/context",
      { sourceId: input.sourceId, sourceVersion: input.sourceVersion, branch: input.branch,
        ...(input.eventId !== undefined ? { eventId: input.eventId } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}) });
    verifySource(value.source, input);
    verify(Array.isArray(value.evidence) && typeof value.hasMore === "boolean", "Invalid source context response.");
    for (const evidence of value.evidence) verifyEvidence(evidence, input);
    if (input.eventId !== undefined) verify(value.evidence.some(evidence => evidence.eventId === input.eventId), "Context omitted the exact requested event.");
    return value;
  }

  async importSource(input: { name: string; content: string; scope: string }) {
    const value = await this.post<{ sources: CapabilitySource[] }>("/sources/import", { name: input.name, content: input.content, scope: input.scope });
    verify(isRecord(value) && Array.isArray(value.sources), "Invalid source import response.");
    for (const source of value.sources) {
      verifySource(source);
      verify(source.version === digest(input.content), "Imported source version does not hash the exact UTF8 bytes.");
    }
    return value;
  }

  async sourceHistory(input: SourceRef & { cursor: string | null; limit: number; eventId?: string }, signal?: AbortSignal) {
    const value = await this.post<{ messages: CapabilityMessage[]; nextCursor: string | null; retainedEventId?:string }>("/sources/history",
      { sourceId: input.sourceId, sourceVersion: input.sourceVersion, branch: input.branch, cursor: input.cursor, limit: input.limit,
        ...(input.eventId?{eventId:input.eventId}:{}) }, signal);
    verifyHistory(value, input);
    if(input.eventId)verify(value.retainedEventId===input.eventId,'Prepared history did not prove the requested archive event.');
    return value;
  }

  async sourceSearchProof(input: SourceRef & {eventId:string}) {
    let value:SourceRef&{retainedEventId:string};
    try{value=await this.post('/sources/history/proof',input);}
    catch(error){
      // A peer still serving the previous source contract can prove this through history.
      if(error instanceof SessionCapabilityError&&error.status===404&&error.code==='CAPABILITY_HTTP_ERROR')
        return this.sourceHistory({...input,cursor:null,limit:1});
      throw error;
    }
    verify(isRecord(value)&&value.sourceId===input.sourceId&&value.sourceVersion===input.sourceVersion
      &&value.branch===input.branch&&value.retainedEventId===input.eventId,
      'Search proof changed its exact source, version, branch or event.');
    return {kind:'search-proof',...value};
  }

  async sourceHistoryMessage(input:SourceRef & {messageId:string},signal?:AbortSignal) {
    const value=await this.post<{message:CapabilityMessage}>('/sources/history/message',input,signal);
    verify(isRecord(value)&&isRecord(value.message)&&value.message.id===input.messageId
      &&typeof value.message.content==='string','Invalid exact source message response.');
    const evidence=value.message.source;
    verify(evidence?.sourceId===input.sourceId&&evidence.sourceVersion===input.sourceVersion
      &&evidence.eventId===input.messageId,'Exact source message pin changed.');
    verifyEvidence(evidence,{sourceId:input.sourceId,sourceVersion:input.sourceVersion});
    verify(evidence.text===value.message.content,'Exact source message words changed.');
    return value.message;
  }

  async refreshSources() {
    const value = await this.post<{ refresh: SourceRefresh[] }>("/sources/refresh", { provider: "chatgpt" });
    verify(isRecord(value) && Array.isArray(value.refresh), "Invalid source refresh response.");
    return value;
  }

  async start(run: CapabilityRunRef, providerInput: ChatGptProviderInput, signal?: AbortSignal, channel: WebChannel = CHATGPT_CHANNEL) {
    exactFields(providerInput, ["id", "prompt", "purpose", "model", "attachments", "policy", "nativeBinding"]);
    verify(providerInput.id === run.runId, "The native provider effect must use the existing common run UUID.");
    const value = await this.post<ChatGptReceipt>(channel.path + "start", { ...runRef(run), providerInput }, signal);
    this.verifyReceipt(value, run);
    return value;
  }

  async reconcile(run: CapabilityRunRef, signal?: AbortSignal, channel: WebChannel = CHATGPT_CHANNEL) {
    const value = await this.post<ChatGptReceipt>(channel.path + "reconcile", runRef(run), signal);
    this.verifyReceipt(value, run);
    return value;
  }

  private verifyReceipt(value: ChatGptReceipt, run: CapabilityRunRef) {
    verify(isRecord(value) && value.runId === run.runId && ["recorded", "running", "completed", "failed", "canceled", "uncertain"].includes(value.state)
      && (value.acknowledgedAt === null || nonempty(value.acknowledgedAt)), "Provider receipt changed its run identity or shape.");
    if (value.nativeBinding !== null) verifyBinding(value.nativeBinding);
    if (value.result !== null) {
      // A prepared new-chat rejection has no conversation yet. Thinkering's result event
      // omits that optional binding and uses an empty session id; retain null explicitly.
      if (value.nativeBinding === null && value.result.nativeBinding === undefined && value.result.turnId === null)
        value.result.nativeBinding = null;
      if (value.result.nativeBinding === null && value.result.sessionId === '' && value.result.turnId === null)
        value.result.sessionId = null;
      verifyResult(value.result);
      verify(value.result.state === value.state, "Provider receipt disagrees with its native result.");
      verify(isDeepStrictEqual(value.nativeBinding, value.result.nativeBinding), "Provider receipt disagrees with its native result binding.");
    }
  }

  /** The reconcile of a retained Gemini run. */
  reconcileGemini(run: CapabilityRunRef, signal?: AbortSignal) { return this.reconcile(run, signal, GEMINI_CHANNEL); }

  async geminiHistory(input: ChatGptReadRef & { cursor: string | null; limit: number }, signal?: AbortSignal) {
    const value = await this.post<{ messages: CapabilityMessage[]; nextCursor: string | null }>(GEMINI_CHANNEL.path + "history",
      { ...this.readRef(input), cursor: input.cursor, limit: input.limit }, signal);
    verifyHistory(value);
    return value;
  }

  async observe(run: CapabilityRunRef, after: string | null, signal?: AbortSignal, channel: WebChannel = CHATGPT_CHANNEL) {
    const value = await this.post<ChatGptObservation>(channel.path + "observe", { ...runRef(run), after }, signal);
    verify(isRecord(value) && value.runId === run.runId && Array.isArray(value.events) && typeof value.complete === "boolean"
      && (value.nextCursor === null || nonempty(value.nextCursor)), "Invalid provider observation identity or shape.");
    for (const event of value.events) verify(isRecord(event) && event.runId === run.runId && event.inputId === run.inputId
      && nonempty(event.eventId) && nonempty(event.cursor) && nonempty(event.at) && isRecord(event.payload)
      && ["identity", "message", "result"].includes(event.kind), "Provider observation contains another run/input or an invalid event.");
    if (value.result !== null) verifyResult(value.result);
    return value;
  }

  /**
   * Thinkering verifies every start against this owner's operation record. During Concierge's own
   * restart the request API is not listening yet, so Thinkering refuses with
   * SESSION_OWNER_UNAVAILABLE before sending anything; that refusal is waited out (up to two
   * minutes), and the same run id makes a repeated start idempotent. Repair report, 7:26 PM
   * 2026-10-09: such a start was marked permanently failed.
   */
  private async startWhenOwnerAnswers(run: CapabilityRunRef, providerInput: ChatGptProviderInput, signal?: AbortSignal, channel: WebChannel = CHATGPT_CHANNEL) {
    const until = Date.now() + 120_000;
    for (let pause = 2_000; ; pause = Math.min(pause * 2, 20_000)) {
      const outcome = await this.start(run, providerInput, signal, channel).then(value => ({ value }), (error: unknown) => ({ error }));
      if ("value" in outcome) return outcome.value;
      // A repeated start uses the same run id. The host returns an existing dispatched effect
      // unchanged, and only rearms a receipt that proves no browser dispatch happened.
      const ownerStarting = outcome.error instanceof SessionCapabilityError && !signal?.aborted
        && (outcome.error.code === "SESSION_OWNER_UNAVAILABLE"
          || outcome.error.code === "CAPABILITY_DISCONNECTED"
          || outcome.error.code === `${channel.code}_CAPABILITY_UNAVAILABLE`
          || outcome.error.status === 503);
      if (!ownerStarting) throw outcome.error;
      // Thinkering still restarting after two minutes is a lost place in line, not an uncertain
      // send: the next attempt starts under this same run id, which Thinkering accepts at most once
      // (an effect it already holds is returned, never sent again). Parking it as uncertain stranded
      // a question Thinkering had no record of (6801, 12:47 on 2026-10-16).
      if (Date.now() + pause > until) throw new SessionCapabilityError(`${channel.code}_NOT_SENT`,
        `Thinkering was restarting and did not take this send; it goes again under the same run, which ${channel.name} receives at most once.`,
        outcome.error instanceof SessionCapabilityError ? outcome.error.status : null, false);
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }

  /**
   * A read of a run Thinkering already holds, asked again while Thinkering restarts (up to 20
   * minutes of failed reads). Reads only: the run's receipt or its events, never a send. While
   * Thinkering starts it answers a bare 503, which counts as restarting too. The 20 minutes count
   * from the first failure, not from the first ask: an observation is a long wait, and one held open
   * 30 minutes while Pro thought was closed by a release and parked at once, its window already
   * spent before anything had failed (session 3750, 2026-10-22 20:14 UTC).
   * A read that was held open for over a minute before failing proves Thinkering was up: its front
   * entrance ends any request idle for 90 seconds, and a quiet Pro answer ends every observation that
   * way. Such a failure starts a fresh window; only quick failures in a row count as an outage. Ten
   * of those timeouts in a row parked a live Pro run 20 minutes in (session 8052, 2026-11-03).
   */
  private async readAcrossRestart<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    let until: number | null = null;
    for (let pause = 2_000; ; pause = Math.min(pause * 2, 30_000)) {
      const asked = Date.now();
      const outcome = await read().then(value => ({ value }), (error: unknown) => ({ error }));
      if ("value" in outcome) return outcome.value;
      if (Date.now() - asked > 60_000) { until = null; pause = 2_000; }
      until ??= Date.now() + 20 * 60_000;
      const restarting = outcome.error instanceof SessionCapabilityError && !signal?.aborted
        && (outcome.error.code === "CAPABILITY_DISCONNECTED" || /^(CHATGPT|GEMINI)_CAPABILITY_UNAVAILABLE$/.test(outcome.error.code) || outcome.error.status === 503);
      if (!restarting || Date.now() + pause > until) throw outcome.error;
      await new Promise(resolve => setTimeout(resolve, pause));
    }
  }

  private observeAcrossRestart(run: CapabilityRunRef, after: string | null, signal?: AbortSignal, channel: WebChannel = CHATGPT_CHANNEL) {
    return this.readAcrossRestart(() => this.observe(run, after, signal, channel), signal);
  }

  async stop(run: CapabilityRunRef): Promise<never> {
    await this.post(providerPath + "stop", runRef(run));
    throw new SessionCapabilityError("CAPABILITY_PROTOCOL_ERROR", "ChatGPT cannot confirm native Stop with the current capability contract.");
  }

  private readRef(input: ChatGptReadRef) {
    verify(/^concierge:[1-9][0-9]*$/.test(input.sessionId) && Number.isSafeInteger(input.bindingGeneration)
      && input.bindingGeneration > 0, "Exact canonical session and binding generation required.");
    verifyBinding(input.binding);
    return { sessionId: input.sessionId, bindingGeneration: input.bindingGeneration, binding: input.binding };
  }

  async history(input: ChatGptReadRef & { cursor: string | null; limit: number }, signal?: AbortSignal) {
    const value = await this.post<{ messages: CapabilityMessage[]; nextCursor: string | null }>(providerPath + "history",
      { ...this.readRef(input), cursor: input.cursor, limit: input.limit }, signal);
    verifyHistory(value);
    return value;
  }

  async detail(input: ChatGptReadRef & { detailKey: string }, signal?: AbortSignal) {
    const value = await this.post<{ content: string }>(providerPath + "detail", { ...this.readRef(input), detailKey: input.detailKey }, signal);
    verify(isRecord(value) && typeof value.content === "string", "Invalid native detail response.");
    return value;
  }

  async bind(input: Omit<ChatGptReadRef, "binding"> & { operationId: string; reference: ChatGptBinding }) {
    verify(nonempty(input.operationId), "Binding an imported conversation requires an exact owner bind operation.");
    const { binding, ...pin } = this.readRef({ ...input, binding: input.reference });
    verify(!!binding.anchor, "Binding an imported conversation requires an exact source anchor.");
    const value = await this.post<{ binding: ChatGptBinding }>(providerPath + "bind", { operationId: input.operationId, ...pin, reference: binding });
    verifyBinding(value.binding);
    verify(isDeepStrictEqual(value.binding, input.reference), "Verified binding changed the requested native account/conversation/anchor.");
    return value;
  }

  async snapshot(input: ChatGptReadRef) {
    const value = await this.post<{ name: string; content: string; scope: string; branch: string; sourceVersion: string }>(providerPath + "snapshot", this.readRef(input));
    verify(isRecord(value) && typeof value.content === "string" && nonempty(value.name) && nonempty(value.scope)
      && nonempty(value.branch) && digest(value.content) === value.sourceVersion, "Snapshot version does not match the exact source bytes.");
    return value;
  }

  async artifact(input: ChatGptReadRef & { messageId: string; path: string }) {
    const value = await this.post<Omit<CapabilityAttachment, "id">>(providerPath + "artifact",
      { ...this.readRef(input), messageId: input.messageId, path: input.path });
    verify(isRecord(value) && nonempty(value.name) && nonempty(value.contentType) && typeof value.base64 === "string"
      && digest(Buffer.from(value.base64, "base64")) === value.sha256, "Artifact bytes do not match the retained digest.");
    return value;
  }

  createChatGptProvider(context: ChatGptRunContext): AgentProvider {
    return this.createWebProvider(CHATGPT_CHANNEL, chatGptCapabilities, context);
  }

  createGeminiProvider(context: ChatGptRunContext): AgentProvider {
    return this.createWebProvider(GEMINI_CHANNEL, geminiWebCapabilities, context);
  }

  private createWebProvider(channel: WebChannel, capabilities: ProviderCapabilities, context: ChatGptRunContext): AgentProvider {
    const retained = structuredClone({ run: runRef(context.run), admission: context.admission, attachments: context.attachments });
    return {
      id: channel.id,
      capabilities: { ...capabilities },
      run: input => this.runWebChat(channel, input, { ...context, ...retained }),
      fork: async () => { throw new SessionCapabilityError("CAPABILITY_UNAVAILABLE", `${channel.name} native fork is unavailable.`, 409); },
    };
  }

  private async runWebChat(channel: WebChannel, input: Parameters<AgentProvider["run"]>[0], context: ChatGptRunContext): Promise<RunResult> {
    const { run, admission } = context;
    let binding = admission.nativeBinding;
    let turnId: string | null = null;
    let cursor: string | null = null;
    let mayHaveStarted = false;
    let effectRecorded = false;
    let terminalConfirmed = false;
    const acceptBinding = async (candidate: ChatGptBinding | null) => {
      if (candidate === null) return;
      verifyBinding(candidate);
      if (binding !== null) verify(isDeepStrictEqual(candidate, binding), "Provider changed the exact native binding during the owned run.");
      if (!isDeepStrictEqual(candidate, binding)) await context.onNativeBinding?.(candidate);
      binding = candidate;
      input.onProviderThreadStarted?.(candidate.sessionId);
    };
    const finish = async (result: ChatGptResult, receiptPreSend?: ChatGptPreSendFailure): Promise<RunResult> => {
      verifyResult(result);
      if (receiptPreSend !== undefined) {
        verify(result.state === "failed" && nonempty(receiptPreSend.stage) && nonempty(receiptPreSend.code)
          && (result.preSend === undefined || isDeepStrictEqual(result.preSend, receiptPreSend)),
          "Provider receipt and terminal result disagree on the pre-Send failure.");
      }
      await acceptBinding(result.nativeBinding);
      // Reported before the terminal states below throw: a failed or cancelled run still has a
      // conversation ChatGPT named, and that name belongs on the session either way.
      if (typeof result.conversationTitle === "string" && result.conversationTitle.trim())
        await context.onConversationTitle?.(result.conversationTitle.trim());
      if (result.sessionId !== null) verify(result.sessionId === binding?.sessionId, "Provider result changed its native conversation.");
      if (turnId !== null && result.turnId !== null) verify(turnId === result.turnId, "Provider result changed its native turn.");
      turnId = result.turnId ?? turnId;
      if (result.state === "uncertain") throw new SessionCapabilityError(`${channel.code}_SEND_UNCONFIRMED`, failureText(result.error, `${channel.name} send remains uncertain.`), null, true);
      terminalConfirmed = true;
      input.onProviderTerminal?.();
      if (result.state === "canceled") throw new ProviderTurnCancelledError(`${channel.name} confirmed native cancellation.`);
      if (result.state === "failed") {
        const neverSent = result.error === `${channel.code}_NOT_SENT` || result.error === `${channel.code}_SEND_FAILED`;
        throw new SessionCapabilityError(neverSent ? result.error as string : `${channel.code}_RUN_FAILED`,
          preSendFailureText(result.preSend ?? receiptPreSend,
            failureText(result.error, `${channel.name} execution failed.`)), 409);
      }
      return { text: result.text, sessionUUID: result.sessionId, providerTurnId: turnId, toolsUsed: [] };
    };
    try {
      verify(admission.provider === channel.id && admission.purpose === "chat" && admission.policy === "standard"
        && (input.interactionPolicy === undefined || input.interactionPolicy === "standard")
        && admission.inputId === run.inputId && admission.runId === run.runId && Number.isSafeInteger(admission.bindingGeneration)
        && admission.bindingGeneration > 0 && nonempty(admission.admittedAt), `${channel.name} requires an exact retained standard chat admission.`);
      // A followed run types nothing, so only a new send must match what was admitted; its own
      // send created the conversation it is now bound to.
      if (!context.follow) verify(digest(input.prompt) === admission.promptHash && (input.model ?? null) === admission.model
        && input.sessionUUID === (admission.nativeBinding?.sessionId ?? null), "Provider preparation no longer matches the owner's immutable admission.");
      if (admission.nativeBinding !== null) verifyBinding(admission.nativeBinding);
      verify(context.attachments.length === admission.attachments.length, "Provider attachment custody does not match admission.");
      for (let index = 0; index < context.attachments.length; index++) {
        const attachment = context.attachments[index]!;
        const { base64, ...pin } = attachment;
        verify(isDeepStrictEqual(pin, admission.attachments[index]) && typeof base64 === "string"
          && digest(Buffer.from(base64, "base64")) === pin.sha256, "Provider attachment bytes/order no longer match admission.");
      }
      if (context.signal?.aborted) throw new SessionCapabilityError("CAPABILITY_OWNER_LOST", "The owner ended this admission before capability dispatch.", 409);
      mayHaveStarted = true;
      const send = () => this.startWhenOwnerAnswers(run, { id: run.runId, prompt: input.prompt, purpose: admission.purpose,
        model: admission.model, attachments: context.attachments, policy: admission.policy, nativeBinding: admission.nativeBinding }, context.signal, channel);
      // A restart between recording the send and Thinkering accepting it leaves no run there: that one
      // send was never made, and Thinkering keeps at most one per run id (it re-checks the run, the
      // admitted prompt digest and the files before typing), so it is made now, once. Any other answer
      // is the run's own state and is followed (ChatGPT Pro second opinion, 2026-10-10).
      // Taking a run back after Concierge's own restart reads its receipt; Thinkering may be
      // restarting in that same moment (both updated at 00:52 on 2026-10-16, and the one read that
      // failed parked a live ChatGPT run), so the read waits that restart out like observation does.
      const receipt = context.follow
        ? await this.readAcrossRestart(() => this.reconcile(run, context.signal, channel), context.signal).catch(error => {
          if (error instanceof SessionCapabilityError && error.code === `${channel.code}_EFFECT_NOT_FOUND`) return send();
          throw error;
        })
        : await send();
      effectRecorded = true;
      if (context.follow && (receipt.state === "recorded" || receipt.state === "running")) context.follow.onLive();
      terminalConfirmed = receipt.state === "failed" || receipt.state === "canceled" || receipt.state === "completed";
      if (binding !== null && receipt.nativeBinding !== null) verify(isDeepStrictEqual(binding, receipt.nativeBinding), "Provider receipt changed the admitted native binding.");
      await context.onEvidence({ kind: context.follow ? "reconcile" : "start", run, receipt });
      await acceptBinding(receipt.nativeBinding);
      if (receipt.acknowledgedAt !== null) input.onInputAcknowledged?.();
      if (receipt.result !== null) return await finish(receipt.result, receipt.error?.preSend);
      if (receipt.state === "uncertain") throw new SessionCapabilityError(receipt.error?.code ?? `${channel.code}_SEND_UNCONFIRMED`, failureText(receipt.error, `${channel.name} send remains uncertain.`), null, true);
      if (receipt.state === "failed") throw new SessionCapabilityError(receipt.error?.code ?? `${channel.code}_START_FAILED`, failureText(receipt.error, `${channel.name} start failed.`), 409);
      if (receipt.state === "canceled") {
        input.onProviderTerminal?.();
        throw new ProviderTurnCancelledError(`${channel.name} confirmed native cancellation.`);
      }
      verify(["recorded", "running"].includes(receipt.state), "Terminal provider receipt omitted its native result.");
      input.onProgress?.({ type: "started" });
      while (true) {
        // Thinkering restarts for every release, often while a Pro answer is still being written; its
        // next process reads the acknowledged request on to its answer. Keep asking across that
        // restart (up to 20 minutes) instead of reporting the answer lost (2026-10-09, 7:06 PM). While
        // Thinkering starts it answers a bare 503; that counts as restarting too (live check, 7:25 PM).
        const observation = await this.observeAcrossRestart(run, cursor, context.signal, channel);
        let observedBinding = binding;
        let observedTurn = turnId;
        const verifyIdentity = (identity: { sessionId: unknown; turnId: unknown; nativeBinding: unknown }) => {
          if (identity.nativeBinding !== null) {
            verifyBinding(identity.nativeBinding);
            verify(observedBinding === null || isDeepStrictEqual(observedBinding, identity.nativeBinding), "Provider changed the exact native binding during observation.");
            observedBinding = identity.nativeBinding;
          }
          if (identity.sessionId !== null) verify(identity.sessionId === observedBinding?.sessionId, "Provider observation changed its native conversation.");
          if (identity.turnId !== null) {
            verify(nonempty(identity.turnId) && (observedTurn === null || observedTurn === identity.turnId), "Provider observation changed its native turn.");
            observedTurn = identity.turnId;
          }
        };
        for (const event of observation.events) {
          if (event.kind === "identity" || event.kind === "result") {
            verifyIdentity(event.payload as any);
            if (event.kind === "result") {
              verifyResult(event.payload as unknown as ChatGptResult);
              const { preSend: _preSend, ...retainedEventShape } = observation.result ?? {};
              verify(observation.result !== null && isDeepStrictEqual(event.payload, retainedEventShape),
                "Observed result event differs from its retained result.");
            }
          } else verifyHistory({ messages: [event.payload.message as CapabilityMessage], nextCursor: null });
        }
        if (observation.result !== null) verifyIdentity(observation.result);
        await context.onEvidence({ kind: "observe", run, after: cursor, observation });
        for (const event of observation.events) {
          if (event.kind === "identity") {
            const identity = event.payload;
            await acceptBinding(identity.nativeBinding as ChatGptBinding | null);
            verify(identity.sessionId === binding?.sessionId, "Provider identity changed its conversation.");
            if (identity.turnId != null) {
              verify(nonempty(identity.turnId) && (turnId === null || turnId === identity.turnId), "Provider identity changed its native turn.");
              turnId = identity.turnId;
              input.onProviderTurnStarted?.(turnId);
              // The native turn id is ChatGPT's own copy of the sent message, which Thinkering reports
              // only after reading it back: that is the acknowledgement. Checking only the start receipt
              // missed every send that ChatGPT confirmed a few seconds later, so no successful answer
              // ever settled its request (2026-10-09).
              input.onInputAcknowledged?.();
            }
          } else if (event.kind === "message") {
            const message = event.payload.message as CapabilityMessage;
            verifyHistory({ messages: [message], nextCursor: null });
            if (message.role === "assistant" && message.phase === "commentary") input.onProgress?.({ type: "commentary", text: message.content });
          }
        }
        if (observation.result !== null) return await finish(observation.result);
        verify(!observation.complete, "Provider observation ended without a retained result.");
        verify(observation.events.length > 0 && observation.nextCursor !== null && observation.nextCursor !== cursor,
          "Active provider observation returned no advancing evidence; execution remains unconfirmed.");
        cursor = observation.nextCursor;
      }
    } catch (error) {
      if (error instanceof ProviderTurnCancelledError) throw error;
      const failure = error instanceof SessionCapabilityError ? error : new SessionCapabilityError("CAPABILITY_HOST_FAILURE",
        "The host could not retain or project capability evidence; execution remains unconfirmed.", null, mayHaveStarted);
      const evidence: Extract<CapabilityEvidence, { kind: "failure" }> = { kind: "failure", run, after: cursor,
        code: failure.code, message: failure.message, status: failure.status,
        uncertain: failure.uncertain || (effectRecorded && !terminalConfirmed) || (mayHaveStarted && failure.code === "CAPABILITY_PROTOCOL_ERROR") };
      try { await context.onEvidence(evidence); } catch { /* The thrown error retains evidence when the owner's durable writer fails. */ }
      throw new ChatGptDispatchError(evidence, binding, turnId);
    }
  }
}
