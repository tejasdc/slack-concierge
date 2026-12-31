import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { release, tmpdir } from "node:os";
import { join } from "node:path";
import { ScreenshotRefusal, takeLocalScreenshot } from "./local-screenshot";
import { LocalCaptureState, localCaptureId } from "./local-capture-state";
import { log } from "./log";
import { macVoiceObserver, type RecordingEndDetails, type RecordingEndReason } from "./mac-voice-observer";
import { speechEngine } from "./speech-engine";
import { transcribeWholeRecording } from "./transcription";

/**
 * Words while he talks, for Thinkering in a browser on this Mac. The page sends each two-second
 * piece of its recording here as it is saved, on this Mac's loopback address, and gets the words
 * back the moment he stops. The recording never leaves the Mac to become words.
 *
 * This is the same contract the iPhone app gives the page (`window.thnk.native.speech`: begin,
 * append, finish, cancel, transcribe), so Thinkering treats a Mac with Concierge like a phone with
 * the app. Custody is unchanged: the page still uploads the recording to the owner that holds it,
 * and files these words beside it as a device transcript. Any failure here makes the page fall
 * back to server transcription, so this can only make dictation faster, never lose it.
 *
 * The page is https://thnkr.ing. Chrome 153 reaches http on 127.0.0.1 once the site holds
 * Chrome's local-network permission (one prompt). Safari never does: WebKit 26 blocks an https
 * page's requests to http loopback as mixed content, while the same request from an http page
 * succeeds (checked September 21, 2026, in the system WebKit). So the same routes are also served
 * over https on 127.0.0.1, with a certificate for that address alone that install-mac.sh creates
 * and asks macOS to trust once. Only the configured origins are answered.
 */
const ORIGINS = new Set((process.env.CONCIERGE_SPEECH_ORIGINS || "https://thnkr.ing").split(",").map((origin) => origin.trim()).filter(Boolean));
const IDLE_MS = 10 * 60_000;
const TLS_DIR = `${process.env.CONCIERGE_STATE_DIR || ""}/speech/tls`;
const ENGINE = "apple.SpeechTranscriber";
const ENGINE_VERSION = `darwin ${release()}`;

type Recording = { stream: string; started: Promise<void>; decoder: ChildProcessWithoutNullStreams; decoded: Promise<number>; ended: boolean; remainder: Buffer; frames: number; touchedAt: number; startedAt: number };
const recordings = new Map<string, Recording>();
let finishing = 0;
let wholeTranscriptions = 0;
const localCapture = new LocalCaptureState();

class SpeechRefusal extends Error {
  constructor(readonly code: string, readonly status: number) { super(code); }
}

// The page's recorder produces WebM/Opus (Chrome) or fragmented MP4 (Safari); ffmpeg decodes
// either as it arrives and hands 16 kHz samples to the engine, which transcribes as they come.
// Registered before the engine answers, so a piece that arrives while it starts waits for it.
async function begin(id: string, mode?: unknown, pageSessionId?: unknown) {
  const existing = recordings.get(id);
  if (existing) return existing.started;
  const stream = `live-${randomUUID()}`;
  const started = speechEngine.beginStream(stream);
  const decoder = spawn("ffmpeg", ["-loglevel", "error", "-i", "pipe:0", "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1"], { stdio: ["pipe", "pipe", "pipe"] });
  const recording: Recording = { stream, started, decoder, decoded: Promise.resolve(0), ended: false, remainder: Buffer.alloc(0), frames: 0, touchedAt: Date.now(), startedAt: Date.now() };
  decoder.stdout.on("data", (chunk: Buffer) => {
    // The engine takes whole samples; a piece that ends mid-sample carries the rest forward.
    const bytes = Buffer.concat([recording.remainder, chunk]);
    const whole = bytes.length - (bytes.length % 4);
    recording.remainder = bytes.subarray(whole);
    if (!whole) return;
    recording.frames += whole / 4;
    try { speechEngine.appendStream(stream, bytes.subarray(0, whole)); } catch { /* finishing reports the lost stream */ }
  });
  decoder.stderr.resume();
  decoder.stdin.on("error", () => {});
  recording.decoded = new Promise((resolve) => { decoder.on("close", (code) => { recording.ended = true; resolve(code ?? 1); }); decoder.on("error", () => { recording.ended = true; resolve(1); }); });
  recordings.set(id, recording);
  macVoiceObserver.begin(id, mode, pageSessionId, recordings.size - 1);
  try { await started; } catch (error) { cancel(id, "engine_start_failed"); throw error; }
}

// A decoder that stopped while the page was still recording would otherwise take every later piece
// and answer every read with no words, so the page kept showing "Listening" while nothing he said
// arrived (thnkr.ing report 5d05977f, 2026-11-04, after a paused Safari recording resumed). Saying
// so lets the page start a fresh recording here and keep going.
function live(id: string) {
  const recording = recordings.get(id);
  if (!recording) throw new SpeechRefusal("SPEECH_UNKNOWN_RECORDING", 404);
  if (recording.ended) {
    log("warn", "live_speech_decoder_ended", { audio_ms: Math.round(recording.frames / 16) });
    cancel(id, "decoder_ended");
    throw new SpeechRefusal("SPEECH_DECODER_ENDED", 409);
  }
  return recording;
}

async function append(id: string, audio: Buffer) {
  const recording = live(id);
  recording.touchedAt = Date.now();
  await recording.started;
  recording.decoder.stdin.write(audio);
}

async function drain(id: string, cursor: number) {
  const recording = live(id);
  if (!Number.isSafeInteger(cursor) || cursor < 0) throw new SpeechRefusal("SPEECH_INVALID_CURSOR", 400);
  recording.touchedAt = Date.now();
  await recording.started;
  // `partial` is Apple's still-changing guess at what follows the last final segment, so a spoken
  // command can act about a second sooner; it never enters `segments` or the finished text.
  return await speechEngine.drainStream(recording.stream, cursor);
}

async function finish(id: string) {
  const recording = recordings.get(id);
  if (!recording) throw new SpeechRefusal("SPEECH_UNKNOWN_RECORDING", 404);
  recordings.delete(id);
  macVoiceObserver.end(id, endDetails(recording, "page_finish"));
  finishing++;
  try {
    const stopped = Date.now();
    await recording.started.catch(() => { throw new SpeechRefusal("SPEECH_UNKNOWN_RECORDING", 404); });
    recording.decoder.stdin.end();
    // An undecodable live recording is answered as unknown, so the page hands over the whole file.
    if (await recording.decoded !== 0) { speechEngine.cancelStream(recording.stream); throw new SpeechRefusal("SPEECH_UNKNOWN_RECORDING", 404); }
    const result = await speechEngine.finishStream(recording.stream).catch((error: unknown) => {
      log("warn", "live_transcription_failed", { engine: speechEngine.name, reason: error instanceof Error ? error.message.slice(0, 120) : "unknown" });
      throw new SpeechRefusal("SPEECH_UNKNOWN_RECORDING", 404);
    });
    const text = result.text.trim();
    const durationMs = Math.round(recording.frames / 16);
    log("info", "live_audio_transcribed", { engine: speechEngine.name, audio_ms: durationMs, pieces: result.chunks, after_stop_ms: Date.now() - stopped, engine_finish_ms: result.computeMs, text_chars: text.length });
    return { text, engine: ENGINE, engineVersion: ENGINE_VERSION, durationMs, remainingSegments: result.remainingSegments ?? [] };
  } finally { finishing--; }
}

function endDetails(recording: Recording, reason: RecordingEndReason): RecordingEndDetails {
  return { reason, lastPageContactAt: recording.touchedAt, audioMs: recording.frames / 16 };
}

// Only a successful finish was logged, so a recording that ended any other way left no trace in
// the speech log (event 2b119974, 2026-12-31). Each cancel now says why, without words or audio.
function cancel(id: string, reason: Exclude<RecordingEndReason, "page_finish">) {
  const recording = recordings.get(id);
  if (!recording) return;
  recordings.delete(id);
  const details = endDetails(recording, reason);
  macVoiceObserver.end(id, details);
  log("info", "live_recording_cancelled", { reason, audio_ms: Math.round(details.audioMs), since_page_contact_ms: Date.now() - recording.touchedAt });
  recording.decoder.kill("SIGKILL");
  speechEngine.cancelStream(recording.stream);
}

// A retry, or a recording the page did not follow live, arrives whole and takes the ordinary path.
async function transcribeWhole(audio: Buffer, type: string) {
  wholeTranscriptions++;
  try {
    const directory = await mkdtemp(join(tmpdir(), "concierge-live-voice-"));
    try {
      const path = join(directory, `recording.${type.includes("mp4") ? "m4a" : type.includes("ogg") ? "ogg" : "webm"}`);
      await writeFile(path, audio, { mode: 0o600 });
      const result = await transcribeWholeRecording({ id: `local-${randomUUID()}`, path });
      return { text: result.text, engine: ENGINE, engineVersion: ENGINE_VERSION, durationMs: result.audioMs ?? 0 };
    } finally { await rm(directory, { recursive: true, force: true }); }
  } finally { wholeTranscriptions--; }
}

const recordingId = (value: string | undefined) => {
  if (!value || !/^[\w.:-]{1,128}$/.test(value)) throw new SpeechRefusal("SPEECH_BAD_REQUEST", 400);
  return value;
};

async function handle(request: Request): Promise<Response> {
  const parts = new URL(request.url).pathname.split("/").filter(Boolean);
  const origin = request.headers.get("origin") ?? "";
  if (parts[0] === "capture" && parts[1] === "v1" && parts[2] === "state" && parts.length === 3 && request.method === "POST") {
    // Browser requests carry Origin. Only a native process on this Mac may publish the helper's
    // bounded state; pages can observe it through the origin-checked routes below.
    if (origin) return new Response(null, { status: 403 });
    try {
      const body = (await request.json().catch(() => ({}))) as { active?: unknown; captureId?: unknown; leaseMs?: unknown; sentAt?: unknown };
      if (typeof body.active !== "boolean") throw new Error("CAPTURE_INVALID_ACTIVE");
      if (typeof body.leaseMs !== "number") throw new Error("CAPTURE_INVALID_LEASE");
      if (typeof body.sentAt !== "number") throw new Error("CAPTURE_INVALID_SENT_AT");
      const result = localCapture.update({
        active: body.active,
        captureId: localCaptureId(body.captureId),
        leaseMs: body.leaseMs,
        sentAt: body.sentAt,
      });
      return Response.json({ accepted: result.accepted, ...result.state }, { headers: { "cache-control": "no-store" } });
    } catch (error) {
      return Response.json({ error: error instanceof Error ? error.message : "CAPTURE_BAD_REQUEST" }, { status: 400, headers: { "cache-control": "no-store" } });
    }
  }
  if (!ORIGINS.has(origin)) return new Response(null, { status: 403 });
  const cors = { "access-control-allow-origin": origin, "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "content-type", "access-control-allow-private-network": "true", "access-control-max-age": "600", vary: "origin" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (parts[0] === "capture" && parts[1] === "v1" && parts.length === 3) {
    if (request.method === "GET" && parts[2] === "status") return Response.json(localCapture.snapshot(), { headers: { ...cors, "cache-control": "no-store" } });
    if (request.method === "GET" && parts[2] === "events") return new Response(localCapture.events(), { headers: { ...cors, "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
    return Response.json({ error: "CAPTURE_NOT_FOUND" }, { status: 404, headers: cors });
  }
  if (parts[0] === "screen" && parts[1] === "v1") return screenshotRoute(request, parts, cors);
  try {
    if (parts[0] !== "speech" || parts[1] !== "v1") throw new SpeechRefusal("SPEECH_NOT_FOUND", 404);
    let result: unknown;
    if (request.method === "GET" && parts[2] === "observer" && parts[3] === "status" && parts.length === 4) {
      const observer = macVoiceObserver.status();
      result = { ...observer, activeRecordings: recordings.size, activeOperations: recordings.size + finishing + wholeTranscriptions + observer.pendingWrites };
    } else if (request.method === "GET" && parts[2] === "status" && parts.length === 3) {
      // Which address a page reached, so a browser that never uses live dictation can be told
      // apart from one whose check never arrived.
      log("info", "live_speech_probe", { scheme: new URL(request.url).protocol.replace(":", ""), user_agent: (request.headers.get("user-agent") ?? "").slice(0, 160) });
      if (!speechEngine.installed()) throw new SpeechRefusal("SPEECH_UNAVAILABLE", 503);
      result = { version: 1, engine: ENGINE, engineVersion: ENGINE_VERSION };
    } else if (request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { audio?: unknown; type?: unknown; cursor?: unknown; mode?: unknown; pageSessionId?: unknown };
      const audio = () => { if (typeof body.audio !== "string" || !body.audio) throw new SpeechRefusal("SPEECH_BAD_REQUEST", 400); return Buffer.from(body.audio, "base64"); };
      if (parts[2] === "transcriptions" && parts.length === 3) result = await transcribeWhole(audio(), typeof body.type === "string" ? body.type : "");
      else if (parts[2] === "recordings" && parts.length === 5) {
        const id = recordingId(parts[3]);
        if (parts[4] === "begin") { await begin(id, body.mode, body.pageSessionId); result = { ok: true }; }
        else if (parts[4] === "append") { await append(id, audio()); result = { ok: true }; }
        else if (parts[4] === "drain") result = await drain(id, Number(body.cursor ?? 0));
        else if (parts[4] === "finish") result = await finish(id);
        else if (parts[4] === "cancel") { cancel(id, "page_cancel"); result = { ok: true }; }
        else throw new SpeechRefusal("SPEECH_NOT_FOUND", 404);
      } else throw new SpeechRefusal("SPEECH_NOT_FOUND", 404);
    } else throw new SpeechRefusal("SPEECH_NOT_FOUND", 404);
    return Response.json(result, { headers: cors });
  } catch (error) {
    const refusal = error instanceof SpeechRefusal ? error : new SpeechRefusal("SPEECH_FAILED", 500);
    return Response.json({ error: refusal.code }, { status: refusal.status, headers: cors });
  }
}

// A bug report's screenshot taken on this Mac (local-screenshot.ts). The picture comes back as its
// own bytes; anything else is a small JSON answer, so the page tells them apart by content type.
async function screenshotRoute(request: Request, parts: string[], cors: Record<string, string>): Promise<Response> {
  try {
    if (request.method === "GET" && parts[2] === "status" && parts.length === 3) return Response.json({ version: 1 }, { headers: cors });
    if (request.method !== "POST" || parts[2] !== "shots" || parts.length !== 3) throw new ScreenshotRefusal("SCREENSHOT_NOT_FOUND", 404);
    const body = (await request.json().catch(() => ({}))) as { kind?: unknown };
    const shot = await takeLocalScreenshot(body.kind === "screen" ? "screen" : "area", request.signal);
    if ("png" in shot) return new Response(shot.png, { headers: { ...cors, "content-type": "image/png", "cache-control": "no-store" } });
    return Response.json(shot, { headers: cors });
  } catch (error) {
    const refusal = error instanceof ScreenshotRefusal ? error : new ScreenshotRefusal("SCREENSHOT_FAILED", 500);
    return Response.json({ error: refusal.code }, { status: refusal.status, headers: cors });
  }
}

/** Starts the loopback listeners on a Mac with Apple's engine: http on 8790, https on the next port when a certificate exists. */
export function startLiveSpeechListener() {
  const listen = process.env.CONCIERGE_SPEECH_LISTEN ?? (process.platform === "darwin" ? "127.0.0.1:8790" : "");
  if (!listen || speechEngine.name !== "apple") return null;
  const match = listen.match(/^(127\.0\.0\.1|localhost):(\d{2,5})$/);
  if (!match) throw new Error("CONCIERGE_SPEECH_LISTEN must be a loopback host:port; the page on this Mac is its only caller.");
  const options = { hostname: match[1], idleTimeout: 60, maxRequestBodySize: 64 * 1024 * 1024, fetch: handle };
  const servers = [Bun.serve({ ...options, port: Number(match[2]) })];
  if (existsSync(`${TLS_DIR}/cert.pem`) && existsSync(`${TLS_DIR}/key.pem`)) {
    servers.push(Bun.serve({ ...options, port: Number(match[2]) + 1, tls: { cert: Bun.file(`${TLS_DIR}/cert.pem`), key: Bun.file(`${TLS_DIR}/key.pem`) } }));
  }
  // A page closed mid-recording never finishes; its stream is dropped rather than held forever.
  const sweep = setInterval(() => { for (const [id, recording] of recordings) if (Date.now() - recording.touchedAt > IDLE_MS) cancel(id, "idle_sweep"); }, 60_000);
  sweep.unref?.();
  macVoiceObserver.start();
  log("info", "live_speech_listener_online", { hostname: match[1], port: Number(match[2]), https_port: servers[1] ? Number(match[2]) + 1 : null, origins: [...ORIGINS] });
  return { stop: async () => { clearInterval(sweep); for (const id of [...recordings.keys()]) cancel(id, "listener_stopped"); await macVoiceObserver.stop(); localCapture.close(); for (const server of servers) await server.stop(true); } };
}

export const handleLiveSpeechRequest = handle;
