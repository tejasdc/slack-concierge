import { spawn } from "node:child_process";
import { agentLedgerImageCommand } from './agent-ledger-image-boundary';
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";
import { providerOwnerEnvironment } from "./provider-owner-environment";
import { claudeConsultationEnvironment } from "./claude-consultation-environment";
import { applyClaudeHomeSignIn, dropCredentialsOutrankingClaudeToken } from "./claude-token-login";
import { splitTurnOutcomeMarker, type TurnOutcomeMark } from "./turn-outcome-marker";
import { claudeHistoryMessages, claudeToolNames, providerMessageObserver, type ProviderMessageCallback } from "./provider-history";
import { log } from "./log";
import { ProgressCb, RunResult } from "./codex";
import { launchRefusalReason } from "./claude-launch-refusal";
import { CLAUDE_CONVERSATION_REFUSAL, ProviderDispatchError, ProviderTurnCancelledError, isClaudeUsageExhaustion, isContextOverflowRefusal } from "./provider-failures";
import {
  clearSignals as clearRateLimitSignals,
  detectAccountMismatch,
  emptySignals as emptyRateLimitSignals,
  observeRateLimitEvent,
  observeSyntheticText,
  terminalVerdict as rateLimitTerminalVerdict,
} from "./rate-limit-signals";
import { providerAccountUsage } from "./provider-account-usage";
import { accountReadingFresh } from "./account-allowance-observation";
import { SteeringNotSentError, SteeringSender } from "./steering";
import { WriteOutcomeUnknownError } from "./execution-host-client";
import { claudeConfigDir, watchClaudeTranscript, type ClaudeTranscriptPickup } from "./claude-transcript-watch";
import { restoreArchivedClaudeTranscript } from "./claude-archive-resume";
import {acquireClaudeTranscriptLock,usesServerClaudeTranscriptArchive,type ClaudeTranscriptLock} from './claude-transcript-lock';
import { recordClaudeWorkload } from "./session-fit";
import { webActivityDetails } from "./agent-progress";
import { macSurfaceActivity } from "./mac-surface-activity";
import {isCodeEditTool} from './implementation-models';
import { claudeUsageFallbackModels, DEFAULT_CLAUDE_SUBAGENT_MODEL } from "./aliases";
import { assertUsageAvailable, cachedUsageLimit, claudeAccountCorroboratesRefusal, recordUsageExhaustion, recordUsageSuccess,
  resetEpochMilliseconds, usageAttempt, usageLimitMessage, type UsageAttempt } from "./provider-usage";
import { assertProviderForkPolicy, assertProviderInteractionPolicy, claudeConsultationArgs,
  type ProviderInteractionPolicy } from "./provider-policy";

type JsonValue = Record<string, any>;
/** Compacting a 1M conversation took 88-157 seconds in the Inbox's own history; this is room. */
const COMPACTION_TIMEOUT_MS = 10 * 60_000;
const COMPACTION_CONTINUATION = "The conversation was compacted because it had filled up; the summary above is what remains of it. Continue the user request below in this same conversation. It is the same request you were already given, replayed verbatim, oldest first — not a new one — so do not repeat work you had already finished before the compaction.";
const USAGE_FALLBACK_CONTINUATION = "Continue the unfinished user request in this same conversation after the usage-limit interruption. Preserve all prior instructions and completed work; do not repeat completed actions. The accepted user inputs for this turn are replayed verbatim below, oldest first. Later guidance takes priority over earlier input. This is a retry of the same task, not a new request.";

const CLAUDE_PROTOCOL_EVENT_TYPES = new Set([
  "system",
  "user",
  "assistant",
  "result",
  "control_response",
  "control_request",
  "rate_limit_event",
  "keep_alive",
  "tool_progress",
  "tool_use_summary",
  "stream_event",
]);

export interface BackgroundReportMissing { id: string; description: string; status: string }

/**
 * How long after Claude marks a background job ended its report may take to reach the agent.
 * The two are written together (`task_updated`, then `task_notification`, recorded 2026-10-07),
 * so a report still missing after this is lost, not slow.
 */
const BACKGROUND_REPORT_GRACE_MS = 2 * 60_000;

export interface ClaudeBackgroundWait {
  since: number;
  tasks: Array<{ id: string; description: string; startedAt: number }>;
  lastAssistantOutputAt: number;
}

/** Claude's own retry of a failed API call inside a live run (its `api_retry` event). */
export interface ClaudeProviderRetry {
  since: number;
  attempt: number;
  maxRetries: number | null;
  status: number | null;
  retryAt: number | null;
}

const DEFAULT_BACKGROUND_WAIT_CEILING_MS = 6 * 60 * 60_000;

function backgroundWaitCeilingMs() {
  const configured = Number(process.env.CONCIERGE_CLAUDE_BACKGROUND_WAIT_CEILING_MS);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_BACKGROUND_WAIT_CEILING_MS;
}

/**
 * What a write to Claude is, carried with it so a hosted execution's record says so and a later
 * coordinator replaying that record knows its predecessor's writes (execution-host-client.ts).
 * `commandId` makes a repeated write the same write; a steering message's derives from its input.
 */
export type TransportFrameMeta = {
  kind: "initial" | "steering" | "interrupt" | "set-model" | "fallback-replay" | "compact" | "compaction-replay";
  clientMessageId?: string;
  commandId?: string;
};

export interface ClaudeCodeTransport {
  run(input: {
    args: string[];
    cwd: string;
    environment?: Record<string, string>;
    inheritEnvironment?: boolean;
    stdin: string;
    /** `at` is set only for a frame replayed from a host's record: the time the host received it. */
    onStdout: (chunk: string, at?: number) => void;
    onStderr: (chunk: string) => void;
    onStdinReady?: (write: (input: string, meta?: TransportFrameMeta) => Promise<void>, close: () => void) => void;
    /** Interrupt the provider process itself; closing a streaming input only ends future turns. */
    onInterruptReady?: (interrupt: () => Promise<void>) => void;
    onProtocolActivityReady?: (record: () => void) => void;
    /** A write an earlier coordinator made to this same process, replayed from the host's record. */
    onReplayedInput?: (line: string, meta: TransportFrameMeta | null, at: number, outcome: "written" | "unknown") => void;
    /** The replayed history has been handed over; from here frames are live and decisions may act. */
    onReplayEnd?: () => void;
  }): Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export class SubprocessClaudeCodeTransport implements ClaudeCodeTransport {
  constructor(
    // The env override exists so the isolated sandbox can substitute a scripted
    // CLI for provider-failure acceptance; production units never set it.
    private readonly executable = process.env.CONCIERGE_CLAUDE_CODE_EXECUTABLE || "claude",
    private readonly timeouts: { inactivityMs?: number; shutdownGraceMs?: number } = {},
  ) {}

  run(input: {
    args: string[];
    cwd: string;
    environment?: Record<string, string>;
    inheritEnvironment?: boolean;
    stdin: string;
    onStdout: (chunk: string, at?: number) => void;
    onStderr: (chunk: string) => void;
    onStdinReady?: (write: (input: string, meta?: TransportFrameMeta) => Promise<void>, close: () => void) => void;
    onInterruptReady?: (interrupt: () => Promise<void>) => void;
    onProtocolActivityReady?: (record: () => void) => void;
  }): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const [executable, ...args] = agentLedgerImageCommand([this.executable, ...input.args]);
    const env: Record<string, string | undefined> = { ...(input.inheritEnvironment === false ? {} : process.env), ...input.environment };
    dropCredentialsOutrankingClaudeToken(env, input.environment ?? {});
    const proc = spawn(executable!, args, {
      cwd: input.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });

    return new Promise((resolve, reject) => {
      const inactivityMs = this.timeouts.inactivityMs ?? 30 * 60_000;
      const shutdownGraceMs = this.timeouts.shutdownGraceMs ?? 2_000;
      let settled = false;
      let processClosed = false;
      let inputClosing = false;
      let terminationError: Error | null = null;
      let inactivityTimeout: ReturnType<typeof setTimeout> | null = null;
      let terminateTimeout: ReturnType<typeof setTimeout> | null = null;
      let killTimeout: ReturnType<typeof setTimeout> | null = null;
      const clearTimers = () => {
        if (inactivityTimeout) clearTimeout(inactivityTimeout);
        if (terminateTimeout) clearTimeout(terminateTimeout);
        if (killTimeout) clearTimeout(killTimeout);
        inactivityTimeout = null;
        terminateTimeout = null;
        killTimeout = null;
      };
      const scheduleKill = () => {
        if (killTimeout) return;
        killTimeout = setTimeout(() => {
          if (!processClosed) proc.kill("SIGKILL");
        }, shutdownGraceMs);
      };
      const terminateWithError = (error: unknown) => {
        if (terminationError || processClosed) return;
        terminationError = error instanceof Error ? error : new Error(String(error));
        if (inactivityTimeout) clearTimeout(inactivityTimeout);
        inactivityTimeout = null;
        if (!proc.stdin.writableEnded) proc.stdin.end();
        proc.kill("SIGTERM");
        scheduleKill();
      };
      const closeInput = () => {
        if (inputClosing) return;
        inputClosing = true;
        if (!proc.stdin.writableEnded) proc.stdin.end();
        terminateTimeout = setTimeout(() => {
          if (!processClosed) proc.kill("SIGTERM");
          scheduleKill();
        }, shutdownGraceMs);
      };
      const failForInactivity = () => {
        if (settled) return;
        terminateWithError(new Error(`claude-code produced no provider activity for ${inactivityMs}ms`));
      };
      const resetInactivityTimeout = () => {
        if (inactivityTimeout) clearTimeout(inactivityTimeout);
        inactivityTimeout = setTimeout(failForInactivity, inactivityMs);
      };

      proc.stdout.on("data", (chunk: Buffer) => input.onStdout(chunk.toString()));
      proc.stderr.on("data", (chunk: Buffer) => input.onStderr(chunk.toString()));
      proc.on("error", terminateWithError);
      proc.stdin.on("error", terminateWithError);
      proc.on("close", (code, signal) => {
        if (settled) return;
        processClosed = true;
        settled = true;
        clearTimers();
        if (terminationError) reject(terminationError);
        else resolve({ code, signal });
      });
      const write = (value: string) => new Promise<void>((resolveWrite, rejectWrite) => {
        if (proc.stdin.destroyed || proc.stdin.writableEnded) {
          rejectWrite(new Error("claude-code stdin is closed"));
          return;
        }
        proc.stdin.write(value, (error) => error ? rejectWrite(error) : resolveWrite());
      });
      void write(input.stdin).then(() => {
        input.onInterruptReady?.(async () => {
          if (!proc.kill("SIGINT")) throw new Error("The provider process was no longer running.");
        });
        if (input.onStdinReady) input.onStdinReady(write, closeInput);
        else closeInput();
      }).catch(terminateWithError);
      input.onProtocolActivityReady?.(resetInactivityTimeout);
      resetInactivityTimeout();
    });
  }
}

export interface ClaudeCodeParseResult {
  text: string;
  model?: string;
  sessionUUID: string | null;
  toolsUsed: string[];
  assistantOutput: boolean;
  isError: boolean;
  durationMs?: number;
  /** The outcome marker the latest response ended with, removed from `text`. */
  turnOutcome?: TurnOutcomeMark;
}

export function parseClaudeCodeOutput(stdout: string, fallbackSessionUUID: string | null = null, initialPrompt?: string): ClaudeCodeParseResult {
  return claudeOutputFromEvents(parseClaudeEvents(stdout), fallbackSessionUUID, initialPrompt, stdout);
}

/** The same reading over events already parsed, so a live run never re-parses what it printed. */
export function claudeOutputFromEvents(events: readonly JsonValue[], fallbackSessionUUID: string | null = null, initialPrompt?: string, stdout = ""): ClaudeCodeParseResult {
  const output = new ClaudeOutputAccumulator(fallbackSessionUUID, initialPrompt);
  for (const event of events) output.push(event);
  return output.read(events.length === 0 ? stdout : "");
}

/** Retains only the current response, not every protocol event the provider has ever emitted. */
export class ClaudeOutputAccumulator {
  private sessionUUID: string | null;
  private finalResult = "";
  private isError = false;
  private durationMs: number | undefined;
  private sessionModel: string | undefined;
  private model: string | undefined;
  private messageParts: string[] = [];
  private agentSpoke = false;
  private toolsUsed: string[] = [];
  private sawAcknowledgedUserInput = false;
  private awaitingInitialPrompt: boolean;
  private seenEvents = false;
  private eventCount = 0;
  private responseChars = 0;

  constructor(fallbackSessionUUID: string | null = null, private readonly initialPrompt?: string) {
    this.sessionUUID = fallbackSessionUUID;
    this.awaitingInitialPrompt = initialPrompt !== undefined;
  }

  push(ev: JsonValue): void {
    this.seenEvents = true;
    this.eventCount++;
    if (this.awaitingInitialPrompt) {
      if (acknowledgedUserText(ev) === this.initialPrompt) this.awaitingInitialPrompt = false;
      else if (ev.type !== "system" || ev.subtype !== "init") return;
    }
    if (acknowledgedUserText(ev) !== null) {
      if (this.sawAcknowledgedUserInput) {
        // Every accepted stdin user message starts a new visible response
        // segment. This covers interrupted tools, interrupted streaming, and
        // the race where the prior response completes before interrupt ack.
        this.messageParts.length = 0;
        this.agentSpoke = false;
        this.responseChars = 0;
        this.finalResult = "";
        this.isError = false;
        this.durationMs = undefined;
        this.model = this.sessionModel;
      }
      this.sawAcknowledgedUserInput = true;
    }
    if (typeof ev.session_id === "string") this.sessionUUID = ev.session_id;
    if (ev.type === "system" && ev.subtype === "init" && typeof ev.model === "string") {
      this.sessionModel = ev.model.trim() || undefined;
      this.model = this.sessionModel;
    }
    if (ev.type === "system" && ev.subtype === "init" && typeof ev.session_id === "string") {
      this.sessionUUID = ev.session_id;
    }
    if (ev.type === "result") {
      if (typeof ev.session_id === "string") this.sessionUUID = ev.session_id;
      if (typeof ev.result === "string") this.finalResult = ev.result;
      this.isError = ev.is_error === true;
      this.durationMs = typeof ev.duration_ms === "number" && Number.isSafeInteger(ev.duration_ms) && ev.duration_ms >= 0
        ? ev.duration_ms : undefined;
      if (typeof ev.terminal_reason === "string" && ev.terminal_reason.startsWith("aborted_")) {
        this.messageParts.length = 0;
        this.agentSpoke = false;
        this.responseChars = 0;
        this.finalResult = "";
        this.durationMs = undefined;
        this.model = this.sessionModel;
      }
    }
    if (ev.type !== "assistant") return;
    if (ev.parent_tool_use_id == null && typeof ev.message?.model === "string"
        && ev.message.model.trim() && !ev.message.model.startsWith("<")) this.model = ev.message.model.trim();
    const content = Array.isArray(ev.message?.content) ? ev.message.content : [];
    // Claude Code writes its own notices (a usage limit, an API error) as assistant rows with
    // the model `<synthetic>`. They are not the agent working, so they never make a refused
    // turn look worked-on: one did on the Mac on 2026-11-02 and a fresh request failed instead
    // of moving to the other account.
    const synthetic = ev.message?.model === "<synthetic>";
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        this.messageParts.push(block.text);
        if (!synthetic && block.text.trim()) this.agentSpoke = true;
        this.responseChars += block.text.length;
      } else if (block?.type === "tool_use") {
        this.toolsUsed.push(String(block.name || "tool"));
      }
    }
  }

  workload(){return {events:this.eventCount,response_chars:this.responseChars,result_chars:this.finalResult.length,
    tool_count:this.toolsUsed.length};}

  read(unstructuredOutput = ""): ClaudeCodeParseResult {
    const { text, mark: turnOutcome } = splitTurnOutcomeMarker(this.finalResult.trim() || this.messageParts.join("\n\n").trim() || (!this.seenEvents ? unstructuredOutput.trim() : ""));
    const sessionUUID = !this.seenEvents && unstructuredOutput.trim()
      ? this.sessionUUID || extractUuid(unstructuredOutput) : this.sessionUUID;
    return { text, sessionUUID, toolsUsed: [...this.toolsUsed], assistantOutput: this.agentSpoke,
      isError: this.isError, ...(turnOutcome ? { turnOutcome } : {}), ...(this.model ? { model: this.model } : {}),
      ...(this.durationMs !== undefined ? { durationMs: this.durationMs } : {}) };
  }
}

function parseClaudeEvents(stdout: string): JsonValue[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  const whole = parseJson(trimmed);
  if (Array.isArray(whole)) return whole.filter(isRecord);
  if (isRecord(whole)) return [whole];

  const events: JsonValue[] = [];
  for (const line of stdout.split("\n")) {
    const parsed = parseJson(line.trim());
    if (isRecord(parsed)) events.push(parsed);
  }
  return events;
}

function parseJson(input: string): unknown {
  if (!input) return null;
  try {
    return JSON.parse(input);
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is JsonValue {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function extractUuid(text: string) {
  return text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i)?.[0] || null;
}

/**
 * A message carrying its own `uuid` enters Claude Code's streaming-input command queue as
 * an identified async user message: it runs after the current work without interrupting it,
 * and its `--replay-user-messages` echo names it exactly instead of by comparing text.
 */
export function claudeCodeUserMessage(text: string, uuid?: string): string {
  return JSON.stringify({
    type: "user",
    message: {
      role: "user",
      content: [{ type: "text", text }],
    },
    ...(uuid ? { parent_tool_use_id: null, uuid } : {}),
  });
}

export function claudeCodeInterruptRequest(requestId: string): string {
  return JSON.stringify({
    type: "control_request",
    request_id: requestId,
    request: { subtype: "interrupt" },
  });
}

function acknowledgedUserText(event: JsonValue): string | null {
  if (event.type !== "user" || event.parent_tool_use_id != null) return null;
  if (typeof event.message?.content === "string") return event.message.content || null;
  const content = Array.isArray(event.message?.content) ? event.message.content : [];
  const text = content
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text)
    .join("\n");
  return text || null;
}

export function claudeCodeArgs(input: {
  prompt: string;
  cwd?: string;
  additionalDirs: string[];
  sessionUUID: string | null;
  forkSession?: boolean;
  model?: string;
  reasoning_effort?: string;
  systemPrompt?: string;
  interactionPolicy?: ProviderInteractionPolicy;
}) {
  assertProviderInteractionPolicy(input.interactionPolicy);
  if (input.forkSession) assertProviderForkPolicy(input.interactionPolicy);
  const consultation = input.interactionPolicy === "consultation-only";
  const args = [
    "--print",
    "--verbose",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--replay-user-messages",
    ...(input.sessionUUID ? ["--resume", input.sessionUUID] : []),
    ...(input.forkSession ? ["--fork-session"] : []),
    ...(input.model ? ["--model", input.model] : []),
    ...(input.reasoning_effort ? ["--effort", input.reasoning_effort] : []),
    ...(consultation ? claudeConsultationArgs() : []),
    ...(input.systemPrompt ? ["--append-system-prompt", input.systemPrompt] : []),
    // The request protocol is enforced when the agent tries to stop, not by repeating it to the
    // agent: a Stop hook sends it back if it still owes a reply (bot/scripts/owed-reply-stop-hook.ts).
    ...(consultation ? [] : ["--settings", claudeAgentSettings(process.env, input.cwd)]),
    // One browser-automation server for this machine's sessions (see sharedPlaywrightServerUrl).
    ...(consultation || !sharedPlaywrightServerUrl() ? [] : ["--mcp-config", sharedPlaywrightMcpConfig(sharedPlaywrightServerUrl()!)]),
    // Root cannot skip permissions, so remote-box allows tools in its settings; a peer
    // instance running as its user opts in here to match how Tejas runs claude himself.
    ...(process.env.CONCIERGE_CLAUDE_CODE_SKIP_PERMISSIONS === "1" && !consultation ? ["--dangerously-skip-permissions"] : []),
  ];

  // Claude variadic flags consume following args, so keep them at the end.
  if (!consultation) for (const dir of input.additionalDirs) args.push("--add-dir", dir);
  return args;
}

/**
 * The Mac runs one long-lived Playwright browser-automation server under its own launchd job
 * (launchd/com.tejasdc.concierge-playwright.plist) and names its address here. Each session it launches
 * connects to that server, and the per-session copy of the plugin (an npm wrapper plus a node
 * server, 90-130 MB each) is switched off. A machine without the setting launches exactly as before.
 * The server keeps every connected session's pages in its own isolated in-memory context.
 */
export function sharedPlaywrightServerUrl(env: Record<string, string | undefined> = process.env): string | null {
  const url = env.CONCIERGE_SHARED_PLAYWRIGHT_URL?.trim();
  return url ? url : null;
}
export function sharedPlaywrightMcpConfig(url: string): string {
  return JSON.stringify({ mcpServers: { playwright: { type: "http", url } } });
}
export const PLAYWRIGHT_PLUGIN = "playwright@claude-plugins-official";
/** Use a launch rule because an untrusted worktree cannot grant itself access from project settings. */
export function claudeAgentSettings(env: Record<string, string | undefined> = process.env, cwd?: string): string {
  const sharedBrowser = sharedPlaywrightServerUrl(env);
  const permissions = thinkeringPictureReadPermission(env, cwd);
  if (!sharedBrowser && !permissions) return CLAUDE_AGENT_HOOK_SETTINGS;
  return JSON.stringify({
    ...JSON.parse(CLAUDE_AGENT_HOOK_SETTINGS),
    ...(sharedBrowser ? { enabledPlugins: { [PLAYWRIGHT_PLUGIN]: false } } : {}),
    ...(permissions ? { permissions } : {}),
  });
}

function thinkeringPictureReadPermission(env: Record<string, string | undefined>, cwd?: string) {
  // The actual look store lives on the server. An additional working directory would also enable edits.
  if (process.platform !== "linux" || !cwd) return;
  const project = join(env.CONCIERGE_WORKSPACE_ROOT?.trim() || join(homedir(), "workspace"), "thinkering");
  if (cwd !== project && !cwd.startsWith(project + sep)) return;
  try {
    const location = realpathSync(cwd);
    if (realpathSync(project) === project && (location === project || location.startsWith(project + sep))) {
      return { allow: ["Read(//root/.local/state/thinkering/seen/*/*.png)"] };
    }
  } catch {
    // Missing or inaccessible working directories confer no access.
  }
}

/**
 * Claude Code settings carrying the end-of-turn hook and the history guard, the same scripts Codex
 * runs as managed hooks. They run with the provider child's environment, which names the router
 * bot directory and the state database. The history hook uses the machine wrapper when present,
 * so its current live-store policy runs before the run's pinned semantic hook. The direct pinned
 * command remains a fallback for a machine awaiting its managed-hook installation.
 */
const HOOK_SUFFIX = process.env.CONCIERGE_RELEASE_MANIFEST || process.env.CONCIERGE_PINNED_HELPERS_DIR ? "js" : "ts";
// Hook settings are created by the owner but executed by the runner. Resolve machine-owned paths
// from that process's environment so a Claude turn never carries the owner's Bun or system paths.
const MANAGED_HISTORY_HOOK = '"${CONCIERGE_CODEX_SYSTEM_DIR:-/etc/codex}/hooks/concierge-history-guard"';
const MANAGED_EDIT_HOOK = '"${CONCIERGE_CODEX_SYSTEM_DIR:-/etc/codex}/hooks/concierge-implementation-edit"';
/** Shell commands and monitors, file reads (so the Messages database refusal sees a direct read), plus browser navigation through MCP so the guard can name a website's runbook. */
const BROWSER_AND_SHELL_MATCHER = "Bash|Monitor|Read|Grep|Glob|NotebookRead|mcp__.*|Computer|computer.*";
export const CLAUDE_AGENT_HOOK_SETTINGS = JSON.stringify({ hooks: {
  Stop: [{ hooks: [{ type: "command",
    command: `"$CONCIERGE_BUN_BIN" run "$CONCIERGE_ROUTER_BOT_DIR/scripts/owed-reply-stop-hook.${HOOK_SUFFIX}" claude-code`, timeout: 20 }] }],
  PreToolUse: [{ matcher: BROWSER_AND_SHELL_MATCHER, hooks: [{ type: "command",
    command: `if [ -x ${MANAGED_HISTORY_HOOK} ]; then ${MANAGED_HISTORY_HOOK}; else "$CONCIERGE_BUN_BIN" run "$CONCIERGE_ROUTER_BOT_DIR/scripts/history-guard.${HOOK_SUFFIX}"; fi`, timeout: 20 }] },
    {matcher:'Bash|Edit|MultiEdit|Write|NotebookEdit|mcp__.*',hooks:[{type:'command',
      command:`if [ -x ${MANAGED_EDIT_HOOK} ]; then ${MANAGED_EDIT_HOOK}; else "$CONCIERGE_BUN_BIN" run "$CONCIERGE_ROUTER_BOT_DIR/scripts/implementation-edit-hook.${HOOK_SUFFIX}"; fi`,timeout:20}]}],
} });

export async function runClaudeCodeTurn(input: {
  prompt: string;
  cwd: string;
  additionalDirs: string[];
  sessionUUID: string | null;
  forkSession?: boolean;
  model?: string;
  reasoning_effort?: string;
  systemPrompt?: string;
  environment?: Record<string, string>;
  accountLabel?: string;
  usageProbe?: boolean;
  interactionPolicy?: ProviderInteractionPolicy;
  onProgress?: ProgressCb;
  onProviderMessage?: ProviderMessageCallback;
  onClaudeCall?: (call:{conversation:string|null;callId:string;atMs:number;cacheable:boolean})=>void;
  /** Claude's cumulative `total_cost_usd` for the conversation at each result (claude-api-route.ts records it). */
  onCost?: (cost:{totalUsd:number;sessionUuid:string|null;tokens:number|null;firstInProcess:boolean})=>void;
  onProviderThreadStarted?: (providerThreadId: string) => void;
  onSteeringReady?: (sender: SteeringSender) => void;
  onCancellationReady?: (cancel: () => Promise<void>) => void;
  onProviderTerminal?: () => void;
  /** The run finished answering but stays live for unfinished background work; null when that ends. */
  onBackgroundWait?: (wait: ClaudeBackgroundWait | null) => void;
  /** Claude marked a background job ended but its report never reached the agent. */
  onBackgroundReportMissing?: (task: BackgroundReportMissing) => void;
  onBackgroundReleaseReady?: (release: (() => boolean) | null) => void;
  /** Claude is retrying a failed API call on its own; null once a call gets through. */
  onProviderRetry?: (retry: ClaudeProviderRetry | null) => void;
  /** While retrying, a way to end this attempt so the next one starts at once; null after. */
  onRetryRestartReady?: (restart: (() => boolean) | null) => void;
  onInputAcknowledged?: () => void;
  onPreferredModel?: (model: string) => void;
  modelSwitchTimeoutMs?: number;
  steeringAcknowledgementGraceMs?: number;
  transport?: ClaudeCodeTransport;
  /**
   * This run attaches to a process an earlier coordinator started (a hosted execution being
   * adopted): the model it was started with stands, and its replayed writes are rebuilt.
   */
  adopted?: boolean;
  /** A follow-up the earlier coordinator wrote: whether Claude has now taken it. */
  onRecoveredSteering?: (clientMessageId: string, outcome: "acknowledged" | "unacknowledged") => void;
}): Promise<RunResult> {
  const transport = input.transport || new SubprocessClaudeCodeTransport();
  // A replayed frame happened when the host received it, and that time is what ages are measured
  // from: a background job does not become new because Concierge restarted.
  let eventAt: number | null = null;
  const now = () => eventAt ?? Date.now();
  // While an adopted run replays its predecessor's history it only rebuilds state: it writes
  // nothing and closes nothing, because those decisions were already made (and recorded) by the
  // coordinator that saw these frames live. What is still owed is acted on once, at the end.
  let replaying = !!input.adopted;
  let owedClose: Error | null | undefined;
  let owedCompactionReplay: string | null = null;
  let owedFallbackReplay: string | null = null;
  let closeCheckOwed = false;
  const selectAvailableModel = (models: string[]) => {
    for (const model of models) {
      const attempt = usageAttempt("claude-code", model, input.accountLabel);
      const limit = cachedUsageLimit(attempt);
      if (!limit) return model;
      input.onProgress?.({ type: "narration", text: usageLimitMessage(attempt, limit) });
      log("info", "provider_usage_cached_skip", { provider: "claude-code", scope: model, reset_at: limit.resetAt });
    }
    return undefined;
  };
  const selectedModel = input.adopted || input.usageProbe ? input.model : input.model
    ? selectAvailableModel([input.model, ...claudeUsageFallbackModels(input.model)]) : undefined;
  if (input.model && !selectedModel && !input.adopted && !input.usageProbe) assertUsageAvailable(usageAttempt("claude-code", input.model, input.accountLabel));
  if (selectedModel && selectedModel !== input.model) {
    input.onProgress?.({ type: "narration", text: `Starting with ${selectedModel} because the preferred model has a cached usage limit.` });
  }
  const args = claudeCodeArgs({ ...input, model: selectedModel ?? input.model });
  const initialUsageAttempt = usageAttempt("claude-code", selectedModel ?? "unresolved", input.accountLabel);
  let currentUsageAttempt: UsageAttempt | null = selectedModel ? initialUsageAttempt : null;
  let usageResetAt: number | null = null;
  // The account's reset as Claude last stated it during this request's fallback attempts. Each fallback
  // model's refusal may name none (Haiku's did not on 2026-11-02), and that must not erase the
  // account's known reset: without it the refusal could neither wait nor move, and was final.
  let accountUsageResetAt: number | null = null;
  // The host journal keeps the original stream. Only malformed/unstructured output needs a
  // diagnostic tail here; a valid stream is reduced as each event arrives.
  let unstructuredOutput = "";
  let structuredSeen = false;
  let stderr = "";
  let reportedStarted = false;
  let costReported = false;
  let closeInput = () => {};
  let writeInput: ((value: string, meta?: TransportFrameMeta) => Promise<void>) | null = null;
  let inputClosed = false;
  let initialPromptAcknowledged = false;
  let observedInputActive = false;
  let observedInputUuid: string | null = null;
  let observedSessionUuid = input.forkSession ? null : input.sessionUUID;
  let reportedSessionUuid: string | null = null;
  const publishProviderMessages = providerMessageObserver(input.onProviderMessage);
  const publishProviderEvent = (event: JsonValue) => {
    if (!initialPromptAcknowledged || !observedInputActive || event.parent_tool_use_id != null) return;
    if (typeof event.session_id === "string" && event.session_id) {
      if (observedSessionUuid && event.session_id !== observedSessionUuid) return;
      observedSessionUuid = event.session_id;
    }
    publishProviderRow(event);
  };
  // One Claude row becomes conversation messages the same way whether it arrived on
  // stdout or was read from Claude's transcript, so the same message keeps one identity.
  // Exactly what this run wrote to Claude: the opening prompt, each follow-up and any
  // continuation. The only user text that can be a message from someone.
  const ownerSubmittedTexts = new Set<string>([input.prompt]);
  // Calls this run has seen, so a live tool result is named like one read from history.
  const liveToolNames = new Map<string, string>();
  const publishProviderRow = (event: JsonValue) => {
    if (!observedSessionUuid) return;
    if (reportedSessionUuid !== observedSessionUuid) {
      input.onProviderThreadStarted?.(observedSessionUuid);
      reportedSessionUuid = observedSessionUuid;
    }
    if (!input.onProviderMessage || (event.type !== "user" && event.type !== "assistant")) return;
    // On stdout the CLI's own user-role notes — interruption markers, background-task
    // notifications — look like input, and Claude even marks a queued notification as a
    // replay, exactly like an echo of our own message (a failed-task notice reached Tejas
    // that way on 2026-09-21). So a text row is a message only when its text is exactly one
    // this run wrote to Claude, or a person typed it into the CLI. Tool results keep their
    // own handling.
    const content = isRecord(event.message) ? event.message.content : undefined;
    const textOnly = typeof content === "string" || (Array.isArray(content) && content.length > 0 && content.every(block => isRecord(block) && block.type === "text"));
    if (event.type === "user" && textOnly && event.promptSource !== "typed" && !ownerSubmittedTexts.has(acknowledgedUserText(event) ?? "")) return;
    let messages;
    for (const [id, name] of claudeToolNames([event])) liveToolNames.set(id, name);
    try { messages = claudeHistoryMessages({ ...event, session_id: observedSessionUuid }, observedSessionUuid, undefined, liveToolNames); }
    catch { return; } // Echo acknowledgement does not require optional native message IDs.
    publishProviderMessages(messages);
  };
  // Every live job holds the CLI open, including a subagent's own work. Only jobs whose start
  // proves parent ownership appear in the parent's wait and missing-report notices.
  const backgroundTasks = new Map<string, { description: string; startedAt: number;
    owner: "parent" | "subagent" | "unknown" }>();
  let backgroundWait: { since: number; keepAlive: ReturnType<typeof setInterval>;
    ceiling: ReturnType<typeof setTimeout> } | null = null;
  let backgroundSettle: ReturnType<typeof setTimeout> | null = null;
  let activitySinceResult = false;
  let lastAssistantOutputAt = now();
  // How full this conversation is, recorded for routing (session-fit.ts) at each result.
  let workloadContext: number | null = null;
  const recordWorkloadEvent = (event: any) => {
    if (replaying) return;
    if (event.type === "assistant" && !event.parent_tool_use_id && event.message?.usage) {
      const usage = event.message.usage;
      const tokens = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
      if (tokens > 0) workloadContext = tokens;
      if (typeof event.message.id === 'string') input.onClaudeCall?.({
        conversation:observedSessionUuid??input.sessionUUID,
        callId:event.message.id,
        atMs:Date.now(),
        cacheable:(usage.cache_read_input_tokens??0)+(usage.cache_creation_input_tokens??0)>0,
      });
    } else if (event.type === "result") {
      const windows = Object.values(event.modelUsage ?? {}).map((model: any) => Number(model?.contextWindow)).filter(Number.isFinite);
      if (workloadContext !== null) recordClaudeWorkload(observedSessionUuid ?? input.sessionUUID, { contextTokens: workloadContext, contextWindow: windows.length ? Math.max(...windows) : null });
    }
  };
  let steeringSenderRegistered = false;
  let eventBuffer = "";
  // Every event this run printed, parsed once as its line arrives. Live narration used to re-split
  // and re-parse the whole accumulated output on every chunk: a long turn prints tens of megabytes,
  // so each chunk allocated tens of megabytes, and on 2026-10-07 the owner grew to 41 GB, swapped
  // and froze while several runs streamed (profiles: parseClaudeEvents under onStdout).
  const output = new ClaudeOutputAccumulator(input.sessionUUID, input.prompt);
  let providerBytes=0,providerChunks=0,largestChunkMs=0;
  let narrationDue: ReturnType<typeof setTimeout> | null = null;
  let providerProducedResult = false;
  let providerTerminalReported = false;
  let cancellationRegistered = false;
  let cancellationReason: ProviderTurnCancelledError | null = null;
  let recordProtocolActivity = () => {};
  let closeCheckScheduled = false;
  let acknowledgementDeadline: ReturnType<typeof setTimeout> | null = null;
  let nextControlRequestId = 0;
  let preferredModel: string | undefined;
  let fallbackModels: string[] = [];
  let usageRejected = false;
  // Structured-vs-synthetic rate-limit signals. On 2026-11-19 (F4) a synthetic
  // "You've hit your weekly limit" assistant row overrode a structured
  // `rate_limit_event { status: "allowed" }` from the same stream and cached a phantom
  // refusal. These signals latch structured flags across the turn so an earlier
  // rejected cannot be erased by a later allowed, and the terminal decision trusts
  // structured over synthetic. See `bot/src/rate-limit-signals.ts`.
  const rateLimitSignals = emptyRateLimitSignals();
  const parseSyntheticReset = (text: string): number | null => {
    const match = text.match(/resets?\s+(?:at|on)?\s*([^.]+)/i);
    if (!match) return null;
    const parsed = Date.parse(match[1]!);
    return Number.isNaN(parsed) ? null : parsed;
  };
  let modelSwitch: { requestId: string; attempt: UsageAttempt; deadline: ReturnType<typeof setTimeout>; settled: Promise<void>; settle: () => void } | null = null;
  let modelSwitchError: Error | null = null;
  let pendingFallbackReplay: string | null = null;
  // Compacting a full conversation and sending the same request again, in place. Once per
  // turn: a second overflow after a successful compaction is not something compaction fixes.
  let compaction: { deadline: ReturnType<typeof setTimeout>; result: "success" | "failed" | null; error: string | null } | null = null;
  let compactionAttempted = false;
  let pendingCompactionReplay: string | null = null;
  const acceptedUserInputs = [input.prompt];
  // Follow-ups written into Claude Code's command queue, awaiting their identified echo.
  // Each stays pending until the CLI dequeues it — possibly after a long tool call — so
  // no per-message deadline applies while the turn is live.
  const pendingAcknowledgements: Array<{
    text: string;
    clientMessageId: string;
    uuid: string;
    settled: boolean;
    resolve: () => void;
    reject: (error: Error) => void;
  }> = [];
  // A message's own uuid identifies it exactly. Text equality is kept only as a fallback
  // for a record that does not carry the client uuid; the prepared bytes are
  // header-stamped, so they are unique within a session.
  const pendingAcknowledgementFor = (uuid: unknown, text: string) =>
    (typeof uuid === "string" && pendingAcknowledgements.find((pending) => pending.uuid === uuid))
    || pendingAcknowledgements.find((pending) => pending.text === text)
    || null;
  // Receipts come from Claude's transcript as soon as Claude picks a message up, and the
  // stdout echo of the same message arrives later with Claude's first output. The echo
  // still marks the start of that message's output for publishing, so each message
  // acknowledged from the transcript is remembered until its echo is seen.
  let initialEchoObserved = false;
  const pickedUpAwaitingEcho: Array<{ text: string; uuid: string }> = [];
  const takePickedUpEcho = (uuid: unknown, text: string) => {
    const index = pickedUpAwaitingEcho.findIndex((picked) =>
      (typeof uuid === "string" && picked.uuid === uuid) || picked.text === text);
    if (index < 0) return false;
    pickedUpAwaitingEcho.splice(index, 1);
    return true;
  };
  const settleAcknowledgement = (
    acknowledgement: (typeof pendingAcknowledgements)[number],
    error?: Error,
  ) => {
    if (acknowledgement.settled) return;
    acknowledgement.settled = true;
    const index = pendingAcknowledgements.indexOf(acknowledgement);
    if (index >= 0) pendingAcknowledgements.splice(index, 1);
    if (error) acknowledgement.reject(error);
    else acknowledgement.resolve();
    if (pendingAcknowledgements.length === 0 && acknowledgementDeadline) {
      clearTimeout(acknowledgementDeadline);
      acknowledgementDeadline = null;
    }
  };
  const failPendingAcknowledgements = (error: Error) => {
    for (const acknowledgement of [...pendingAcknowledgements]) settleAcknowledgement(acknowledgement, error);
  };
  const reportProviderTerminal = () => {
    if (providerTerminalReported) return;
    providerTerminalReported = true;
    input.onProviderTerminal?.();
  };
  const backgroundTaskDescriptions = () => [...backgroundTasks.values()].map((task) => task.description);
  const backgroundWaitSnapshot = (since: number): ClaudeBackgroundWait => ({
    since, lastAssistantOutputAt,
    tasks: [...backgroundTasks].filter(([, task]) => task.owner === "parent")
      .map(([id, task]) => ({ id, description: task.description, startedAt: task.startedAt })),
  });
  const beginBackgroundWait = () => {
    if (backgroundWait) return;
    const since = Math.min(...[...backgroundTasks.values()].map(task => task.startedAt));
    // A quiet wait is not a stalled provider; the ceiling bounds a job that never ends.
    const keepAlive = setInterval(() => recordProtocolActivity(), 60_000);
    const ceilingMs = backgroundWaitCeilingMs();
    // Measured from when the jobs started, so an adopted wait keeps its own clock.
    const ceiling = setTimeout(() => {
      log("warn", "claude_code_background_wait_ceiling", { session_uuid: observedSessionUuid,
        waited_ms: Date.now() - since, tasks: backgroundTaskDescriptions() });
      reportProviderTerminal();
      closeProviderInput();
    }, Math.max(0, ceilingMs - (Date.now() - since)));
    backgroundWait = { since, keepAlive, ceiling };
    log("info", "claude_code_background_wait_started", { session_uuid: observedSessionUuid,
      tasks: backgroundTaskDescriptions(), ceiling_ms: ceilingMs });
    input.onBackgroundWait?.(backgroundWaitSnapshot(since));
    input.onBackgroundReleaseReady?.(() => {
      if (!backgroundWait || inputClosed || !providerProducedResult) return false;
      log("warn", "claude_code_background_wait_released", { session_uuid: observedSessionUuid,
        waited_ms: Date.now() - backgroundWait.since, tasks: backgroundTaskDescriptions() });
      reportProviderTerminal();
      closeProviderInput();
      return true;
    });
  };
  function endBackgroundWait() {
    if (backgroundSettle) clearTimeout(backgroundSettle);
    backgroundSettle = null;
    if (!backgroundWait) return;
    clearInterval(backgroundWait.keepAlive);
    clearTimeout(backgroundWait.ceiling);
    log("info", "claude_code_background_wait_ended", { session_uuid: observedSessionUuid,
      waited_ms: Date.now() - backgroundWait.since, outstanding: backgroundTasks.size });
    backgroundWait = null;
    input.onBackgroundReleaseReady?.(null);
    input.onBackgroundWait?.(null);
  }
  // While Claude's API is overloaded or erroring, the CLI retries each call for minutes
  // before it gives up, and the run looks like ordinary work. Its api_retry events say so;
  // any real output means a call got through. Tejas saw "Working" for 19 minutes of retries
  // during Anthropic's incident on 2026-09-22.
  let providerRetry: ClaudeProviderRetry | null = null;
  // Set when he chose another model for this stuck message: the attempt ends as an ordinary
  // retryable failure, and its next attempt starts at once on the model he chose.
  let retryRestart = false;
  const restartRetryingAttempt = () => {
    if (!providerRetry || retryRestart || cancellationReason || inputClosed || !writeInput) return false;
    retryRestart = true;
    reportProviderTerminal();
    void writeInput(`${claudeCodeInterruptRequest(`concierge_restart_${++nextControlRequestId}`)}\n`, { kind: "interrupt" }).catch(() => {});
    closeProviderInput(new Error("Claude Code attempt restarted on another model."), true); // his choice: acts at once
    return true;
  };
  const recordProviderRetryEvent = (event: JsonValue) => {
    if (event.type === "system" && event.subtype === "api_retry") {
      const number = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : null;
      const delay = number(event.retry_delay_ms);
      const first = !providerRetry;
      providerRetry = { since: providerRetry?.since ?? now(), attempt: number(event.attempt) ?? 1,
        maxRetries: number(event.max_retries), status: number(event.error_status), retryAt: delay === null ? null : now() + delay };
      input.onProviderRetry?.(providerRetry);
      if (first) input.onRetryRestartReady?.(restartRetryingAttempt);
      return;
    }
    if (providerRetry && (event.type === "assistant" || event.type === "stream_event" || event.type === "result")) {
      providerRetry = null;
      input.onProviderRetry?.(null);
      input.onRetryRestartReady?.(null);
    }
  };
  const endingBackgroundTasks = new Map<string, ReturnType<typeof setTimeout>>();
  // A settled task must not be readmitted by a delayed level set; a fresh start may reuse its ID.
  const reportedBackgroundTasks = new Set<string>();
  // A job's end seen in the replay starts its grace only when the replay is over: grace is
  // measured in the live run, not in how long the history took to read back.
  const endedDuringReplay = new Map<string, string>();
  const backgroundTaskEnded = (taskId: string, status: string) => {
    if (replaying) { if (backgroundTasks.has(taskId)) endedDuringReplay.set(taskId, status); return; }
    const known = backgroundTasks.get(taskId);
    if (!known || endingBackgroundTasks.has(taskId)) return;
    if (known.owner !== "parent") {
      recordBackgroundTaskEvent({ type: "system", subtype: "task_notification", task_id: taskId });
      return;
    }
    endingBackgroundTasks.set(taskId, setTimeout(() => {
      endingBackgroundTasks.delete(taskId);
      const task = backgroundTasks.get(taskId);
      if (!task || inputClosed) return;
      log("warn", "claude_code_background_report_missing", { session_uuid: observedSessionUuid, task_id: taskId, status });
      input.onBackgroundReportMissing?.({ id: taskId, description: task.description, status });
      recordBackgroundTaskEvent({ type: "system", subtype: "task_notification", task_id: taskId });
    }, BACKGROUND_REPORT_GRACE_MS));
  };
  const recordBackgroundTaskEvent = (event: JsonValue) => {
    if (event.type === "user" && event.origin?.kind === "task-notification"
        && typeof event.message?.content === "string") {
      // The parent transcript is the final evidence that a report arrived. Claude also emits
      // a system edge, but either observation must settle the same obligation.
      const taskId = /^<task-notification>\s*<task-id>([a-zA-Z0-9_-]+)<\/task-id>/.exec(event.message.content)?.[1];
      if (taskId) recordBackgroundTaskEvent({ type: "system", subtype: "task_notification", task_id: taskId });
      return;
    }
    if (event.type === "system" && event.subtype === "background_tasks_changed" && Array.isArray(event.tasks)) {
      // The level set keeps the CLI alive even if a start edge was missed. It carries no
      // owner, so entries found here alone never make a report owed to the parent.
      const listed = (event.tasks as JsonValue[]).filter(task => typeof task?.task_id === "string" && task.ambient !== true);
      const active = new Set(listed.map(task => task.task_id));
      for (const taskId of backgroundTasks.keys()) if (!active.has(taskId)) backgroundTaskEnded(taskId, "ended");
      for (const task of listed) if (!backgroundTasks.has(task.task_id) && !reportedBackgroundTasks.has(task.task_id))
        backgroundTasks.set(task.task_id, { description: String(task.description || task.task_type || "background task"),
          startedAt: now(), owner: "unknown" });
      return;
    }
    if (event.type !== "system" || typeof event.task_id !== "string") return;
    // Claude says a job ended before it tells the agent: a terminal `task_updated`, or the job
    // leaving `background_tasks_changed`, which Anthropic documents as the most reliable signal.
    // If the report never follows, the agent would wait for it forever, so Concierge tells the
    // agent itself and stops holding the job.
    if (event.subtype === "task_updated" && ["completed", "failed", "killed", "stopped"].includes(String(event.patch?.status))) {
      backgroundTaskEnded(event.task_id, String(event.patch.status));
      return;
    }
    if (event.subtype === "task_started") {
      const priorEnding = endingBackgroundTasks.get(event.task_id);
      if (priorEnding) clearTimeout(priorEnding);
      endingBackgroundTasks.delete(event.task_id);
      endedDuringReplay.delete(event.task_id);
      reportedBackgroundTasks.delete(event.task_id);
      // Claude reuses the same task ID when an agent is resumed. A new start supersedes the
      // previous end; a subagent's own work is reported to that subagent, not this session.
      if (event.ambient === true) {
        backgroundTasks.delete(event.task_id);
        return;
      }
      backgroundTasks.set(event.task_id, {
        description: typeof event.description === "string" && event.description.trim()
          ? event.description.trim() : String(event.task_type || "background task"),
        startedAt: now(),
        owner: event.owned_by_subagent === true ? "subagent" : "parent",
      });
      input.onBackgroundWait?.(backgroundWaitSnapshot(backgroundWait?.since ?? Math.min(...[...backgroundTasks.values()].map(task => task.startedAt))));
      return;
    }
    if (event.subtype === "task_notification") {
      const priorEnding = endingBackgroundTasks.get(event.task_id);
      if (priorEnding) clearTimeout(priorEnding);
      endingBackgroundTasks.delete(event.task_id);
      endedDuringReplay.delete(event.task_id);
      reportedBackgroundTasks.add(event.task_id);
    }
    if (event.subtype !== "task_notification" || !backgroundTasks.delete(event.task_id)) return;
    if (backgroundWait && backgroundTasks.size > 0) {
      input.onBackgroundWait?.(backgroundWaitSnapshot(backgroundWait.since));
    } else if (!backgroundWait && backgroundTasks.size > 0) {
      input.onBackgroundWait?.(backgroundWaitSnapshot(Math.min(...[...backgroundTasks.values()].map(task => task.startedAt))));
    } else if (!backgroundWait) {
      input.onBackgroundWait?.(null);
    }
    if (backgroundTasks.size > 0 || !backgroundWait) return;
    // Claude normally answers the finished task in a new turn, whose result closes the run.
    // If no turn follows, nothing is left to wait for.
    activitySinceResult = false;
    backgroundSettle = setTimeout(() => {
      backgroundSettle = null;
      if (!activitySinceResult && providerProducedResult) {
        endBackgroundWait();
        scheduleCloseAfterResult();
      }
    }, 60_000);
  };
  /**
   * Ends the run's input. While an adopted run replays its history nothing closes the live
   * process: a close any rebuilt decision implies is owed and made once the replay ends. Only a
   * Stop he asked for (`now`) acts at once, even mid-replay.
   */
  const closeProviderInput = (reason = new Error("Claude Code completed before acknowledging the steering message."), now = false) => {
    if (replaying && !now) { if (owedClose === undefined) owedClose = reason; return; }
    if (inputClosed) return;
    inputClosed = true;
    for (const timer of endingBackgroundTasks.values()) clearTimeout(timer);
    endingBackgroundTasks.clear();
    endBackgroundWait();
    if (modelSwitch) {
      clearTimeout(modelSwitch.deadline);
      modelSwitch.settle();
    }
    modelSwitch = null;
    if (acknowledgementDeadline) {
      clearTimeout(acknowledgementDeadline);
      acknowledgementDeadline = null;
    }
    failPendingAcknowledgements(reason);
    closeInput();
  };
  const failModelSwitch = (error: unknown) => {
    modelSwitchError = error instanceof Error ? error : new Error(String(error));
    closeProviderInput(modelSwitchError);
  };
  const refusalBelongsToConversation = (resetAt: number | null) =>
    !!input.sessionUUID && (!currentUsageAttempt || !claudeAccountCorroboratesRefusal(
      currentUsageAttempt, resetAt, input.environment?.CONCIERGE_PROVIDER_RUNNER?.trim() || null));
  const startUsageFallback = () => {
    const parsed = output.read(unstructuredOutput);
    if (!parsed.isError || !initialPromptAcknowledged || !writeInput || cancellationReason || modelSwitchError) return false;
    // F4: use the structured-aware verdict here too, so a synthetic-only text with a
    // structured allowed event does not trigger a fallback switch.
    const rateLimitVerdict = rateLimitTerminalVerdict(rateLimitSignals);
    const usageExhaustedHere = rateLimitVerdict.usageExhausted
      || (rateLimitVerdict.reason === "no-signal" && isClaudeUsageExhaustion(parsed.text));
    if (!usageExhaustedHere) return false;
    const resetAt = rateLimitVerdict.resetAtMs ?? usageResetAt;
    if (resetAt !== null && refusalBelongsToConversation(resetAt)) return false;
    if (!input.sessionUUID && currentUsageAttempt) recordUsageExhaustion(currentUsageAttempt, resetAt,
      { rateLimitType: rateLimitVerdict.rateLimitType ?? null, overageReason: rateLimitVerdict.overageReason ?? null });
    const model = input.usageProbe ? undefined : selectAvailableModel(fallbackModels);
    if (!model) return false;
    fallbackModels = fallbackModels.slice(fallbackModels.indexOf(model) + 1);
    const requestId = `concierge_model_${++nextControlRequestId}`;
    let settle!: () => void;
    const settled = new Promise<void>((resolve) => { settle = resolve; });
    modelSwitch = { requestId, attempt: usageAttempt("claude-code", model, input.accountLabel), settled, settle, deadline: setTimeout(() => {
      failModelSwitch(new Error("Claude Code did not acknowledge the fallback model switch."));
    }, input.modelSwitchTimeoutMs ?? 10_000) };
    input.onProgress?.({ type: "narration", text: `Claude reached its usage limit. Continuing this conversation with ${model}.` });
    log("info", "claude_code_usage_fallback", { session_uuid: parsed.sessionUUID, preferred_model: preferredModel, model });
    void writeInput(`${JSON.stringify({ type: "control_request", request_id: requestId,
      request: { subtype: "set_model", model } })}\n`, { kind: "set-model" }).catch(failModelSwitch);
    return true;
  };
  /**
   * The conversation is full, so compact it and send the same request again rather than
   * failing in front of him. `/compact` is a user message here, not a control request —
   * the CLI answers it with `status{compacting}`, then `status{compact_result}`, a fresh
   * `init`, a `compact_boundary` with `trigger:"manual"`, and finally a `result`. Verified
   * against Claude Code 2.1.280 on 2026-09-23; the SDK exposes no compaction control
   * request at 0.3.263, and its own reference documents none.
   *
   * Only when nothing was done yet: no tool ran, so re-sending repeats nothing. A refusal
   * that is not about the window, a second one in the same turn, or a compaction that does
   * not report success all leave the original failure exactly as it was.
   */
  const startCompactionRecovery = () => {
    const parsed = output.read(unstructuredOutput);
    if (!parsed.isError || compactionAttempted || compaction || !initialPromptAcknowledged || !writeInput
        || cancellationReason || modelSwitchError || parsed.toolsUsed.length > 0
        || !isContextOverflowRefusal(parsed.text)) return false;
    compactionAttempted = true;
    compaction = { result: null, error: null, deadline: setTimeout(() => {
      compaction = null;
      closeProviderInput(new Error("Claude Code did not finish compacting the full conversation."));
    }, COMPACTION_TIMEOUT_MS) };
    input.onProgress?.({ type: "narration", text: "This conversation was full. Compacting it and sending the message again." });
    log("info", "claude_code_compaction_started", { session_uuid: parsed.sessionUUID });
    void writeInput(`${claudeCodeUserMessage("/compact")}\n`, { kind: "compact" }).catch(error => {
      compaction = null;
      closeProviderInput(error instanceof Error ? error : new Error(String(error)));
    });
    return true;
  };
  const scheduleCloseAfterResult = () => {
    if (replaying) { closeCheckOwed = true; return; }
    if (closeCheckScheduled || inputClosed) return;
    closeCheckScheduled = true;
    queueMicrotask(() => {
      closeCheckScheduled = false;
      if (inputClosed || modelSwitch || compaction) return;
      if (!providerProducedResult) return;
      if (pendingAcknowledgements.length === 0) {
        if (startUsageFallback()) return;
        if (startCompactionRecovery()) return;
        if (backgroundTasks.size > 0) {
          beginBackgroundWait();
          return;
        }
        reportProviderTerminal();
        closeProviderInput();
        return;
      }
      if (!acknowledgementDeadline) {
        acknowledgementDeadline = setTimeout(() => {
          acknowledgementDeadline = null;
          reportProviderTerminal();
          closeProviderInput(new Error("Claude Code did not acknowledge steering after completing its prior response."));
        }, input.steeringAcknowledgementGraceMs ?? 5_000);
      }
    });
  };
  const maybeRegisterSteeringSender = () => {
    if (steeringSenderRegistered || inputClosed || !writeInput || !initialPromptAcknowledged || replaying) return;
    steeringSenderRegistered = true;
    input.onSteeringReady?.(async (steering) => {
      if (modelSwitch) await modelSwitch.settled;
      return new Promise<void>((resolve, reject) => {
        if (inputClosed || !writeInput) {
          reject(new SteeringNotSentError("Claude Code completed before the steering message arrived."));
          return;
        }
        // A follow-up joins Claude Code's own command queue rather than interrupting the
        // current step. Stop remains the only interrupt this adapter sends.
        const acknowledgement = {
          text: steering.text,
          clientMessageId: steering.clientMessageId,
          uuid: randomUUID(),
          settled: false,
          resolve,
          reject,
        };
        pendingAcknowledgements.push(acknowledgement);
        ownerSubmittedTexts.add(acknowledgement.text);
        void writeInput(`${claudeCodeUserMessage(acknowledgement.text, acknowledgement.uuid)}\n`,
          { kind: "steering", clientMessageId: acknowledgement.clientMessageId, commandId: `steer-${acknowledgement.clientMessageId}` }).catch((error) => {
          // A write the pipe refused never entered the queue, so the input is provably
          // unsent and its owner may place it as ordinary queued work. A write whose outcome a
          // host could not confirm may have arrived, so it stays uncertain, never resent.
          settleAcknowledgement(acknowledgement, error instanceof WriteOutcomeUnknownError ? error : new SteeringNotSentError(
            `Claude Code did not accept this message: ${error instanceof Error ? error.message : String(error)}`,
          ));
          if (providerProducedResult) scheduleCloseAfterResult();
        });
      });
    });
  };
  const acknowledgeInitialPrompt = () => {
    if (initialPromptAcknowledged) return;
    initialPromptAcknowledged = true;
    input.onInputAcknowledged?.();
    reportStarted();
    maybeRegisterSteeringSender();
  };
  const acknowledgeFollowUp = (followUp: (typeof pendingAcknowledgements)[number]) => {
    if (followUp.settled) return;
    acceptedUserInputs.push(followUp.text);
    if (providerProducedResult) {
      // Claude picked up this follow-up after finishing the prior response, so that
      // response's completion and usage evidence no longer describe the live work.
      providerProducedResult = false;
      usageRejected = false;
      usageResetAt = null;
      accountUsageResetAt = null;
    }
    // A new user input replaces the prior turn's rate-limit evidence: the retry's
    // verdict depends on what the provider says this time, not what it said before.
    clearRateLimitSignals(rateLimitSignals);
    input.onProgress?.({ type: "steering", clientMessageId: followUp.clientMessageId });
    settleAcknowledgement(followUp);
  };
  // The message is shown the moment Claude records taking it. Waiting for the stdout echo
  // hid it until Claude's first output — 38 seconds for one request, while the session
  // visibly said Working. The row is published only after it matched a message this turn
  // sent, so the stream's current-input guard is not needed for it and stays for the rest.
  const publishPickedUpRow = (pickup: ClaudeTranscriptPickup) => {
    if (pickup.row && typeof pickup.row === "object") publishProviderRow(pickup.row as JsonValue);
  };
  const recordTranscriptPickup = (pickup: ClaudeTranscriptPickup) => {
    if (!initialPromptAcknowledged) {
      if (pickup.text === input.prompt) {
        acknowledgeInitialPrompt();
        publishPickedUpRow(pickup);
      }
      return;
    }
    const followUp = pendingAcknowledgementFor(pickup.uuid, pickup.text);
    if (!followUp) return;
    pickedUpAwaitingEcho.push({ text: followUp.text, uuid: followUp.uuid });
    acknowledgeFollowUp(followUp);
    publishPickedUpRow(pickup);
  };
  let stopTranscriptWatch = () => {};
  const startTranscriptWatch = (sessionUuid: string, fromStart: boolean) => {
    stopTranscriptWatch();
    // A host on a runner has Claude's transcript on that machine; the runner follows it there.
    const remote = (transport as { transcriptWatcher?: () => ((watch: { sessionUuid: string; fromStart: boolean; onPickup: (pickup: ClaudeTranscriptPickup) => void }) => () => void) | null })
      .transcriptWatcher?.();
    stopTranscriptWatch = remote
      ? remote({ sessionUuid, fromStart, onPickup: recordTranscriptPickup })
      : watchClaudeTranscript({ sessionUuid, fromStart, environment: input.environment, onPickup: recordTranscriptPickup });
  };
  // Stop is his, so it is available as soon as there is a writer, replay or not, and it closes
  // the input even if the interrupt could not be written (a full disk refuses the write).
  const maybeRegisterCancellation = () => {
    if (cancellationRegistered || inputClosed || !writeInput) return;
    cancellationRegistered = true;
    input.onCancellationReady?.(async () => {
      if (cancellationReason || inputClosed || !writeInput) return;
      cancellationReason = new ProviderTurnCancelledError();
      reportProviderTerminal();
      const requestId = `concierge_stop_${++nextControlRequestId}`;
      try { await writeInput(`${claudeCodeInterruptRequest(requestId)}\n`, { kind: "interrupt", commandId: requestId }); }
      finally { closeProviderInput(cancellationReason, true); }
    });
  };
  const handleProtocolEvent = (event: JsonValue) => {
    if (!CLAUDE_PROTOCOL_EVENT_TYPES.has(String(event.type || ""))) return;
    recordProtocolActivity();
    recordBackgroundTaskEvent(event);
    recordProviderRetryEvent(event);
    if (event.type === "assistant" || event.type === "user" || event.type === "stream_event") activitySinceResult = true;
    recordWorkloadEvent(event);
    if (event.type === "assistant" || event.type === "stream_event") {
      lastAssistantOutputAt = now();
      if (backgroundWait) input.onBackgroundWait?.(backgroundWaitSnapshot(backgroundWait.since));
    }
    if (!observedSessionUuid && event.type === "system" && event.subtype === "init"
      && typeof event.session_id === "string" && event.session_id) {
      observedSessionUuid = event.session_id;
      // A new or forked session's transcript is written by this process from its start.
      startTranscriptWatch(event.session_id, true);
    }
    if (event.type === "system" && event.subtype === "init" && !preferredModel && typeof event.model === "string" && event.model.trim()) {
      preferredModel = input.model || event.model.trim();
      input.onPreferredModel?.(preferredModel);
      // Scope and label travel together; the label names the model this scope is for.
      const observedAttempt = usageAttempt("claude-code", event.model.trim(), input.accountLabel);
      currentUsageAttempt ??= { ...initialUsageAttempt, scope: observedAttempt.scope, label: observedAttempt.label };
      fallbackModels = claudeUsageFallbackModels(selectedModel ?? preferredModel);
    }
    if (event.type === "rate_limit_event") {
      // Observe into the latching signals as well as the live flags (kept for the
      // adjacent control-response code paths; the terminal decision uses the signals).
      observeRateLimitEvent(rateLimitSignals, event as any);
      usageRejected = event.rate_limit_info?.status === "rejected";
      usageResetAt = usageRejected ? resetEpochMilliseconds(event.rate_limit_info?.resetsAt) : null;
      if (usageResetAt !== null) accountUsageResetAt = usageResetAt;
    }
    if (event.type === "assistant" && event.message?.model === "<synthetic>") {
      const content = Array.isArray(event.message?.content) ? event.message.content : [];
      for (const block of content) {
        if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
          observeSyntheticText(rateLimitSignals, block.text, isClaudeUsageExhaustion, parseSyntheticReset);
        }
      }
    }
    if (event.type === "assistant" && Array.isArray(event.message?.content)) {
      for (const block of event.message.content) {
        if (block?.type !== "tool_use") continue;
        const toolName = String(block.name || "tool");
        if (typeof block.id === 'string') {
          const activity = macSurfaceActivity(toolName, block.input);
          if (activity) input.onProgress?.({type:'mac_surface_activity',itemId:block.id,activity});
        }
        input.onProgress?.({type:'tool_started',toolName,
          ...(typeof block.id==='string'?{itemId:block.id}:{})});
        const details = toolName === "WebSearch" ? webActivityDetails({ query: block.input?.query })
          : toolName === "WebFetch" ? webActivityDetails({ url: block.input?.url }) : undefined;
        input.onProgress?.({ type: "tool_use", toolName,
          ...(isCodeEditTool(toolName,block.input)?{codeEdit:true}:{}),
          ...(typeof block.id === "string" ? { itemId: block.id } : {}),
          ...(details ? { details } : {}),
        });
      }
    }
    if(event.type==='user'&&Array.isArray(event.message?.content)){
      for(const block of event.message.content){
        if(block?.type==='tool_result')input.onProgress?.({type:'tool_finished',
          ...(typeof block.tool_use_id==='string'?{itemId:block.tool_use_id}:{})});
      }
    }
    if (event.type === "control_response") {
      const response = isRecord(event.response) ? event.response : null;
      const requestId = typeof response?.request_id === "string" ? response.request_id : null;
      if (modelSwitch && requestId === modelSwitch.requestId) {
        const nextAttempt = modelSwitch.attempt;
        clearTimeout(modelSwitch.deadline);
        modelSwitch.settle();
        modelSwitch = null;
        if (response?.subtype !== "success") {
          const failure = new Error(String(response?.error || "Claude Code rejected the fallback model switch."));
          if (replaying) { modelSwitchError = failure; owedClose = failure; }
          else failModelSwitch(failure);
        } else if (replaying && !cancellationReason) {
          // The switch was answered before this run took over; the continuation it owes is written
          // once the history ends, unless the history shows the predecessor already wrote it.
          currentUsageAttempt = nextAttempt;
          providerProducedResult = false;
          usageRejected = false;
          usageResetAt = null;
          clearRateLimitSignals(rateLimitSignals);
          owedFallbackReplay = [USAGE_FALLBACK_CONTINUATION, ...acceptedUserInputs].join("\n\n");
        } else if (!inputClosed && writeInput && !cancellationReason) {
          currentUsageAttempt = nextAttempt;
          providerProducedResult = false;
          usageRejected = false;
          usageResetAt = null;
          clearRateLimitSignals(rateLimitSignals);
          pendingFallbackReplay = [USAGE_FALLBACK_CONTINUATION, ...acceptedUserInputs].join("\n\n");
          ownerSubmittedTexts.add(pendingFallbackReplay);
          void writeInput(`${claudeCodeUserMessage(pendingFallbackReplay)}\n`, { kind: "fallback-replay" }).catch(failModelSwitch);
        }
        return;
      }
      return;
    }
    if (compaction && event.type === "system" && event.subtype === "status" && typeof event.compact_result === "string") {
      compaction.result = event.compact_result === "success" ? "success" : "failed";
      compaction.error = typeof event.compact_error === "string" ? event.compact_error : null;
    }
    const sessionMatches = !observedSessionUuid || !event.session_id || event.session_id === observedSessionUuid;
    const userText = sessionMatches ? acknowledgedUserText(event) : null;
    if (userText !== null) {
      const initialEcho = !initialEchoObserved && userText === input.prompt;
      const followUp = initialPromptAcknowledged && !initialEcho ? pendingAcknowledgementFor(event.uuid, userText) : null;
      const pickedUpEcho = !initialEcho && !followUp && takePickedUpEcho(event.uuid, userText);
      // Claude records its own delivery of a finished background task by origin, not wording.
      const taskContinuation = initialPromptAcknowledged && event.origin?.kind === "task-notification";
      const current = initialEcho || userText === pendingFallbackReplay || userText === pendingCompactionReplay
        || followUp !== null || pickedUpEcho || taskContinuation;
      observedInputActive = current || (typeof event.uuid === "string" && event.uuid === observedInputUuid);
      if (current) observedInputUuid = typeof event.uuid === "string" ? event.uuid : null;
      if (userText === pendingFallbackReplay) {
        pendingFallbackReplay = null;
        publishProviderEvent(event);
        return;
      }
      // Neither `/compact` nor the continuation is a message from anyone: they are this
      // run's own bookkeeping, and he already sent the request they are re-delivering.
      // Staying out of `ownerSubmittedTexts` is what keeps them out of his conversation.
      if (userText === pendingCompactionReplay || userText === "/compact") {
        if (userText === pendingCompactionReplay) pendingCompactionReplay = null;
        return;
      }
      if (initialEcho) {
        initialEchoObserved = true;
        acknowledgeInitialPrompt();
      } else if (followUp) {
        acknowledgeFollowUp(followUp);
      }
    }
    if (sessionMatches) publishProviderEvent(event);
    if (event.type === "result") {
      // Every result costs what it reports, including refused and unowned ones; a replayed one was
      // already recorded by the coordinator that saw it live.
      if (!replaying && typeof event.total_cost_usd === "number") {
        // The process's cumulative token count tells the ledger whether Claude restored the
        // conversation's earlier total on this resume (claude-api-route.ts recordApiCreditSpend).
        const usage = event.modelUsage && typeof event.modelUsage === "object" ? Object.values(event.modelUsage as Record<string, any>) : [];
        const tokens = usage.length ? usage.reduce((sum, model) => sum + (Number(model?.inputTokens) || 0) + (Number(model?.outputTokens) || 0)
          + (Number(model?.cacheReadInputTokens) || 0) + (Number(model?.cacheCreationInputTokens) || 0), 0) : null;
        try { input.onCost?.({ totalUsd: event.total_cost_usd, tokens, firstInProcess: !costReported && !input.adopted,
          sessionUuid: typeof event.session_id === "string" ? event.session_id : observedSessionUuid ?? input.sessionUUID ?? null }); }
        catch (error) { log("warn", "claude_cost_observer_failed", { error: error instanceof Error ? error.message : String(error) }); }
        costReported = true;
      }
      const terminalReason = typeof event.terminal_reason === "string" ? event.terminal_reason : "";
      if (terminalReason.startsWith("aborted_")) return;
      if (!initialPromptAcknowledged) {
        // A resumed CLI may finish a queued notification before echoing this request.
        usageRejected = false;
        usageResetAt = null;
        accountUsageResetAt = null;
        clearRateLimitSignals(rateLimitSignals);
        log("info", "claude_code_unowned_result_ignored", {
          session_uuid: typeof event.session_id === "string" ? event.session_id : input.sessionUUID,
          phase: "initial_input_acknowledgement", is_error: event.is_error === true,
        });
        return;
      }
      if (pendingFallbackReplay !== null) {
        const failure = new Error("Claude Code ended before acknowledging the fallback continuation.");
        if (replaying) { modelSwitchError = failure; owedClose = failure; }
        else failModelSwitch(failure);
        return;
      }
      if (compaction) {
        const outcome = compaction.result, failure = compaction.error;
        clearTimeout(compaction.deadline);
        compaction = null;
        if (replaying) {
          // Decided by the predecessor, and its continuation (if written) follows in the history.
          if (outcome === "success" && !cancellationReason) {
            providerProducedResult = false;
            owedCompactionReplay = [COMPACTION_CONTINUATION, ...acceptedUserInputs].join("\n\n");
          } else {
            providerProducedResult = true;
            owedClose = null;
          }
          return;
        }
        if (outcome === "success" && !inputClosed && writeInput && !cancellationReason) {
          // The refusal is spent: the parser starts a new visible segment at each accepted
          // user input, so the answer to this replay is the turn's answer.
          providerProducedResult = false;
          pendingCompactionReplay = [COMPACTION_CONTINUATION, ...acceptedUserInputs].join("\n\n");
          log("info", "claude_code_compaction_recovered", { session_uuid: observedSessionUuid ?? input.sessionUUID });
          void writeInput(`${claudeCodeUserMessage(pendingCompactionReplay)}\n`, { kind: "compaction-replay" }).catch(error => {
            closeProviderInput(error instanceof Error ? error : new Error(String(error)));
          });
          return;
        }
        log("warn", "claude_code_compaction_failed", { session_uuid: observedSessionUuid ?? input.sessionUUID,
          outcome: outcome ?? "unreported", error: failure });
        // Compaction is the only thing that could have fixed it, so the refusal he would
        // have seen anyway is what he sees.
        providerProducedResult = true;
        reportProviderTerminal();
        closeProviderInput();
        return;
      }
      providerProducedResult = true;
      scheduleCloseAfterResult();
    }
  };
  /**
   * A write the coordinator before this one made to the same process, read back from the host's
   * record in order with Claude's output, so the state it set up is the state this run has: a
   * follow-up still awaiting Claude's pickup, a Stop already sent, a compaction or model switch in
   * flight. Only adopted runs see these; a run that made its own writes already knows them.
   */
  const recoverPredecessorWrite = (line: string, meta: TransportFrameMeta | null) => {
    const message = parseJson(line);
    const text = isRecord(message) ? acknowledgedUserText(message) : null;
    if (meta?.kind === "steering" && meta.clientMessageId && text !== null) {
      const clientMessageId = meta.clientMessageId;
      ownerSubmittedTexts.add(text);
      pendingAcknowledgements.push({ text, clientMessageId, settled: false,
        uuid: isRecord(message) && typeof message.uuid === "string" ? message.uuid : randomUUID(),
        resolve: () => input.onRecoveredSteering?.(clientMessageId, "acknowledged"),
        reject: () => input.onRecoveredSteering?.(clientMessageId, "unacknowledged") });
    } else if (meta?.kind === "interrupt" && isRecord(message) && String(message.request_id ?? "").startsWith("concierge_stop_")) {
      cancellationReason ??= new ProviderTurnCancelledError();
      providerTerminalReported = true;
    } else if (meta?.kind === "interrupt") {
      retryRestart = true;
    } else if (meta?.kind === "compact") {
      // Its deadline is armed when the replay ends, if the compaction is still unanswered then.
      compactionAttempted = true;
      compaction ??= { result: null, error: null, deadline: undefined as unknown as ReturnType<typeof setTimeout> };
    } else if (meta?.kind === "compaction-replay" && text !== null) {
      if (compaction) clearTimeout(compaction.deadline);
      compaction = null;
      providerProducedResult = false;
      pendingCompactionReplay = text;
      owedCompactionReplay = null;
    } else if (meta?.kind === "fallback-replay" && text !== null) {
      providerProducedResult = false;
      pendingFallbackReplay = text;
      owedFallbackReplay = null;
      ownerSubmittedTexts.add(text);
    } else if (meta?.kind === "set-model" && isRecord(message) && typeof message.request_id === "string"
        && isRecord(message.request) && typeof message.request.model === "string") {
      // A switch the predecessor asked for: its answer (replayed or still to come) is matched to it,
      // and the models left to fall back to are the ones after it.
      const model = message.request.model;
      const index = fallbackModels.indexOf(model);
      if (index >= 0) fallbackModels = fallbackModels.slice(index + 1);
      let settle!: () => void;
      const settled = new Promise<void>((resolve) => { settle = resolve; });
      // Its deadline too is armed only if the switch is still unanswered when the replay ends.
      modelSwitch = { requestId: message.request_id, attempt: usageAttempt("claude-code", model, input.accountLabel), settled, settle,
        deadline: undefined as unknown as ReturnType<typeof setTimeout> };
      const count = Number(message.request_id.match(/(\d+)$/)?.[1]);
      if (Number.isSafeInteger(count)) nextControlRequestId = Math.max(nextControlRequestId, count);
    }
  };
  /** The predecessor's history has been rebuilt: act once on what it still owes, then run live. */
  const finishReplay = () => {
    if (!replaying) return;
    replaying = false;
    // A Stop the predecessor began (its interrupt is in the record) is completed: the input is
    // closed and the signal grace follows, without sending the interrupt again.
    if (cancellationReason) {
      reportProviderTerminal();
      closeProviderInput(cancellationReason);
      return;
    }
    if (owedClose !== undefined) {
      reportProviderTerminal();
      closeProviderInput(owedClose ?? undefined);
      return;
    }
    // Deadlines run in the live run's time, from now.
    if (compaction && !compaction.result) compaction.deadline = setTimeout(() => {
      compaction = null;
      closeProviderInput(new Error("Claude Code did not finish compacting the full conversation."));
    }, COMPACTION_TIMEOUT_MS);
    if (modelSwitch) modelSwitch.deadline = setTimeout(() => failModelSwitch(new Error("Claude Code did not acknowledge the fallback model switch.")),
      input.modelSwitchTimeoutMs ?? 10_000);
    for (const [taskId, status] of endedDuringReplay) backgroundTaskEnded(taskId, status);
    endedDuringReplay.clear();
    // Stable identities, so a continuation the host already took (recorded before written) is
    // never written twice even if this decision were reached again.
    const owe = (text: string, kind: "compaction-replay" | "fallback-replay") => {
      ownerSubmittedTexts.add(text);
      void writeInput?.(`${claudeCodeUserMessage(text)}\n`, { kind, commandId: `${kind}-${createHash("sha256").update(text).digest("hex").slice(0, 24)}` })
        .catch(error => closeProviderInput(error instanceof Error ? error : new Error(String(error))));
    };
    if (owedCompactionReplay) { pendingCompactionReplay = owedCompactionReplay; owedCompactionReplay = null; owe(pendingCompactionReplay, "compaction-replay"); }
    if (owedFallbackReplay) { pendingFallbackReplay = owedFallbackReplay; owedFallbackReplay = null; owe(pendingFallbackReplay, "fallback-replay"); }
    maybeRegisterSteeringSender();
    maybeRegisterCancellation();
    if (closeCheckOwed || providerProducedResult) scheduleCloseAfterResult();
  };
  function reportStarted() {
    if (reportedStarted) return;
    reportedStarted = true;
    input.onProgress?.({ type: "started" });
  }

  log("info", "claude_code_turn_started", {
    cwd: input.cwd,
    resume: !!input.sessionUUID,
    additional_dir_count: input.additionalDirs.length,
  });
  const environment: Record<string, string> = { ...(input.interactionPolicy === "consultation-only" ? claudeConsultationEnvironment(input.environment) : providerOwnerEnvironment(input.environment)),
    CLAUDE_CODE_SUBAGENT_MODEL: input.environment?.CLAUDE_CODE_SUBAGENT_MODEL || DEFAULT_CLAUDE_SUBAGENT_MODEL };
  // A launch on this machine reads its home's long-lived sign-in here. A runner's job names an
  // account instead (CONCIERGE_PROVIDER_ID) and reads it there, so no token travels in the job.
  if (!input.environment?.CONCIERGE_PROVIDER_ID && !input.environment?.CONCIERGE_CLAUDE_ROUTE && environment.CLAUDE_CONFIG_DIR)
    applyClaudeHomeSignIn(environment, environment.CLAUDE_CONFIG_DIR);
  let transcriptLock:ClaudeTranscriptLock|null=null;
  if(input.sessionUUID&&!input.adopted&&environment.CONCIERGE_PROVIDER_ID!=='claude-code'
    &&await usesServerClaudeTranscriptArchive(claudeConfigDir(environment)))
    transcriptLock=await acquireClaudeTranscriptLock(input.sessionUUID);
  if (input.sessionUUID && !input.adopted && environment.CONCIERGE_PROVIDER_ID !== 'claude-code') {
    try { await restoreArchivedClaudeTranscript(claudeConfigDir(environment), input.sessionUUID, input.cwd); }
    catch {
      await transcriptLock?.release();
      throw new ProviderDispatchError({message: 'Concierge could not restore this Claude Code conversation from the server archive. Claude Code was not started.',
        terminalConfirmed: true, toolsUsed: []});
    }
  }
  // Watching starts after restoration and before Claude, so restored history is not a new pickup.
  if (input.sessionUUID && !input.forkSession) startTranscriptWatch(input.sessionUUID, false);
  const outcome = await transport.run({
    args,
    cwd: input.cwd,
    environment,
    ...(input.interactionPolicy === "consultation-only" ? { inheritEnvironment: false } : {}),
    stdin: `${claudeCodeUserMessage(input.prompt)}\n`,
    onStdinReady: (write, close) => {
      closeInput = close;
      writeInput = write;
      if (inputClosed) {
        close();
        return;
      }
      maybeRegisterSteeringSender();
      maybeRegisterCancellation();
    },
    onProtocolActivityReady: (record) => {
      recordProtocolActivity = record;
    },
    onReplayEnd: finishReplay,
    onReplayedInput: (line, meta, at) => {
      eventAt = at;
      try { recoverPredecessorWrite(line, meta); } finally { eventAt = null; }
    },
    onStdout: (chunk, at) => {
      const processingStarted=performance.now();
      providerBytes+=Buffer.byteLength(chunk);providerChunks++;
      if (!structuredSeen) unstructuredOutput = (unstructuredOutput + chunk).slice(-64 * 1024);
      eventBuffer += chunk;
      // Split only when this chunk ends a line. A long line (a large tool result) arrives in
      // hundreds of 2 KB chunks, and splitting the whole growing partial line on each one copied
      // it every time: 343 ms and 75 MB of garbage per five 1 MB lines (2026-11-04).
      const lines = chunk.includes("\n") ? eventBuffer.split("\n") : [eventBuffer];
      eventBuffer = lines.pop() || "";
      eventAt = at ?? null;
      try {
        for (const line of lines) {
          const event = parseJson(line.trim());
          if (isRecord(event)) {
            structuredSeen = true;
            unstructuredOutput = "";
            output.push(event);
            handleProtocolEvent(event);
          }
        }
      } finally { eventAt = null; }
      const chunkMs=performance.now()-processingStarted;
      largestChunkMs=Math.max(largestChunkMs,chunkMs);
      if(providerChunks%100===0||chunkMs>=50)log("info","claude_code_output_workload",{
        session_uuid:observedSessionUuid??input.sessionUUID,provider_bytes:providerBytes,provider_chunks:providerChunks,
        partial_line_chars:eventBuffer.length,chunk_ms:Math.round(chunkMs),max_chunk_ms:Math.round(largestChunkMs),
        replayed:at!==undefined,...output.workload(),
      });
      // Narration is live status only: replayed lines wait for the next live one, and a burst of
      // chunks is read once, a quarter second after it starts.
      if (at !== undefined || narrationDue) return;
      narrationDue = setTimeout(() => {
        narrationDue = null;
        const parsed = output.read(unstructuredOutput);
        if (parsed.text && !parsed.isError && !modelSwitch) input.onProgress?.({ type: "narration", text: parsed.text });
      }, 250);
    },
    onStderr: (chunk) => {
      stderr = (stderr + chunk).slice(-4 * 1024);
    },
  }).catch((error) => {
    if (narrationDue) { clearTimeout(narrationDue); narrationDue = null; }
    stopTranscriptWatch();
    closeProviderInput();
    throw error;
  }).finally(()=>transcriptLock?.release());
  if (narrationDue) { clearTimeout(narrationDue); narrationDue = null; }
  stopTranscriptWatch();
  const finalBufferedEvent = parseJson(eventBuffer.trim());
  if (isRecord(finalBufferedEvent)) { output.push(finalBufferedEvent); handleProtocolEvent(finalBufferedEvent); }
  if (providerProducedResult) reportProviderTerminal();
  closeProviderInput();
  input.onRetryRestartReady?.(null);
  if (retryRestart) {
    const restarted = output.read(unstructuredOutput);
    throw new ProviderDispatchError({ message: "Restarting on the model chosen during a provider outage.", failureClass: "retryable",
      terminalConfirmed: true, immediateRetry: true, toolsUsed: restarted.toolsUsed, providerSessionId: restarted.sessionUUID });
  }
  if (cancellationReason) throw cancellationReason;
  if (modelSwitchError) {
    const failed = output.read(unstructuredOutput);
    // A model switch is only ever attempted because this account's usage was refused, so its
    // failure is that refusal: reported as usage exhaustion, the turn moves to an account with
    // room. Reported as a plain error ("429 … model not changed"), it failed on the full account
    // while the other had room (2026-10-07, 9:02 PM).
    const resetAt = usageResetAt ?? accountUsageResetAt;
    const conversationRefusal = refusalBelongsToConversation(resetAt);
    const waitsForReset = resetAt !== null && resetAt > Date.now();
    throw new ProviderDispatchError({
      message: conversationRefusal ? `${CLAUDE_CONVERSATION_REFUSAL} ${modelSwitchError.message}`
        : claudeUsageExhaustedMessage(input.accountLabel, resetAt, modelSwitchError.message),
      failureClass: "parked_terminal", terminalConfirmed: !conversationRefusal,
      toolsUsed: failed.toolsUsed, assistantOutput: failed.assistantOutput, providerSessionId: failed.sessionUUID,
      ...(conversationRefusal ? { threadScoped: true } : waitsForReset ? { clearsAtMs: resetAt } : {}),
    });
  }
  if (!initialPromptAcknowledged) {
    // Claude exits before its session exists when its launch itself is refused, and no transcript is
    // written then; its own words on stderr are the only record of why (8876, 2026-11-06).
    log("warn", "claude_code_ended_before_ack", { model: input.model ?? null, resumed: !!input.sessionUUID,
      stderr_tail: stderr.replace(/\s+/g, " ").trim().slice(-600) || null });
    // Concierge's launcher refused before Claude started, so nothing was sent: the turn fails now
    // with that reason, its requests settle failed and come back for a new owner, instead of
    // parking as an ambiguous end with its requests counted as live (claude-launch-refusal.ts).
    const refusal = launchRefusalReason(stderr, outcome.code);
    if (refusal) throw new ProviderDispatchError({ message: `Claude could not start this turn: ${refusal}`,
      failureClass: "parked_terminal", terminalConfirmed: true, toolsUsed: [], threadScoped: true });
    throw new Error("Claude Code ended before acknowledging the initial user message.");
  }
  if (!providerProducedResult) {
    const interrupted = output.read(unstructuredOutput);
    log("warn", "claude_code_exited_without_result", {
      code: outcome.code, signal: outcome.signal, session_uuid: interrupted.sessionUUID,
      tool_count: interrupted.toolsUsed.length, assistant_output: interrupted.assistantOutput,
    });
    // run() resolved only after the process's retained exit. A disconnected host rejects
    // instead; it must never authorize a second provider while the first may still act.
    throw new ProviderDispatchError({
      message: "Claude Code ended before producing a terminal result.",
      // Death proves the process cannot act again, not that its effects were observed.
      failureClass: "parked_terminal", terminalConfirmed: false, processExit: outcome,
      toolsUsed: interrupted.toolsUsed, assistantOutput: interrupted.assistantOutput,
      providerSessionId: interrupted.sessionUUID,
    });
  }

  const parsed = output.read(unstructuredOutput);
  log("info", "claude_code_turn_finished", {
    provider_bytes:providerBytes,provider_chunks:providerChunks,max_chunk_ms:Math.round(largestChunkMs),
    partial_line_chars:eventBuffer.length,...output.workload(),
    code: outcome.code,
    signal: outcome.signal,
    session_uuid: parsed.sessionUUID,
    tool_count: parsed.toolsUsed.length,
    is_error: parsed.isError,
  });

  if (parsed.isError) {
    // F4 fix (2026-11-19): structured `rate_limit_event { status: "allowed" }` beats a
    // synthetic "weekly limit" assistant row from the same turn. The signals object
    // latches both across the stream and the terminal rule resolves the conflict.
    const rateLimitVerdict = rateLimitTerminalVerdict(rateLimitSignals);
    const syntheticOnlyLegacy = isClaudeUsageExhaustion(parsed.text);
    const usageExhausted = rateLimitVerdict.usageExhausted
      || (rateLimitVerdict.reason === "no-signal" && syntheticOnlyLegacy);
    const resolvedResetAt = rateLimitVerdict.resetAtMs ?? usageResetAt ?? null;
    if (rateLimitVerdict.conflict) {
      log("warn", "claude_synthetic_overridden_by_structured_event", {
        session_uuid: parsed.sessionUUID,
        conflict: rateLimitVerdict.conflict.kind,
        detail: rateLimitVerdict.conflict.detail,
      });
    }
    // 2026-11-19 Finding 3: before caching, check whether the structured reset matches
    // any window of the labeled account. If no window within 60s matches, the refusal
    // likely belongs to a different account (wrong-home binding, F3-deep) and we must
    // NOT cache under this label. Log `rate_limit_event_account_mismatch` for diagnosis.
    let suppressedByMismatch = false;
    if (usageExhausted && rateLimitVerdict.resetAtMs !== null && input.accountLabel) {
      const usage = providerAccountUsage("claude-code");
      const account = usage?.accounts.find(a => a.label === input.accountLabel) ?? null;
      if (account && accountReadingFresh("claude-code", usage!, account)) {
        const windows = account.windows.map(w => Date.parse(w.resetsAt ?? ""))
          .filter(v => Number.isFinite(v)) as number[];
        if (windows.length > 0) {
          const mismatch = detectAccountMismatch(rateLimitSignals, {
            accountLabel: input.accountLabel, windowResetAtMs: windows,
          });
          if (mismatch) {
            log("warn", "rate_limit_event_account_mismatch", {
              session_uuid: parsed.sessionUUID,
              account: input.accountLabel,
              reset_at: rateLimitVerdict.resetAtMs,
              detail: mismatch.detail,
            });
            suppressedByMismatch = true;
          }
        }
      }
    }
    if (usageExhausted && !input.sessionUUID && !suppressedByMismatch && currentUsageAttempt) {
      recordUsageExhaustion(currentUsageAttempt, resolvedResetAt, {
        rateLimitType: rateLimitVerdict.rateLimitType,
        overageReason: rateLimitVerdict.overageReason,
      });
    }
    // A usage rejection with a reported reset is a wait, not a death: Claude refused the
    // request outright, so the input can keep its place and be tried again then. Without a
    // reported reset there is nothing to wait for, and it stays terminal.
    const resetAt = usageExhausted ? resolvedResetAt ?? accountUsageResetAt : null;
    const conversationRefusal = usageExhausted && refusalBelongsToConversation(resolvedResetAt);
    if (conversationRefusal) log('warn', 'claude_conversation_quota_refused', {
      session_uuid: parsed.sessionUUID, scope: currentUsageAttempt?.scope, reported_reset_at: resetAt,
    });
    const waitsForReset = resetAt !== null && resetAt > Date.now();
    throw new ProviderDispatchError({
      message: conversationRefusal ? `${CLAUDE_CONVERSATION_REFUSAL} ${parsed.text}` : usageExhausted
        ? claudeUsageExhaustedMessage(input.accountLabel, resetAt, parsed.text)
        : parsed.text || stderr.slice(0, 800) || "claude-code returned an error",
      ...(usageExhausted ? { failureClass: "parked_terminal" as const } : {}),
      terminalConfirmed: true,
      toolsUsed: parsed.toolsUsed,
      assistantOutput: parsed.assistantOutput,
      providerSessionId: parsed.sessionUUID,
      ...(conversationRefusal ? { threadScoped: true } : waitsForReset ? { clearsAtMs: resetAt } : {}),
    });
  }
  if (currentUsageAttempt) recordUsageSuccess(currentUsageAttempt);
  input.onProgress?.({ type: "done", text: parsed.text });

  return {
    text: parsed.text,
    sessionUUID: parsed.sessionUUID,
    toolsUsed: parsed.toolsUsed,
    ...(parsed.model ? { model: parsed.model } : {}),
    ...(parsed.durationMs !== undefined ? { durationMs: parsed.durationMs } : {}),
    ...(parsed.turnOutcome ? { turnOutcome: parsed.turnOutcome } : {}),
  };
}

/**
 * What a usage refusal says, wherever it is read (the turn's record, a continuation, a request's
 * provider error). It must start "Claude usage is exhausted": the dispatcher recognizes the refusal
 * by that. It says only what happens next: the earlier wording promised another account "with room"
 * even when the only other account needed a sign-in, and the request it described had failed.
 */
export function claudeUsageExhaustedMessage(account: string | null | undefined, resetAt: number | null, detail: string): string {
  return `Claude usage is exhausted on ${account ?? 'this Claude account'}${resetAt ? ` until ${new Date(resetAt).toISOString()}` : ''}. `
    + `This is one account's limit: the work moves to another Claude account on this machine that can take it, `
    + `and when none can (each is out of room or needs signing in), it waits here for the first reset or sign-in. ${detail}`;
}

export async function forkClaudeCodeSession(input: {
  sessionUUID: string;
  cwd: string;
  additionalDirs: string[];
  prompt?: string;
  transport?: ClaudeCodeTransport;
  interactionPolicy?: ProviderInteractionPolicy;
}): Promise<RunResult> {
  assertProviderForkPolicy(input.interactionPolicy);
  const result = await runClaudeCodeTurn({
    cwd: input.cwd,
    additionalDirs: input.additionalDirs,
    sessionUUID: input.sessionUUID,
    forkSession: true,
    prompt: input.prompt || "Fork this Claude Code session for Slack Concierge. Reply with a short confirmation.",
    transport: input.transport,
  });
  if (!result.sessionUUID || result.sessionUUID === input.sessionUUID) {
    throw new Error("claude-code fork did not return a new session id");
  }
  return result;
}
