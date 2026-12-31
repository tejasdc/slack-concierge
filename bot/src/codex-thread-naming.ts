import { errorFields, log } from './log';
import { sharedCodexAppServerClient, codexAppServerReady } from './codex-app-server-client';
import { db } from './state';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Tejas's ChatGPT app lists every interactive Codex thread the server's daemon holds (Codex Remote),
 * titled by its first message unless the thread has a name. Concierge's first message is a machine
 * header, so each thread Concierge creates gets its session's name and is filed in this section.
 */
const AGENTS_SECTION_NAME = 'Agents';
const REQUEST_TIMEOUT_MS = 15_000;

type DaemonRequest = (method: string, params: unknown, options?: { requestTimeoutMs?: number }) => Promise<any>;

let agentsSectionId: string | null = null;
let agentsSectionLookup: Promise<string> | null = null;
/** The last name and section applied per thread, so a turn that changes nothing asks the daemon nothing. */
const applied = new Map<string, string>();

/** A thread name in plain words: the session title, else its one-line summary. Never an identity header. */
export function codexThreadName(metadata: { title?: string | null; summary?: string | null }): string | null {
  for (const candidate of [metadata.title, metadata.summary]) {
    const text = String(candidate ?? '').replace(/\s+/g, ' ').trim();
    if (text && !text.startsWith('{')) return text.length > 100 ? `${text.slice(0, 99).trimEnd()}…` : text;
  }
  return null;
}

async function findSection(request: DaemonRequest): Promise<string | null> {
  let cursor: string | null = null;
  do {
    const page: any = await request('threadSection/list', cursor ? { cursor } : {}, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    const found = (page?.data ?? []).find((section: any) => section?.name === AGENTS_SECTION_NAME);
    if (found?.id) return found.id as string;
    cursor = page?.nextCursor ?? null;
  } while (cursor);
  return null;
}

/** The "Agents" section's id: found by name, created when missing, cached for the process. */
export async function agentsSection(request: DaemonRequest): Promise<string> {
  if (agentsSectionId) return agentsSectionId;
  agentsSectionLookup ??= (async () => {
    let id = await findSection(request);
    if (!id) {
      await request('threadSection/create', { name: AGENTS_SECTION_NAME }, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
      id = await findSection(request);
    }
    if (!id) throw new Error('The Agents section could not be found or created.');
    return (agentsSectionId = id);
  })().finally(() => { agentsSectionLookup = null; });
  return agentsSectionLookup;
}

/**
 * Best-effort: name this thread and file it in Agents. A failure is logged with the thread id and
 * never reaches the turn, delays it or retries; the next naming of the same thread tries again.
 */
export async function nameAndFileCodexThread(threadId: string, name: string, request?: DaemonRequest): Promise<void> {
  const ask: DaemonRequest = request ?? ((method, params, options) => sharedCodexAppServerClient().request(method, params, options));
  try {
    const section = await agentsSection(ask);
    const key = `${section}\n${name}`;
    if (applied.get(threadId) === key) return;
    await ask('thread/name/set', { threadId, name }, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    await ask('thread/section/move', { threadId, sectionId: section }, { requestTimeoutMs: REQUEST_TIMEOUT_MS });
    applied.set(threadId, key);
  } catch (error) {
    log('warn', 'codex_thread_naming_failed', { provider_thread_uuid: threadId, ...errorFields(error) });
  }
}

/**
 * One-time maintenance: give every existing Concierge Codex thread its session's title, wherever a
 * title exists (earlier names were placeholders from the thread's first message). Runs in the
 * background after startup, one thread at a time so the daemon is never flooded, and leaves a marker
 * so later restarts skip it. Only threads of Concierge's own native sessions are touched.
 */
export function scheduleCodexThreadNameSweep(stateDir: string): void {
  const marker = join(stateDir, 'codex-thread-names-swept');
  if (existsSync(marker)) return;
  void (async () => {
    await codexAppServerReady();
    const rows = db.query(`SELECT agent_session_uuid AS uuid, json_extract(native_metadata_json,'$.title') AS title,
        json_extract(native_metadata_json,'$.summary') AS summary FROM sessions
      WHERE provider_id='codex' AND agent_session_uuid IS NOT NULL
        AND COALESCE(json_extract(native_metadata_json,'$.origin'),'native')='native'
        AND json_extract(native_metadata_json,'$.title') IS NOT NULL`).all() as { uuid: string; title: string; summary: string | null }[];
    for (const row of rows) {
      const name = codexThreadName({ title: row.title, summary: row.summary });
      if (name) await nameAndFileCodexThread(row.uuid, name);
    }
    writeFileSync(marker, `${new Date().toISOString()} ${rows.length}\n`);
    log('info', 'codex_thread_name_sweep_done', { threads: rows.length });
  })().catch(error => log('warn', 'codex_thread_name_sweep_failed', errorFields(error)));
}
