import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Database } from 'bun:sqlite';
import { observeSynchronousStorage, transactionPhaseTiming } from './storage-interval';

/** Result bytes are measured from values, without making a second JSON copy. They exclude
 * object overhead and wire encoding: response bytes and RSS are separate observations. */
export type StorageWork = {
  db_calls: number;
  db_duration_ms: number;
  db_rows: number;
  db_result_bytes: number;
  db_errors: number;
  db_slowest_fingerprint: string | null;
  db_slowest_ms: number;
  /** Wall time this operation spent awaiting an answer from outside the owner (a throwaway
   * provider copy, another service), during which the owner was free for other work. */
  awaited_ms: number;
};
/** `awaiting` counts the outside waits currently pending; `awaitingSince` is when the first of
 * the current overlap began, so the union of overlapping waits is added once, when the last ends. */
type Scope = { work: StorageWork; closed: boolean; awaiting: number; awaitingSince: number;
  /** Opt-in per-statement totals for one operation: a history read that makes 700 small calls
   * names no culprit by its slowest single statement, only by which statement repeats. */
  statements?: Map<string, { calls: number; ms: number }> };
const scopes = new AsyncLocalStorage<Scope>();
export type StorageReadBudget={maxCalls:number;maxRows:number;maxResultBytes:number};
const readBudgets=new AsyncLocalStorage<StorageReadBudget>();
export class StorageReadBudgetError extends Error {
  readonly code='READ_BUDGET_EXCEEDED';
  /** The refused statement, when one is known: on Nov 12 162 Threads reads were refused for an
   * unbounded collection and nothing recorded which statement, so the cause could not be named. */
  readonly statement:{fingerprint:string;method:string;sql:string}|null;
  constructor(readonly reason:'unbounded_collection'|'write_in_reader'|'calls'|'rows'|'bytes',statement?:{sql:string;method:string}){
    super(`Interactive read refused: ${reason}.`);
    this.statement=statement?{fingerprint:createHash('sha256').update(statement.sql).digest('hex').slice(0,16),
      method:statement.method,sql:statement.sql.replace(/\s+/g,' ').trim().slice(0,240)}:null;
  }
}
export function withStorageReadBudget<T>(budget:StorageReadBudget,read:()=>T):T {
  // A caller cannot accidentally disable enforcement by omitting telemetry setup.
  return scopes.getStore()&&!scopes.getStore()!.closed?readBudgets.run(budget,read):
    observeStorageOperation('bounded-read',()=>readBudgets.run(budget,read),()=>{});
}
/** Background work a read starts and does not wait for (a fire-and-forget upkeep) is not the read:
 *  without this it would inherit the read's budget through async context and be refused, and the
 *  release reach check would count its statements as the page's own. */
export function outsideStorageReadBudget<T>(work:()=>T):T {return readBudgets.exit(work);}
function admitRead(sql:string,method:string,work:StorageWork){
  const budget=readBudgets.getStore();if(!budget)return;
  // WITH can prefix UPDATE/DELETE ... RETURNING as well as SELECT. Prepared readers
  // currently need only SELECT; extending this grammar needs an engine-backed check.
  if(!/^\s*SELECT\b/i.test(sql)||method==='run'||method==='exec')throw new StorageReadBudgetError('write_in_reader',{sql,method});
  if(method==='iterate'||(['all','values'].includes(method)&&!/\bLIMIT\s+(?:\?|\$[\w]+|[0-9]+)(?:\s+OFFSET\s+(?:\?|[0-9]+))?\s*;?\s*$/i.test(sql)))
    throw new StorageReadBudgetError('unbounded_collection',{sql,method});
  if(work.db_calls>=budget.maxCalls)throw new StorageReadBudgetError('calls',{sql,method});
}
function checkRead(work:StorageWork){
  const budget=readBudgets.getStore();if(!budget)return;
  if(work.db_rows>budget.maxRows)throw new StorageReadBudgetError('rows');
  if(work.db_result_bytes>budget.maxResultBytes)throw new StorageReadBudgetError('bytes');
}
let observationFailures = 0;
export const storageObservationFailures = () => observationFailures;
const empty = (): StorageWork => ({ db_calls: 0, db_duration_ms: 0, db_rows: 0,
  db_result_bytes: 0, db_errors: 0, db_slowest_fingerprint: null, db_slowest_ms: 0, awaited_ms: 0 });

/** A deliberate wait for an answer from outside the owner. Its wall time is recorded on the
 * enclosing operation as `awaited_ms`, so the owner's slow-request judgement counts only the
 * owner's own time: five side questions of 8-11 s each, every other read answering in
 * milliseconds, were counted as owner slowness and opened a degradation incident on 2026-10-13
 * (work-flow supervisor incident 838dfa4c). Every call over Thinkering's private capability
 * socket is such a wait (`SessionCapabilityClient`): the same incident reopened on the daily
 * ChatGPT transcript refresh, 267 s of waiting for Thinkering behind a rate-limited browser with
 * no loop lag and no ledger call, recorded as owner time. Waits that overlap, nested or side by
 * side, count once, as the time at least one of them was pending: a search fans its archive
 * retention proofs out to Thinkering together, and counting only the first sibling recorded a
 * 2.9 s proof while a 29 s copy of a 383 MB transcript beside it was read as 26 s of owner
 * slowness (work-flow supervisor incident fa772103, 2026-10-15). */
export async function awaitingOutside<T>(wait: () => Promise<T>): Promise<T> {
  const scope = scopes.getStore();
  if (!scope || scope.closed) return wait();
  if (scope.awaiting++ === 0) scope.awaitingSince = performance.now();
  try { return await wait(); }
  finally {
    if (--scope.awaiting === 0 && !scope.closed) scope.work.awaited_ms += Math.round(performance.now() - scope.awaitingSince);
  }
}

/** The three statements with the most total time, as `fingerprint:calls:ms` joined by commas. */
export type StatementTotals = string;
export function observeStorageOperation<T>(operation: string, callback: () => T,
  finished: (work: StorageWork, topStatements?: StatementTotals) => void, options: { perStatement?: boolean } = {}): T {
  // The caller owns the bounded operation vocabulary; neither SQL nor parameters leave here.
  void operation;
  const scope: Scope = { work: empty(), closed: false, awaiting: 0, awaitingSince: 0,
    ...(options.perStatement ? { statements: new Map() } : {}) };
  const finish = () => {
    if (scope.closed) return;
    // A wait still pending when the operation ends (a pass the caller stopped waiting for) was
    // part of this operation up to now; what follows belongs to nobody's request.
    if (scope.awaiting > 0) scope.work.awaited_ms += Math.round(performance.now() - scope.awaitingSince);
    scope.closed = true;
    // Observation failures must never replace the product's result or exception.
    try {
      const top = scope.statements && [...scope.statements].sort((a, b) => b[1].ms - a[1].ms).slice(0, 3)
        .map(([fingerprint, total]) => `${fingerprint}:${total.calls}:${Math.round(total.ms)}`).join(',');
      finished({ ...scope.work }, top || undefined);
    } catch { observationFailures++; }
  };
  return scopes.run(scope, () => {
    try {
      const result = callback();
      if (result && typeof (result as any).then === 'function')
        return Promise.resolve(result).finally(finish) as T;
      finish();
      return result;
    } catch (error) { finish(); throw error; }
  });
}

function rowBytes(row: unknown): number {
  if (!row || typeof row !== 'object') return 0;
  let bytes = 0;
  for (const key in row) {
    const value = (row as Record<string, unknown>)[key];
    if (typeof value === 'string') bytes += Buffer.byteLength(value);
    else if (typeof value === 'number' || typeof value === 'bigint') bytes += 8;
    else if (ArrayBuffer.isView(value)) bytes += value.byteLength;
  }
  return bytes;
}

/** Wrap once at the existing ledger boundary; future query callers are observed automatically.
 * Weak maps do not extend a prepared statement's lifetime. No per-query history is retained. */
export function observedDatabase(database: Database, onUnclosedTransaction?: () => never): Database {
  const statements = new WeakMap<object, object>();
  const transactions = new WeakMap<Function, Function>();
  let transactionDepth = 0;
  const fingerprintOf = (sql: string) => createHash('sha256').update(sql).digest('hex').slice(0, 16);
  function transaction(raw: Function, phases: ReturnType<typeof transactionPhaseTiming>): Function {
    const prior = transactions.get(raw);
    if (prior) return prior;
    const wrapped = function(this: unknown, ...args: any[]) {
      phases.callbackEntered = undefined;
      phases.callbackLeft = undefined;
      phases.slowestStatementMs = 0;
      phases.slowestStatementFingerprint = null;
      const outermost = transactionDepth++ === 0;
      try {
        return observeSynchronousStorage('transaction', null, () => Reflect.apply(raw, this, args), phases);
      } catch (error) {
        if (outermost && onUnclosedTransaction) {
          // Bun normally rolls back on an exception. A failed rollback can leave an
          // open transaction whose row changes have already advanced total_changes().
          let closed = false;
          try { closed = !database.inTransaction; } catch { /* unknown is unsafe */ }
          if (!closed) onUnclosedTransaction();
        }
        throw error;
      } finally {
        transactionDepth--;
      }
    };
    transactions.set(raw, wrapped);
    // Bun's variants are non-configurable properties: proxying those to different values
    // violates JavaScript's proxy invariant. Copy their descriptors onto our callable instead.
    for (const key of Reflect.ownKeys(raw)) {
      if (['arguments', 'caller', 'prototype'].includes(String(key))) continue;
      const descriptor = Object.getOwnPropertyDescriptor(raw, key)!;
      if (['default', 'deferred', 'immediate', 'exclusive'].includes(String(key)) && typeof descriptor.value === 'function')
        descriptor.value = transaction(descriptor.value, phases);
      Object.defineProperty(wrapped, key, descriptor);
    }
    return wrapped;
  }
  function statement(raw: any, sql: string): any {
    const prior = statements.get(raw);
    if (prior) return prior;
    const fingerprint = fingerprintOf(sql);
    const measured = <T>(read: () => T): T => observeSynchronousStorage('statement', () => fingerprint, read);
    const record = (scope: Scope, started: number, result: any, method: string, failed: boolean, count = true) => {
      if (scope.closed) return;
      const elapsed = performance.now() - started;
      const work = scope.work;
      if (count) work.db_calls++;
      work.db_duration_ms += elapsed;
      if (failed) work.db_errors++;
      if (method === 'all' || method === 'values') {
        work.db_rows += result?.length ?? 0;
        if (result) for (const row of result) work.db_result_bytes += rowBytes(row);
      } else if (method === 'get' && result != null) {
        work.db_rows++;
        work.db_result_bytes += rowBytes(result);
      }
      if (scope.statements) {
        const total = scope.statements.get(fingerprint);
        if (total) { total.ms += elapsed; if (count) total.calls++; }
        else scope.statements.set(fingerprint, { calls: count ? 1 : 0, ms: elapsed });
      }
      if (elapsed > work.db_slowest_ms) {
        work.db_slowest_ms = elapsed;
        work.db_slowest_fingerprint = fingerprint;
      }
    };
    const proxy = new Proxy(raw, { get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'as') return (...args: any[]) => statement(Reflect.apply(value, target, args), sql);
      if (property === 'iterate') return (...args: any[]) => {
        const scope = scopes.getStore();
        if(scope&&!scope.closed)admitRead(sql,'iterate',scope.work);
        const iterator = measured(() => Reflect.apply(value, target, args));
        let first = true;
        return new Proxy(iterator, { get(iter, key) {
          if (key === Symbol.iterator) return function() { return this; };
          const member = Reflect.get(iter, key, iter);
          if (typeof member !== 'function') return member;
          if (key !== 'next') return (...args: any[]) => measured(() => Reflect.apply(member, iter, args));
          return (...nextArgs: any[]) => {
            const started = performance.now();
            try {
              const result = measured(() => Reflect.apply(member, iter, nextArgs));
              if (scope && !scope.closed) record(scope, started, result.done ? null : result.value, 'get', false, first);
              first = false;
              return result;
            } catch (error) { if (scope && !scope.closed) record(scope, started, null, 'get', true, first); first = false; throw error; }
          };
        }});
      };
      if (!['get', 'all', 'values', 'run'].includes(String(property))) return value.bind(target);
      return (...args: any[]) => {
        const scope = scopes.getStore();
        if (!scope || scope.closed) return measured(() => Reflect.apply(value, target, args));
        admitRead(sql,String(property),scope.work);
        const started = performance.now();
        let result:any;
        try {
          result = measured(() => Reflect.apply(value, target, args));
        } catch (error) { record(scope, started, null, String(property), true); throw error; }
        record(scope,started,result,String(property),false);
        checkRead(scope.work);
        return result;
      };
    }});
    statements.set(raw, proxy);
    return proxy;
  }
  // Bun's own `query()` cache keeps 20 statements; the owner runs hundreds of distinct queries, so
  // nearly every call re-prepared its statement and built a new row shape, two proxies and their
  // closures. That garbage, about 50 statements a second, grew the owner from 0.5 to 1.5-4.5 GB
  // several times a day until a full collection (heap census, 2026-11-04). This keeps every
  // statement the program asks for by text, least recently used first out past the limit, which
  // only SQL built from values (IN lists of varying length) can reach.
  const prepared = new Map<string, any>();
  const PREPARED_LIMIT = 2000;
  const cachedQuery = (target: Database, sql: string) => {
    const cached = prepared.get(sql);
    if (cached) { prepared.delete(sql); prepared.set(sql, cached); return cached; }
    const created = statement(observeSynchronousStorage('statement', () => fingerprintOf(sql), () => target.prepare(sql)), sql);
    prepared.set(sql, created);
    if (prepared.size > PREPARED_LIMIT) prepared.delete(prepared.keys().next().value!);
    return created;
  };
  return new Proxy(database, { get(target, property) {
    const value = Reflect.get(target, property, target);
    if (property === 'query')
      return (sql: string, ...args: any[]) => args.length
        ? statement(observeSynchronousStorage('statement', () => fingerprintOf(sql), () => Reflect.apply(value, target, [sql, ...args])), sql)
        : cachedQuery(target, sql);
    if (property === 'prepare')
      return (sql: string, ...args: any[]) => statement(observeSynchronousStorage('statement', () => fingerprintOf(sql), () => Reflect.apply(value, target, [sql, ...args])), sql);
    if (property === 'close')
      return (...args: any[]) => { prepared.clear(); return Reflect.apply(value, target, args); };
    if (property === 'transaction')
      return (callback: Function, ...args: any[]) => {
        const phases = transactionPhaseTiming();
        const timedCallback = function(this: unknown, ...callbackArgs: any[]) {
          phases.callbackEntered = performance.now();
          try { return Reflect.apply(callback, this, callbackArgs); }
          finally { phases.callbackLeft = performance.now(); }
        };
        return transaction(Reflect.apply(value, target, [timedCallback, ...args]), phases);
      };
    if (property === 'exec' || property === 'run') return (...args: any[]) => {
      const scope = scopes.getStore();
      const measured = () => observeSynchronousStorage('statement', () => fingerprintOf(String(args[0])), () => Reflect.apply(value, target, args));
      if (!scope || scope.closed) return measured();
      admitRead(String(args[0]),String(property),scope.work);
      const started = performance.now();
      scope.work.db_calls++;
      try { return measured(); }
      catch (error) { scope.work.db_errors++; throw error; }
      finally { scope.work.db_duration_ms += performance.now() - started; }
    };
    return typeof value === 'function' ? value.bind(target) : value;
  }});
}
