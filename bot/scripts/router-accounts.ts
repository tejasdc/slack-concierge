#!/usr/bin/env bun
// Operator entrance for account/provider inspections and interventions. Supersedes
// the band-aid `router-usage-clear.ts` with a wider surface.
//
// Verbs:
//   router-actions.sh accounts status [--provider P] [--account A] [--json]
//   router-actions.sh accounts verdict <provider> <account> <model>
//   router-actions.sh accounts usage-clear <provider> [--account <label>] [--model <alias>] [--all]
//   router-actions.sh accounts refusals <provider> <account>
//   router-actions.sh accounts long-lived-signin --account <email>
//
// These are the operator interventions the 2026-11-19 incident needed by hand. The
// authority (`canTakeWork`) is the single source of truth every verb reads from.

import { clearAll, clearScoped, cachedRefusalsForAccount, type RefusalProvider } from "../src/account-refusal-cache";
import { canTakeWork, canTakeAnyWork, listAccounts, type ProviderId } from "../src/account-authority";
import { listAccounts as listHomeRecords } from "../src/account-home-resolver";
import { requestApi } from "./router-request-client";
import { providerAccountUsage } from "../src/provider-account-usage";

type Verb = "status" | "verdict" | "usage-clear" | "refusals" | "long-lived-signin";

function fail(message: string, code = 2): never {
  console.error(JSON.stringify({ ok: false, error: "invalid_arguments", detail: message }));
  process.exit(code);
}

function parseProvider(raw: string): ProviderId {
  if (raw === "claude" || raw === "claude-code") return "claude-code";
  if (raw === "codex") return "codex";
  if (raw === "antigravity" || raw === "google") return "antigravity";
  return fail(`Unknown provider "${raw}". Expected one of: claude, codex, antigravity.`);
}

function status(args: string[]): void {
  let provider: ProviderId | null = null;
  let accountLabel: string | null = null;
  let asJson = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--provider") provider = parseProvider(args[++i] ?? fail("--provider requires a value"));
    else if (arg === "--account") accountLabel = args[++i] ?? fail("--account requires a value");
    else if (arg === "--json") asJson = true;
    else fail(`Unknown flag ${arg}`);
  }
  void asJson;  // the CLI always emits JSON for stability.
  const providers: ProviderId[] = provider ? [provider] : ["claude-code", "codex"];
  const readings = new Map(providers.map(p => [p, providerAccountUsage(p)] as const));
  // An agent shell on a runner opens the runner's database, which holds no account readings, so
  // every verdict came back "unknown, no signal" (2026-12-20). Say so instead of answering wrongly.
  if (providers.every(p => !readings.get(p)))
    fail("This shell cannot see Concierge's account readings (it runs on a runner, which keeps no ledger). "
      + "Use `router-actions.sh sessions usage <source-flags>` for every account's live state.");
  const rows: unknown[] = [];
  for (const p of providers) {
    // Every account Concierge reads, signed in or not, plus any signed-in folder not yet read: a
    // signed-out account has no home record and used to be left out of this list entirely.
    const homes = p === "antigravity" ? [] : listHomeRecords(p as "claude-code" | "codex");
    const labels = [...new Set([...homes.map(home => home.label), ...(readings.get(p)?.accounts ?? []).map(account => account.label)])];
    for (const label of labels) {
      if (accountLabel && label !== accountLabel) continue;
      const home = homes.find(each => each.label === label);
      const anyWork = canTakeAnyWork(p, { provider: p, label });
      const refusals = cachedRefusalsForAccount(p as RefusalProvider, label);
      rows.push({
        provider: p, account: label,
        canonical_home: home?.canonicalHome ?? null,
        live_root_mirror: home?.liveRootMirror ?? false,
        verdict: { ok: anyWork.ok, reason: anyWork.reason, clears_at_ms: anyWork.clearsAtMs, why: anyWork.why },
        refusals: refusals.map(r => ({ model: r.model, reset_at_ms: r.resetAtMs, observed_at_ms: r.observedAtMs })),
      });
    }
  }
  console.log(JSON.stringify({ ok: true, rows }, null, 2));
}

function verdict(args: string[]): void {
  if (args.length < 3) fail("usage: router-actions.sh accounts verdict <provider> <account> <model>");
  const provider = parseProvider(args[0]!);
  const account = args[1]!;
  const model = args[2]!;
  const verdictResult = canTakeWork(provider, { provider, label: account }, model);
  console.log(JSON.stringify({ ok: true, verdict: verdictResult }, null, 2));
}

function usageClear(args: string[]): void {
  if (!args.length) fail("usage: router-actions.sh accounts usage-clear <provider> [--account <label>] [--model <alias>] [--all]");
  const provider = parseProvider(args[0]!);
  let account: string | undefined;
  let model: string | undefined;
  let all = false;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--account") account = args[++i] ?? fail("--account requires a value");
    else if (arg === "--model") model = args[++i] ?? fail("--model requires a value");
    else if (arg === "--all") all = true;
    else fail(`Unknown flag ${arg}`);
  }
  if (!account && !model && !all) fail("Refusing an unscoped clear. Pass --account / --model for a scoped clear, or --all to clear the whole provider.");
  if (model && !account) fail("--model requires --account (a model-specific cache is keyed by both).");
  const result = all ? clearAll(provider as RefusalProvider) : clearScoped(provider as RefusalProvider, account ?? null, model ?? null);
  console.log(JSON.stringify({ ok: true, provider, scope: { account: account ?? null, model: model ?? null, all },
    cleared: result.cleared, generation: result.generation }));
}

function refusals(args: string[]): void {
  if (args.length < 2) fail("usage: router-actions.sh accounts refusals <provider> <account>");
  const provider = parseProvider(args[0]!);
  const account = args[1]!;
  const records = cachedRefusalsForAccount(provider as RefusalProvider, account);
  console.log(JSON.stringify({ ok: true, provider, account, records }, null, 2));
}

/**
 * Starts the one-year sign-in for a server Claude account. The waiting link and code box appear in
 * thnkr.ing Accounts under that account, where the browser agent or Tejas completes it. The link is
 * not printed: it belongs on that page, never in a transcript.
 */
async function longLivedSignIn(args: string[]): Promise<void> {
  if (args.length !== 2 || args[0] !== "--account" || !args[1]!.includes("@"))
    fail("usage: router-actions.sh accounts long-lived-signin --account <email>");
  const result = await requestApi("/sessions/v1/auth/refresh", { provider: "claude-code", longLivedAccount: args[1] }) as { status?: string; detail?: string };
  const waiting = result.status === "awaiting_code";
  console.log(JSON.stringify({ ok: waiting || result.status === "completed", account: args[1], status: result.status ?? null,
    detail: waiting ? "Waiting for approval: open thnkr.ing Accounts and finish it under this account within ten minutes." : result.detail ?? null }));
  if (!waiting && result.status !== "completed") process.exitCode = 1;
}

try {
  const [verb, ...rest] = process.argv.slice(2);
  if (!verb) fail("usage: router-actions.sh accounts <status|verdict|usage-clear|refusals|long-lived-signin> ...");
  const dispatch: Record<Verb, (args: string[]) => void | Promise<void>> = { status, verdict, "usage-clear": usageClear, refusals, "long-lived-signin": longLivedSignIn };
  const handler = dispatch[verb as Verb];
  if (!handler) fail(`Unknown verb "${verb}". Expected one of: ${Object.keys(dispatch).join(", ")}.`);
  await handler(rest);
} catch (error) {
  console.error(JSON.stringify({ ok: false, error: "failed",
    detail: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
}
