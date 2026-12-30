import { Worker } from 'node:worker_threads';
import { realpathSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { db } from './state-database';
import { installLedgerBarrier, type LedgerBarrierContext } from './ledger-durability-barrier';
import { releaseWorkerPath } from './release-worker';
import { log } from './log';
import {protectedDurability,type DurabilityOutcome} from './protected-durability-observation';

/** The accepting owner commits ledger rows without waiting for the disk, and nothing leaves the
 * process until those rows are on it. SQLite's default commit syncs the write-ahead log on the
 * calling thread; under agent disk load that sync waited on the filesystem journal for up to
 * 100 seconds, with the owner's whole event loop stopped (2026-10-09/10). Here the owner's
 * connection writes with synchronous=NORMAL, which SQLite documents as safe from corruption,
 * while a sync thread makes the log durable and a checkpoint thread copies it into the database.
 * Answers, provider input and peer requests wait on `ledgerDurable()` asynchronously, so a slow
 * disk delays only what depends on it. See docs/architecture/LEDGER-DURABILITY.md. */

const PERIODIC_SYNC_MS = 1_000;
const SLOW_SYNC_MS = 1_000;
const STALLED_SYNC_LOG_MS = 60_000;
const RESTART_AFTER_MS = 5_000;
// Small copies: a 64 MB copy ran 4.5 s at the median and overlapped an owner stall of 300 ms or
// more in 52% of cases (2.8% for any window that long), on 2026-12-29. Copying every 4 MB keeps
// each burst of log reads and database writes short. See docs/architecture/LEDGER-DURABILITY.md.
const CHECKPOINT = { quietBytes: 4 * 1024 * 1024, forceBytes: 16 * 1024 * 1024, quietPressure: 10, intervalMs: 5_000 };

type Waiter = { changes: number; sampledAtMs: number; precedingSyncId: number | null;
  context?: LedgerBarrierContext; resolve: () => void };
const counters = { syncs: 0, slowSyncs: 0, slowestSyncMs: 0, lastSyncMs: 0, checkpoints: 0, slowestCheckpointMs: 0,
  lastCheckpointAt: null as string | null, failure: null as string | null,
  lastQueueMs: null as number | null, lastFdatasyncMs: null as number | null, lastDeliveryMs: null as number | null };
/** Once the owner's connection stops syncing (`deferred`), it never syncs again for the life of
 * the process, and only a confirmed sync releases anything. A thread that fails is replaced while
 * waiters keep waiting: returning to synchronous commits would put the disk wait back on the loop. */
let threads: { sync: Worker; checkpoint: Worker } | null = null;
let deferred = false, databasePath = '';
let synced = 0, inFlight: { id: number; changes: number; since: number; startedAtMs: number; loggedAt: number } | null = null, nextId = 0;
const waiters: Waiter[] = [];

let totalChangesStatement: ReturnType<typeof db.prepare> | null = null;
const totalChanges = () => {
  if (!totalChangesStatement) throw new Error('Ledger durability counter was not prepared');
  return (totalChangesStatement.get() as { n: number }).n;
};

function settle() {
  while (waiters.length && waiters[0].changes <= synced) waiters.shift()!.resolve();
}

function pump() {
  // Every caller runs in a microtask, timer or worker callback after the synchronous
  // transaction wrapper has committed or rolled back. Reading Bun's inTransaction
  // getter here acquires a process-wide SQLite registry lock on every pump.
  if (!threads || inFlight) return;
  const changes = totalChanges();
  if (changes <= synced) { settle(); return; }
  const now = performance.now(), id = ++nextId;
  inFlight = { id, changes, since: now, startedAtMs: performance.timeOrigin + now, loggedAt: now };
  threads.sync.postMessage({ id, sentAtMs: inFlight.startedAtMs });
}

/** Resolves once every ledger commit made before the call is on disk. Waiters resolve in call
 * order, so callers that write to one stream keep their order. It never rejects: while the disk
 * cannot confirm a sync, what depends on it waits. */
function durable(context?: LedgerBarrierContext): Promise<void> {
  const observation=context?.observation??protectedDurability.begin(context?.kind);
  return new Promise(resolve => {
    const covered=(proof:DurabilityOutcome)=>{
      observation.proof=proof;
      // The receipt's wider timer ends in its response continuation. Provider input ends here.
      if(!context?.observation)observation.finish(proof);
      resolve();
    };
    // Sample after the current synchronous task: a caller inside a transaction callback must
    // not count rows that are not committed yet.
    queueMicrotask(() => {
      if (!deferred) { covered(3); return; }
      const changes = totalChanges();
      if (!waiters.length && changes <= synced) { covered(1); return; }
      const id = context?.id;
      waiters.push({ changes, resolve:()=>covered(2), sampledAtMs: performance.timeOrigin + performance.now(),
        precedingSyncId: inFlight && changes > inFlight.changes ? inFlight.id : null,
        context: context && (!id || /^[A-Za-z0-9:_-]{1,128}$/.test(id)) ? context : undefined });
      pump();
    });
  });
}

/** Only the sync thread that was open when a commit skipped its sync can vouch for it: Linux
 * reports a failed write-back to descriptors open at the time, so a replacement could report
 * success over a lost write. Once commits stop syncing, losing that thread restarts the owner,
 * which reopens the ledger from what is actually on disk; nothing unsynced was ever answered.
 * The checkpoint thread proves nothing and is simply replaced. */
function fail(role: 'sync' | 'checkpoint', reason: string) {
  if (!threads) return;
  counters.failure = reason;
  if (role === 'sync' && deferred) {
    // Written synchronously: the bounded log sink is asynchronous and the process ends here.
    writeSync(2, JSON.stringify({ ts: new Date().toISOString(), level: 'critical', event: 'ledger_durability_lost', reason, waiters: waiters.length }) + '\n');
    process.exit(75);
  }
  log('error', 'ledger_durability_thread_failed', { role, reason, restart_ms: RESTART_AFTER_MS });
  if (role === 'checkpoint') {
    const failed = threads.checkpoint;
    void failed.terminate();
    setTimeout(() => { if (threads?.checkpoint === failed) threads.checkpoint = startWorker('checkpoint'); }, RESTART_AFTER_MS).unref();
    return;
  }
  const { sync, checkpoint } = threads;
  threads = null; inFlight = null;
  void sync.terminate(); void checkpoint.terminate();
  restartLater();
}

/** Before commits stop syncing nothing is owed, so a failed start is simply tried again. */
function restartLater() { setTimeout(startThreads, RESTART_AFTER_MS).unref(); }

function startWorker(role: 'sync' | 'checkpoint'): Worker {
  const worker = new Worker(releaseWorkerPath('ledger-durability-worker'), { workerData: { role, databasePath, ...CHECKPOINT } });
  worker.unref();
  worker.on('error', error => { if (threads?.[role] === worker) fail(role, `${role} thread error: ${error.message}`); });
  worker.on('exit', code => { if (threads?.[role] === worker) fail(role, `${role} thread exited with ${code}`); });
  if (role === 'checkpoint') worker.on('message', (result: { kind?: string; version?: string; sourceId?: string; ms: number; bytes: number; ioPressure: number; busy?: number; log?: number; checkpointed?: number; error?: string }) => {
    if (result.kind === 'engine') {
      log('info', 'ledger_engine', { role, version: result.version, sourceId: result.sourceId });
      return;
    }
    counters.checkpoints++; counters.lastCheckpointAt = new Date().toISOString();
    counters.slowestCheckpointMs = Math.max(counters.slowestCheckpointMs, Math.round(result.ms));
    log(result.error ? 'warn' : 'info', 'ledger_checkpoint', { ...result, ms: Math.round(result.ms) });
  });
  return worker;
}

function startThreads() {
  if (threads) return;
  let sync: Worker, checkpoint: Worker;
  try { sync = startWorker('sync'); checkpoint = startWorker('checkpoint'); }
  catch (error) {
    log('error', 'ledger_durability_thread_failed', { reason: error instanceof Error ? error.message : String(error), restart_ms: RESTART_AFTER_MS });
    restartLater();
    return;
  }
  threads = { sync, checkpoint };
  sync.on('message', (reply: { ready?: boolean; id?: number; ms?: number; error?: string;
    queueMs?: number | null; fdatasyncMs?: number; postedAtMs?: number }) => {
    if (threads?.sync !== sync) return;
    if (reply.ready) {
      // The sync thread holds its descriptor before any commit skips the sync, so a writeback
      // error after this point reaches it.
      if (!deferred) {
        synced = totalChanges();
        db.exec('PRAGMA synchronous = NORMAL');
        db.exec('PRAGMA wal_autocheckpoint = 0');
        deferred = true;
        const engine = db.query('SELECT sqlite_version() AS version, sqlite_source_id() AS sourceId').get();
        log('info', 'ledger_durability_started', { checkpoint_quiet_bytes: CHECKPOINT.quietBytes, checkpoint_force_bytes: CHECKPOINT.forceBytes, engine });
      }
      pump();
      return;
    }
    if (!inFlight) return;
    if (reply.error) { fail('sync', `log sync failed: ${reply.error}`); return; }
    const completed = inFlight;
    const ms = performance.now() - completed.since;
    const completedAtMs = performance.timeOrigin + performance.now();
    const deliveryMs = reply.postedAtMs == null ? null
      : performance.timeOrigin + performance.now() - reply.postedAtMs;
    synced = Math.max(synced, completed.changes);
    const released = ms >= SLOW_SYNC_MS ? waiters.filter(waiter => waiter.changes <= synced) : [];
    inFlight = null;
    counters.syncs++; counters.lastSyncMs = Math.round(ms); counters.slowestSyncMs = Math.max(counters.slowestSyncMs, Math.round(ms));
    counters.lastQueueMs = reply.queueMs == null || reply.queueMs < 0 ? null : Math.round(reply.queueMs);
    counters.lastFdatasyncMs = reply.fdatasyncMs == null ? null : Math.round(reply.fdatasyncMs);
    counters.lastDeliveryMs = deliveryMs == null || deliveryMs < 0 ? null : Math.round(deliveryMs);
    // The worker's syscall and the owner's callback can each be delayed independently.
    if (ms >= SLOW_SYNC_MS) { counters.slowSyncs++; log('warn', 'ledger_durability_slow_sync', {
      ms: Math.round(ms), sync_ms: Math.round(reply.ms ?? 0), queue_ms: counters.lastQueueMs,
      fdatasync_ms: counters.lastFdatasyncMs, delivery_ms: counters.lastDeliveryMs, waiters: waiters.length,
      owner_pid: process.pid, sync_id: completed.id, sync_target_changes: completed.changes,
      sync_started_at_ms: completed.startedAtMs, worker_posted_at_ms: reply.postedAtMs ?? null,
      sync_completed_at_ms: completedAtMs, released_waiters: released.length,
      receipt_join_truncated: Math.max(0, released.filter(waiter => waiter.context).length - 16),
      receipt_join: released.filter(waiter => waiter.context).slice(0, 16).map(waiter => ({
        kind: waiter.context?.kind ?? 'unlabelled', id: waiter.context?.id ?? null,
        target_changes: waiter.changes, sampled_at_ms: waiter.sampledAtMs,
        preceding_sync_id: waiter.precedingSyncId,
        waited_ms: Math.round(completedAtMs - waiter.sampledAtMs),
      })),
    }); }
    settle();
    pump();
  });
}

/** Starts once per process and lasts for it: stopping the request API leaves the threads to the
 * process's exit, so commits made while it drains are still synced and still gate what leaves. */
export function startLedgerDurability(stateDir: string): void {
  if (databasePath || process.platform !== 'linux') return;
  // The ledger may be a link to its own filesystem; SQLite keeps the log beside the real file.
  const path = realpathSync(join(stateDir, 'state.db'));
  // Retain this statement outside the observation wrapper's bounded query cache so a
  // periodic sample never prepares it while the owner is serving or draining.
  totalChangesStatement = db.prepare('SELECT total_changes() AS n');
  databasePath = path;
  installLedgerBarrier(durable);
  protectedDurability.installed=1;
  startThreads();
  setInterval(() => {
    pump();
    // A sync that does not return is the disk not answering; it is reported, never assumed done.
    if (inFlight && performance.now() - inFlight.loggedAt >= STALLED_SYNC_LOG_MS) {
      inFlight.loggedAt = performance.now();
      log('error', 'ledger_durability_sync_stalled', { ms: Math.round(performance.now() - inFlight.since), waiters: waiters.length });
    }
  }, PERIODIC_SYNC_MS).unref();
}

export function ledgerDurabilityCounters() {
  return { mode: deferred ? 'deferred' : 'synchronous', threads: threads ? 'running' : 'restarting', ...counters,
    waiters: waiters.length, inFlightMs: inFlight ? Math.round(performance.now() - inFlight.since) : null,
    pendingChanges: deferred ? totalChanges() - synced : 0 };
}
