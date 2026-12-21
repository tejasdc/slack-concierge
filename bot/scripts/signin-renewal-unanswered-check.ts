// One sign-in renewal the Mac never answers must not hold back every later one forever.
// 2026-12-20: hey@tejas.nyc, tejastej.dc@gmail.com and Codex's tejas@chann.app were each
// refused renewal as "renewal_open" behind an unanswered request.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { SIGNIN_HOLD_TEST_AUTHORIZATION } from "../src/test-authorizations";

const state = mkdtempSync(join(tmpdir(), "concierge-renewal-unanswered-"));
Object.assign(process.env, { CONCIERGE_STATE_DIR: state, CONCIERGE_STATE_DB: join(state, "state.db"),
  CONCIERGE_TEST_MODE: "1", CONCIERGE_TEST_AUTHORIZATION: SIGNIN_HOLD_TEST_AUTHORIZATION });
try {
  const { db } = await import("../src/state");
  const { createNativeSession } = await import("../src/session-inputs");
  const { needSignInRenewal, signInWorkerActionId } = await import("../src/signin-renewal");
  const worker = createNativeSession("codex", { title: "Disposable renewal worker" });
  const actionId = signInWorkerActionId("claude-signin:earlier@example.test:1");
  db.query(`INSERT INTO session_external_requests(request_id,agent_name,action_id,target_session_id,target_input_id,requested_effect,text,payload_hash,created_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?)`).run(randomUUID(), "signin-renewal", actionId, worker.id, `request:${randomUUID()}`, "work", "earlier renewal", "check", Date.now());

  assert.equal(needSignInRenewal("claude-code", "later@example.test", "check"), false,
    "a renewal the Mac is still working on holds the next one back");
  db.query("UPDATE session_external_requests SET created_at_ms=? WHERE action_id=?").run(Date.now() - 7 * 60 * 60_000, actionId);
  assert.equal(needSignInRenewal("claude-code", "later@example.test", "check"), true,
    "a renewal left unanswered for longer than the failed-renewal window no longer holds the next one back");
  console.log("signin-renewal-unanswered-check: ok");
} finally {
  rmSync(state, { recursive: true, force: true });
}
