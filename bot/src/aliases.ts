import type { ProviderId } from "./state";

export interface ProviderAliasTarget {
  provider: ProviderId;
  model?: string;
  reasoning_effort?: string;
  /** Runs on the Console API credit instead of the subscription accounts (claude-api-route.ts). */
  route?: "api-credits";
}

export type ProviderAliasKey =
  | "cc"
  | "cc-fast"
  | "cc-medium"
  | "cc-fable"
  | "cc-opus"
  | "cc-opus-1m"
  | "cc-sonnet"
  | "cc-haiku"
  | "cc-api"
  | "cc-api-sonnet"
  | "cx"
  | "cx-fast"
  | "cx-medium"
  | "cx-astra"
  | "cx-sol"
  | "cx-terra"
  | "cx-luna"
  | "google"
  | "google-high"
  | "google-flash";

// Fable 5.2, Sonnet 5.5 and Haiku 5.5 each answered a live turn through the server's Claude
// Code before moving here (2026-11-11). Fable 5.2 needs Claude Code 2.1.320 or newer.
const CLAUDE_MODELS = {
  fable: "claude-fable-5-2",
  opus: "claude-opus-5-5",
  // Claude Code's own alias for the latest Opus with the extended window. It belongs in
  // this table rather than inline in an alias, so the union below is the whole set.
  opus1m: "opus[1m]",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
} as const;

// Astra is on GPT-6.3 (released 2026-12-11). Codex with a ChatGPT login serves it only to Codex CLI
// 0.177.4 or newer: 0.166.0 refuses it as "not supported when using Codex with a ChatGPT
// account", while 0.177.4 answered a live `exec -m gpt-6.3-astra` on 2026-12-14. Both machines move
// to 0.177.4 through the staged runtime-maintenance path; no newer Sol, Terra or Luna exists.
//
// Sol is on GPT-6.2 (released 2026-11-17; live turns on both succeeded on the
// server's Codex CLI 0.166.0 on 2026-11-18, and the rollouts show the served model was
// exactly the requested one). Terra is on GPT-6.1 (released 2026-10-26; it needs Codex CLI
// 0.159 or newer) and Luna stays on GPT-6.
//
// The GPT-6 generation first needed Codex CLI 0.156 or newer. On 0.153.4 the server refused
// every gpt-6-* name except Astra with "not supported when using Codex with a
// ChatGPT account" — which reads like an entitlement problem and is not one: the
// same account on the Mac's 0.156.0 accepted gpt-6-sol, and after upgrading the
// box it accepted it too (2026-09-23). That message is Codex's generic answer for
// a name the client cannot negotiate, so do not read it as a plan limit; check
// the CLI version first. It is still the true answer for `gpt-6-terra`, which no
// version accepts.
const CODEX_MODELS = {
  astra: "gpt-6.3-astra",
  sol: "gpt-6.2-sol",
  terra: "gpt-6.1-terra",
  luna: "gpt-6-luna",
} as const;

/**
 * The one question every Astra gate asks: any Astra of any version, current or retired, so a session
 * bound to an older one stays gated and a future version needs no list edit. Suffixed ids
 * ("gpt-6.3-astra-mini") are not Astra.
 */
const ASTRA_MODEL_PATTERN = /^gpt-\d+(?:\.\d+)*-astra$/;
export function isAstraModel(model: string | null | undefined): boolean {
  return !!model && ASTRA_MODEL_PATTERN.test(model);
}
/** The same rule as a SQL predicate on a column expression; the column is a repository constant, never input. */
export function astraModelSqlPredicate(column: string): string {
  return `(${column} GLOB 'gpt-[0-9]*-astra' AND ${column} NOT GLOB 'gpt-*[^0-9.]*-astra')`;
}
/** Current Astra and Sol ids, for the gate, its fallback and the launchers' refusal text. */
export const CURRENT_ASTRA_MODEL: string = CODEX_MODELS.astra;
export const CURRENT_SOL_MODEL: string = CODEX_MODELS.sol;

/** The models a start must justify with an escalation reason unless Tejas chose them. */
export const TOP_MODEL_CHOICES = [CLAUDE_MODELS.fable, CODEX_MODELS.astra] as const;
export type TopModelChoice = typeof TOP_MODEL_CHOICES[number];
/** Exact current models whose explicit human choice exempts an implementation-edit prompt. */
export const THINKING_MODEL_CHOICES = [CLAUDE_MODELS.opus,CLAUDE_MODELS.opus1m,CLAUDE_MODELS.fable,CODEX_MODELS.sol,CODEX_MODELS.astra,
  'claude-opus-5','claude-fable-5-1','gpt-6.1-sol','gpt-6.2-astra','gpt-6-astra','gpt-6-sol','gpt-5.6-sol'] as const;
/** Current helper defaults, read here so no launcher names a model of its own. */
export const DEFAULT_CLAUDE_SUBAGENT_MODEL = CLAUDE_MODELS.sonnet;
export const SMALLEST_CLAUDE_MODEL = CLAUDE_MODELS.haiku;
export const CODEX_INVESTIGATOR_MODEL = CODEX_MODELS.sol;

// Google's current paid AI Pro CLI offers Argon High as its strongest Gemini mode.
// Keep Flash selectable only by an explicit model choice. A withdrawn choice
// must close the request as a failed start rather than wait for an answer.
const GOOGLE_MODELS = { medium: "gemini-4-argon-medium", high: "gemini-4-argon-high", flash: "gemini-3.8-flash-high" } as const;

/**
 * Every model this system can select, and what it is called in front of Tejas.
 *
 * **This is the one place a model exists.** Its id, the provider it belongs to and the name
 * he reads are all here, and every other surface derives from it: a session's selectable
 * models, the outage notice's labels, the `/models` catalogue thnkr.ing's pickers and
 * labels read, and the router's help text.
 *
 * It exists because they were hand-copied. On 2026-09-23 Concierge moved to Claude Opus 5.5
 * and thnkr.ing's new-session picker kept offering "Claude Opus 5", because the list was
 * also written out in `apps/web/src/model-names.ts` and again in
 * `apps/web/src/native-session-workspace.tsx`. Tejas: "I thought we agreed to change this
 * everywhere… we need to make this architecturally impossible."
 *
 * So it is made impossible rather than remembered. `MODEL_LABELS` is keyed by
 * `SelectableModel`, the literal union of the two `as const` tables above, so **a model
 * added there without a name here fails to compile** — the gap is a build error, not
 * something to notice later. Adding a model is one edit in one file; nothing downstream has
 * to be told.
 *
 * The union is taken from those tables and deliberately not from `PROVIDER_ALIASES`, whose
 * `model` field is typed `string`: routing it through the alias table widens the union to
 * `string`, `Record<string, string>` accepts anything, and the guard silently checks
 * nothing. That was the first version of this, and it passed a deliberately broken build.
 */
export type SelectableModel =
  | typeof CLAUDE_MODELS[keyof typeof CLAUDE_MODELS]
  | typeof CODEX_MODELS[keyof typeof CODEX_MODELS]
  | typeof GOOGLE_MODELS[keyof typeof GOOGLE_MODELS];

const MODEL_LABELS: Record<SelectableModel, string> = {
  "claude-fable-5-2": "Claude Fable 5.2",
  "claude-opus-5-5": "Claude Opus 5.5",
  "opus[1m]": "Claude Opus 5.5 1M",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-haiku-5-5": "Claude Haiku 5.5",
  "gpt-6.2-sol": "GPT-6.2 Sol",
  "gpt-6-luna": "GPT-6 Luna",
  "gpt-6.1-terra": "GPT-6.1 Terra",
  "gpt-6.3-astra": "GPT-6.3 Astra",
  "gemini-3.8-flash-high": "Gemini 3.8 Flash (High)",
  "gemini-4-argon-high": "Gemini 4 Argon (High)",
  "gemini-4-argon-medium": "Gemini 4 Argon (Medium)",
};

/**
 * Models a model that is no longer offered but that older sessions still run on, so a
 * session bound to one keeps showing the model it is actually using rather than its bare id.
 * Superseded, not selectable: these never appear in a picker.
 */
const RETIRED_MODEL_LABELS: Record<string, string> = {
  // The Gemini app chooses its own model.
  "gemini-app": "Gemini",
  "gemini-3.1-pro-high": "Gemini 3.1 Pro",
  "claude-opus-5": "Claude Opus 5",
  "gpt-5.6-sol": "GPT-5.6 Sol",
  "gpt-5.6-luna": "GPT-5.6 Luna",
  "claude-fable-5": "Claude Fable 5.1",
  "claude-fable-5-1": "Claude Fable 5.1",
  "claude-sonnet-5": "Claude Sonnet 5",
  "claude-haiku-4-5-20251001": "Claude Haiku 4.5",
  "gpt-6-sol": "GPT-6 Sol",
  "gpt-6.1-sol": "GPT-6.1 Sol",
  "gpt-6.2-astra": "GPT-6.2 Astra",
  "gpt-6-astra": "GPT-6 Astra",
  "gpt-5.6-terra": "GPT-5.6 Terra",
};

// Keep this independent of picker retirement: Codex still accepts several superseded IDs.
const UNAVAILABLE_CODEX_BINDINGS = new Set([
  "gpt-5.6-sol", // Codex permanently rejected an existing binding on 2027-01-02.
]);

export function isUnavailableCodexBinding(model: string | null | undefined): boolean {
  return !!model && UNAVAILABLE_CODEX_BINDINGS.has(model);
}

/** What he reads for a model id, including one no longer offered. Unknown ids keep their id. */
export function modelDisplayName(model: string | null | undefined): string {
  if (!model) return "";
  const projectThinking = chatgptProjectThinking(model);
  if (projectThinking) return `ChatGPT · ${projectThinking.split('-').map(word => word[0]!.toUpperCase() + word.slice(1)).join(' ')}`;
  return (MODEL_LABELS as Record<string, string>)[model] ?? RETIRED_MODEL_LABELS[model] ?? model;
}

/**
 * Which agent a provider is, as he reads it. The only provider names in Concierge: keyed by the
 * provider union, so a new provider without a name is a build error. Every message that names a
 * provider reads it here; `check-agent-presence.ts` refuses a `codex ? "Codex" : "Claude"`
 * guess, which called every Google (Gemini) session "Claude" in waiting notices (2026-10-13).
 */
const PROVIDER_LABELS: Record<ProviderId | 'gemini', string> = {
  "claude-code": "Claude",
  codex: "Codex",
  antigravity: "Gemini",
  gemini: "Gemini Takeout",
  chatgpt: "ChatGPT",
  "gemini-web": "Gemini",
};

/** A provider he can read; an unknown or missing provider is null, never another provider's name. */
export function providerDisplayName(provider: string | null | undefined): string | null {
  return provider ? (PROVIDER_LABELS as Record<string, string>)[provider] ?? null : null;
}

/** Human provider directives may use the product name instead of the provider label. */
export function providerSpokenNames(provider:string):string[] {
  const label=providerDisplayName(provider);
  return label?[label,...(provider==='antigravity'?['Google','Antigravity']:[])]:[];
}

/**
 * The one name an agent is shown under, everywhere: its model as he reads it when the session
 * recorded one, else its provider, else null (shown as unknown). Sidebar, header, thread answers
 * and notices all carry this exact string from `session-presence.ts`.
 */
export function agentDisplayName(provider: string | null | undefined, model: string | null | undefined): string | null {
  return (model ? modelDisplayName(model) : "") || providerDisplayName(provider);
}

export interface ModelCatalogueEntry {
  id: string;
  label: string;
  provider: ProviderId;
  /** The shortest alias that selects it, so a caller can name it without knowing the id. */
  alias: ProviderAliasKey;
}

/**
 * The selectable models, derived from the alias table so it cannot disagree with it.
 * Published by the owner and read by every client picker; nothing re-types this list.
 */
/**
 * Every selector a project default can take: each alias with the model it names. A client
 * offering these never keeps its own list — the project-administration dropdown did, and had
 * already fallen six aliases behind this table (2026-09-23).
 */
export function providerSelectorCatalogue(): { key: ProviderAliasKey; model: string; label: string; provider: ProviderId }[] {
  return (Object.entries(PROVIDER_ALIASES) as [ProviderAliasKey, ProviderAliasTarget][])
    // A project default chooses a model; the API-credit route is chosen per session.
    .filter(([, target]) => !!target.model && !target.route)
    .map(([key, target]) => ({ key, model: target.model!, label: modelDisplayName(target.model!), provider: target.provider }));
}

export function modelCatalogue(provider?: ProviderId): ModelCatalogueEntry[] {
  const seen = new Map<string, ModelCatalogueEntry>();
  for (const [alias, target] of Object.entries(PROVIDER_ALIASES) as [ProviderAliasKey, ProviderAliasTarget][]) {
    // An API-credit alias names the same model on another route; it must never take the model's place.
    if (!target.model || target.route || (provider && target.provider !== provider)) continue;
    const existing = seen.get(target.model);
    // The shortest alias wins, so `cx-sol` is offered rather than the retained `cx`.
    if (existing && existing.alias.length <= alias.length) continue;
    seen.set(target.model, { id: target.model, label: modelDisplayName(target.model), provider: target.provider, alias });
  }
  return [...seen.values()];
}

// One reasoning-effort vocabulary for both providers. These exact tokens are
// what `codex -c model_reasoning_effort=` and `claude --effort` each accept, so
// a selected effort reaches either CLI unchanged and needs no per-provider
// translation table. Codex additionally accepts `none` and `minimal`; they are
// excluded because Claude rejects them and the vocabulary must stay portable.
export const REASONING_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];

// Spoken and written spellings that mean an existing level. They normalize to
// the canonical token before reaching a provider.
const REASONING_EFFORT_SYNONYMS: Record<string, ReasoningEffort> = {
  "extra-high": "xhigh",
  "extrahigh": "xhigh",
  "x-high": "xhigh",
  "maximum": "max",
};

// ChatGPT's own thinking levels, lowest first, as its composer's power slider orders them. An
// agent asking ChatGPT picks one with --effort; "pro" is ChatGPT's Pro model, the default,
// because agents ask ChatGPT for research and second opinions (Tejas, 2026-10-09: "if you use
// the GPT pro at extra high thinking, we're going to get a very top tier intelligence model").
// Thinkering's browser adapter carries the same order in `chatgptThinkingLevels`.
export const CHATGPT_THINKING_LEVELS = ["light", "medium", "high", "extra-high", "pro"] as const;
export type ChatgptThinkingLevel = typeof CHATGPT_THINKING_LEVELS[number];
export const DEFAULT_CHATGPT_THINKING: ChatgptThinkingLevel = "pro";
// Tejas's own ChatGPT chats (asked for through the Inbox) run at the top thinking level on the newest model, in
// his normal chat list; agents' chats run at Pro inside the "Agents" project. Tejas, 2026-10-09: "my
// ... session should also definitely use the, the highest, extra high thinking levels. In the
// latest model". The model value carries whose chat it is: "tejas:<level>" for his.
// "Highest" is the top step ChatGPT offers: since its 2026-12-15 change that is GPT-6.3 Astra Pro
// (steps 6.2 Sol Instant/Medium/High, 6.3 Astra Light/Medium/Pro; Extra High no longer exists), and
// every "extra-high" own chat stopped before Send (run d161a8c7, 2026-12-30).
export const DEFAULT_HIS_CHATGPT_THINKING: ChatgptThinkingLevel = "pro";
export const HIS_CHATGPT_PREFIX = "tejas:";
// Historical GPT metadata is "gpt:<g-…>" after the owner prefix: the
// GPT runs on the model its maker chose, so it carries no thinking level. Tejas, 2026-10-13, asking
// for a dating-coach GPT rather than plain ChatGPT: "I think they're called GPTs or something.
// It's just a thing you can talk to." Keep this parser for retained history and recovery only;
// the canonical owner refuses new GPT admissions.
export const CHATGPT_GPT_PREFIX = "gpt:";
export const CHATGPT_PROJECT_PREFIX = "project:";
export const CHATGPT_GPT_RETIREMENT = 'Custom GPT destinations are retired here ahead of OpenAI’s December 11, 2026 retirement. Start a new ChatGPT project chat with --chatgpt-project <https://chatgpt.com/g/g-p-…/project|g-p-id>; no ordinary-chat fallback is made. Existing history and acknowledged-run recovery remain available.';
export function isRetiredChatgptGpt(model: string | null | undefined): boolean {
  return /^(?:tejas:)?gpt:/.test(model ?? '');
}
/** Only an exact native project address or ID; never a development folder or GPT Store URL. */
export function chatgptProject(input: string | null | undefined): string | null {
  const value = input ?? '';
  const match = /^(?:https:\/\/chatgpt\.com\/g\/)?(g-p-[a-z0-9]+)(?:\/project)?$/.exec(value);
  if (!match || (value.startsWith('https:') && !value.endsWith('/project')) || (!value.startsWith('https:') && value.endsWith('/project'))) return null;
  return match[1]!;
}
/** A GPT named by its address (https://chatgpt.com/g/g-…) or its g-… id; projects (g-p-…) are not GPTs. */
export function chatgptGpt(input: string | null | undefined): string | null {
  const value = input?.trim().replace(/^https:\/\/chatgpt\.com\/g\/([^/?#]+).*$/, "$1") ?? "";
  return /^g-(?!p-)[a-zA-Z0-9]+(?:-[a-z0-9-]+)?$/.test(value) ? value : null;
}
export function chatgptSessionModel(effort: string | null | undefined): string | null {
  const his = effort?.startsWith(HIS_CHATGPT_PREFIX) ?? false;
  const rest = his ? effort!.slice(HIS_CHATGPT_PREFIX.length) : effort;
  if (rest?.startsWith(CHATGPT_PROJECT_PREFIX)) {
    const [, project, thinking, ...extra] = rest.split(':');
    const level = chatgptThinkingLevel(thinking);
    return !extra.length && chatgptProject(project) && level ? `${his ? HIS_CHATGPT_PREFIX : ""}${CHATGPT_PROJECT_PREFIX}${project}:${level}` : null;
  }
  if (rest?.startsWith(CHATGPT_GPT_PREFIX)) {
    const gpt = chatgptGpt(rest.slice(CHATGPT_GPT_PREFIX.length));
    return gpt ? `${his ? HIS_CHATGPT_PREFIX : ""}${CHATGPT_GPT_PREFIX}${gpt}` : null;
  }
  const level = rest === undefined || rest === null || rest === "" ? (his ? DEFAULT_HIS_CHATGPT_THINKING : DEFAULT_CHATGPT_THINKING) : chatgptThinkingLevel(rest);
  return level ? `${his ? HIS_CHATGPT_PREFIX : ""}${level}` : null;
}
export function chatgptThinkingLevel(input: string | null | undefined): ChatgptThinkingLevel | null {
  const value = input?.trim().toLowerCase().replace(/[\s_]+/g, "-");
  const level = value === "xhigh" || value === "extrahigh" ? "extra-high" : value;
  return (CHATGPT_THINKING_LEVELS as readonly string[]).includes(level ?? "") ? level as ChatgptThinkingLevel : null;
}
/** Read thinking policy separately from a project's destination and chat ownership. */
export function chatgptProjectThinking(model: string | null | undefined): ChatgptThinkingLevel | null {
  const normalized=chatgptSessionModel(model);
  return normalized && /^(?:tejas:)?project:/.test(normalized) ? chatgptThinkingLevel(normalized.split(':').at(-1)) : null;
}

export function isHisChatGpt(options: {
  origin?: string | null;
  model?: string | null;
  effort?: string | null;
  hisChat?: boolean | null;
}): boolean {
  if (options.hisChat) return true;
  if (options.origin === "imported") return true;
  if (options.model?.startsWith(HIS_CHATGPT_PREFIX)) return true;
  if (options.effort?.startsWith(HIS_CHATGPT_PREFIX)) return true;
  return false;
}

// Effort is an axis of its own, not a property of the model choice. An alias
// that names no effort takes its provider's default, which is configured here
// rather than inherited from the host CLI's `model_reasoning_effort`, so
// Concierge's default cannot drift with host or repository configuration.
// Claude keeps no default, so its own CLI default applies until asked.
export const PROVIDER_DEFAULT_REASONING_EFFORT: Record<ProviderId, ReasoningEffort | undefined> = {
  codex: "medium",
  "claude-code": undefined,
  antigravity: undefined,
  "gemini-web": undefined,
};

// Aliases choose a model only. `cc-fast`, `cc-medium`, `cx-fast`, and
// `cx-medium` are retained tier spellings for models that also have a
// model-name alias; they keep their historical meaning so nothing in flight
// changes, and exact alias matching always wins over effort parsing.
export const PROVIDER_ALIASES = {
  cc: { provider: "claude-code", model: CLAUDE_MODELS.opus },
  "cc-fast": { provider: "claude-code", model: CLAUDE_MODELS.haiku },
  "cc-medium": { provider: "claude-code", model: CLAUDE_MODELS.sonnet },
  "cc-fable": { provider: "claude-code", model: CLAUDE_MODELS.fable },
  "cc-opus": { provider: "claude-code", model: CLAUDE_MODELS.opus },
  "cc-opus-1m": { provider: "claude-code", model: CLAUDE_MODELS.opus1m },
  "cc-sonnet": { provider: "claude-code", model: CLAUDE_MODELS.sonnet },
  "cc-haiku": { provider: "claude-code", model: CLAUDE_MODELS.haiku },
  // The monthly Console API credit, spent through the Agent SDK route (docs/architecture/PROVIDER-USAGE.md).
  // They pick a route, not a model, so the model catalogues below leave them out.
  "cc-api": { provider: "claude-code", model: CLAUDE_MODELS.opus, route: "api-credits" },
  "cc-api-sonnet": { provider: "claude-code", model: CLAUDE_MODELS.sonnet, route: "api-credits" },
  cx: { provider: "codex", model: CODEX_MODELS.sol },
  "cx-fast": { provider: "codex", model: CODEX_MODELS.luna },
  "cx-medium": { provider: "codex", model: CODEX_MODELS.terra },
  "cx-astra": { provider: "codex", model: CODEX_MODELS.astra },
  "cx-sol": { provider: "codex", model: CODEX_MODELS.sol },
  "cx-terra": { provider: "codex", model: CODEX_MODELS.terra },
  "cx-luna": { provider: "codex", model: CODEX_MODELS.luna },
  google: { provider: "antigravity", model: GOOGLE_MODELS.medium },
  "google-high": { provider: "antigravity", model: GOOGLE_MODELS.high },
  "google-flash": { provider: "antigravity", model: GOOGLE_MODELS.flash },
} satisfies Record<ProviderAliasKey, ProviderAliasTarget>;

/** Models chosen for a new Automatic session; all model IDs still come from the alias table. */
export const AUTOMATIC_PROVIDER_ALIASES = {
  'claude-code': 'cc-opus',
  codex: 'cx-sol',
  antigravity: 'google',
} as const satisfies Record<Exclude<ProviderId, 'chatgpt'|'gemini-web'>, ProviderAliasKey>;

/**
 * A moved session keeps its model tier: top is Claude Opus/Fable and Codex Sol/Astra, middle is Claude
 * Sonnet and Codex Luna, small is Claude Haiku and Codex Terra. The tier is read from the model ID, so
 * the IDs keep their one home in the tables above. A session with no recorded model, an unknown model
 * or a Google target takes the AUTOMATIC_PROVIDER_ALIASES default, as new work does.
 */
export type ModelTier = "top" | "middle" | "small";
const TIER_ALIASES: Record<"claude-code" | "codex", Record<ModelTier, ProviderAliasKey>> = {
  "claude-code": { top: "cc-opus", middle: "cc-sonnet", small: "cc-haiku" },
  codex: { top: "cx-sol", middle: "cx-luna", small: "cx-terra" },
};
export function modelTier(model: string | null | undefined): ModelTier | null {
  const value = (model ?? "").toLowerCase();
  if (!value) return null;
  const known = ([CLAUDE_MODELS.opus, CLAUDE_MODELS.opus1m, CLAUDE_MODELS.fable, CODEX_MODELS.sol] as string[]).includes(model!) || isAstraModel(model)
    ? "top" : ([CLAUDE_MODELS.sonnet, CODEX_MODELS.luna] as string[]).includes(model!) ? "middle"
    : ([CLAUDE_MODELS.haiku, CODEX_MODELS.terra] as string[]).includes(model!) ? "small" : null;
  if (known) return known;
  // Newer or dated spellings of the same families.
  if (/opus|fable|(?:^|-)sol$|astra/.test(value)) return "top";
  if (/sonnet|luna/.test(value)) return "middle";
  if (/haiku|terra/.test(value)) return "small";
  return null;
}
export function aliasKeepingTier(targetProvider: Exclude<ProviderId, "chatgpt" | "gemini-web">, sourceModel: string | null | undefined): ProviderAliasKey {
  const tier = modelTier(sourceModel);
  return targetProvider === "antigravity" || !tier ? AUTOMATIC_PROVIDER_ALIASES[targetProvider] : TIER_ALIASES[targetProvider][tier];
}

// The provider a session takes when nothing has chosen one. The Codex allowance
// is account-scoped and has now been exhausted on two accounts, so the default
// parent is Opus and the cheaper Codex tiers are reached by delegating bounded
// work inside a turn rather than by starting there. This is only a default: an
// explicit provider/model choice and an already-bound session both win over it,
// and no path switches providers on its own.
export const DEFAULT_PROVIDER_ALIAS: ProviderAliasKey = "cc-opus";

// A project registered before anyone chose a provider carries the channel
// column's own schema default, `codex`. It is not an alias key, and every
// selection path — `/switch-provider` and the native project default control —
// stores a canonical alias instead, so this value provably means "nothing
// chosen" and needs no data migration to stop meaning Codex.
export const UNSET_PROVIDER_DEFAULT = "codex";

// Read a stored channel/project provider default. An explicit selection is
// returned unchanged, including any effort suffix; anything else resolves to the
// one configured default above.
export function configuredProviderDefault(stored: string | null | undefined): string {
  const value = String(stored ?? "").trim();
  if (!value || value.toLowerCase() === UNSET_PROVIDER_DEFAULT) return DEFAULT_PROVIDER_ALIAS;
  const selector = parseProviderSelector(value);
  // A route is chosen per session; a stored default naming one would apply its model without its route.
  return selector && !(PROVIDER_ALIASES[selector.alias] as ProviderAliasTarget).route ? value : DEFAULT_PROVIDER_ALIAS;
}

const EFFORT_TOKENS = [...REASONING_EFFORTS, ...Object.keys(REASONING_EFFORT_SYNONYMS)]
  .sort((a, b) => b.length - a.length);

export function normalizeReasoningEffort(input: string | null | undefined): ReasoningEffort | null {
  const value = String(input || "").trim().toLowerCase();
  if (!value) return null;
  if ((REASONING_EFFORTS as readonly string[]).includes(value)) return value as ReasoningEffort;
  return REASONING_EFFORT_SYNONYMS[value] || null;
}

export interface ProviderSelector {
  alias: ProviderAliasKey;
  effort: ReasoningEffort | null;
}

// `<alias>` or `<alias>-<effort>`. An exact alias match is tried first so a
// retained tier spelling such as `cx-medium` keeps naming its model.
export function parseProviderSelector(input: string | null | undefined): ProviderSelector | null {
  let value = String(input || "").trim().toLowerCase();
  if (!value) return null;
  if (value === "codex") value = "cx";
  else if (value === "claude-code") value = "cc";
  else value = value.replace(/^@(?=(?:cc|cx)(?:-|$))/, "");

  if (Object.hasOwn(PROVIDER_ALIASES, value)) return { alias: value as ProviderAliasKey, effort: null };
  for (const token of EFFORT_TOKENS) {
    if (!value.endsWith(`-${token}`)) continue;
    const base = value.slice(0, -(token.length + 1));
    if (Object.hasOwn(PROVIDER_ALIASES, base)) {
      return { alias: base as ProviderAliasKey, effort: normalizeReasoningEffort(token) };
    }
  }
  return null;
}

export const CLAUDE_USAGE_FALLBACK_CHAIN: readonly string[] = [
  CLAUDE_MODELS.fable, CLAUDE_MODELS.opus, CLAUDE_MODELS.sonnet, CLAUDE_MODELS.haiku,
];

// A superseded model ID means the tier it belongs to, so a session still bound to
// one keeps that tier's place in the chain above and shares its account-scoped
// usage bucket. Without this, a running `claude-opus-5` session would fall off the
// chain entirely and be offered no alternative when its account is exhausted.
const SUPERSEDED_CLAUDE_MODELS: Record<string, string> = {
  // The existing shared DM still prefers this exact legacy Fable ID.
  "claude-fable-5": CLAUDE_MODELS.fable,
  // Legacy since Opus 5.5 (2026-09-22); sessions started before it keep running on it.
  "claude-opus-5": CLAUDE_MODELS.opus,
  // Legacy since 2026-11-11; Fable 5.1 and 5.2 share the one "Fable only" weekly cap.
  "claude-fable-5-1": CLAUDE_MODELS.fable,
  "claude-sonnet-5": CLAUDE_MODELS.sonnet,
  "claude-haiku-4-5-20251001": CLAUDE_MODELS.haiku,
};

export function canonicalClaudeUsageModel(model: string): string {
  return SUPERSEDED_CLAUDE_MODELS[model] ?? model;
}

/**
 * The allowance a Claude model spends, for usage limits and holds only. Claude Code's extended-window
 * Opus is the same model on the same allowance: on 2026-11-02 one account was refused for both names
 * with the same reset. Kept as two scopes, an Accounts check that proved Opus never released the
 * Inbox, which runs on the extended one (2026-11-03). Fallback choice keeps the exact model.
 */
export function claudeUsageAllowanceModel(model: string): string {
  const canonical = canonicalClaudeUsageModel(model);
  return canonical === CLAUDE_MODELS.opus1m ? CLAUDE_MODELS.opus : canonical;
}

export function claudeUsageFallbackModels(model: string): string[] {
  const index = CLAUDE_USAGE_FALLBACK_CHAIN.indexOf(canonicalClaudeUsageModel(model));
  return index < 0 ? [] : CLAUDE_USAGE_FALLBACK_CHAIN.slice(index + 1);
}

// Built from the tables above so a new alias or effort level cannot be
// published in one place and silently unmatched in text.
const ALIAS_KEY_PATTERN = Object.keys(PROVIDER_ALIASES)
  .sort((a, b) => b.length - a.length).join("|");
export const PROVIDER_ALIAS_PATTERN = new RegExp(
  `(^|\\s)@((?:${ALIAS_KEY_PATTERN})(?:-(?:${EFFORT_TOKENS.join("|")}))?)(?![\\w-])`,
  "gi",
);

export interface ProviderAliasResolution extends ProviderAliasTarget {
  alias: ProviderAliasKey;
}

export interface ComparisonProviderSelection extends ProviderAliasResolution {
  source: "comparison_counterpart" | "comparison_explicit_alias";
}

export interface ProviderAliasMatch extends ProviderAliasResolution {
  token: string;
  index: number;
  source: "text_alias" | "bot_mention" | "channel_default";
}

export interface ProviderTurnSelection {
  requestedSelection: ProviderAliasMatch | (ProviderAliasResolution & { source: "channel_default" });
  mentionedSelection: ProviderAliasMatch | null;
  selectedProvider: ProviderId;
  selectedModel?: string;
  selectedReasoningEffort?: string;
  ignoredSelection: ProviderAliasMatch | null;
}

export function aliasKeyForProvider(provider: ProviderId): ProviderAliasKey {
  return provider === "claude-code" ? "cc" : provider === "antigravity" ? "google" : "cx";
}

export function resolveProviderAlias(
  alias: ProviderAliasKey,
  effort?: ReasoningEffort | null,
): ProviderAliasResolution {
  const target = PROVIDER_ALIASES[alias];
  const reasoning_effort = effort || PROVIDER_DEFAULT_REASONING_EFFORT[target.provider];
  return { alias, ...target, ...(reasoning_effort ? { reasoning_effort } : {}) };
}

export function resolveProviderSelector(selector: ProviderSelector): ProviderAliasResolution {
  return resolveProviderAlias(selector.alias, selector.effort);
}

export function selectProviderForComparison(input: {
  sourceProvider: ProviderId;
  targetAlias?: ProviderAliasKey | null;
  targetEffort?: ReasoningEffort | null;
}): ComparisonProviderSelection {
  if (input.targetAlias) {
    return {
      ...resolveProviderAlias(input.targetAlias, input.targetEffort),
      source: "comparison_explicit_alias",
    };
  }
  const counterpart = input.sourceProvider === "codex" ? "claude-code" : "codex";
  return {
    ...resolveProviderAlias(aliasKeyForProvider(counterpart)),
    source: "comparison_counterpart",
  };
}

export function normalizeProviderAliasKey(input: string | null | undefined): ProviderAliasKey | null {
  return parseProviderSelector(input)?.alias ?? null;
}

export function resolveProviderDefault(input: string | null | undefined): ProviderAliasResolution {
  const selector = parseProviderSelector(input);
  return selector ? resolveProviderSelector(selector) : resolveProviderAlias(DEFAULT_PROVIDER_ALIAS);
}

export function providerAliasFromText(
  text: string,
  opts: { topLevel?: boolean; claudeCodeBotUserId?: string | null } = {},
): ProviderAliasMatch | null {
  if (!opts.topLevel) return null;

  PROVIDER_ALIAS_PATTERN.lastIndex = 0;
  const match = PROVIDER_ALIAS_PATTERN.exec(text);
  if (match) {
    const rawAlias = match[2].toLowerCase();
    const selector = parseProviderSelector(rawAlias);
    if (selector) {
      return {
        ...resolveProviderSelector(selector),
        token: `@${rawAlias}`,
        index: match.index + match[1].length,
        source: "text_alias",
      };
    }
  }

  const trimmed = text.trimStart();
  if (opts.claudeCodeBotUserId && trimmed.startsWith(`<@${opts.claudeCodeBotUserId}>`)) {
    return {
      ...resolveProviderAlias("cc"),
      token: `<@${opts.claudeCodeBotUserId}>`,
      index: text.length - trimmed.length,
      source: "bot_mention",
    };
  }

  return null;
}

export const parseProviderAliasFromText = providerAliasFromText;

export function providerSelectionFromText(
  text: string,
  fallback: string,
  opts: { topLevel?: boolean; claudeCodeBotUserId?: string | null } = {},
): ProviderAliasMatch | (ProviderAliasResolution & { source: "channel_default" }) {
  return providerAliasFromText(text, opts) || {
    ...resolveProviderDefault(fallback),
    source: "channel_default",
  };
}

export function selectProviderForTurn(input: {
  text: string;
  channelDefault: string;
  topLevel: boolean;
  existingProvider?: ProviderId | null;
  providerOverride?: ProviderId;
  modelOverride?: string | null;
  reasoningEffortOverride?: string | null;
  claudeCodeBotUserId?: string | null;
}): ProviderTurnSelection {
  const requestedSelection = providerSelectionFromText(input.text, input.channelDefault, {
    topLevel: input.topLevel,
    claudeCodeBotUserId: input.claudeCodeBotUserId,
  });
  const mentionedSelection = providerAliasFromText(input.text, {
    topLevel: true,
    claudeCodeBotUserId: input.claudeCodeBotUserId,
  });
  const overrideAlias = input.providerOverride
    ? resolveProviderAlias(aliasKeyForProvider(input.providerOverride))
    : null;
  const selectedProvider =
    input.existingProvider ||
    input.providerOverride ||
    requestedSelection.provider;
  const selectedModel = input.existingProvider
    ? (input.providerOverride === input.existingProvider ? input.modelOverride || undefined : undefined)
    : input.modelOverride ||
      (input.providerOverride ? overrideAlias?.model : requestedSelection.model) ||
      undefined;
  const selectedReasoningEffort = input.existingProvider
    ? (input.providerOverride === input.existingProvider ? input.reasoningEffortOverride || undefined : undefined)
    : input.reasoningEffortOverride ||
      (input.providerOverride ? overrideAlias?.reasoning_effort : requestedSelection.reasoning_effort) ||
      undefined;

  return {
    requestedSelection,
    mentionedSelection,
    selectedProvider,
    selectedModel,
    selectedReasoningEffort,
    ignoredSelection: input.existingProvider ? mentionedSelection : null,
  };
}

export function stripProviderAliases(text: string): string {
  PROVIDER_ALIAS_PATTERN.lastIndex = 0;
  return text
    .replace(PROVIDER_ALIAS_PATTERN, (_token, leading: string) => leading)
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}
