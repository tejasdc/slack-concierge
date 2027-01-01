import { createHmac, timingSafeEqual } from "node:crypto";

export const GRAFANA_ALERT_PATH = "/alerts/grafana";
export const GRAFANA_ORIGIN = "https://gracefulfennel1915.grafana.net";
export const GRAFANA_BODY_LIMIT = 262_144;
/** These retained conditions are read by the independent host incident owner. */
export const GRAFANA_EXTERNAL_CONDITIONS: ReadonlySet<string> = new Set(["ConciergeDegraded", "AX41ResourcePressure"]);
export const GRAFANA_CONDITIONS: Readonly<Record<string, string>> = {
  ThinkeringExternalUnavailable: "Thinkering HTTPS is unavailable or its external observations stopped.",
  ThinkeringBackupStale: "Thinkering backup success is stale or its evidence is unreadable.",
  ThinkeringMacHistoryWatcherUnhealthy: "The continuous ItemOS history watcher on the awake Mac has stopped or its successful scans cannot be confirmed.",
  ThinkeringMacWebContentFootprintHigh: "Mac WebContent processes have a high measured physical-memory footprint.",
  ThinkeringMacWebContentFootprintUnavailable: "Mac WebContent physical-memory observations are missing or stale.",
  ThinkeringJournalTypingSlow: "Journal typing has a severe measured key delay.",
  ThinkeringJournalTypingEvidenceUnavailable: "Journal typing measurements are missing or stale.",
  ThinkeringWorkspaceSyncStuck: "A thnkr.ing page has said for over two minutes that its sync stopped. A problem named edit: means unsent changes are held on that device; one named page: means it stopped receiving changes, possibly with nothing unsent.",
  AX41ResourcePressure: "AX41 has sustained disk, inode or memory pressure.",
  AX41AgentWorkOverloaded: "AX41 has sustained queued work, processor wait or aged detached agent browsers.",
  AX41AppProcessorConfined: "The app and Concierge are confined to fewer processor threads while work waits for CPU; do not change allocation without Tejas's approval.",
  ConciergeDegraded: "Concierge has sustained slow requests, blocked owner work or memory pressure.",
  ConciergeObservationUnavailable: "Concierge resource or latency evidence is missing or stale.",
  AX41JournalNotRecording: "The host journal is not recording its own heartbeat.",
  YouTubeReadwiseStale: "The YouTube-to-Readwise job has stopped completing.",
  ThinkeringDurableBacklogStale: "Thinkering has old queued, uncertain or unpublished agent work.",
  AX41CollectionUnavailable: "Metrics collection is missing, stale or dropping telemetry.",
  AX41LogCollectionStalled: "The host log heartbeat is no longer reaching Loki.",
  PersonalTelemetryAllowance: "Telemetry approaches the initial allowance; check actual account usage.",
  AX41DiskFillingEarly: "The AX41 root disk has stayed below its configured free-space floor.",
  AX41DiskRapidLoss: "The AX41 root disk is losing free space rapidly; investigate the active writer before the disk fills.",
  AX41LoggingOverBudget: "Logging outgrew its budget: short journal history, too much disk, one writer flooding, or lines discarded.",
  AX41LoggingSlowsRequests: "Retired; accepted only so its last recovery lands. Logging is in the apps' way: lines wait for the journal or the log-upload endpoint is slow.",
  AX41LogLinesWaitSustained: "Logging is in the apps' way: app log lines waited over 5 s for the journal in at least 3 of the last 15 minutes.",
  AX41JournalWritesSlow: "Logging is in the apps' way: journal writes took over 2 s to become readable in at least 3 of the last 15 minutes.",
  AX41AppLoggerBlocked: "Logging is in the apps' way: an app's own logger reported its log sink blocked for 5 s or more in the last 15 minutes.",
  ThinkeringLogUploadSlow: "Logging is in the apps' way: Thinkering's log-upload endpoint answered slower than 1 s at p95 for 10 minutes.",
  WorkspaceSkillsSyncStale: "Agent skills have stopped synchronizing; new and changed skills are not reaching that machine.",
  RecurringSystemdJobFailed: "A scheduled server service last exited unsuccessfully.",
  RecurringSystemdInventoryUnavailable: "The server cannot enumerate its scheduled services.",
  RecurringMacJobFailedWhileAwake: "A stopped Mac scheduled job last exited unsuccessfully while awake observations were current.",
  RecurringMacJobStaleWhileAwake: "A Mac interval job missed repeated starts while awake observations were current.",
  RecurringMacObservationMissing: "The Mac recurring-job report has not reached the server for more than a day; sleep and connectivity must be distinguished.",
  TailscalePeerKeyExpiring: "A machine Concierge depends on (normally his Mac) has a Tailscale key that expired or expires within 7 days; once expired the server cannot reach it and Mac conversations fail. Only Tejas can fix it: log in to Tailscale on that machine, then disable key expiry for it in the Tailscale admin console.",
  ConciergePeerUnreachable: "For over an hour the server could not reach Concierge on a peer machine (normally his Mac) although Tailscale shows it awake or its key expired. If its key expired, Tejas must log in to Tailscale on the Mac and disable key expiry; otherwise repair the Mac's Concierge over SSH. A sleeping Mac never raises this.",
  TailscalePeerEvidenceUnavailable: "The server cannot read Tailscale status or Concierge's peer list, or a peer's address is no longer in the tailnet, so Mac key expiry and reachability are unknown.",
  TestAlert: "Grafana contact test.",
  ConciergeWebhookAcceptance: "Grafana firing and recovery acceptance test.",
};
export type GrafanaAlert = {
  fingerprint: string; condition: string; startsAt: string; endsAt: string | null;
  status: "firing" | "resolved"; omitted: number;
};

export function grafanaEnvelope(alerts: GrafanaAlert[]) {
  return { externalURL: GRAFANA_ORIGIN, status: alerts.some(alert => alert.status === "firing") ? "firing" : "resolved",
    truncatedAlerts: alerts[0]?.omitted || 0,
    alerts: alerts.map(alert => ({ fingerprint: alert.fingerprint, labels: { alertname: alert.condition },
      startsAt: alert.startsAt, endsAt: alert.endsAt, status: alert.status })) };
}

export function grafanaBearer(queueToken: string) {
  if (!queueToken) throw new Error("Grafana ingress requires a nonempty internal credential.");
  return createHmac("sha256", queueToken).update("slack-concierge:grafana-alerts:v1").digest("hex");
}

export function isGrafanaBearer(request: Request, token: string) {
  const actual = Buffer.from(request.headers.get("authorization") || "");
  const expected = Buffer.from(`Bearer ${token}`);
  return token.length > 0 && actual.length === expected.length && timingSafeEqual(actual, expected);
}

class WebhookError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function timestamp(value: unknown) {
  if (typeof value !== "string" || value.length > 40
      || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new WebhookError(422, "invalid_alert_timestamp");
  }
  return new Date(value).toISOString();
}

export function parseGrafanaAlerts(value: any): GrafanaAlert[] {
  if (!value || typeof value !== "object" || Array.isArray(value)
      || ![GRAFANA_ORIGIN, GRAFANA_ORIGIN + "/"].includes(value.externalURL)
      || !Array.isArray(value.alerts) || !value.alerts.length || value.alerts.length > 64
      || !["firing", "resolved"].includes(value.status)
      || !Number.isSafeInteger(value.truncatedAlerts ?? 0) || (value.truncatedAlerts ?? 0) < 0) {
    throw new WebhookError(422, "invalid_grafana_envelope");
  }
  let unknown = 0;
  const alerts: GrafanaAlert[] = [];
  for (const entry of value.alerts) {
    const condition = entry?.labels?.alertname;
    if (typeof condition !== "string" || !Object.hasOwn(GRAFANA_CONDITIONS, condition)) {
      unknown++; continue;
    }
    if (typeof entry.fingerprint !== "string" || !/^[a-f0-9]{16,64}$/.test(entry.fingerprint)
        || !["firing", "resolved"].includes(entry.status)) throw new WebhookError(422, "invalid_alert_identity");
    const startsAt = timestamp(entry.startsAt);
    const endsAt = entry.status === "resolved" ? timestamp(entry.endsAt) : null;
    if (endsAt && endsAt < startsAt) throw new WebhookError(422, "invalid_alert_recovery");
    alerts.push({ condition, fingerprint: entry.fingerprint, startsAt, endsAt, status: entry.status, omitted: 0 });
  }
  if (!alerts.length) throw new WebhookError(422, "no_configured_alerts");
  for (const alert of alerts) alert.omitted = unknown + (value.truncatedAlerts ?? 0);
  return alerts;
}

export async function readGrafanaBody(request: Request) {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") || "")) {
    throw new WebhookError(415, "json_required");
  }
  if (Number(request.headers.get("content-length")) > GRAFANA_BODY_LIMIT) throw new WebhookError(413, "body_too_large");
  const reader = request.body?.getReader();
  if (!reader) throw new WebhookError(400, "json_required");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > GRAFANA_BODY_LIMIT) { await reader.cancel(); throw new WebhookError(413, "body_too_large"); }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new WebhookError(400, "invalid_json"); }
}

/** One bounded line naming why a delivery was refused; bearer values never reach an error message. */
export function grafanaRefusalReason(error: unknown) {
  const name = error instanceof Error ? error.name : typeof error;
  const message = error instanceof Error ? error.message : String(error);
  return `${name}: ${message}`.replace(/\s+/g, " ").slice(0, 200);
}

export function createGrafanaWebhookHandler(input: {
  token: string;
  accept(alerts: GrafanaAlert[]): Promise<Record<string, unknown>>;
  observe?(status: number, accepted: number, omitted: number, reason: string | null): void;
}) {
  return async (request: Request) => {
    let status = 503, count = 0, omitted = 0, reason: string | null = null;
    const response = (code: number, body: Record<string, unknown>) => {
      status = code;
      return Response.json(body, { status: code, headers: { "cache-control": "no-store" } });
    };
    try {
      const url = new URL(request.url);
      if (url.pathname !== GRAFANA_ALERT_PATH || url.search) return response(404, { error: "not_found" });
      if (request.method !== "POST") return response(405, { error: "method_not_allowed" });
      if (!isGrafanaBearer(request, input.token)) return response(401, { error: "unauthorized" });
      const alerts = parseGrafanaAlerts(await readGrafanaBody(request));
      omitted = alerts[0]!.omitted;
      const receipt = await input.accept(alerts);
      count = alerts.length;
      return response(202, { accepted: true, omitted, ...receipt });
    } catch (error) {
      // A refused delivery may be Grafana's only recovery for an episode, so the log keeps why.
      reason = grafanaRefusalReason(error);
      return error instanceof WebhookError
        ? response(error.status, { error: error.message })
        : response(503, { error: "alert_receiver_unavailable" });
    } finally {
      try { input.observe?.(status, count, omitted, reason); } catch { /* Diagnostics cannot change acceptance. */ }
    }
  };
}
