import type { Database } from 'bun:sqlite';
import { publishProviderFreeNotice } from './provider-free-notice';

/** A typed fact from the paired Mac, never caller-supplied text, paths or commands. */
export function receiveMacDiskWarning(db: Database, value: unknown, verifiedPeer: boolean) {
  if (!verifiedPeer) throw new Error('Mac disk warnings require an authenticated peer.');
  const input = value as { episode?: unknown; freeBytes?: unknown; recovered?: unknown;
    urgentCrossing?: unknown; observedFreeBytes?: unknown } | null;
  if (!input || typeof input !== 'object' || Array.isArray(input)
      || Object.keys(input).some(key => !['episode', 'freeBytes', 'recovered', 'urgentCrossing', 'observedFreeBytes'].includes(key))
      || !Number.isSafeInteger(input.episode) || (input.episode as number) < 1
      || !Number.isSafeInteger(input.freeBytes) || (input.freeBytes as number) < 0 || typeof input.recovered !== 'boolean')
    throw new Error('Mac disk warnings require a positive episode and nonnegative freeBytes.');
  const key = `mac-disk-low:${input.episode}`;
  if ('urgentCrossing' in input || 'observedFreeBytes' in input) {
    const {urgentCrossing, observedFreeBytes} = input;
    if (typeof urgentCrossing !== 'number' || !Number.isSafeInteger(urgentCrossing) || urgentCrossing < 1
        || typeof observedFreeBytes !== 'number' || !Number.isSafeInteger(observedFreeBytes) || observedFreeBytes < 0)
      throw new Error('Urgent Mac disk warnings require a positive crossing and nonnegative observed freeBytes.');
    const urgentKey = `mac-disk-urgent:${input.episode}:${urgentCrossing}`;
    const observed = (observedFreeBytes / 1024 ** 3).toFixed(1);
    const latest = ((input.freeBytes as number) / 1024 ** 3).toFixed(1);
    const text = input.recovered
      ? `Earlier urgent Mac disk warning\n\nYour Mac fell to ${observed} GiB free before recovering. The latest reading is ${latest} GiB free.`
      : `Mac disk space is critically low\n\nYour Mac fell to ${observed} GiB free. The latest reading is ${latest} GiB free. Builds and macOS swap can use the remaining space quickly.`;
    const inserted = publishProviderFreeNotice(db, { key: urgentKey, text, kind: 'requested_mac_disk_warning',
      payload: { key: urgentKey, machine: 'mac', ...input } });
    return { status: inserted ? 'recorded' : 'duplicate', key: urgentKey };
  }
  const text = `${input.recovered ? 'Earlier Mac disk warning' : 'Mac disk space ran low'}\n\n`
    + (input.recovered ? 'This earlier low-space episode ended. ' : 'There is less room for swap, builds and downloads. ')
    + `The latest reading is ${((input.freeBytes as number) / 1024 ** 3).toFixed(1)} GiB free. `
    + 'Concierge is checking its own logs and finished work automatically; '
    + 'your personal libraries, Downloads and unrelated caches stay yours. This warning appears once for this low-space episode.';
  const inserted = publishProviderFreeNotice(db, { key, text, kind: 'requested_mac_disk_warning',
    payload: { key, machine: 'mac', freeBytes: input.freeBytes, episode: input.episode, recovered: input.recovered } });
  return { status: inserted ? 'recorded' : 'duplicate', key };
}
