import { db, executionChanged } from "./state";
import { nativeRunId } from "./session-inputs";
import { log } from "./log";
import { STILL_WAITING_AFTER_MS, STILL_WAITING_MINUTES } from "./request-liveness";
import type { BackgroundReportMissing, ClaudeBackgroundWait } from "./claude-code";

// A run waiting on its own background work lives only as long as this process, so
// its wait is process state: it cannot outlive the provider process that holds it.
const waits = new Map<number, ClaudeBackgroundWait>();
const releases = new Map<number, () => boolean>();
const releaseDetails = new Map<number, string>();
const notices = new Set<string>();
const noticeSentAt = new Map<string, number>();

function alreadyAcceptedBackgroundNotice(input: BackgroundNoticeAdmission): boolean {
  const accepted = db.query(`SELECT session_id, kind, origin, json_extract(payload_json,'$.delivery') AS delivery,
      source_input_id, source_run_id, request_id
    FROM session_inputs WHERE scope=? AND action_id=?`).get(`session:${input.sourceInputId}`, input.inputId) as
    { session_id: number; kind: string; origin: string; delivery: string | null; source_input_id: string | null;
      source_run_id: string | null; request_id: string | null } | null;
  return accepted?.session_id === input.sessionId && accepted.kind === "input"
    && accepted.origin === input.origin && accepted.delivery === input.delivery
    && accepted.source_input_id === input.sourceInputId && accepted.source_run_id === input.sourceRunId
    && accepted.request_id === input.requestId;
}

export function recordTurnBackgroundWait(turnId: number, wait: ClaudeBackgroundWait | null) {
  const prior = waits.get(turnId);
  if (wait) waits.set(turnId, wait);
  else if (!waits.delete(turnId)) return;
  const previousJobs = prior?.tasks.map(task => `${task.id}:${task.startedAt}:${task.description}`).join("\n");
  const currentJobs = wait?.tasks.map(task => `${task.id}:${task.startedAt}:${task.description}`).join("\n");
  if (previousJobs === currentJobs) return;
  const currentIds = new Set((wait?.tasks ?? []).map(task => task.id));
  const old = db.query("SELECT task_id FROM background_job_status WHERE turn_id=?").all(turnId) as { task_id: string }[];
  for (const row of old) if (!currentIds.has(row.task_id))
    db.query("DELETE FROM background_job_status WHERE turn_id=? AND task_id=?").run(turnId, row.task_id);
  for (const task of wait?.tasks ?? []) db.query(`INSERT INTO background_job_status
    (turn_id,task_id,description,started_at_ms,holding_only) VALUES (?,?,?,?,?)
    ON CONFLICT(turn_id,task_id) DO UPDATE SET description=excluded.description,
      started_at_ms=excluded.started_at_ms,holding_only=excluded.holding_only`)
    .run(turnId, task.id, task.description, task.startedAt, releases.has(turnId) ? 1 : 0);
  executionChanged();
}

export function turnBackgroundWait(turnId: number) {
  const wait = waits.get(turnId);
  return wait ? { since: new Date(wait.since).toISOString(), tasks: wait.tasks.map(task => task.description),
    jobs: wait.tasks.map(task => ({ id: task.id, description: task.description,
      startedAt: new Date(task.startedAt).toISOString(), ageMs: Date.now() - task.startedAt,
      toldFirst: notices.has(`background-job:${nativeRunId(turnId)}:${task.id}:${STILL_WAITING_MINUTES}`),
      told60: notices.has(`background-job:${nativeRunId(turnId)}:${task.id}:60`) })),
    holdingOnlyOnJobs: releases.has(turnId) } : null;
}

export function registerBackgroundRelease(turnId: number, release: (() => boolean) | null) {
  if (release) releases.set(turnId, release);
  else releases.delete(turnId);
  db.query("UPDATE background_job_status SET holding_only=? WHERE turn_id=?").run(release ? 1 : 0, turnId);
  executionChanged();
}

export function takeBackgroundReleaseDetail(turnId: number): string | null {
  const detail = releaseDetails.get(turnId) ?? null;
  releaseDetails.delete(turnId);
  return detail;
}

type BackgroundNoticeAdmission = {
  sessionId: number; inputId: string; origin: "service"; threadReplyNotRequired: true; sourceInputId: string;
  sourceRunId: string; requestId: string; text: string; delivery: "steer";
};
let admitNotice: ((input: BackgroundNoticeAdmission) => unknown) | null = null;

/**
 * A background job ended but Claude's report of it never reached the agent: tell the agent in its
 * own live run, as a service notice, so it never waits for a report that is not coming.
 */
export function noticeMissingBackgroundReport(turnId: number, task: BackgroundReportMissing) {
  const turn = db.query("SELECT session_id,status FROM turns WHERE id=?").get(turnId) as
    { session_id: number; status: string } | null;
  if (!admitNotice || !turn || turn.status !== "running") return;
  const id = `background-job:${nativeRunId(turnId)}:${task.id}:report-missing`;
  try {
    admitNotice({ sessionId: turn.session_id, inputId: id, origin: "service", threadReplyNotRequired: true, sourceInputId: id,
      sourceRunId: nativeRunId(turnId), requestId: id, delivery: "steer",
      text: `Your background job “${task.description}” (${task.id}) ended with status ${task.status}, but Claude Code's report of it did not arrive. Read its output (TaskOutput ${task.id}, or the output file it named when it started) and carry on from it. You do not need to reply to this.` });
    log("info", "background_report_missing_notice_sent", { turn_id: turnId, task_id: task.id, status: task.status });
  } catch (error) {
    log("info", "background_report_missing_notice_skipped", { turn_id: turnId, task_id: task.id,
      reason: error instanceof Error ? error.message : String(error) });
  }
}

const HELD_REQUEST_QUIET_MS = 15 * 60_000;

/**
 * Open requests this session holds whose requesters have heard nothing for a quarter of an hour:
 * a run parked on a background job otherwise sends no word on them (2026-12-22, a request read as
 * stalled while its worker waited on its own job).
 */
function silentHeldRequests(sessionId: number, now: number): string[] {
  const rows = db.query(`SELECT request.request_id FROM session_communication_requests request
    WHERE request.target_session_id=? AND request.outcome IS NULL
      AND NOT EXISTS (SELECT 1 FROM session_communication_events event WHERE event.request_id=request.request_id
        AND event.kind IN ('progress','final') AND event.created_at_ms>?)
      AND request.created_at_ms<=?
    ORDER BY request.created_at_ms`).all(sessionId, now - HELD_REQUEST_QUIET_MS, now - HELD_REQUEST_QUIET_MS) as { request_id: string }[];
  return rows.map(row => row.request_id);
}

export function backgroundJobNotice(description: string, mark: number, sessionId: number, now: number): string {
  const silent = silentHeldRequests(sessionId, now);
  const held = silent.length
    ? ` You hold ${silent.length} open request${silent.length === 1 ? "" : "s"} (${silent.join(", ")}) whose requesters have had no word for at least 15 minutes. Send each a --partial now saying what you are waiting on.`
    : "";
  return `Your background job “${description}” has been running for at least ${mark} minutes. Do you still intend to keep it running? If not, stop it now.${held}`
    + " For work that runs for hours, do not keep this run open: register a watch that wakes you when it ends (router-actions.sh sessions watch command --cwd <dir> --until <deadline> -- tail --pid=<pid> -f /dev/null, or a file watch on its result), name it with --waiting-on-watch <watch-id> in a --partial on each open request, stop this background job and end your turn."
    + " You do not need to reply to this.";
}

/** The live owner checks jobs without adding a second durable timer or a provider turn. */
export function startBackgroundJobWatch(admit: (input: BackgroundNoticeAdmission) => unknown): () => void {
  admitNotice = admit;
  const tick = () => {
    const updateWaiting = !!db.query(`SELECT 1 FROM deployment_runs
      WHERE target='concierge' AND status IN ('prepared','draining') LIMIT 1`).get();
    const now = Date.now();
    for (const [turnId, wait] of waits) {
      const turn = db.query("SELECT session_id,status FROM turns WHERE id=?").get(turnId) as
        { session_id: number; status: string } | null;
      if (!turn || turn.status !== "running") continue;
      for (const task of wait.tasks) {
        const age = now - task.startedAt;
        for (const mark of [STILL_WAITING_MINUTES, 60]) {
          if (age < mark * 60_000) continue;
          const id = `background-job:${nativeRunId(turnId)}:${task.id}:${mark}`;
          if (notices.has(id)) continue;
          const input: BackgroundNoticeAdmission = { sessionId: turn.session_id, inputId: id,
            origin: "service", threadReplyNotRequired: true, sourceInputId: id, sourceRunId: nativeRunId(turnId), requestId: id,
            delivery: "steer",
            text: backgroundJobNotice(task.description, mark, turn.session_id, now) };
          let alreadyAccepted = false;
          try {
            admit(input);
          } catch (error) {
            if (error instanceof Error && error.message === "Idempotency conflict: accepted action payload changed."
              && alreadyAcceptedBackgroundNotice(input)) alreadyAccepted = true;
            else {
              log("info", "background_job_notice_skipped", { turn_id: turnId, task_id: task.id,
                mark, reason: error instanceof Error ? error.message : String(error) });
              continue;
            }
          }
          try {
            db.query(`UPDATE background_job_status SET ${mark === 60 ? "told_60" : "told_30"}=1
              WHERE turn_id=? AND task_id=?`).run(turnId, task.id);
            notices.add(id);
            noticeSentAt.set(id, now);
            executionChanged();
            log("info", alreadyAccepted ? "background_job_notice_already_accepted" : "background_job_notice_sent",
              { turn_id: turnId, task_id: task.id, mark });
          } catch (error) {
            log("info", "background_job_notice_skipped", { turn_id: turnId, task_id: task.id,
              mark, reason: error instanceof Error ? error.message : String(error) });
          }
        }
        if (updateWaiting && age >= STILL_WAITING_AFTER_MS) {
          const id = `background-job:${nativeRunId(turnId)}:${task.id}:update`;
          if (!notices.has(id)) {
            const input: BackgroundNoticeAdmission = { sessionId: turn.session_id, inputId: id,
              origin: "service", threadReplyNotRequired: true, sourceInputId: id, sourceRunId: nativeRunId(turnId), requestId: id,
              delivery: "steer",
              text: `A Concierge update is waiting for this run while your background job “${task.description}” has been running for at least ${STILL_WAITING_MINUTES} minutes. Do you still intend to keep it running? If not, stop it now. No reply is owed.` };
            try {
              admit(input);
              notices.add(id);
            } catch (error) {
              if (error instanceof Error && error.message === "Idempotency conflict: accepted action payload changed."
                && alreadyAcceptedBackgroundNotice(input)) notices.add(id);
              // The exact run may also have ended before pinned admission.
            }
          }
        }
      }
      if (!updateWaiting || !releases.has(turnId) || now - wait.lastAssistantOutputAt < 15 * 60_000) continue;
      const abandoned = wait.tasks.find(task => {
        const sent = noticeSentAt.get(`background-job:${nativeRunId(turnId)}:${task.id}:60`);
        return now - task.startedAt >= 60 * 60_000 && sent !== undefined
          && now - Math.max(sent, wait.lastAssistantOutputAt) >= 15 * 60_000;
      });
      if (!abandoned) continue;
      if (!releases.get(turnId)?.()) continue;
      releaseDetails.set(turnId, `your background job '${abandoned.description}' was ended so an update could install`);
      log("warn", "background_job_released_for_update", { turn_id: turnId, task_id: abandoned.id,
        age_ms: now - abandoned.startedAt });
      releases.delete(turnId);
    }
  };
  const timer = setInterval(tick, 10_000);
  tick();
  return () => clearInterval(timer);
}
