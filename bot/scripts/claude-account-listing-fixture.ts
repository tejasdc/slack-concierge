// Claude accounts stay listed with their real state, and a stray shared file never hides one.
// 2026-12-20: two paid accounts with emptied logins vanished from Accounts, and an agent's
// settings backup left in ~/.claude made the working tejas@chann.app read as signed out.
// Runs itself again under a throwaway HOME so no real account folder is read or touched.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { strict as assert } from "node:assert";

if (process.env.CLAUDE_ACCOUNT_LISTING_CHILD !== "1") {
  const fakeHome = mkdtempSync(join(tmpdir(), "claude-account-listing-"));
  const stateDir = mkdtempSync(join(tmpdir(), "claude-account-listing-state-"));
  try {
    const child = Bun.spawnSync([process.execPath, "run", import.meta.path], {
      env: { ...process.env, HOME: fakeHome, CLAUDE_ACCOUNT_LISTING_CHILD: "1",
        CONCIERGE_STATE_DIR: stateDir, CONCIERGE_STATE_DB: join(stateDir, "state.db"),
        CONCIERGE_TEST_MODE: "1", CONCIERGE_TEST_AUTHORIZATION: "native-attribution-5eaa0768" },
      stdout: "inherit", stderr: "inherit",
    });
    if (child.exitCode !== 0) process.exit(child.exitCode ?? 1);
  } finally { rmSync(fakeHome, { recursive: true, force: true }); rmSync(stateDir, { recursive: true, force: true }); }
} else {
  const home = process.env.HOME!;
  const folder = (name: string, email: string | null, refreshToken: string) => {
    const path = join(home, ".claude-accounts", name);
    mkdirSync(path, { recursive: true });
    if (email) writeFileSync(join(path, ".account-email"), email);
    writeFileSync(join(path, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "", refreshToken, expiresAt: 0 } }));
    return path;
  };
  folder("emptied", "emptied@example.com", "");
  folder("unnamed", null, "");
  // A login file mid-replace (unreadable) is unknown, never reported as signed out.
  const torn = folder("torn", "torn@example.com", "");
  writeFileSync(join(torn, ".credentials.json"), "{\"claudeAi");
  const working = folder("working", "working@example.com", "live-refresh");
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(join(home, ".claude", "settings.json"), "{}");

  const { signedOutAccounts } = await import("../src/runner-provider-account-readings");
  assert.deepEqual(signedOutAccounts(), ["emptied@example.com"],
    "an emptied login with a recorded address is listed as signed out; a working, unnamed or unreadable one is not");

  const { sharedClaudeHome } = await import("../src/provider-account-dispatch");
  const { forgetAccountFiles } = await import("../src/account-files-memo");
  writeFileSync(join(home, ".claude", "backups-settings-20261220195643.json"), "{}");
  assert.equal(sharedClaudeHome("working@example.com", working), working,
    "a shared entry the home only lacks is linked, not held against a working account");

  rmSync(join(working, "settings.json"), { force: true });
  writeFileSync(join(working, "settings.json"), "{\"different\":true}");
  forgetAccountFiles();
  assert.equal(sharedClaudeHome("working@example.com", working), null,
    "an entry the home holds that differs from the shared one still disqualifies it");
  console.log("claude-account-listing-fixture: ok");
}
