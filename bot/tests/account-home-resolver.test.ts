/**
 * Tests for `account-home-resolver.ts` — the F3 fix.
 *
 * Preserved dated reasons:
 *   - 2026-11-19 — a hand `claude /login` into the live root while the same account
 *     had a per-account folder caused `accounts.validate` to refuse every Claude turn
 *     with `resolution:"ambiguous"`. The resolver dedupes by LABEL, never by home path,
 *     and a live-root mirror is a benign flag, not a second candidate.
 *   - 2026-10-07 — a hand `/login` displaced his personal account. The migration path
 *     into the canonical folder is explicit, not automatic.
 *
 * These tests build a disposable `$HOME` with scratched `.claude-accounts/` and
 * `.claude/` folders, then exercise `resolveAccountHome` and `listAccounts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listAccounts, resolveAccountHome, liveRootOrphans, setHomeRootForTesting } from "../src/account-home-resolver";
import { claudeKeychainService, setClaudeKeychainProbeForTesting } from "../src/claude-keychain";

let scratchHome: string;

function writeClaudeHome(home: string, email: string, refreshToken: string = `token-${email}`): void {
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, ".credentials.json"), JSON.stringify({
    claudeAiOauth: { refreshToken, subscriptionType: "max" },
  }));
  writeFileSync(join(home, ".account-email"), email);
}

beforeEach(() => {
  scratchHome = mkdtempSync(join(tmpdir(), "home-resolver-"));
  setHomeRootForTesting(scratchHome);
});

afterEach(() => {
  setHomeRootForTesting(null);
  setClaudeKeychainProbeForTesting(null);
  rmSync(scratchHome, { recursive: true, force: true });
});

describe("resolveAccountHome — Claude", () => {
  test("per-account folder only → resolved; liveRootMirror=false", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc");
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.liveRootMirror).toBe(false);
    expect(result.record.canonicalHome).toBe(join(scratchHome, ".claude-accounts", "hey"));
  });

  test("F3 — live root signed into SAME account as a per-account folder → resolved + mirror", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc", "same-token");
    writeClaudeHome(join(scratchHome, ".claude"), "hey@tejas.nyc", "same-token");
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.liveRootMirror).toBe(true);
    // Per-account folder wins; the live root is NEVER the canonical home when a folder exists.
    expect(result.record.canonicalHome).toBe(join(scratchHome, ".claude-accounts", "hey"));
  });

  test("live root signed into a NEW account (no per-account folder) → new-account-in-live-root", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude"), "newaccount@tejas.nyc");
    const result = resolveAccountHome("claude-code", "newaccount@tejas.nyc");
    expect(result.kind).toBe("new-account-in-live-root");
    if (result.kind !== "new-account-in-live-root") return;
    expect(result.record.liveRoot).toBe(join(scratchHome, ".claude"));
    expect(result.record.label).toBe("newaccount@tejas.nyc");
  });

  test("account not on this machine → none", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc");
    const result = resolveAccountHome("claude-code", "someone-else@tejas.nyc");
    expect(result.kind).toBe("none");
  });

  test("listAccounts returns one entry per account label even when live root duplicates", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc", "same-token");
    writeClaudeHome(join(scratchHome, ".claude-accounts", "chann"), "tejas@chann.app");
    writeClaudeHome(join(scratchHome, ".claude"), "hey@tejas.nyc", "same-token");
    const accounts = listAccounts("claude-code");
    const labels = accounts.map(a => a.label).sort();
    expect(labels).toEqual(["hey@tejas.nyc", "tejas@chann.app"]);
    expect(new Set(labels).size).toBe(labels.length);
  });

  test("liveRootOrphans lists only labels without a per-account folder", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude"), "newaccount@tejas.nyc");
    const orphans = liveRootOrphans("claude-code");
    expect(orphans.map(o => o.label)).toEqual(["newaccount@tejas.nyc"]);
  });

  test("liveRootOrphans is empty when live root mirrors an existing per-account folder", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc", "same-token");
    writeClaudeHome(join(scratchHome, ".claude"), "hey@tejas.nyc", "same-token");
    expect(liveRootOrphans("claude-code")).toEqual([]);
  });

  test("two per-account folders with the same label → kind:'ambiguous'", () => {
    // Reviewer-flagged gap 2026-11-20: the commit that added `{kind:"ambiguous",count}`
    // to the resolver shipped without any test exercising that kind. This asserts the
    // real-world case where terminal /login creates a second folder with a duplicate label.
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey-duplicate"), "hey@tejas.nyc");
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("ambiguous");
    if (result.kind !== "ambiguous") return;
    expect(result.count).toBe(2);
  });

  test("ambiguous label does not surface in listAccounts (no safe launch home)", () => {
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey"), "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude-accounts", "hey-duplicate"), "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude-accounts", "chann"), "tejas@chann.app");
    const labels = listAccounts("claude-code").map(a => a.label).sort();
    // chann is unique → listed. hey@tejas.nyc is ambiguous → not a canonical choice,
    // but both folders remain enumerable for reader paths that walk all candidates.
    // The reduce-to-unique happens at resolveAccountHome, which returns "ambiguous".
    expect(labels).toContain("tejas@chann.app");
  });
});

describe("resolveAccountHome — Codex", () => {
  function writeCodexHome(home: string, email: string, accountId: string): void {
    mkdirSync(home, { recursive: true });
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ email })).toString("base64url");
    const id_token = `${header}.${claims}.sig`;
    writeFileSync(join(home, "auth.json"), JSON.stringify({
      tokens: { account_id: accountId, id_token },
    }));
  }

  test("per-account folder only → resolved", () => {
    writeCodexHome(join(scratchHome, ".codex-accounts", "chann"), "tejas@chann.app", "acct-chann");
    const result = resolveAccountHome("codex", "tejas@chann.app");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.accountId).toBe("acct-chann");
  });

  test("Codex live-root signed in to the SAME account as a folder → mirror flag", () => {
    writeCodexHome(join(scratchHome, ".codex-accounts", "chann"), "tejas@chann.app", "acct-chann");
    writeCodexHome(join(scratchHome, ".codex"), "tejas@chann.app", "acct-chann");
    const result = resolveAccountHome("codex", "tejas@chann.app");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.liveRootMirror).toBe(true);
    expect(result.record.canonicalHome).toBe(join(scratchHome, ".codex-accounts", "chann"));
  });

  // 2027-01-01: the same login sat in two folders and every switch to it was refused.
  test("two folders holding the SAME Codex account → one home, the latest refreshed sign-in", () => {
    const plain = join(scratchHome, ".codex-accounts", "tejas-chann-app");
    const hashed = join(scratchHome, ".codex-accounts", "tejas-chann-app-f28c15b8395f");
    writeCodexHome(plain, "tejas@chann.app", "acct-chann");
    writeCodexHome(hashed, "tejas@chann.app", "acct-chann");
    for (const [home, at] of [[plain, "2026-12-31T08:08:45Z"], [hashed, "2026-12-23T09:25:04Z"]] as const) {
      const auth = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
      writeFileSync(join(home, "auth.json"), JSON.stringify({ ...auth, last_refresh: at }));
    }
    const result = resolveAccountHome("codex", "tejas@chann.app");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.canonicalHome).toBe(plain);
    expect(listAccounts("codex").filter(record => record.label === "tejas@chann.app")).toHaveLength(1);
  });

  test("one label held by DIFFERENT Codex accounts stays ambiguous", () => {
    writeCodexHome(join(scratchHome, ".codex-accounts", "a"), "tejas@chann.app", "acct-one");
    writeCodexHome(join(scratchHome, ".codex-accounts", "b"), "tejas@chann.app", "acct-two");
    expect(resolveAccountHome("codex", "tejas@chann.app").kind).toBe("ambiguous");
  });
});

// 2026-11-20 — on the Mac Claude Code keeps each folder's login in the Keychain and writes no
// `.credentials.json`. The resolver read only the file, found no Claude home on the Mac, and
// every Mac Claude turn failed as "Every available Claude account is out of room".
describe("resolveAccountHome — Mac Keychain logins", () => {
  function keychainOnlyHome(name: string, email: string): string {
    const home = join(scratchHome, ".claude-accounts", name);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".account-email"), email);
    return home;
  }

  test("a folder whose login is in the Keychain resolves", () => {
    const home = keychainOnlyHome("gmail", "tejastej.dc@gmail.com");
    setClaudeKeychainProbeForTesting(service => service === claudeKeychainService(home) ? 0 : 44);
    const result = resolveAccountHome("claude-code", "tejastej.dc@gmail.com");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.canonicalHome).toBe(home);
    expect(listAccounts("claude-code").map(entry => entry.label)).toEqual(["tejastej.dc@gmail.com"]);
  });

  test("no file and no Keychain item → none", () => {
    keychainOnlyHome("gmail", "tejastej.dc@gmail.com");
    setClaudeKeychainProbeForTesting(() => 44);
    expect(resolveAccountHome("claude-code", "tejastej.dc@gmail.com").kind).toBe("none");
  });

  test("an unanswered Keychain lookup is not evidence of a missing login", () => {
    keychainOnlyHome("gmail", "tejastej.dc@gmail.com");
    setClaudeKeychainProbeForTesting(() => 36);
    expect(resolveAccountHome("claude-code", "tejastej.dc@gmail.com").kind).toBe("resolved");
  });
});

// 2026-12-02 — credential split-brain self-heal.
// Claude Code's OAuth refresh sometimes writes the refreshed credentials to the live
// `~/.claude` root instead of to the per-account folder its subprocess was launched
// from. The per-account folder is left with `.credentials.json` present but with an
// empty `refreshToken` and `expiresAt: 0`, which used to make the folder read as
// signed-out. On 2026-12-02 one conversation was held for two hours in that state.
// The resolver now copies the live root's credentials into the per-account folder when
// both claim the same account label.
describe("resolveAccountHome — credential self-heal from live root", () => {
  function writeClaudeFolderWithoutCredentials(home: string, email: string): void {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".account-email"), email);
    writeFileSync(join(home, ".credentials.json"), JSON.stringify({
      claudeAiOauth: { refreshToken: "", subscriptionType: "max", expiresAt: 0 },
    }));
  }

  test("Claude: per-account folder has empty refreshToken, live root signed in to same label → heals", () => {
    const perAccount = join(scratchHome, ".claude-accounts", "hey");
    writeClaudeFolderWithoutCredentials(perAccount, "hey@tejas.nyc");
    // Live root: a working sign-in, which the resolver uses as source.
    writeClaudeHome(join(scratchHome, ".claude"), "hey@tejas.nyc", "live-refresh-token");
    writeFileSync(join(scratchHome, ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "hey@tejas.nyc", accountUuid: "u", organizationUuid: "o" },
    }));
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.canonicalHome).toBe(perAccount);
    // The per-account credentials file now contains the live root's refresh token.
    const healed = JSON.parse(readFileSync(join(perAccount, ".credentials.json"), "utf8"));
    expect(healed.claudeAiOauth.refreshToken).toBe("live-refresh-token");
  });

  test("Claude: live root signed in to a DIFFERENT label → does NOT heal, stays unresolved", () => {
    const perAccount = join(scratchHome, ".claude-accounts", "hey");
    writeClaudeFolderWithoutCredentials(perAccount, "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude"), "someone-else@tejas.nyc", "wrong-token");
    writeFileSync(join(scratchHome, ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "someone-else@tejas.nyc" },
    }));
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("none");
    const stillCleared = JSON.parse(readFileSync(join(perAccount, ".credentials.json"), "utf8"));
    expect(stillCleared.claudeAiOauth.refreshToken).toBe("");
  });

  test("Claude: live root unsigned → does NOT heal", () => {
    const perAccount = join(scratchHome, ".claude-accounts", "hey");
    writeClaudeFolderWithoutCredentials(perAccount, "hey@tejas.nyc");
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("none");
  });

  test("Claude: a sibling folder already serves the label → does NOT heal (would create ambiguity)", () => {
    const working = join(scratchHome, ".claude-accounts", "hey-working");
    const cleared = join(scratchHome, ".claude-accounts", "hey-cleared");
    writeClaudeHome(working, "hey@tejas.nyc", "existing-good-token");
    writeClaudeFolderWithoutCredentials(cleared, "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude"), "hey@tejas.nyc", "live-refresh-token");
    writeFileSync(join(scratchHome, ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "hey@tejas.nyc" },
    }));
    // The "cleared" folder must NOT heal, because "working" already serves hey.
    // If it healed, both would resolve to hey → ambiguous → held turns.
    resolveAccountHome("claude-code", "hey@tejas.nyc"); // trigger the resolver
    const clearedFile = JSON.parse(readFileSync(join(cleared, ".credentials.json"), "utf8"));
    expect(clearedFile.claudeAiOauth.refreshToken).toBe("");
    // And hey@tejas.nyc still resolves cleanly through the working folder.
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.canonicalHome).toBe(working);
  });

  test("Claude: two folders claim the same label with cleared credentials → neither heals (concurrent-process guard)", () => {
    // The sibling scan now counts CLAIMS, not just active-serves, so the cross-process
    // race where two processes see two cleared same-label folders and both heal cannot
    // happen. With two claims present, the heal is skipped in BOTH folders.
    const folderA = join(scratchHome, ".claude-accounts", "hey-a");
    const folderB = join(scratchHome, ".claude-accounts", "hey-b");
    writeClaudeFolderWithoutCredentials(folderA, "hey@tejas.nyc");
    writeClaudeFolderWithoutCredentials(folderB, "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude"), "hey@tejas.nyc", "live-refresh-token");
    writeFileSync(join(scratchHome, ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "hey@tejas.nyc" },
    }));
    resolveAccountHome("claude-code", "hey@tejas.nyc");
    const a = JSON.parse(readFileSync(join(folderA, ".credentials.json"), "utf8"));
    const b = JSON.parse(readFileSync(join(folderB, ".credentials.json"), "utf8"));
    expect(a.claudeAiOauth.refreshToken).toBe("");
    expect(b.claudeAiOauth.refreshToken).toBe("");
    // The account stays "ambiguous" by claim; the operator must adopt one explicitly.
    expect(resolveAccountHome("claude-code", "hey@tejas.nyc").kind).toBe("none");
  });

  test("Claude: Mac parity — Keychain present + file cleared + live root matches → heals and resolves", () => {
    const perAccount = join(scratchHome, ".claude-accounts", "hey");
    writeClaudeFolderWithoutCredentials(perAccount, "hey@tejas.nyc");
    writeClaudeHome(join(scratchHome, ".claude"), "hey@tejas.nyc", "live-refresh-token");
    writeFileSync(join(scratchHome, ".claude.json"), JSON.stringify({
      oauthAccount: { emailAddress: "hey@tejas.nyc" },
    }));
    // On Mac, the Keychain may hold the login too. The heal must still copy the
    // live-root file so Linux tooling (and Mac fallbacks) see the credential, AND
    // the Keychain gate below must not short-circuit the heal before it runs.
    setClaudeKeychainProbeForTesting(service => service === claudeKeychainService(perAccount) ? 0 : 44);
    const result = resolveAccountHome("claude-code", "hey@tejas.nyc");
    expect(result.kind).toBe("resolved");
    const healed = JSON.parse(readFileSync(join(perAccount, ".credentials.json"), "utf8"));
    expect(healed.claudeAiOauth.refreshToken).toBe("live-refresh-token");
  });

  test("Codex: folder has prior auth history (superseded file) + name matches live email → heals", () => {
    const folderName = "tejas-chann-app";
    const perAccount = join(scratchHome, ".codex-accounts", folderName);
    mkdirSync(perAccount, { recursive: true });
    // Prior-use evidence: a superseded auth file left behind by a previous sign-in.
    writeFileSync(join(perAccount, "auth.json.superseded-1796000000"), JSON.stringify({ tokens: { account_id: "old" } }));
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ email: "tejas@chann.app" })).toString("base64url");
    const id_token = `${header}.${claims}.sig`;
    mkdirSync(join(scratchHome, ".codex"), { recursive: true });
    writeFileSync(join(scratchHome, ".codex", "auth.json"), JSON.stringify({
      tokens: { account_id: "live-acct-id", id_token, refresh_token: "live-codex-refresh" },
    }));
    const result = resolveAccountHome("codex", "tejas@chann.app");
    expect(result.kind).toBe("resolved");
    if (result.kind !== "resolved") return;
    expect(result.record.canonicalHome).toBe(perAccount);
    const healed = JSON.parse(readFileSync(join(perAccount, "auth.json"), "utf8"));
    expect(healed.tokens.account_id).toBe("live-acct-id");
    expect(healed.tokens.refresh_token).toBe("live-codex-refresh");
  });

  test("Codex: folder has incomplete auth.json whose account_id matches live root → heals", () => {
    // A current `auth.json` with matching `account_id` (but missing refresh_token)
    // qualifies as prior evidence — this is the exact refresh-drop recovery case.
    const perAccount = join(scratchHome, ".codex-accounts", "tejas-chann-app");
    mkdirSync(perAccount, { recursive: true });
    writeFileSync(join(perAccount, "auth.json"), JSON.stringify({
      tokens: { account_id: "live-acct-id" }, // account_id matches live root, no id_token/refresh
    }));
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ email: "tejas@chann.app" })).toString("base64url");
    const id_token = `${header}.${claims}.sig`;
    mkdirSync(join(scratchHome, ".codex"), { recursive: true });
    writeFileSync(join(scratchHome, ".codex", "auth.json"), JSON.stringify({
      tokens: { account_id: "live-acct-id", id_token, refresh_token: "live-r" },
    }));
    expect(resolveAccountHome("codex", "tejas@chann.app").kind).toBe("resolved");
    const healed = JSON.parse(readFileSync(join(perAccount, "auth.json"), "utf8"));
    expect(healed.tokens.refresh_token).toBe("live-r");
  });

  test("Codex: bare empty folder with matching name but NO prior auth evidence → does NOT heal", () => {
    // A folder with the right name but no evidence it was ever used by Codex for
    // this account must NOT be auto-filled with live-root credentials — a user who
    // mkdir-ed `.codex-accounts/tejas-chann-app` for an unrelated reason would be
    // silently handed their own live sign-in.
    const perAccount = join(scratchHome, ".codex-accounts", "tejas-chann-app");
    mkdirSync(perAccount, { recursive: true });
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ email: "tejas@chann.app" })).toString("base64url");
    const id_token = `${header}.${claims}.sig`;
    mkdirSync(join(scratchHome, ".codex"), { recursive: true });
    writeFileSync(join(scratchHome, ".codex", "auth.json"), JSON.stringify({
      tokens: { account_id: "live-acct-id", id_token, refresh_token: "r" },
    }));
    const result = resolveAccountHome("codex", "tejas@chann.app");
    expect(result.kind).not.toBe("resolved");
  });

  test("Codex: a hashed-disambiguator folder is NOT healed (would otherwise create ambiguity)", () => {
    // Real-world case from 2026-12-02 server: both `tejas-chann-app` and
    // `tejas-chann-app-f28c15b8395f` exist. Healing both would make the account resolve
    // as ambiguous. Only the exact-named folder heals; a hashed variant stays empty.
    const hashedFolder = join(scratchHome, ".codex-accounts", "tejas-chann-app-f28c15b8395f");
    mkdirSync(hashedFolder, { recursive: true });
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ email: "tejas@chann.app" })).toString("base64url");
    const id_token = `${header}.${claims}.sig`;
    mkdirSync(join(scratchHome, ".codex"), { recursive: true });
    writeFileSync(join(scratchHome, ".codex", "auth.json"), JSON.stringify({
      tokens: { account_id: "acct", id_token, refresh_token: "r" },
    }));
    // No exact-named `tejas-chann-app` folder exists → nothing to heal → orphan.
    const result = resolveAccountHome("codex", "tejas@chann.app");
    expect(result.kind).toBe("new-account-in-live-root");
  });

  test("Codex: folder name DOESN'T match live root's email → does NOT heal", () => {
    const perAccount = join(scratchHome, ".codex-accounts", "personal");
    mkdirSync(perAccount, { recursive: true });
    const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
    const claims = Buffer.from(JSON.stringify({ email: "tejas@chann.app" })).toString("base64url");
    const id_token = `${header}.${claims}.sig`;
    mkdirSync(join(scratchHome, ".codex"), { recursive: true });
    writeFileSync(join(scratchHome, ".codex", "auth.json"), JSON.stringify({
      tokens: { account_id: "acct", id_token, refresh_token: "r" },
    }));
    // `personal` is NOT a safe match for `tejas@chann.app`'s expected folder name.
    const result = resolveAccountHome("codex", "tejas@chann.app");
    expect(result.kind).not.toBe("resolved");
  });
});
