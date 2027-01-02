/**
 * Whether a Pebble ring note reached the server late, and whether its `recordedAt` can be read as
 * when he spoke it. Shared by the Inbox door label, the Inbox agent's input and the attribution
 * reader, so all three say the same thing about one note.
 *
 * Pebble's app sends `recordedAt` as the ring's button-press time, but falls back to the moment
 * the phone took the recording off the ring when the ring's transfer lacks it (upstream
 * `RecordingProcessingQueue.handleRecording`: `buttonPressed ?: task.created`). On 2027-01-01
 * seven notes the ring had held since before the Dec 31 party arrived within 42 seconds, each
 * stamped 1–5 seconds before it reached us, so the two-minute late check never fired and agents
 * acted on day-old requests as new.
 */

/** A note normally reaches ingress 25–90 seconds after the ring's press time. */
export const SLOW_PEBBLE_ARRIVAL_MS = 2 * 60_000;

/**
 * Four words a second (240 a minute) is faster than anyone sustains speech. A webhook cannot be
 * sent before the speaking ends, so a timestamp closer to arrival than the words take to say at
 * that rate is not the press time. A physical lower bound, not a tuned delay.
 */
const FASTEST_SPEECH_WORDS_PER_SECOND = 4;

export function ringTimeCanBePressTime(words: number, receivedAfterRecordedMs: number): boolean {
  return receivedAfterRecordedMs >= (words / FASTEST_SPEECH_WORDS_PER_SECOND) * 1000;
}

type PebbleSource = { kind?: unknown; recordedAt?: unknown; metadata?: unknown } | undefined;
export type PebbleArrival =
  | { kind: "late"; recordedAtMs: number; waitMs: number }
  | { kind: "time-unknown"; arrivedAtMs: number };

const ownerTime = (acceptedAt: string) => Date.parse(acceptedAt.includes("T") ? acceptedAt : acceptedAt.replace(" ", "T") + "Z");

export function pebbleArrival(source: PebbleSource, acceptedAt: string): PebbleArrival | null {
  if (source?.kind !== "pebble" || typeof source.recordedAt !== "string") return null;
  const recorded = Date.parse(source.recordedAt), arrived = ownerTime(acceptedAt);
  if (!Number.isFinite(recorded) || !Number.isFinite(arrived)) return null;
  const metadata = source.metadata as { spokenTime?: unknown } | undefined;
  if (metadata?.spokenTime === "unknown") return { kind: "time-unknown", arrivedAtMs: arrived };
  const wait = arrived - recorded;
  return wait > SLOW_PEBBLE_ARRIVAL_MS ? { kind: "late", recordedAtMs: recorded, waitMs: wait } : null;
}

export const minutesText = (ms: number) => {
  const minutes = Math.round(ms / 60_000);
  return minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} min`;
};

/** The door beside his name on a Pebble note, so a burst of old notes reads as the ring catching up. */
export function pebbleDoor(source: PebbleSource, acceptedAt: string, time: (ms: number) => string): string {
  const arrival = pebbleArrival(source, acceptedAt);
  if (!arrival) return "Pebble";
  return arrival.kind === "late"
    ? `Pebble · recorded ${time(arrival.recordedAtMs)}, reached the server ${minutesText(arrival.waitMs)} later`
    : `Pebble · held on the ring, spoken some time before ${time(arrival.arrivedAtMs)}`;
}

/** The line the Inbox agent reads before a late Pebble note, or "" for a prompt one. */
export function pebbleArrivalPrompt(source: PebbleSource, acceptedAt: string): string {
  const arrival = pebbleArrival(source, acceptedAt);
  if (!arrival) return "";
  return arrival.kind === "late"
    ? `Arrived late: this note reached the server ${minutesText(arrival.waitMs)} after he recorded it. The wait happened before his phone sent it, not in the Inbox; he cannot tell that from his side.\n`
    : "Arrived late, time spoken unknown: the ring held this recording and sent it without the time he pressed the button (its words take longer to say than the gap between its timestamp and its arrival). It may be hours or days old. Check that what it asks is still current before acting on it, and tell him it arrived late when you answer it.\n";
}
