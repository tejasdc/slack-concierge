/**
 * Earliest-reset-first account selection (2026-12-02 rewrite).
 *
 * The pre-2026-12-02 ranker computed `lapsePressure = room / hoursToReset`. Two problems:
 *
 *   1. `savedWorkAccountRooms` never populated `weeklyUsedPercent` or `weeklyResetsAtMs`
 *      on the records it returned, so every account got the default 168-hour denominator
 *      and the rank collapsed to "most room wins."
 *   2. Even when the fields were populated (tests, offline readings), the ratio could
 *      give chann.app (98% room, 102h) a score (0.96) that narrowly beats hey@tejas.nyc
 *      (27% room, 29h, score 0.93) — which contradicts the rule's own rationale:
 *      hey's 27% is lost forever at reset tomorrow, chann's 98% carries into next week.
 *
 * Tejas, 2026-12-02: "the formula is wrong … let's just take a look at the information
 * and make a decision on the flow." The new rule: among accounts with any room, pick
 * the one whose weekly allowance resets SOONEST. Ties on reset time break by amount of
 * room at risk, then by operator preference.
 *
 * One exception: if the earliest-reset account's remaining room is tiny (< MIN_SLIVER)
 * AND a later-reset account has significantly more room (>= SIGNIFICANTLY_ROOMIER), the
 * roomier account wins to protect long turns from a mid-turn limit refusal. The sliver
 * is still spent — short turns that land there on later dispatches will use it.
 */
import { describe, expect, test } from "bun:test";
import { chooseAccountForTurn } from "../src/provider-account-choice";

const DEC_2_NOW = Date.parse("2026-12-02T21:00:00Z");
function hoursFromNow(hours: number): number { return DEC_2_NOW + hours * 60 * 60 * 1000; }

describe("earliest-reset-first account selection", () => {
  test("Dec 2 live scenario — hey@tejas.nyc wins over chann.app and tejastej.dc", () => {
    // Live reading: hey 73% used reset tomorrow, chann 2% reset Dec 7, tejastej 4% reset Dec 9.
    const hey = { account: "hey@tejas.nyc", tightestUsedPercent: 73,
      weeklyUsedPercent: 73, weeklyResetsAtMs: hoursFromNow(29),
      home: "/h", isDefault: false, problem: null };
    const chann = { account: "tejas@chann.app", tightestUsedPercent: 2,
      weeklyUsedPercent: 2, weeklyResetsAtMs: hoursFromNow(102),
      home: "/c", isDefault: false, problem: null };
    const tejastej = { account: "tejastej.dc@gmail.com", tightestUsedPercent: 4,
      weeklyUsedPercent: 4, weeklyResetsAtMs: hoursFromNow(156),
      home: "/t", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [hey, chann, tejastej], bound: null,
      prefer: null, nowMs: DEC_2_NOW });
    expect(choice.account).toBe("hey@tejas.nyc");
  });

  test("tie on reset time breaks by more-room-at-risk", () => {
    const sameTime = hoursFromNow(48);
    const a = { account: "a", tightestUsedPercent: 80, weeklyUsedPercent: 80,
      weeklyResetsAtMs: sameTime, home: "/a", isDefault: false, problem: null };
    const b = { account: "b", tightestUsedPercent: 20, weeklyUsedPercent: 20,
      weeklyResetsAtMs: sameTime, home: "/b", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [a, b], bound: null, prefer: null, nowMs: DEC_2_NOW });
    // b has more room → more at risk of lapsing at the same reset time → wins.
    expect(choice.account).toBe("b");
  });

  test("mid-turn-limit exception — earliest with a sliver loses to a significantly roomier one", () => {
    // hey has 1% room resetting in 2 hours; chann has 90% room resetting next week.
    // A long turn on hey would refuse mid-stream; a short turn can still catch the sliver
    // later. Ship to chann.
    const sliver = { account: "hey@tejas.nyc", tightestUsedPercent: 99,
      weeklyUsedPercent: 99, weeklyResetsAtMs: hoursFromNow(2),
      home: "/h", isDefault: false, problem: null };
    const roomy = { account: "tejas@chann.app", tightestUsedPercent: 10,
      weeklyUsedPercent: 10, weeklyResetsAtMs: hoursFromNow(120),
      home: "/c", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [sliver, roomy], bound: null,
      prefer: null, nowMs: DEC_2_NOW });
    expect(choice.account).toBe("tejas@chann.app");
  });

  test("no exception when both accounts have meaningful room — earliest wins even if smaller", () => {
    const earlier = { account: "earlier", tightestUsedPercent: 70, weeklyUsedPercent: 70,
      weeklyResetsAtMs: hoursFromNow(24), home: "/e", isDefault: false, problem: null };
    const later = { account: "later", tightestUsedPercent: 5, weeklyUsedPercent: 5,
      weeklyResetsAtMs: hoursFromNow(144), home: "/l", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [earlier, later], bound: null,
      prefer: null, nowMs: DEC_2_NOW });
    // 30% is well above the sliver threshold (2%) — earlier wins to burn it before reset.
    expect(choice.account).toBe("earlier");
  });

  test("all accounts out of room → no-account-has-room", () => {
    const a = { account: "a", tightestUsedPercent: 100, weeklyUsedPercent: 100,
      weeklyResetsAtMs: hoursFromNow(24), home: "/a", isDefault: false, problem: null };
    const b = { account: "b", tightestUsedPercent: 100, weeklyUsedPercent: 100,
      weeklyResetsAtMs: hoursFromNow(48), home: "/b", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [a, b], bound: null, prefer: null, nowMs: DEC_2_NOW });
    expect(choice.account).toBe(null);
    expect(choice.because).toBe("no-account-has-room");
  });

  test("bound (banked) account wins when it has room", () => {
    const hey = { account: "hey@tejas.nyc", tightestUsedPercent: 73,
      weeklyUsedPercent: 73, weeklyResetsAtMs: hoursFromNow(29),
      home: "/h", isDefault: false, problem: null };
    const chann = { account: "tejas@chann.app", tightestUsedPercent: 2,
      weeklyUsedPercent: 2, weeklyResetsAtMs: hoursFromNow(102),
      home: "/c", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [hey, chann],
      bound: { account: "tejas@chann.app", reason: "spending-this-window" },
      prefer: null, nowMs: DEC_2_NOW });
    expect(choice.account).toBe("tejas@chann.app");
    expect(choice.because).toBe("spending-this-window");
  });

  test("newly-selected (fresh manual pick) wins over earliest-reset for one turn", () => {
    const hey = { account: "hey@tejas.nyc", tightestUsedPercent: 73,
      weeklyUsedPercent: 73, weeklyResetsAtMs: hoursFromNow(29),
      home: "/h", isDefault: false, problem: null };
    const chann = { account: "tejas@chann.app", tightestUsedPercent: 2,
      weeklyUsedPercent: 2, weeklyResetsAtMs: hoursFromNow(102),
      home: "/c", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [hey, chann], bound: null,
      prefer: "tejas@chann.app", newlySelected: true, nowMs: DEC_2_NOW });
    // Operator just picked chann.app — honor it this turn even though hey resets sooner.
    expect(choice.account).toBe("tejas@chann.app");
  });

  test("warm-cache override does NOT keep a later-reset warm account over an earlier-reset one", () => {
    // Warm cache on chann (resets Dec 7); earliest-reset is hey (resets tomorrow).
    // The old rule could stay warm on chann and lapse hey's room. The new rule refuses:
    // warmReset > soonestReset → do not override.
    const hey = { account: "hey@tejas.nyc", tightestUsedPercent: 73,
      weeklyUsedPercent: 73, weeklyResetsAtMs: hoursFromNow(29),
      home: "/h", isDefault: false, problem: null };
    const chann = { account: "tejas@chann.app", tightestUsedPercent: 2,
      weeklyUsedPercent: 2, weeklyResetsAtMs: hoursFromNow(102),
      home: "/c", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [hey, chann], bound: null,
      prefer: null, warmCacheAccount: "tejas@chann.app", nowMs: DEC_2_NOW });
    expect(choice.account).toBe("hey@tejas.nyc");
  });

  test("warm-cache override KEEPS warm when warm's reset is NOT later than earliest", () => {
    // Two accounts resetting at the same time; warm cache on one. Keeping it saves a
    // cache rebuild without wasting earlier-reset room.
    const sameTime = hoursFromNow(48);
    const a = { account: "a", tightestUsedPercent: 20, weeklyUsedPercent: 20,
      weeklyResetsAtMs: sameTime, home: "/a", isDefault: false, problem: null };
    const b = { account: "b", tightestUsedPercent: 10, weeklyUsedPercent: 10,
      weeklyResetsAtMs: sameTime, home: "/b", isDefault: false, problem: null };
    const choice = chooseAccountForTurn({ accounts: [a, b], bound: null, prefer: null,
      warmCacheAccount: "a", nowMs: DEC_2_NOW });
    expect(choice.account).toBe("a");
    expect(choice.because).toBe("stayed-for-warm-cache");
  });
});
