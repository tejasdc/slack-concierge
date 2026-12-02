/**
 * Which account a turn runs on, chosen fresh at every dispatch.
 *
 * Tejas's rule, 2026-09-23: "never wait for a refill while another account has room" — and
 * the other half the same evening taught, which is that nothing may touch the credentials a
 * running process is using. The old design satisfied the first by violating the second: it
 * overwrote the one shared credential file, broke every live session, and turned seven turns
 * that were safely waiting into seven terminal failures. Switching was worse than doing
 * nothing.
 *
 * Claude dispatch launches against the home that has room, without rewriting a live
 * credential. Codex dispatch uses the account already signed in to the shared App Server;
 * Accounts switching is a separate operation that waits for running Codex turns.
 *
 * Measurement briefly made that stricter: a conversation could not change accounts at all,
 * because its transcript lived only inside the home it started in and a resume elsewhere did
 * not lose context, it failed to start. Sharing one history directory between the homes lifted
 * that, proven on the Mac on 2026-09-23 — session 74077648 started under one account and
 * resumed under the other, recalling the token planted in its first turn, with both
 * credentials untouched. So Claude's choice is made fresh at every dispatch again, while
 * Codex banked work is limited to the shared server's current account.
 *
 * This is the rule on its own — no ledger, no provider, no clock, no file system — so it can
 * be read and exercised against real readings without launching anything. The wiring that
 * finds the homes and sets the environment lives with the launcher.
 */

export type AccountRoom = Readonly<{
  account: string;
  /**
   * The most-spent window on this account, as a percentage. 100 means it is out. Null when
   * this machine could not read the account at all, which is not the same as full.
   */
  tightestUsedPercent: number | null;
  /** The primary weekly allowance, when known. This ranks eligible Claude accounts without
   * spending a nearly exhausted week merely because another account's short window is fuller. */
  weeklyUsedPercent?: number | null;
  /**
   * When that weekly allowance ends, if known. Room that ends sooner is spent first: an
   * allowance is lost at its end, so the one with the least time to be used is the one at
   * risk. A week reset 15 hours before its end (Tejas, 2026-10-13) is the extreme case.
   */
  weeklyResetsAtMs?: number | null;
  /** A configuration home this machine holds for it, when it has one of its own. */
  home: string | null;
  /** True for the account the default login already uses, which needs no home. */
  isDefault: boolean;
  problem: string | null;
}>;

/**
 * A banked release belongs to one particular account's window. Running elsewhere would
 * spend the wrong allowance, so it waits rather than falling through to another account.
 *
 * Which window a banked release is saving is the releaser's business, not this rule's; it
 * only needs to know which account was named.
 */
export type AccountBinding = Readonly<{
  account: string;
  reason: "spending-this-window";
}>;

/** Why a turn landed where it did. The only thing that knows what to say about it. */
export type AccountReason =
  | AccountBinding["reason"]
  | "stayed-on-its-account"
  | "stayed-for-warm-cache"
  | "moved-for-room"
  | "most-headroom";

export type AccountChoice = Readonly<
  | {
      account: string;
      home: string | null;
      because: AccountReason;
    }
  | {
      account: null;
      home: null;
      because: "no-account-has-room" | "nothing-readable" | "bound-account-has-no-room";
    }
>;

/**
 * An account is only a candidate if this machine can actually launch as it. An account with
 * no home of its own is selectable only when it is the default login, because reaching it
 * any other way would mean writing over the shared credential — the thing that broke.
 */
const launchable = (account: AccountRoom) =>
  !account.problem && account.tightestUsedPercent !== null && (account.home !== null || account.isDefault);

const WEEK_HOURS = 7 * 24;

/**
 * Historical hand-tuned ratio: the warm account stayed while its own pressure was at least
 * half the best one's. Kept as a reference value — `warm-stay-band.test.ts` reads it — but
 * the actual stay/move decision is now derived per-turn by `shouldStayWarm` below.
 *
 * Item 1 (2026-11-20): the derivation computes the warm account's crossing probability in
 * the next reading window vs. the roomiest's room fraction. The invariant: never stay warm
 * when moving is strictly safer on both axes.
 */
export const WARM_STAY_BAND = 2;

/** The reading-window horizon we project against: how far ahead the dispatcher looks when
 *  deciding whether a warm stay would cross its allowance before the next reading lands. */
export const WARM_STAY_READING_WINDOW_HOURS = 1;

/**
 * Percent of weekly room per hour left to use it: the rate at which this account's room has to
 * be spent before it lapses. Higher means more at risk of being wasted, so it is spent first.
 */
export function lapsePressure(account: AccountRoom, nowMs: number): number {
  const used = account.weeklyUsedPercent ?? account.tightestUsedPercent ?? 100;
  const room = Math.max(0, 100 - used);
  const end = account.weeklyResetsAtMs ?? null;
  const hoursLeft = end !== null && end > nowMs ? Math.max(1, (end - nowMs) / 3_600_000) : WEEK_HOURS;
  return room / hoursLeft;
}

/**
 * Item 1 (2026-11-20): derived warm-stay decision. The warm account's crossing probability in
 * the next reading window is `pressure * windowHours / room` (approximately: the fraction of
 * remaining room that would be burned at current pressure over the window). We move if that
 * probability exceeds `1 - roomiestRoom/100`, i.e., the roomiest's non-room fraction. When
 * the two accounts' pressures are symmetric, the derivation collapses to the WARM_STAY_BAND
 * heuristic at the median; it diverges for asymmetric pressure matrices.
 */
export function shouldStayWarm(warm: AccountRoom, roomiest: AccountRoom, nowMs: number): boolean {
  const warmPressure = lapsePressure(warm, nowMs);
  const warmUsed = warm.weeklyUsedPercent ?? warm.tightestUsedPercent ?? 100;
  const warmRoom = Math.max(0, 100 - warmUsed);
  const roomiestUsed = roomiest.weeklyUsedPercent ?? roomiest.tightestUsedPercent ?? 100;
  const roomiestRoom = Math.max(0, 100 - roomiestUsed);
  if (warmRoom === 0) return false;  // warm has no room; must move
  const crossing = Math.min(1, (warmPressure * WARM_STAY_READING_WINDOW_HOURS) / warmRoom);
  const roomiestOccupancy = 1 - (roomiestRoom / 100);
  return crossing <= roomiestOccupancy;
}

export function chooseAccountForTurn(input: {
  accounts: readonly AccountRoom[];
  /** An account this turn must run on or wait for. Only a banked release binds. */
  bound: AccountBinding | null;
  /** The account this conversation last ran on, used to break equal-room ties. */
  prefer: string | null;
  /** A fresh Accounts selection wins once, before ordinary room-based dispatch resumes. */
  newlySelected?: boolean;
  /** A recent provider call on this conversation left a reusable prefix on this account. */
  warmCacheAccount?: string | null;
  /** The instant the choice is made; the rule takes it so it can be run on past readings. */
  nowMs?: number;
}): AccountChoice {
  const usable = input.accounts.filter(launchable);
  if (!usable.length) return { account: null, home: null, because: "nothing-readable" };

  // Only a banked release binds. It exists to spend one account's allowance before it lapses,
  // so landing on a different account spends the wrong subscription and lets the allowance
  // lapse anyway — not a degraded outcome but the opposite of the one it was released for. It
  // waits instead. This is the *first dispatch* of that turn, not the moment it was banked: a
  // banked item has no turns until release, so the window needing spent is known by then.
  if (input.bound) {
    const its = usable.find(account => account.account === input.bound!.account);
    if (!its) return { account: null, home: null, because: "nothing-readable" };
    return its.tightestUsedPercent! < 100
      ? { account: its.account, home: its.home, because: input.bound.reason }
      : { account: null, home: null, because: "bound-account-has-no-room" };
  }

  const withRoom = usable.filter(account => account.tightestUsedPercent! < 100);
  if (!withRoom.length) return { account: null, home: null, because: "no-account-has-room" };

  // A fresh manual choice applies to the next turn. A reusable conversation prefix then
  // stays on its account while that account has room: another subscription cannot read it.
  const preferred = input.prefer && withRoom.find(account => account.account === input.prefer);
  if (input.newlySelected && preferred)
    return { account: preferred.account, home: preferred.home, because: "stayed-on-its-account" };

  // Decision rule (2026-12-02 rewrite): earliest-reset-first among accounts with room.
  //
  // Previous design ranked by `lapsePressure = room / hoursToReset`. The caller never populated
  // `weeklyUsedPercent` or `weeklyResetsAtMs`, so the rank collapsed to "most room wins" and
  // picked chann.app at 98% room over hey@tejas.nyc at 27% room / 29h-to-reset, even though
  // hey's 27% lapses tomorrow. Tejas, 2026-12-02: "the formula is wrong … let's just take a
  // look at the information and make a decision on the flow."
  //
  // The information-driven rule: among accounts with any room, pick the one whose weekly
  // allowance resets SOONEST. Its unused room is most at risk of lapsing; the account with
  // a later reset still has its room when we come back to it. Ties on reset time break by
  // amount-at-risk (more room → more to waste), then by operator preference.
  //
  // One exception — a turn whose runtime would exceed the earliest account's remaining room
  // SHOULD land on the next account instead, to avoid a mid-turn limit refusal. We can't know
  // a turn's runtime up front, but we can refuse to send a turn to an account with under a
  // small threshold of room when a clearly-roomier account exists. The threshold is low
  // enough that normal work still spends the sliver; large or indivisible turns go next.
  const withResetKnown = withRoom.filter(a => a.weeklyResetsAtMs != null);
  const MIN_SLIVER_PERCENT = 2; // less than this and a long turn is likely to hit the limit
  const SIGNIFICANTLY_ROOMIER = 50; // the other account must have at least this much room
  const ranked = (withResetKnown.length > 0 ? withResetKnown : withRoom).slice().sort((a, b) => {
    const aReset = a.weeklyResetsAtMs ?? Infinity;
    const bReset = b.weeklyResetsAtMs ?? Infinity;
    if (aReset !== bReset) return aReset - bReset;
    const aRoom = 100 - (a.weeklyUsedPercent ?? a.tightestUsedPercent ?? 100);
    const bRoom = 100 - (b.weeklyUsedPercent ?? b.tightestUsedPercent ?? 100);
    if (aRoom !== bRoom) return bRoom - aRoom; // more at-risk room wins
    if (a.account === input.prefer) return -1;
    if (b.account === input.prefer) return 1;
    return 0;
  });
  let soonest = ranked[0]!;
  // Mid-turn-limit exception: if the earliest account has nearly no room AND a later-reset
  // account has significantly more, prefer the roomier one. Protects long turns from refusing
  // mid-stream; the sliver will be spent on short turns that find it on later dispatches.
  if (ranked.length > 1) {
    const soonestRoom = 100 - (soonest.weeklyUsedPercent ?? soonest.tightestUsedPercent ?? 100);
    const roomier = ranked.find(a => a !== soonest
      && (100 - (a.weeklyUsedPercent ?? a.tightestUsedPercent ?? 100)) >= SIGNIFICANTLY_ROOMIER);
    if (soonestRoom < MIN_SLIVER_PERCENT && roomier) soonest = roomier;
  }

  // Warm-cache override. A conversation with a reusable prefix on account X pays a cache
  // rebuild if moved; keep X ONLY when X's reset is NOT sooner than the earliest-reset account's.
  // Otherwise moving burns about-to-lapse room — exactly what this rule is designed to catch.
  const warm = input.warmCacheAccount && withRoom.find(account => account.account === input.warmCacheAccount);
  if (warm && warm.account !== soonest.account) {
    const warmReset = warm.weeklyResetsAtMs ?? Infinity;
    const soonestReset = soonest.weeklyResetsAtMs ?? Infinity;
    if (warmReset <= soonestReset && shouldStayWarm(warm, soonest, input.nowMs ?? Date.now()))
      return { account: warm.account, home: warm.home, because: "stayed-for-warm-cache" };
  }
  if (soonest.account === input.prefer)
    return { account: soonest.account, home: soonest.home, because: "stayed-on-its-account" };
  return {
    account: soonest.account,
    home: soonest.home,
    because: input.prefer ? "moved-for-room" : "most-headroom",
  };
}

/**
 * Nothing is said to him about which account a turn runs on. Not when a conversation starts, not
 * when it moves, not when an account runs out and it continues elsewhere.
 *
 * Two rounds got this wrong by degrees. The first announced the account a conversation started on
 * — which was the account he had selected himself, 27 of them pinned across his conversations
 * ("We did not change the accounts"). The second still spoke when his own new selection moved a
 * conversation ("I'm the one who fucking selected that. Haven't I? So why are you notifying me
 * that? Am I a fucking idiot?"). Then he removed the category:
 *
 * > "And why is anything, any other notifications even here too? What the fuck does it matter for
 * > me if you ran on one account or not? What matters for me is actually you continue to make sure
 * > everything is working and like we never face an issue of an user is running out. That's what
 * > fucking matters. I don't fucking care what the fuck you're running in."
 * > (Tejas, 2026-09-29.)
 *
 * He is right that this was never news: choosing the account with room is the whole job of the
 * rule above, and a rule doing its job is not an event. The choice is still recorded on the turn
 * for diagnosis — which account, and why — and that record has no words in it for him.
 */

/**
 * And what he reads when work stops anyway. Only banked work can be stuck now: a conversation
 * moves to whichever account has room, so if it is waiting, nothing has any.
 */
export function accountWaitingSentence(input: {
  account: string;
  othersWithRoom: readonly string[];
}): string {
  const head = `Waiting for ${input.account} to refill.`;
  if (!input.othersWithRoom.length) return head;
  const others = `${input.othersWithRoom.join(" and ")} still ${input.othersWithRoom.length > 1 ? "have" : "has"} room`;
  return `${head} ${others}, but this was held back to use ${input.account}'s allowance before it expires, and running it elsewhere would waste the thing it was saved for.`;
}
