import toml from "@iarna/toml";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { once } from "node:events";
import { basename, join, resolve } from "node:path";
import { createCaptureEvent, getCaptureEvent, type CaptureEventRow, type CaptureSource } from "./capture-state";
import { captureAttachmentSnapshot, retainedCaptureAttachments, type CaptureAttachment } from "./capture-attachments";
import { createCaptureQueueRequestHandler, startCaptureQueueServer, type CaptureQueueServerConfig } from "./capture-queue-api";
import { recoverHumanCommands } from "./human-command-state";
import { errorFields, log } from "./log";
import { retryTransientDatabaseOperation } from "./database-retry";
import { DEPLOYMENT_EVENT_PATH } from "./deployment-event-ingress";
import { createGrafanaWebhookHandler, grafanaBearer, grafanaEnvelope, GRAFANA_ALERT_PATH } from "./grafana-webhook";
import {
  createGitHubDeploymentWebhookHandler,
  GITHUB_DEPLOYMENT_WEBHOOK_PATH,
  type GitHubDeploymentPush,
} from "./github-deployment-webhook";
import { correctPebbleText } from "./pebble-correction";
import { ringTimeCanBePressTime, SLOW_PEBBLE_ARRIVAL_MS } from "./pebble-arrival";

const DEFAULT_CONFIG_PATH = "/etc/concierge/capture-routes.toml";
const MAX_SLACK_MESSAGE_CHARACTERS = 40_000;

type CaptureAdapterName = "pebble-index" | "raw-body" | "thinkering";
type CaptureDeliveryDestinationConfig = SlackCaptureDestinationConfig | JournalCaptureDestinationConfig | { type: "session" };
type CaptureDestinationConfig = CaptureDeliveryDestinationConfig | DirectoryCaptureDestinationConfig;

interface CaptureServerConfig {
  host: string;
  port: number;
  healthPath: string;
  maxRequestBodyBytes: number;
}

interface CaptureAuthConfig {
  header: string;
  scheme: string;
  token: string;
}

export interface SlackCaptureDestinationConfig {
  type: "slack";
  channelId: string;
}

export interface DirectoryCaptureDestinationConfig {
  type: "directory";
  directory: string;
  filenamePrefix: string;
}

export interface JournalCaptureDestinationConfig {
  type: "journal";
  sink: string;
}

export interface CaptureTriggerDestinationConfig {
  sourceTrigger: string;
  sourceWebhookVersion: string;
  destination: CaptureDeliveryDestinationConfig;
}

export interface CaptureRouteConfig {
  id: string;
  path: string;
  label: string;
  adapter: CaptureAdapterName;
  maxBodyBytes: number;
  auth: CaptureAuthConfig;
  destination: CaptureDestinationConfig;
  triggerDestinations?: CaptureTriggerDestinationConfig[];
  bugReportChannel?: string;
}

export interface CaptureIngressConfig {
  server: CaptureServerConfig;
  queue: CaptureQueueServerConfig;
  routes: CaptureRouteConfig[];
}

export interface TextCapture {
  kind: "text";
  eventId: string;
  routeId: string;
  label: string;
  text: string;
  attachments?: CaptureAttachment[];
  sourceEventId?: string;
  recordedAtMs: number;
  client: string;
  urgency?: 'data-loss' | 'medication';
  holdForReview?: boolean;
  sourceTrigger: string | null;
  sourceWebhookVersion: string | null;
  /** The ring sent a timestamp that cannot be when he pressed the button (pebble-arrival.ts). */
  spokenTimeUnknown?: true;
  /** An agent testing this path, named by its own accepted input and run; recorded as that agent. */
  agentSource?: { inputId: string; runId: string };
}

export interface BinaryCapture {
  kind: "binary";
  eventId: string;
  routeId: string;
  temporaryPath: string;
  sizeBytes: number;
  contentType: string;
  receivedAtMs: number;
}

export type Capture = TextCapture | BinaryCapture;

export interface CaptureAcceptance {
  eventId: string;
  duplicate: boolean;
  status: "stored" | "queued" | "delivered" | "parked";
  filename?: string;
  bytes?: number;
  sourceTrigger?: string | null;
  sourceWebhookVersion?: string | null;
  destinationKind?: "slack" | "journal" | "session";
  terminalReceipt?: string | null;
  sessionId?: string | null;
}

export interface CaptureServices {
  accept(route: CaptureRouteConfig, capture: Capture): Promise<CaptureAcceptance>;
}

export interface CaptureRequestDependencies {
  createRawBodyWriter?: typeof createWriteStream;
  forwardDeploymentPush?(push: GitHubDeploymentPush): Promise<void>;
  logRequest?: typeof log;
}

export interface ProductionCaptureDependencies {
  beforePersistence?: (eventId?: string) => void;
}

class CaptureRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(`Capture config requires ${name}.`);
  return value.trim();
}

function positiveInteger(value: unknown, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`Capture config ${name} must be a positive integer.`);
  return parsed;
}

function safeFilenameComponent(value: unknown, name: string): string {
  const component = requiredString(value, name);
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(component)) {
    throw new Error(`Capture config ${name} must be a safe filename component.`);
  }
  return component;
}

function deliveryDestination(value: any, name: string): CaptureDeliveryDestinationConfig {
  if (value?.type === "session") return { type: "session" };
  if (value?.type === "slack") {
    return {
      type: "slack",
      channelId: requiredString(value.channel_id, `${name}.channel_id`),
    };
  }
  if (value?.type === "journal") {
    return {
      type: "journal",
      sink: safeFilenameComponent(value.sink, `${name}.sink`),
    };
  }
  throw new Error(`Unsupported capture delivery destination: ${String(value?.type)}`);
}

function secureSecret(path: string, credentialDirectory: string): string {
  const directory = lstatSync(credentialDirectory);
  if (!directory.isDirectory()) throw new Error(`Systemd credential directory is not a directory: ${credentialDirectory}`);
  const directoryMode = directory.mode & 0o777;
  if (directoryMode !== 0o500 && directoryMode !== 0o550) {
    throw new Error(`Systemd credential directory must have permission mode 0500 or 0550: ${credentialDirectory}`);
  }
  const absolutePath = resolve(path);
  const file = lstatSync(absolutePath);
  if (!file.isFile()) throw new Error(`Capture secret is not a file: ${absolutePath}`);
  const fileMode = file.mode & 0o777;
  if (fileMode !== 0o400 && fileMode !== 0o440) {
    throw new Error(`Systemd credential must have permission mode 0400 or 0440: ${absolutePath}`);
  }
  const secret = readFileSync(absolutePath, "utf8").trim();
  if (secret.length < 24) throw new Error(`Capture secret is too short: ${absolutePath}`);
  return secret;
}

function credentialSecret(name: unknown, field: string): string {
  const credentialName = requiredString(name, field);
  if (!/^[A-Za-z0-9_.-]+$/.test(credentialName)) throw new Error(`Invalid systemd credential name: ${credentialName}`);
  const credentialDirectory = process.env.CREDENTIALS_DIRECTORY;
  if (!credentialDirectory) throw new Error(`CREDENTIALS_DIRECTORY is required for ${field}.`);
  return secureSecret(join(credentialDirectory, credentialName), credentialDirectory);
}

export function loadCaptureIngressConfig(path = process.env.CONCIERGE_CAPTURE_CONFIG || DEFAULT_CONFIG_PATH): CaptureIngressConfig {
  const parsed: any = toml.parse(readFileSync(path, "utf8"));
  const server = parsed.server || {};
  const queue = parsed.queue || {};
  const routes = Array.isArray(parsed.routes) ? parsed.routes : [];
  if (routes.length === 0) throw new Error("Capture config must define at least one [[routes]] entry.");

  const configuredRoutes: CaptureRouteConfig[] = routes.map((route: any, index: number) => {
    const name = `routes[${index}]`;
    const adapter = requiredString(route.adapter, `${name}.adapter`) as CaptureAdapterName;
    if (adapter !== "pebble-index" && adapter !== "raw-body" && adapter !== "thinkering") {
      throw new Error(`Unsupported capture adapter: ${adapter}`);
    }
    const pathValue = requiredString(route.path, `${name}.path`);
    if (!pathValue.startsWith("/") || pathValue.includes("?") || pathValue.includes("#")) {
      throw new Error(`Capture route path must be an absolute URL path: ${pathValue}`);
    }
    const destination = route.destination || {};
    let configuredDestination: CaptureDestinationConfig;
    if (destination.type === "slack" || destination.type === "journal" || destination.type === "session") {
      configuredDestination = deliveryDestination(destination, `${name}.destination`);
    } else if (destination.type === "directory") {
      configuredDestination = {
        type: "directory",
        directory: resolve(requiredString(destination.directory, `${name}.destination.directory`)),
        filenamePrefix: safeFilenameComponent(destination.filename_prefix || route.id, `${name}.destination.filename_prefix`),
      };
    } else {
      throw new Error(`Unsupported capture destination: ${String(destination.type)}`);
    }
    const triggerEntries = route.trigger_destinations === undefined
      ? []
      : Array.isArray(route.trigger_destinations)
        ? route.trigger_destinations
        : (() => { throw new Error(`Capture config ${name}.trigger_destinations must be an array.`); })();
    const triggerDestinations = triggerEntries.map((entry: any, triggerIndex: number) => {
      const triggerName = `${name}.trigger_destinations[${triggerIndex}]`;
      return {
        sourceTrigger: safeFilenameComponent(entry.trigger, `${triggerName}.trigger`),
        sourceWebhookVersion: safeFilenameComponent(entry.webhook_version, `${triggerName}.webhook_version`),
        destination: deliveryDestination(entry.destination, `${triggerName}.destination`),
      };
    });
    if (new Set(triggerDestinations.map((entry) => entry.sourceTrigger)).size !== triggerDestinations.length) {
      throw new Error(`Capture route ${requiredString(route.id, `${name}.id`)} has duplicate trigger destinations.`);
    }
    return {
      id: requiredString(route.id, `${name}.id`),
      path: pathValue,
      label: requiredString(route.label || route.id, `${name}.label`),
      adapter,
      maxBodyBytes: positiveInteger(route.max_body_bytes, `${name}.max_body_bytes`),
      auth: {
        header: requiredString(route.auth_header || "Authorization", `${name}.auth_header`),
        scheme: typeof route.auth_scheme === "string" ? route.auth_scheme.trim() : "Bearer",
        token: credentialSecret(route.auth_token_credential, `${name}.auth_token_credential`),
      },
      // The immutable deploy controller can supply pre-cutover configuration once.
      // New text captures are native; retained rows still own their old destinations.
      destination: adapter === "raw-body" ? configuredDestination : { type: "session" as const },
      triggerDestinations: adapter === "raw-body" ? triggerDestinations : [],
      ...(route.bug_report_channel === undefined ? {} : {
        bugReportChannel: requiredString(route.bug_report_channel, `${name}.bug_report_channel`),
      }),
    };
  });

  const paths = new Set<string>();
  const ids = new Set<string>();
  for (const route of configuredRoutes) {
    if (paths.has(route.path)) throw new Error(`Duplicate capture route path: ${route.path}`);
    if (ids.has(route.id)) throw new Error(`Duplicate capture route id: ${route.id}`);
    paths.add(route.path);
    ids.add(route.id);
    if (route.bugReportChannel && (route.adapter !== "thinkering" || !/^C[A-Z0-9]+$/.test(route.bugReportChannel))) {
      throw new Error("Bug reports require a configured Thinkering channel destination.");
    }
    if ((route.adapter === "thinkering" || route.id === "thinkering")
        && (route.adapter !== "thinkering" || route.id !== "thinkering"
          || !["slack", "session"].includes(route.destination.type) || (route.triggerDestinations?.length || 0) > 0)) {
      throw new Error("Thinkering requires its reserved route identity, a session destination, and no trigger destinations.");
    }
    if (route.adapter === "pebble-index" && !["slack", "session"].includes(route.destination.type)) {
      throw new Error(`Pebble Index route ${route.id} requires a default session destination.`);
    }
    if (route.adapter === "raw-body" && route.destination.type !== "directory") {
      throw new Error(`Raw body route ${route.id} requires a directory destination.`);
    }
    if (route.adapter === "raw-body" && (route.triggerDestinations?.length || 0) > 0) {
      throw new Error(`Raw body route ${route.id} cannot declare trigger destinations.`);
    }
  }

  const largestRouteBody = Math.max(...configuredRoutes.map((route) => route.maxBodyBytes));
  const maxRequestBodyBytes = positiveInteger(server.max_request_body_bytes || largestRouteBody, "server.max_request_body_bytes");
  if (maxRequestBodyBytes < largestRouteBody) {
    throw new Error("server.max_request_body_bytes cannot be smaller than a route max_body_bytes.");
  }
  // Reports share the server's transport budget; a legacy text-only route
  // configuration must not keep imposing its former small snapshot ceiling.
  for (const route of configuredRoutes) {
    if (route.adapter === "thinkering") route.maxBodyBytes = maxRequestBodyBytes;
  }
  return {
    server: {
      host: requiredString(server.host || "127.0.0.1", "server.host"),
      port: positiveInteger(server.port || 8080, "server.port"),
      healthPath: requiredString(server.health_path || "/health", "server.health_path"),
      maxRequestBodyBytes,
    },
    queue: {
      host: requiredString(queue.host || "127.0.0.1", "queue.host"),
      port: positiveInteger(queue.port || 8081, "queue.port"),
      token: credentialSecret(queue.auth_token_credential, "queue.auth_token_credential"),
    },
    routes: configuredRoutes,
  };
}

// A device's key may be kept here only as `sha256:<hex>` of the key, so the one copy that
// can post as Tejas stays on his device and no process on this machine can read it back.
const VERIFIER = /^sha256:([0-9a-f]{64})$/;

function authorized(request: Request, auth: CaptureAuthConfig): boolean {
  const supplied = request.headers.get(auth.header) || "";
  const verifier = VERIFIER.exec(auth.token);
  if (verifier) {
    const prefix = auth.scheme ? `${auth.scheme} ` : "";
    if (!supplied.startsWith(prefix)) return false;
    const presented = createHash("sha256").update(supplied.slice(prefix.length)).digest();
    return timingSafeEqual(presented, Buffer.from(verifier[1]!, "hex"));
  }
  const expected = auth.scheme ? `${auth.scheme} ${auth.token}` : auth.token;
  const suppliedBytes = Buffer.from(supplied);
  const expectedBytes = Buffer.from(expected);
  return suppliedBytes.length === expectedBytes.length && timingSafeEqual(suppliedBytes, expectedBytes);
}

function contentLength(request: Request): number | null {
  const value = request.headers.get("content-length");
  if (value === null) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function ensureBodyWithinRouteLimit(request: Request, route: CaptureRouteConfig) {
  const length = contentLength(request);
  if (length !== null && length > route.maxBodyBytes) {
    throw new CaptureRequestError(413, `request body exceeds ${route.maxBodyBytes} bytes`);
  }
}

function captureId(parts: Array<string | Uint8Array>): string {
  const hash = createHash("sha256");
  for (const part of parts) {
    hash.update(typeof part === "string" ? part : part);
    hash.update("\0");
  }
  return hash.digest("hex");
}

function clientMessageId(eventId: string): string {
  const hex = createHash("sha256").update(`slack-concierge:capture:${eventId}`).digest("hex").slice(0, 32);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20)}`;
}

function formText(form: FormData, field: string, required: boolean): string {
  const value = form.get(field);
  if (value === null && !required) return "";
  if (typeof value !== "string" || !value.trim()) throw new CaptureRequestError(422, `missing or invalid ${field} field`);
  return field === "transcription" ? value : value.trim();
}

async function readBodyWithinRouteLimit(request: Request, route: CaptureRouteConfig): Promise<Uint8Array> {
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > route.maxBodyBytes) {
        await reader.cancel("capture route body limit exceeded");
        throw new CaptureRequestError(413, "request body exceeds the route body limit");
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/**
 * An agent testing a real delivery path says who it is in `X-Concierge-Agent-Source: <input> <run>`,
 * the same identity its own commands carry. Concierge then records the capture as that agent
 * (docs/runbooks/THINKERING-CAPTURE.md#agent-test-deliveries).
 */
function agentSourceFrom(request: Request): TextCapture["agentSource"] {
  const header = request.headers.get("x-concierge-agent-source");
  if (header === null) return undefined;
  const [inputId, runId, extra] = header.trim().split(/\s+/);
  if (!inputId || !runId || extra || inputId.length > 200 || runId.length > 200) {
    throw new CaptureRequestError(422, "X-Concierge-Agent-Source must be the agent's accepted input and run");
  }
  return { inputId, runId };
}

async function parsePebbleIndex(request: Request, route: CaptureRouteConfig, body: Uint8Array): Promise<TextCapture> {
  const contentType = request.headers.get("content-type") || "";
  if (!contentType.toLowerCase().startsWith("multipart/form-data;")) {
    throw new CaptureRequestError(415, "Pebble Index requires multipart/form-data");
  }
  const form = await new Response(body, { headers: { "content-type": contentType } }).formData().catch(() => {
    throw new CaptureRequestError(400, "malformed multipart form");
  });
  let measuredBytes = 0;
  for (const [, value] of form.entries()) {
    measuredBytes += typeof value === "string" ? Buffer.byteLength(value) : value.size;
  }
  if (measuredBytes > route.maxBodyBytes) throw new CaptureRequestError(413, "multipart fields exceed the route body limit");
  const audio = form.get("audio");
  if (audio instanceof File && audio.size > 0) {
    throw new CaptureRequestError(422, "this route is transcript-only; configure Pebble Send as Transcription only");
  }
  const text = formText(form, "transcription", true);
  const recordedAtText = formText(form, "recordedAt", true);
  const spokenTimeUnknown = logPebbleCaptureShape(request, form, text, Number(recordedAtText));
  const recordedAtMs = Number(recordedAtText);
  if (!Number.isSafeInteger(recordedAtMs) || recordedAtMs <= 0 || Number.isNaN(new Date(recordedAtMs).valueOf())) {
    throw new CaptureRequestError(422, "recordedAt must be a positive Unix timestamp in milliseconds");
  }
  const client = formText(form, "client", false) || "ring";
  const hasTrigger = request.headers.has("x-index-trigger");
  const hasWebhookVersion = request.headers.has("x-index-webhook-version");
  if (!hasTrigger && hasWebhookVersion) {
    throw new CaptureRequestError(422, "X-Index-Trigger and X-Index-Webhook-Version must be supplied together");
  }
  let sourceTrigger: string | null = null;
  let sourceWebhookVersion: string | null = null;
  if (hasTrigger) {
    sourceTrigger = request.headers.get("x-index-trigger")?.trim() || null;
    if (!sourceTrigger) {
      throw new CaptureRequestError(422, "Pebble trigger and webhook version headers must be non-empty");
    }
    if (hasWebhookVersion) {
      sourceWebhookVersion = request.headers.get("x-index-webhook-version")?.trim() || null;
      if (!sourceWebhookVersion) {
        throw new CaptureRequestError(422, "Pebble trigger and webhook version headers must be non-empty");
      }
    }
  }
  const agentSource = agentSourceFrom(request);
  return {
    kind: "text",
    eventId: captureId(["pebble-index:v1", route.id, recordedAtText, client, text.trim()]),
    routeId: route.id,
    label: route.label,
    text,
    recordedAtMs,
    client,
    sourceTrigger,
    sourceWebhookVersion,
    ...(spokenTimeUnknown ? { spokenTimeUnknown: true as const } : {}),
    ...(agentSource ? { agentSource } : {}),
  };
}

/**
 * What a Pebble capture carried, without its words: each field's name and size, the
 * transcript's word count, and how long after recording it arrived. On 2026-09-22 a long
 * spoken request reached the Inbox as one 14-word sentence; our side had stored exactly what
 * arrived but could not show what the ring sent. Pebble's webhook (version 1) sends no
 * recording length in "Transcription only" mode, so the words-to-length check needs the
 * gesture set to "Both", which adds the audio and its X-Audio-Size.
 */
function logPebbleCaptureShape(request: Request, form: FormData, text: string, recordedAtMs: number): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const receivedAfterRecordedMs = Number.isFinite(recordedAtMs) ? Date.now() - recordedAtMs : null;
  // The app's own send time, present when request signing is on: it separates a phone that
  // waited to send from a network that held the request (2027-01-01 could not tell them apart).
  const sentAtSeconds = Number(request.headers.get("x-index-timestamp"));
  const spokenTimeUnknown = receivedAfterRecordedMs !== null && !ringTimeCanBePressTime(words, receivedAfterRecordedMs);
  log("info", "pebble_capture_shape", {
    fields: [...form.entries()].map(([name, value]) => `${name}:${typeof value === "string" ? value.length : `file(${value.size})`}`),
    index_headers: [...request.headers.keys()].filter((name) => name.toLowerCase().startsWith("x-index-")),
    transcript_words: words,
    transcript_chars: text.length,
    audio_bytes: Number(request.headers.get("x-audio-size")) || null,
    received_after_recorded_ms: receivedAfterRecordedMs,
    received_after_sent_ms: sentAtSeconds > 0 ? Date.now() - sentAtSeconds * 1000 : null,
  });
  if (spokenTimeUnknown || (receivedAfterRecordedMs ?? 0) > SLOW_PEBBLE_ARRIVAL_MS) {
    log("warn", "pebble_capture_late", {
      reason: spokenTimeUnknown ? "ring_time_not_press_time" : "slow_arrival",
      transcript_words: words,
      received_after_recorded_ms: receivedAfterRecordedMs,
    });
  }
  return spokenTimeUnknown;
}

function parseThinkering(request: Request, route: CaptureRouteConfig, body: Uint8Array): TextCapture {
  if (request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") {
    throw new CaptureRequestError(415, "Thinkering requires application/json");
  }
  let payload: unknown;
  try { payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body)); }
  catch { throw new CaptureRequestError(400, "malformed JSON"); }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)
      || Object.keys(payload).some(key => !["event_id", "text", "kind", "attachments", "urgency", "holdForReview"].includes(key))) {
    throw new CaptureRequestError(422, "Thinkering accepts event_id, text, optional kind=bug_report, urgency, holdForReview and report attachments");
  }
  const { event_id: eventId, text, kind, attachments, urgency, holdForReview } = payload as Record<string, unknown>;
  if (kind !== undefined && kind !== "bug_report") throw new CaptureRequestError(422, "kind must be bug_report or omitted");
  if (urgency !== undefined && urgency !== "data-loss" && urgency !== "medication")
    throw new CaptureRequestError(422, "urgency must be data-loss or medication");
  if (holdForReview !== undefined && typeof holdForReview !== 'boolean')
    throw new CaptureRequestError(422, "holdForReview must be boolean");
  if (typeof eventId !== "string" || !/^thinkering-[a-f0-9]{64}$/.test(eventId)) {
    throw new CaptureRequestError(422, "event_id must be thinkering- followed by 64 lowercase SHA-256 hex characters");
  }
  if (typeof text !== "string" || !text.trim() || !text.isWellFormed()) {
    throw new CaptureRequestError(422, "text must be nonempty, well-formed Unicode");
  }
  if (attachments !== undefined && (kind !== "bug_report" || !Array.isArray(attachments))) {
    throw new CaptureRequestError(422, "attachments must be an array on a bug report");
  }
  const reportAttachments: CaptureAttachment[] = ((attachments || []) as unknown[]).map((value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)
        || Object.keys(value).some(key => !["filename", "contentType", "dataBase64"].includes(key))) {
      throw new CaptureRequestError(422, "invalid report attachment");
    }
    const { filename, contentType, dataBase64 } = value as Record<string, unknown>;
    if (typeof filename !== "string" || !filename.trim() || !filename.isWellFormed()
        || /[\\/\x00-\x1f\x7f]/.test(filename) || filename === "." || filename === ".."
        || typeof contentType !== "string" || !/^image\/[a-zA-Z0-9.+-]+$/.test(contentType)
        || typeof dataBase64 !== "string" || !dataBase64 || dataBase64.length % 4 !== 0
        || Buffer.from(dataBase64, "base64").toString("base64") !== dataBase64) {
      throw new CaptureRequestError(422, "report attachments require an image filename, contentType and canonical base64 bytes");
    }
    return { filename, contentType, dataBase64 };
  });
  return { kind: "text", eventId: captureId(["thinkering:v1", route.id, eventId]),
    sourceEventId: eventId,
    routeId: route.id, label: route.label, text, recordedAtMs: Date.now(), client: kind === "bug_report" ? "thinkering-bug-report" : "thinkering",
    ...(urgency ? {urgency:urgency as 'data-loss'|'medication'} : {}),
    ...(holdForReview === true ? {holdForReview:true} : {}),
    attachments: reportAttachments,
    sourceTrigger: null, sourceWebhookVersion: null,
    ...(agentSourceFrom(request) ? { agentSource: agentSourceFrom(request) } : {}) };
}

function resolvePebbleDestination(route: CaptureRouteConfig, capture: TextCapture): CaptureDeliveryDestinationConfig {
  if (route.destination.type === "session") return route.destination;
  if (capture.sourceTrigger === null && capture.sourceWebhookVersion === null) {
    if (route.destination.type !== "slack") throw new Error("Pebble routes require a Slack default destination.");
    return route.destination;
  }
  if (!capture.sourceTrigger) {
    throw new CaptureRequestError(422, "X-Index-Trigger and X-Index-Webhook-Version must be supplied together");
  }
  const triggerDestinations = route.triggerDestinations || [];
  const selected = triggerDestinations.find((entry) => entry.sourceTrigger === capture.sourceTrigger);
  if (!selected) throw new CaptureRequestError(422, `unknown Pebble trigger: ${capture.sourceTrigger}`);
  if (capture.sourceWebhookVersion === null) {
    capture.sourceWebhookVersion = selected.sourceWebhookVersion;
    return selected.destination;
  }
  const supportedVersions = new Set(triggerDestinations.map((entry) => entry.sourceWebhookVersion));
  if (!supportedVersions.has(capture.sourceWebhookVersion)) {
    throw new CaptureRequestError(422, `unsupported Pebble webhook version: ${capture.sourceWebhookVersion}`);
  }
  if (selected.sourceWebhookVersion !== capture.sourceWebhookVersion) {
    throw new CaptureRequestError(422, `unsupported Pebble webhook version for trigger: ${capture.sourceTrigger}`);
  }
  return selected.destination;
}

async function parseRawBody(
  request: Request,
  route: CaptureRouteConfig,
  createRawBodyWriter: typeof createWriteStream,
): Promise<BinaryCapture> {
  const contentType = (request.headers.get("content-type") || "application/octet-stream").split(";", 1)[0].trim().toLowerCase();
  if (route.destination.type !== "directory") throw new Error("Raw body routes require a directory destination.");
  if (!request.body) throw new CaptureRequestError(422, "request body is empty");

  mkdirSync(route.destination.directory, { recursive: true, mode: 0o700 });
  const temporaryPath = join(route.destination.directory, `.${route.destination.filenamePrefix}-${randomUUID()}.tmp`);
  const writer = createRawBodyWriter(temporaryPath, { flags: "wx", mode: 0o600 });
  const reader = request.body.getReader();
  const hash = createHash("sha256");
  hash.update("raw-body:v1");
  hash.update("\0");
  hash.update(route.id);
  hash.update("\0");
  let sizeBytes = 0;
  let writerError: unknown = null;
  let signalWriterFailure!: () => void;
  const writerFailed = new Promise<void>((resolveFailure) => { signalWriterFailure = resolveFailure; });
  writer.on("error", (error) => {
    writerError = error;
    signalWriterFailure();
  });
  const guardWriter = async <T>(operation: Promise<T>): Promise<T> => {
    const outcome = await Promise.race([
      operation.then((value) => ({ failed: false as const, value })),
      writerFailed.then(() => ({ failed: true as const })),
    ]);
    if (outcome.failed) throw writerError || new Error("capture output stream failed");
    return outcome.value;
  };
  try {
    for (;;) {
      const chunk = await guardWriter(reader.read());
      if (chunk.done) break;
      sizeBytes += chunk.value.byteLength;
      if (sizeBytes > route.maxBodyBytes) {
        await reader.cancel("capture route body limit exceeded");
        throw new CaptureRequestError(413, "request body exceeds the route body limit");
      }
      hash.update(chunk.value);
      if (!writer.write(chunk.value)) await guardWriter(once(writer, "drain"));
    }
    if (sizeBytes === 0) throw new CaptureRequestError(422, "request body is empty");
    hash.update("\0");
    writer.end();
    await guardWriter(once(writer, "finish"));
    return {
      kind: "binary",
      eventId: hash.digest("hex"),
      routeId: route.id,
      temporaryPath,
      sizeBytes,
      contentType,
      receivedAtMs: Date.now(),
    };
  } catch (error) {
    writer.destroy();
    if (!writer.closed) await once(writer, "close").catch(() => {});
    if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function parseCapture(
  request: Request,
  route: CaptureRouteConfig,
  dependencies: CaptureRequestDependencies,
): Promise<Capture> {
  ensureBodyWithinRouteLimit(request, route);
  if (route.adapter === "raw-body") return parseRawBody(request, route, dependencies.createRawBodyWriter || createWriteStream);
  const body = await readBodyWithinRouteLimit(request, route);
  if (route.adapter === "thinkering") return parseThinkering(request, route, body);
  return parsePebbleIndex(request, route, body);
}

function jsonResponse(status: number, payload: Record<string, unknown>, headers: HeadersInit = {}) {
  return Response.json(payload, {
    status,
    headers: { "cache-control": "no-store", ...headers },
  });
}

function captureRequestDiagnostics(request: Request, routeId: string, write: typeof log) {
  const supplied = request.headers.get("x-thinkering-request-id");
  const callerRequestId = supplied && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(supplied) ? supplied : null;
  const requestId = randomUUID();
  const started = performance.now();
  const context = {
    request_id: requestId,
    caller_request_id: callerRequestId,
    route_id: routeId,
    method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(request.method) ? request.method : "OTHER",
  };
  const record = (level: Parameters<typeof log>[0], event: string, fields: Record<string, unknown> = {}) => {
    try { write(level, event, { ...context, ...fields }); }
    catch { /* Diagnostic output must not change capture acceptance or its response. */ }
  };
  record("info", "capture_request_received");
  return (status: number, payload: Record<string, unknown>, headers: HeadersInit = {}, acceptance?: CaptureAcceptance, stage = "validation") => {
    const response = jsonResponse(status, payload, headers);
    response.headers.set("x-request-id", requestId);
    const failureCodes: Record<number, string> = {
      400: "invalid_request", 401: "unauthorized", 404: "not_found", 405: "method_not_allowed",
      409: "capture_conflict", 413: "body_too_large", 415: "unsupported_media_type", 422: "invalid_capture", 503: "capture_unavailable",
    };
    record(status >= 500 ? "error" : status >= 400 ? "warn" : "info", "capture_request_completed", {
      http_status: status,
      outcome: acceptance ? "accepted" : status >= 500 ? "unavailable" : "rejected",
      stage,
      duration_ms: Math.round((performance.now() - started) * 1000) / 1000,
      failure_code: acceptance ? null : failureCodes[status] ?? "request_failed",
      ...(acceptance ? {
        event_id: acceptance.eventId,
        duplicate: acceptance.duplicate,
        status: acceptance.status,
        destination_kind: acceptance.destinationKind ?? "directory",
        terminal_receipt: acceptance.destinationKind === "slack" ? acceptance.terminalReceipt ?? null : null,
      } : {}),
    });
    return response;
  };
}

export function createCaptureRequestHandler(
  config: CaptureIngressConfig,
  services: CaptureServices,
  dependencies: CaptureRequestDependencies = {},
) {
  const routesByPath = new Map(config.routes.map((route) => [route.path, route]));
  const thinkeringRoute=config.routes.find(route=>route.id==="thinkering"&&route.adapter==="thinkering");
  const humanCommandIntake=thinkeringRoute?createCaptureQueueRequestHandler({
    ...config.queue,token:thinkeringRoute.auth.token,
  }):null;
  const grafanaHandler = createGrafanaWebhookHandler({
    token: grafanaBearer(config.queue.token),
    accept: async (alerts) => {
      const response = await fetch(process.env.CONCIERGE_GRAFANA_EVENT_URL || `http://127.0.0.1:8082${GRAFANA_ALERT_PATH}`, {
        method: "POST", headers: { authorization: `Bearer ${config.queue.token}`, "content-type": "application/json" },
        body: JSON.stringify(grafanaEnvelope(alerts)), signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error(`Grafana receiver answered HTTP ${response.status}.`);
      const receipt: any = await response.json();
      if (receipt?.accepted !== true || !Array.isArray(receipt.alerts)) throw new Error("Unconfirmed Grafana acceptance.");
      return receipt;
    },
    observe: (http_status, accepted_instances, omitted, reason) => {
      (dependencies.logRequest || log)(http_status >= 400 ? "warn" : "info", "grafana_webhook_completed",
        { http_status, accepted_instances, omitted, ...(reason ? { reason } : {}) });
    },
  });
  const forwardDeploymentPush = dependencies.forwardDeploymentPush || (async (push: GitHubDeploymentPush) => {
    const response = await fetch(
      process.env.CONCIERGE_DEPLOYMENT_EVENT_URL || `http://127.0.0.1:8082${DEPLOYMENT_EVENT_PATH}`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${config.queue.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(push),
      },
    );
    if (!response.ok) throw new Error(`Deployment receiver returned HTTP ${response.status}.`);
  });
  const githubDeploymentHandler = createGitHubDeploymentWebhookHandler({
    secret: config.queue.token,
    forward: forwardDeploymentPush,
  });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;
    // The same server-held Thinkering credential that admits captures admits command custody.
    // Worker claim and settlement remain confined to the private queue listener and its token.
    if(humanCommandIntake && ((path==="/commands"&&request.method==="POST")
      ||(path==="/commands/refuse-before-custody"&&request.method==="POST")
      ||(request.method==="GET"&&/^\/commands\/[^/]+$/.test(path))
      ||(request.method==="POST"&&/^\/commands\/[^/]+\/resume$/.test(path))
      ||(request.method==="POST"&&/^\/commands\/[^/]+\/withdraw$/.test(path))))return humanCommandIntake(request);
    if (path === GRAFANA_ALERT_PATH) return grafanaHandler(request);
    if (path === GITHUB_DEPLOYMENT_WEBHOOK_PATH) {
      return url.search ? jsonResponse(404, { error: "not_found" }) : githubDeploymentHandler(request);
    }
    if (path === config.server.healthPath) {
      return request.method === "GET"
        ? jsonResponse(200, { ok: true })
        : jsonResponse(405, { error: "method_not_allowed" }, { allow: "GET" });
    }
    const route = routesByPath.get(path);
    const respond = captureRequestDiagnostics(request, route?.id ?? "unmatched", dependencies.logRequest ?? log);
    if (!route) return respond(404, { error: "not_found" });
    if (route.adapter === "thinkering" && url.search) return respond(404, { error: "not_found" });
    if (request.method !== "POST") return respond(405, { error: "method_not_allowed" }, { allow: "POST" });
    // The phone key is stored here only as a one-way verifier. An agent's marked
    // Pebble probe uses the existing server-held Thinkering key instead; the owner
    // still verifies that its source input and run are a real agent turn.
    const agentPebbleProbe = route.adapter === "pebble-index"
      && request.headers.has("x-concierge-agent-source")
      && thinkeringRoute !== undefined
      && authorized(request, thinkeringRoute.auth);
    if (!authorized(request, route.auth) && !agentPebbleProbe) {
      return respond(401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
    }
    let capture: Capture | null = null;
    let stage = "parsing";
    try {
      capture = await parseCapture(request, route, dependencies);
      stage = "accepting";
      const accepted = await services.accept(route, capture);
      const responseStatus = capture.kind === "binary" ? 201 : accepted.duplicate ? 200 : 202;
      return respond(responseStatus, {
        accepted: true,
        event_id: accepted.eventId,
        duplicate: accepted.duplicate,
        status: accepted.status,
        ...(accepted.filename ? { saved: accepted.filename } : {}),
        ...(accepted.bytes !== undefined ? { bytes: accepted.bytes } : {}),
        ...(capture.kind === "text" ? {
          trigger: accepted.sourceTrigger ?? null,
          webhook_version: accepted.sourceWebhookVersion ?? null,
          destination_kind: accepted.destinationKind,
          terminal_receipt: accepted.terminalReceipt ?? null,
          ...(accepted.destinationKind === "session" ? { session_id: accepted.sessionId ?? null } : {}),
        } : {}),
      }, {}, accepted, stage);
    } catch (error) {
      if (capture?.kind === "binary" && existsSync(capture.temporaryPath)) unlinkSync(capture.temporaryPath);
      if (error instanceof CaptureRequestError) return respond(error.status, { error: error.message }, {}, undefined, stage);
      return respond(503, { error: "capture_unavailable" }, {}, undefined, stage);
    }
  };
}

function slackText(capture: TextCapture): string {
  return `${capture.text}\n\n— via ${capture.routeId === "thinkering" ? "thinkering" : "pebble"}`;
}

export function journalMarkdown(capture: TextCapture): string {
  const yamlString = (value: string) => JSON.stringify(value);
  return [
    "---",
    `capture_id: ${yamlString(capture.eventId)}`,
    `source: ${yamlString("pebble-index")}`,
    `route_id: ${yamlString(capture.routeId)}`,
    `recorded_at: ${yamlString(new Date(capture.recordedAtMs).toISOString())}`,
    `recorded_at_ms: ${capture.recordedAtMs}`,
    `source_client: ${yamlString(capture.client)}`,
    `source_trigger: ${yamlString(capture.sourceTrigger || "")}`,
    `source_webhook_version: ${yamlString(capture.sourceWebhookVersion || "")}`,
    "---",
    capture.text,
    "",
  ].join("\n");
}

function extensionFor(contentType: string): string {
  return ({
    "audio/mp4": ".m4a",
    "audio/x-m4a": ".m4a",
    "audio/mpeg": ".mp3",
    "audio/wav": ".wav",
    "audio/x-wav": ".wav",
    "audio/flac": ".flac",
    "audio/ogg": ".ogg",
    "audio/aac": ".aac",
    "audio/webm": ".webm",
    "application/json": ".json",
    "text/plain": ".txt",
  } as Record<string, string>)[contentType] || ".bin";
}

function storeBinaryCapture(route: CaptureRouteConfig, capture: BinaryCapture): CaptureAcceptance {
  if (route.destination.type !== "directory") throw new Error("Binary captures require a directory destination.");
  mkdirSync(route.destination.directory, { recursive: true, mode: 0o700 });
  const filename = `${route.destination.filenamePrefix}-${capture.eventId}${extensionFor(capture.contentType)}`;
  const output = join(route.destination.directory, basename(filename));
  let duplicate = false;
  try {
    linkSync(capture.temporaryPath, output);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    duplicate = true;
  } finally {
    if (existsSync(capture.temporaryPath)) unlinkSync(capture.temporaryPath);
  }
  log("info", "capture_binary_stored", {
    route_id: route.id,
    event_id: capture.eventId,
    filename,
    bytes: capture.sizeBytes,
  });
  return { eventId: capture.eventId, duplicate, status: "stored", filename, bytes: capture.sizeBytes };
}

function wait(milliseconds: number) {
  return new Promise<void>((resolveWait) => setTimeout(resolveWait, milliseconds));
}

function acceptedTextCapture(event: CaptureEventRow, duplicate: boolean): CaptureAcceptance {
  const attachments = retainedCaptureAttachments(event.attachment_snapshot_json);
  const acceptance: CaptureAcceptance = {
    eventId: event.event_id,
    duplicate,
    status: event.status === "delivered" ? "delivered" : event.status === "parked" ? "parked" : "queued",
    sourceTrigger: event.source_trigger,
    sourceWebhookVersion: event.source_webhook_version,
    destinationKind: event.delivery_kind,
    terminalReceipt: event.delivery_kind === "session" ? event.session_input_id
      : event.delivery_kind === "slack" ? event.slack_message_ts : event.journal_file_path,
    ...(event.delivery_kind === "session" ? { sessionId: event.session_id } : {}),
  };
  log("info", "capture_text_accepted", {
    event_id: acceptance.eventId,
    route_id: event.route_id,
    trigger: acceptance.sourceTrigger,
    webhook_version: acceptance.sourceWebhookVersion,
    destination_kind: acceptance.destinationKind,
    duplicate: acceptance.duplicate,
    status: acceptance.status,
    terminal_receipt: acceptance.terminalReceipt,
    attachment_count: attachments.length,
  });
  return acceptance;
}

export class ProductionCaptureServices implements CaptureServices {
  private stopping = false;

  constructor(
    private readonly config: CaptureIngressConfig,
    private readonly dependencies: ProductionCaptureDependencies = {},
  ) {}

  async accept(route: CaptureRouteConfig, capture: Capture): Promise<CaptureAcceptance> {
    if (capture.kind === "binary") return storeBinaryCapture(route, capture);
    const ensureSameSnapshot = (event: CaptureEventRow) => {
      // A Pebble session capture's stored words may be the corrected ones; its event id is a hash of
      // the original words, so an equal id already means equal text.
      const textDiffers = route.adapter !== "pebble-index"
        && event.message_text !== (event.delivery_kind === "session" ? capture.text : slackText(capture));
      if ((route.adapter === "thinkering" || event.delivery_kind === "session") && (textDiffers
          || captureAttachmentSnapshot(retainedCaptureAttachments(event.attachment_snapshot_json))
            !== captureAttachmentSnapshot(capture.attachments)
          || (JSON.parse(event.source_snapshot_json || 'null') as CaptureSource|null)?.metadata?.urgency !== capture.urgency
          || ((JSON.parse(event.source_snapshot_json || 'null') as CaptureSource|null)?.metadata?.holdForReview === true) !== (capture.holdForReview === true))) {
        throw new CaptureRequestError(409, "event_id already identifies different text or attachments");
      }
    };
    const canonicalEvent = getCaptureEvent(capture.eventId);
    if (canonicalEvent) {
      ensureSameSnapshot(canonicalEvent);
      return acceptedTextCapture(canonicalEvent, true);
    }
    const destination = route.adapter === "thinkering"
      ? route.destination as CaptureDeliveryDestinationConfig
      : resolvePebbleDestination(route, capture);
    // Pebble's own app already transcribed these words; thnkr.ing's learned names are applied before the
    // Inbox reads them. The event id above stays that of the original words, so retries stay idempotent.
    const sessionText = destination.type === "session" && route.adapter === "pebble-index"
      ? await correctPebbleText(capture.text, capture.eventId, capture.agentSource)
      : capture.text;
    const messageText = destination.type === "session" ? sessionText
      : destination.type === "slack" ? slackText(capture) : journalMarkdown(capture);
    if (route.adapter !== "thinkering" && destination.type === "slack" && messageText.length > MAX_SLACK_MESSAGE_CHARACTERS) {
      throw new CaptureRequestError(422, `rendered transcript exceeds Slack's ${MAX_SLACK_MESSAGE_CHARACTERS.toLocaleString("en-US")}-character limit`);
    }
    const stored = await this.persist(() => createCaptureEvent({
        eventId: capture.eventId,
        routeId: route.id,
        destinationChannel: destination.type === "slack" ? destination.channelId : "",
        messageText,
        attachments: capture.attachments,
        ...(destination.type === "session" ? { source: {
          kind: route.adapter === "thinkering" ? "thinkering" as const : "pebble" as const,
          id: capture.eventId,
          recordedAt: new Date(capture.recordedAtMs).toISOString(),
          metadata: {
            routeId: capture.routeId,
            client: capture.client,
            trigger: capture.sourceTrigger,
            webhookVersion: capture.sourceWebhookVersion,
            ...(capture.sourceEventId ? { reportId: capture.sourceEventId } : {}),
            ...(capture.urgency ? { urgency: capture.urgency } : {}),
            ...(capture.holdForReview ? { holdForReview: true } : {}),
            ...(capture.spokenTimeUnknown ? { spokenTime: "unknown" } : {}),
            ...(capture.agentSource ? { agentSource: capture.agentSource } : {}),
          },
        } } : {}),
        recordedAtMs: capture.recordedAtMs,
        sourceClient: capture.client,
        sourceTrigger: capture.sourceTrigger,
        sourceWebhookVersion: capture.sourceWebhookVersion,
        clientMessageId: clientMessageId(capture.eventId),
        deliveryKind: destination.type,
        journalSink: destination.type === "journal" ? destination.sink : null,
    }), capture.eventId);
    ensureSameSnapshot(stored.event);
    return acceptedTextCapture(stored.event, !stored.created);
  }

  recover() {
    for (const route of this.config.routes) {
      if (route.destination.type !== "directory" || !existsSync(route.destination.directory)) continue;
      const prefix = `.${route.destination.filenamePrefix}-`;
      for (const filename of readdirSync(route.destination.directory)) {
        if (filename.startsWith(prefix) && filename.endsWith(".tmp")) {
          unlinkSync(join(route.destination.directory, filename));
        }
      }
    }
    log("info", "capture_ingress_recovered");
  }

  async close() {
    this.stopping = true;
  }

  private async persist<T>(operation: () => T, eventId?: string): Promise<T> {
    const result = await retryTransientDatabaseOperation({
      operation: () => {
        this.dependencies.beforePersistence?.(eventId);
        return operation();
      },
      shouldStop: () => this.stopping,
      wait,
    });
    if (result.stopped) throw new Error("Capture service stopped before durable state could be persisted.");
    return result.value;
  }
}

export interface CaptureIngressRuntimeOptions {
  dependencies?: ProductionCaptureDependencies;
}

export function startCaptureIngress(
  config = loadCaptureIngressConfig(),
  options: CaptureIngressRuntimeOptions = {},
) {
  const services = new ProductionCaptureServices(config, options.dependencies);
  recoverHumanCommands();
  const queueServer = startCaptureQueueServer(config.queue);
  const handler = createCaptureRequestHandler(config, services);
  const lagMonitor = monitorEventLoopLag();
  const server = Bun.serve({
    hostname: config.server.host,
    port: config.server.port,
    maxRequestBodySize: config.server.maxRequestBodyBytes,
    idleTimeout: 15,
    fetch: handler,
    error(error) {
      log("error", "capture_ingress_unhandled_error", errorFields(error));
      return jsonResponse(500, { error: "internal_error" });
    },
  });
  services.recover();
  log("info", "capture_ingress_online", {
    hostname: server.hostname,
    port: server.port,
    routes: config.routes.map((route) => ({ id: route.id, path: route.path, adapter: route.adapter, destination: route.destination.type })),
  });
  let stopPromise: Promise<void> | null = null;
  const stop = (signal: string) => {
    if (!stopPromise) {
      stopPromise = (async () => {
        log("info", "capture_ingress_drain_started", { signal });
        clearInterval(lagMonitor);
        await server.stop(false);
        await queueServer.stop(false);
        await services.close();
        log("info", "capture_ingress_drain_complete", { signal });
      })();
    }
    return stopPromise;
  };
  return { server, queueServer, services, stop };
}

/**
 * The intake answers command custody, command status and the worker's claims from one event loop
 * with synchronous SQLite on the root filesystem. On 2026-12-11 03:16 UTC two status reads waited
 * 6.7 s and nothing here recorded why; the owner's log showed the root journal stalled by another
 * cgroup's writeback. This record names such a stall so a slow read can be joined to it.
 */
function monitorEventLoopLag(intervalMs = 100, reportAtMs = 200) {
  let expected = performance.now() + intervalMs;
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = Math.round(now - expected);
    expected = now + intervalMs;
    if (lag >= reportAtMs) log("warn", "capture_ingress_event_loop_lag", { lag_ms: lag });
  }, intervalMs);
  timer.unref();
  return timer;
}

if (import.meta.main) {
  try {
    const ingress = startCaptureIngress();
    const exitAfterStop = (signal: string) => {
      void ingress.stop(signal).then(() => process.exit(process.exitCode || 0));
    };
    process.on("SIGTERM", () => exitAfterStop("SIGTERM"));
    process.on("SIGINT", () => exitAfterStop("SIGINT"));
  } catch (error) {
    log("error", "capture_ingress_startup_failed", errorFields(error));
    process.exit(1);
  }
}
