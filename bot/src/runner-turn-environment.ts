/** The environment a runner launches a turn's provider in, built from this machine's own. */
import { API_CREDITS_ACCOUNT, apiCreditsEnvironment } from "./claude-api-route";
import { applyClaudeHomeSignIn } from "./claude-token-login";
import { assertRunnerGoogleCreditPolicy } from "./runner-google-policy";
import { runnerMachineEnvironment, type RunnerMachine } from "./runner-machine";
import { runnerAccountHome } from "./runner-provider-accounts";

/**
 * The owner's environment never travels. The run's own variables (its identity, token, account home,
 * model settings) come from the job; the paths that name a machine (state folder, helper release,
 * Bun) and the account's sign-in are this runner's.
 */
export function runnerTurnEnvironment(manifest: { environment: Record<string, string>; inheritEnvironment: boolean },
  machine: RunnerMachine, owner: string): Record<string, string> {
  const localEnvironment = { ...manifest.environment };
  const provider = localEnvironment.CONCIERGE_PROVIDER_ID;
  const account = localEnvironment.CONCIERGE_PROVIDER_ACCOUNT;
  const apiRoute = provider === "claude-code" && localEnvironment.CONCIERGE_CLAUDE_ROUTE === API_CREDITS_ACCOUNT;
  // The API-credit route sends no key and no account: this machine reads its own Console key file
  // (claude-api-route.ts), so the key never travels in a job payload or the owner's ledger.
  if (apiRoute) {
    if (account) throw new Error("An API-credit Claude turn names no subscription account.");
    Object.assign(localEnvironment, apiCreditsEnvironment());
  } else if (provider === "claude-code" && account) {
    const home = runnerAccountHome("claude-code", account);
    if (!home) throw new Error(`The selected Claude account is not available on runner ${machine.runnerName}.`);
    localEnvironment.CLAUDE_CONFIG_DIR = home;
  }
  if (provider === "antigravity") assertRunnerGoogleCreditPolicy();
  const environment = !manifest.inheritEnvironment ? localEnvironment : inherited(localEnvironment, machine, owner);
  if (apiRoute) delete environment.CLAUDE_CODE_OAUTH_TOKEN;
  else if (provider === "claude-code" && account) {
    // A subscription launch carries no API credential, and exactly its own home's long-lived
    // sign-in when it has one. The same arrangement as the API key: read here, never in the job.
    delete environment.ANTHROPIC_API_KEY;
    delete environment.ANTHROPIC_AUTH_TOKEN;
    applyClaudeHomeSignIn(environment, environment.CLAUDE_CONFIG_DIR);
  }
  return environment;
}

function inherited(localEnvironment: Record<string, string>, machine: RunnerMachine, owner: string): Record<string, string> {
  const ownerScripts = localEnvironment.CONCIERGE_ROUTER_BOT_DIR ? `${localEnvironment.CONCIERGE_ROUTER_BOT_DIR}/scripts` : null;
  return {
    ...process.env as Record<string, string>, ...localEnvironment,
    ...runnerMachineEnvironment(machine, localEnvironment.PATH ?? "", ownerScripts),
    // The address this runner reaches the owner at is the one known to work from here.
    CONCIERGE_OWNER_URL: owner,
    // thnkr.ing's network entrance, reached with the same run token (Thinkering's step 2).
    ...(process.env.THINKERING_CAPABILITY_URL ? { THINKERING_CAPABILITY_URL: process.env.THINKERING_CAPABILITY_URL } : {}),
  };
}
