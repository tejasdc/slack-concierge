import { forkCodexSession, ProgressCb, runCodexTurn, RunResult, type CodexResumeWait } from "./codex";
import { forkClaudeCodeSession, runClaudeCodeTurn, type BackgroundReportMissing, type ClaudeBackgroundWait, type ClaudeProviderRetry } from "./claude-code";
import { providerSelectionFromText } from "./aliases";
import { ProviderId } from "./state";
import { SteeringSender } from "./steering";
import { assertProviderForkPolicy, ProviderCapabilityUnavailableError, type ProviderInteractionPolicy } from "./provider-policy";
import { forkClaudeHistory, readClaudeHistory, readClaudeHistoryDetail, readCodexHistory, readCodexHistoryDetail,
  type ProviderHistoryInput, type ProviderHistoryPage, type ProviderDetailInput } from "./provider-history";
import type { ProviderMessageCallback } from "./provider-history";
import {MANAGED_CODEX} from './provider-activation';
import type {CodexAppServerClientLike} from './codex-app-server-client';
import type { CodexSuccessorConstruction, CodexSuccessorPlan } from './codex-successor-native';
import { antigravityInstalled, runAntigravityTurn } from "./antigravity";
import { contractGaps, guaranteeMet } from "./provider-contract";

export type { ProviderInteractionPolicy } from "./provider-policy";
export type { ProviderHistoryInput, ProviderHistoryMessage, ProviderHistoryPage, ProviderDetailInput } from "./provider-history";

export interface ProviderCapabilities {
  send: boolean;
  stop: boolean;
  steer: boolean;
  consultation: boolean;
  history: boolean;
  fork: boolean;
  forkBoundary: "turn" | "message" | null;
  consultationFork: boolean;
  reason: string | null;
}

export interface AgentProvider {
  id: ProviderId;
  capabilities?: ProviderCapabilities;
  history?(input: ProviderHistoryInput): Promise<ProviderHistoryPage>;
  detail?(input: ProviderDetailInput): Promise<{ content: string }>;
  run(input: {
    prompt: string;
    cwd: string;
    additionalDirs: string[];
    sessionUUID: string | null;
    onProgress?: ProgressCb;
    onProviderMessage?: ProviderMessageCallback;
    onClaudeCall?: (call:{conversation:string|null;callId:string;atMs:number;cacheable:boolean})=>void;
    /** Claude's cumulative `total_cost_usd` for the conversation, at each result. */
    onCost?: (cost:{totalUsd:number;sessionUuid:string|null;tokens:number|null;firstInProcess:boolean})=>void;
    systemPrompt?: string;
    clientUserMessageId?: string;
    environment?: Record<string, string>;
    /** Only for adoption of a private Codex execution recorded before shared-only dispatch. */
    legacyPrivateCodex?: boolean;
    accountLabel?: string;
    /** One explicit Accounts check may bypass a retained refusal for this exact attempt. */
    usageProbe?: boolean;
    interactionPolicy?: ProviderInteractionPolicy;
    model?: string;
    reasoning_effort?: string;
    onSteeringReady?: (sender: SteeringSender) => void;
    onCancellationReady?: (cancel: () => Promise<void>) => void;
    onProviderTerminal?: () => void;
    onBackgroundWait?: (wait: ClaudeBackgroundWait | null) => void;
    onBackgroundReportMissing?: (task: BackgroundReportMissing) => void;
    onBackgroundReleaseReady?: (release: (() => boolean) | null) => void;
    onProviderRetry?: (retry: ClaudeProviderRetry | null) => void;
    onRetryRestartReady?: (restart: (() => boolean) | null) => void;
    onInputAcknowledged?: () => void;
    onPreferredModel?: (model: string) => void;
    /** This turn alone runs on this model, whatever the thread was resumed with. */
    turnModelOverride?: string;
    onProviderThreadStarted?: (providerThreadId: string) => void;
    onProviderTurnStarted?: (providerTurnId: string) => void;
    onResumeUnanswered?: (wait: CodexResumeWait) => void;
    /** Selected only for one source-bound disposable native Codex test execution. */
    appServerClient?: CodexAppServerClientLike;
    custodySuccessor?: { plan: CodexSuccessorPlan; construction: CodexSuccessorConstruction; beforeAdmission: () => Promise<void> };
  }): Promise<RunResult>;
  fork(input: {
    cwd: string;
    additionalDirs: string[];
    sessionUUID: string;
    lastTurnId?: string | null;
    threadSource?: string | null;
    interactionPolicy?: ProviderInteractionPolicy;
  }): Promise<RunResult>;
}

class CodexProvider implements AgentProvider {
  id: ProviderId = "codex";
  capabilities: ProviderCapabilities = { send: true, stop: guaranteeMet("codex", "stop"), steer: guaranteeMet("codex", "steer"), consultation: true,
    history: guaranteeMet("codex", "history"), fork: guaranteeMet("codex", "fork"), forkBoundary: "turn", consultationFork: false, reason: null };
  history = readCodexHistory;
  detail = readCodexHistoryDetail;

  run(input: Parameters<AgentProvider["run"]>[0]) {
    return runCodexTurn({
      ...input,
      applicationInstructions: input.systemPrompt,
      ...(input.legacyPrivateCodex?{executable:MANAGED_CODEX}:{}),
    });
  }

  fork(input: Parameters<AgentProvider["fork"]>[0]) {
    return forkCodexSession(input);
  }
}

class ClaudeCodeProvider implements AgentProvider {
  id: ProviderId = "claude-code";
  capabilities: ProviderCapabilities = { send: true, stop: guaranteeMet("claude-code", "stop"), steer: guaranteeMet("claude-code", "steer"), consultation: true,
    history: guaranteeMet("claude-code", "history"), fork: guaranteeMet("claude-code", "fork"), forkBoundary: "message", consultationFork: false, reason: null };
  history = readClaudeHistory;
  detail = readClaudeHistoryDetail;

  async run(input: Parameters<AgentProvider["run"]>[0]): Promise<RunResult> {
    return runClaudeCodeTurn(input);
  }

  async fork(input: Parameters<AgentProvider["fork"]>[0]): Promise<RunResult> {
    assertProviderForkPolicy(input.interactionPolicy);
    if (input.lastTurnId) {
      return forkClaudeHistory({ sessionUuid: input.sessionUUID, cwd: input.cwd,
        boundary: input.lastTurnId, interactionPolicy: input.interactionPolicy });
    }
    return forkClaudeCodeSession({ ...input, prompt: "Fork this session for Slack Concierge." });
  }
}

class UnavailableWebChatProvider implements AgentProvider {
  constructor(readonly id: ProviderId, name: string) { this.capabilities.reason = `The ${name} capability adapter is not configured.`; }
  capabilities: ProviderCapabilities = { send: false, stop: false, steer: false, consultation: false,
    history: false, fork: false, forkBoundary: null, consultationFork: false, reason: null };

  async run(): Promise<RunResult> {
    throw new ProviderCapabilityUnavailableError("send", this.capabilities.reason!);
  }

  async fork(): Promise<RunResult> {
    throw new ProviderCapabilityUnavailableError("fork", this.capabilities.reason!);
  }
}

class AntigravityProvider implements AgentProvider {
  id: ProviderId = "antigravity";
  capabilities: ProviderCapabilities = { send: antigravityInstalled(), stop: guaranteeMet("antigravity", "stop"),
    steer: guaranteeMet("antigravity", "steer"), consultation: false,
    history: guaranteeMet("antigravity", "history"), fork: guaranteeMet("antigravity", "fork"), forkBoundary: null, consultationFork: false,
    reason: contractGaps("antigravity") };

  run(input: Parameters<AgentProvider["run"]>[0]) {
    return runAntigravityTurn(input);
  }

  async fork(): Promise<RunResult> {
    throw new ProviderCapabilityUnavailableError("fork", "Antigravity does not expose a verified conversation fork.");
  }
}

export const providers: Record<ProviderId, AgentProvider> = {
  codex: new CodexProvider(),
  "claude-code": new ClaudeCodeProvider(),
  antigravity: new AntigravityProvider(),
  chatgpt: new UnavailableWebChatProvider("chatgpt", "ChatGPT"),
  "gemini-web": new UnavailableWebChatProvider("gemini-web", "Gemini"),
};

export function providerFromText(
  text: string,
  fallback: ProviderId,
  opts: { topLevel?: boolean; claudeCodeBotUserId?: string | null } = {},
): ProviderId {
  return providerSelectionFromText(text, fallback, opts).provider;
}
