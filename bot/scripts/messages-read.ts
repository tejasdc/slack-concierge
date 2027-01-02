import {agentJson} from "../src/agent-local-time";
/**
 * `router-actions.sh messages`: an agent on the Mac reads Tejas's texts, received and sent. Texts
 * that look like a login code, reset or sign-in link (bot/src/text-code-withholding.ts) are shown
 * only when thnkr.ing's rule allows them — ordinary sites and his allow list — and hidden for his
 * money and identity accounts and his hide list [decision: codes-hidden-only-for-money-and-identity].
 * Agents may not open the Messages database themselves (bot/src/messages-database-policy.ts), so
 * this is their way in. A hidden text is listed by sender, time and kind, never its words, and every
 * completed read is recorded (bot/src/messages-read-log.ts).
 *
 *   router-actions.sh messages [--with <number, address or chat name> | --chat-guid <exact conversation GUID>]
 *     [--days <n> | --all | --from YYYY-MM-DD --before YYYY-MM-DD] [--q <words>] [--limit <n>]
 *   router-actions.sh messages --attachment <attachment id from a read> --to <folder>
 *
 * Shown texts list their attachments; the second form copies one out (bot/src/messages-attachments.ts).
 *
 * It runs only on the Mac, where the texts are; the server answers that it has none.
 */
import { Database } from 'bun:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { textWithholding } from '../src/text-code-withholding';
import { recordMessagesRead } from '../src/messages-read-log';
import { ledgerRows } from '../src/ledger-rows';
import { attachmentRefusal, exportAttachment, listAttachments, messageWords } from '../src/messages-attachments';
import { readTapbacks } from '../src/messages-tapbacks';
import { readCarrierCounts } from '../src/messages-carrier-counts';

const usage = 'usage: router-actions.sh messages [--with <number, address or chat name> | --chat-guid <exact conversation GUID>]'
  + ' [--days <n> | --all | --from YYYY-MM-DD --before YYYY-MM-DD] [--q <words>] [--limit <n, default 50, max 500>]'
  + ' | --tapbacks --chat-guid <exact direct conversation GUID> --from YYYY-MM-DD --before YYYY-MM-DD [--limit <n>]'
  + ' | --attachment <attachment id from a read> --to <folder>. Without dates, word searches cover all local history and other reads cover seven days. Dates are UTC; before is exclusive.\n'
  + '       router-actions.sh messages-carrier-counts (no arguments)';

function option(args: string[], name: string): string | undefined {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
}

const args = process.argv.slice(2);
const tapbacks = args.includes('--tapbacks');
const carrierCounts = args.includes('--carrier-counts');
if (carrierCounts && args.length !== 1) {
  console.error(JSON.stringify({ error: 'MESSAGES_CARRIER_COUNTS_TAKES_NO_ARGUMENTS' }));
  process.exit(2);
}
if (args.includes('--help') || args.includes('-h')) { console.log(usage); process.exit(0); }
if (process.platform !== 'darwin') {
  console.log(agentJson({ error: 'MESSAGES_NOT_ON_THIS_MACHINE', message: 'His texts live only on the Mac. Ask a Mac session, or read his own sent texts through thnkr.ing.' }));
  process.exit(2);
}
const attachmentToExport = option(args, '--attachment');
if (tapbacks && (!args.includes('--chat-guid') || !args.includes('--from') || !args.includes('--before')
    || args.some(arg => ['--with', '--q', '--days', '--all', '--attachment', '--to'].includes(arg)))) {
  console.error(agentJson({ error: 'TAPBACKS_REQUIRE_EXACT_DIRECT_WINDOW', usage }));
  process.exit(2);
}
if (args.includes('--attachment')) {
  const folder = option(args, '--to');
  if (!attachmentToExport || !folder) { console.error(agentJson({ error: 'INVALID_ATTACHMENT_EXPORT', usage })); process.exit(2); }
  const result = exportAttachment(attachmentToExport, folder);
  try { recordMessagesRead({ event: 'error' in result ? 'messages_attachment_refused' : 'messages_attachment_exported', cwd: process.cwd(),
    attachment: attachmentToExport, to: 'exported' in result ? result.exported.path : folder, error: 'error' in result ? result.error : undefined }); }
  catch (error) { console.error(agentJson({ event: 'messages_attachment_log_failed', error: String(error) })); }
  console.log(agentJson(result));
  process.exit('error' in result ? 2 : 0);
}
function bounded(raw: string | undefined, fallback: number, max: number): number {
  const value = raw === undefined ? fallback : Number(raw);
  return Number.isFinite(value) ? Math.min(Math.max(Math.floor(value), 1), max) : fallback;
}
const days = bounded(option(args, '--days'), 7, Number.MAX_SAFE_INTEGER);
const limit = bounded(option(args, '--limit'), 50, 500);
const withWhom = option(args, '--with')?.toLowerCase().trim() || null;
const query = option(args, '--q')?.toLowerCase().trim() || null;
const selectedChatGuid = option(args, '--chat-guid')?.trim() || null;
const from = option(args, '--from');
const before = option(args, '--before');
const historical = args.includes('--from') || args.includes('--before');
const explicitAll = args.includes('--all');
const all = explicitAll || (query !== null && !historical && !args.includes('--days'));
function dateStart(value: string | undefined): number | null {
  if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time / 1000 : null;
}
const fromTime = dateStart(from);
const beforeTime = dateStart(before);
if ((historical && (fromTime === null || beforeTime === null || beforeTime <= fromTime || explicitAll))
    || ((historical || explicitAll) && args.includes('--days'))
    || (args.includes('--chat-guid') && (!selectedChatGuid || withWhom))) {
  console.error(agentJson({ error: 'INVALID_HISTORICAL_MESSAGES_WINDOW', usage }));
  process.exit(2);
}

// Message dates count nanoseconds (older rows: seconds) from 2001-01-01.
const APPLE_EPOCH = 978_307_200;
const MAX_DATE_SECONDS = 8_640_000_000_000;
const now = Date.now() / 1000;
const since = (historical ? fromTime! : now - days * 86_400) - APPLE_EPOCH;
const until = (historical ? beforeTime! : now) - APPLE_EPOCH;
const openMessages = () => new Database(join(homedir(), 'Library', 'Messages', 'chat.db'), { readonly: true });
if (carrierCounts) {
  try {
    const source = openMessages();
    let counts;
    try {
      counts = readCarrierCounts(source);
    } finally {
      source.close();
    }
    recordMessagesRead({ event: 'messages_carrier_counts_read', cwd: process.cwd() });
    console.log(JSON.stringify(counts));
    process.exit(0);
  } catch {
    console.error(JSON.stringify({ error: 'MESSAGES_CARRIER_COUNTS_UNAVAILABLE' }));
    process.exit(2);
  }
}
const database = openMessages();
if (tapbacks) database.exec('BEGIN'); // Source and reaction evidence must come from one snapshot.
const selectedChat = selectedChatGuid ? database.query(`
  SELECT c.ROWID AS id FROM chat c
  WHERE c.guid = ?
`).get(selectedChatGuid) as { id: number } | null : null;
if (selectedChatGuid && !selectedChat) {
  database.close();
  console.error(agentJson({ error: 'CHAT_NOT_FOUND', message: 'This Mac has no conversation with that exact chat GUID. Search by name or address, or check Messages on the iPhone or Photos for a saved image.' }));
  process.exit(2);
}
const participant = tapbacks && selectedChat ? database.query<{ handle: string }, [number]>(`
  SELECT MIN(h.id) AS handle FROM chat_handle_join j JOIN handle h ON h.ROWID = j.handle_id
  WHERE j.chat_id = ? HAVING COUNT(DISTINCT h.ROWID) = 1
`).get(selectedChat.id)?.handle : null;
if (tapbacks && (!participant || !/^[^;]+;-;[^;]+$/.test(selectedChatGuid ?? ''))) {
  database.close();
  console.error(agentJson({ error: 'TAPBACKS_REQUIRE_EXACT_DIRECT_CHAT' }));
  process.exit(2);
}
// Legacy placeholders may carry zero or the minimum signed 64-bit date. Other
// undated rows can still have real text or attachments worth finding.
const messageTime = `CASE
  WHEN m.date > 1000000000000 THEN m.date / 1000000000.0 + ${APPLE_EPOCH}
  WHEN m.date != 0 AND m.date >= ${-MAX_DATE_SECONDS - APPLE_EPOCH} THEN m.date + ${APPLE_EPOCH}
  END`;
const scopedMessages = `
  FROM message m
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  LEFT JOIN chat c ON c.ROWID = cmj.chat_id
  WHERE m.associated_message_type = 0
    AND ((${messageTime}) IS NOT NULL OR length(m.text) > 0 OR length(m.attributedBody) > 0
      OR EXISTS (SELECT 1 FROM message_attachment_join maj WHERE maj.message_id = m.ROWID))
    ${selectedChat ? 'AND c.ROWID = ?' : ''}`;
const scopeParams = selectedChat ? [selectedChat.id] : [];
const datedWindow = `AND (${messageTime}) IS NOT NULL
  AND ((m.date > 1000000000000 AND m.date >= ? AND m.date < ?)
    OR (m.date <= 1000000000000 AND m.date >= ? AND m.date < ?))`;
const windowParams = all ? [] : [since * 1e9, until * 1e9, since, until];
type MessageScope = { handle: string | null; chat: string | null; chatId: string | null };
function matchesName(row: MessageScope): boolean {
  return !withWhom || [row.handle, row.chat, row.chatId].filter(Boolean).join(' ').toLowerCase().includes(withWhom);
}
type MessageRow = MessageScope & {
    id: number; messageGuid: string | null; mine: number; chatRowId: number | null;
    chatGuid: string | null; at: number | null; text: string | null; body: Uint8Array | null
};
const rows = ledgerRows<MessageRow>(database, `
  SELECT m.ROWID AS id, m.guid AS messageGuid, m.is_from_me AS mine, h.id AS handle,
         c.ROWID AS chatRowId, c.guid AS chatGuid, c.display_name AS chat, c.chat_identifier AS chatId,
         ${messageTime} AS at, m.text AS text, m.attributedBody AS body
  ${scopedMessages}
  ${all ? '' : datedWindow}
  ORDER BY at DESC, m.ROWID DESC`, ...scopeParams, ...windowParams);
const iso = (seconds: number | null) => seconds === null ? null : new Date(seconds * 1000).toISOString();
// `--limit` counts the texts shown. Withheld texts are counted across the same stretch of time and
// listed up to WITHHELD_LISTED, so a search is never cut short by codes and never silently.
const WITHHELD_LISTED = 200;
const shown: unknown[] = [];
const metadata: { id: string | null; at: string | null; direction: 'incoming' | 'tejas' }[] = [];
const shownChats = new Map<number, { chatGuid: string | null; chatId: string | null; chat: string | null }>();
const withheld: unknown[] = [];
const counts: Record<string, number> = {};
const codesShown: Record<string, number> = {};
let withheldTotal = 0;
let stoppedBefore: MessageRow | null = null;
let hasLocalMessages = false;
const withAttachments = new Map<number, Record<string, unknown>>();

// Which of the code-looking texts an agent may see is not decided here: thnkr.ing holds the one
// rule and his allow and hide lists (its code-policy.ts), so this asks it over the same SSH every
// Mac agent uses to reach the server, in batches, and hides every one it cannot get an answer for.
type CodeDecision = { key: boolean; withhold: boolean; category: string | null; rule: string | null; service: string | null };
type ReadRow = { row: MessageRow; words: string | null; kind: ReturnType<typeof textWithholding> };
let codeRuleUnavailable: string | null = null;
function codeDecisions(batch: ReadRow[]): Map<number, CodeDecision> {
  const decisions = new Map<number, CodeDecision>();
  const candidates = new Map<number, { channel: string; from: string | null; text: string }>();
  for (const { row, words, kind } of batch) {
    if (kind && words) candidates.set(row.id, {
      channel: 'text', from: (row.mine ? null : row.handle) ?? row.chatId, text: words.slice(0, 20_000),
    });
  }
  if (!candidates.size || codeRuleUnavailable) return decisions;
  const body = JSON.stringify({ items: [...candidates.values()] });
  const answer = Bun.spawnSync(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', 'remote-box',
    'curl -s --max-time 20 --unix-socket /run/thinkering/session-capabilities.sock -H content-type:application/json --data-binary @- http://x/codes/decide'],
  { stdin: Buffer.from(body), stdout: 'pipe', stderr: 'ignore', timeout: 30_000 });
  try {
    const parsed = JSON.parse(answer.stdout.toString()) as { decisions?: CodeDecision[] };
    if (!Array.isArray(parsed.decisions) || parsed.decisions.length !== candidates.size) throw new Error('no decisions');
    [...candidates.keys()].forEach((id, index) => decisions.set(id, parsed.decisions![index]!));
  } catch {
    codeRuleUnavailable = 'Some code policy decisions were unavailable. Code-looking texts without an explicit allow decision were hidden.';
  }
  return decisions;
}

function* readBatches(): Generator<ReadRow[]> {
  let batch: ReadRow[] = [];
  for (const row of rows) {
    if (!matchesName(row)) continue;
    if (tapbacks && !row.mine && row.handle !== participant) continue;
    hasLocalMessages = true;
    const words = messageWords(row.text, row.body);
    const sender = (row.mine ? null : row.handle) ?? row.chatId;
    const kind = textWithholding(words, sender);
    // Unrelated ordinary text must not trigger extra policy requests. Code-like
    // text stays in the batch regardless of the query so a query cannot probe it.
    if (!kind && query && !(words ?? '').toLowerCase().includes(query)) continue;
    batch.push({ row, words, kind });
    if (batch.length === 200) {
      yield batch;
      batch = [];
    }
  }
  if (batch.length) yield batch;
}

for (const batch of readBatches()) {
  if ((tapbacks ? metadata.length : shown.length) >= limit) {
    stoppedBefore = batch[0]!.row;
    break;
  }
  // The metadata-only response never needs an allow decision for code-like texts.
  const decisions = tapbacks ? undefined : codeDecisions(batch);
  for (const { row, words, kind } of batch) {
    if ((tapbacks ? metadata.length : shown.length) >= limit) { stoppedBefore = row; break; }
    const when = iso(row.at);
    const decision = kind ? decisions?.get(row.id) : undefined;
    // Shown only when thnkr.ing explicitly allowed it; no answer, or "not a key" for a text that looks
    // like one here, keeps it hidden.
    if (kind && decision?.key === true && decision.withhold === false) {
      if (query && !(words ?? '').toLowerCase().includes(query)) continue;
      const label = decision.service ?? 'unknown site';
      codesShown[label] = (codesShown[label] ?? 0) + 1;
      shown.push({ id: row.messageGuid, at: when, from: row.mine ? 'Tejas' : row.handle, chat: row.chat || null,
        chatGuid: row.chatGuid, text: words,
        codeShown: { category: decision.category, service: decision.service, rule: decision.rule } });
      if (row.chatRowId !== null) shownChats.set(row.chatRowId, { chatGuid: row.chatGuid, chatId: row.chatId, chat: row.chat || null });
      continue;
    }
    if (kind) {
      // Listed whatever was searched for and never matched against the search: answering whether a
      // code contains "12" would let a search spell the code out one digit at a time.
      if (withheld.length < WITHHELD_LISTED) withheld.push({ at: when, from: row.mine ? 'Tejas' : row.handle, chat: row.chat || null, kind });
      counts[kind] = (counts[kind] ?? 0) + 1;
      withheldTotal++;
      continue;
    }
    if (tapbacks) {
      metadata.push({ id: row.messageGuid, at: when, direction: row.mine ? 'tejas' : 'incoming' });
      continue;
    }
    shown.push({ id: row.messageGuid, at: when, from: row.mine ? 'Tejas' : row.handle, chat: row.chat || null,
      chatGuid: row.chatGuid, text: words });
    if (row.chatRowId !== null) shownChats.set(row.chatRowId, { chatGuid: row.chatGuid, chatId: row.chatId, chat: row.chat || null });
    if (!attachmentRefusal({ mine: !!row.mine, handle: row.handle, chatId: row.chatId, words })) withAttachments.set(row.id, shown.at(-1) as Record<string, unknown>);
  }
  if (stoppedBefore) break;
}
// Only ordinary texts carry attachments; code texts, even shown ones, and automated senders never do.
if (!tapbacks) {
  const attachments = listAttachments([...withAttachments.keys()]);
  for (const [id, entry] of withAttachments) if (attachments.has(id)) entry.attachments = attachments.get(id);
}
const chats = [...shownChats].map(([id, chat]) => {
  const handles = database.query(`SELECT h.id AS address FROM chat_handle_join chj
    JOIN handle h ON h.ROWID = chj.handle_id WHERE chj.chat_id = ? ORDER BY h.id`).all(id) as { address: string }[];
  return { ...chat, participants: handles.map(handle => handle.address) };
});

// Inspect dates independently of the words, visibility and result limit. A surviving
// oldest/newest pair is evidence of local rows, never evidence of a complete sync.
let oldest = Infinity;
let newest = -Infinity;
let hasUndatedMessages = false;
for (const bounds of ledgerRows<MessageScope & { oldest: number | null; newest: number | null; undated: number }>(database, `
  SELECT h.id AS handle, c.display_name AS chat, c.chat_identifier AS chatId,
         MIN(${messageTime}) AS oldest, MAX(${messageTime}) AS newest,
         COUNT(*) - COUNT(${messageTime}) AS undated
  ${scopedMessages}
  ${withWhom ? 'GROUP BY h.id, c.display_name, c.chat_identifier' : ''}`, ...scopeParams)) {
  if (!matchesName(bounds)) continue;
  hasUndatedMessages ||= bounds.undated > 0;
  if (bounds.oldest === null || bounds.newest === null) continue;
  oldest = Math.min(oldest, bounds.oldest);
  newest = Math.max(newest, bounds.newest);
}
const reactionRead = tapbacks && selectedChat ? readTapbacks(database, selectedChat.id, since, until,
  new Set(metadata.flatMap(message => message.direction === 'incoming' && message.id ? [message.id.toLowerCase()] : [])),
  messageTime) : null;
database.close();

const oldestOnMac = Number.isFinite(oldest) ? iso(oldest) : null;
const newestOnMac = Number.isFinite(newest) ? iso(newest) : null;
const earlierThanLocalHistory = !all && since + APPLE_EPOCH < oldest;
const fallback = 'Check Messages on the iPhone, or Photos if you are looking for a saved image.';
const emptyWindow = hasUndatedMessages
  ? 'This Mac holds no dated messages in the requested window.'
  : 'This Mac holds no messages in the requested window.';
let coverageNote: string | undefined;
if (hasUndatedMessages && !oldestOnMac) {
  coverageNote = `This Mac has messages for this search scope, but none have usable dates. ${fallback}`;
} else if (!oldestOnMac) {
  coverageNote = `This Mac holds no Messages history for this search scope. ${fallback}`;
} else if (earlierThanLocalHistory) {
  coverageNote = `The earliest dated message this Mac holds for this search scope is ${oldestOnMac}.`
    + (hasLocalMessages ? '' : ` ${emptyWindow}`)
    + ` ${fallback}`;
} else if (!hasLocalMessages) {
  coverageNote = `${emptyWindow} ${fallback}`;
} else if (!(tapbacks ? metadata.length : shown.length)) {
  coverageNote = 'This Mac holds messages in the requested window. None matched the search and could be shown.';
}

{
  // Record even a no-match historical read. The log contains the scope and counts, never text.
  try { recordMessagesRead({ event: withheldTotal || Object.keys(codesShown).length ? 'messages_withheld' : 'messages_read',
    cwd: process.cwd(), with: withWhom, chatGuid: selectedChatGuid, q: query,
    from: historical ? from : null, before: historical ? before : null, days: historical || all ? null : days, all,
    limit, shown: tapbacks ? metadata.length : shown.length, withheld: counts, codesShown,
    ...(tapbacks ? { tapbacks: true } : {}), codeRuleUnavailable: !!codeRuleUnavailable }); }
  catch (error) { console.error(agentJson({ event: 'messages_read_log_failed', error: String(error) })); }
}
const localHistory = { oldestOnMac, newestOnMac, hasMessagesInWindow: hasLocalMessages, hasUndatedMessages, note: coverageNote };
const window = { days: historical || all ? null : days, all, from: historical ? from : null, before: historical ? before : null,
  limit, newestFirst: true, truncated: stoppedBefore !== null, olderThanThisNotRead: stoppedBefore ? iso(stoppedBefore.at) : null };
console.log(agentJson(reactionRead ? {
  messages: metadata.map(message => ({
    ...message,
    tapbacks: [...(message.id ? reactionRead.bySource.get(message.id.toLowerCase())?.values() ?? [] : [])]
      .map(reaction => ({ ...reaction, by: 'tejas', at: iso(reaction.at) })),
  })),
  withheldCount: withheldTotal,
  localHistory,
  window,
  reactionCoverage: {
    supported: reactionRead.supported,
    unlinkedEvents: reactionRead.unlinked,
    observedAt: iso(now),
    note: 'Retained rows on this Mac only. An empty Tapback list establishes no supported observation. iCloud sync and missing events are unknown.',
  },
} : {
  messages: shown,
  chats,
  withheld,
  withheldCount: withheldTotal,
  withheldByKind: counts,
  withheldNote: withheldTotal
    ? 'Codes, reset texts and sign-in links for his money and identity accounts (and any site on his hide list) are never shown to agents. Only their sender, time and kind are listed'
      + (withheldTotal > withheld.length ? `, the newest ${withheld.length} of ${withheldTotal}.` : '.')
    : undefined,
  codesShownNote: Object.keys(codesShown).length
    ? 'Login codes from ordinary sites, or sites on his allow list, are shown so agents can sign in for him; each carries codeShown with the site and rule.'
    : undefined,
  codeRuleUnavailable: codeRuleUnavailable ?? undefined,
  localHistory,
  window,
}, null, 1));
