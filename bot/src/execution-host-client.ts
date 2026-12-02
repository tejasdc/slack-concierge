/**
 * The coordinator's side of an execution host (bot/scripts/execution-host.ts): starting one under
 * the machine's own supervisor, and the connection that attaches to it, replays its record and
 * sends it commands. Protocol and states: docs/architecture/EXECUTION-HOST.md.
 */
import { dropCredentialsOutrankingClaudeToken } from "./claude-token-login";
import { AGENT_WORK_SLICE } from "./agent-work-slice";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomBytes, createHash, randomUUID } from "node:crypto";
import { chmodSync, createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import type { ClaudeCodeTransport, TransportFrameMeta } from "./claude-code";
import { RETRY_POLICIES } from "./retry-policies";
import { nextRetry } from "./retry-core";
import { log } from "./log";
import { ledgerDurable } from "./ledger-durability-barrier";
import { agentLedgerImageCommand } from './agent-ledger-image-boundary';
import { ProviderDispatchError } from "./provider-failures";
import type { HostAccess, HostLink, HostManifest, HostRunnerFile } from "./host-access";

import HOST_PROTOCOLS from "./host-protocols.json";
/**
 * The protocol new hosts speak and every protocol this release can take back, from one file the host
 * program reads too. The release lint requires `adoptable` to hold every version from 1 to the newest,
 * so no release can drop one an earlier release started (docs/architecture/EXECUTION-HOST.md).
 */
export const HOST_PROTOCOL_VERSION: number = HOST_PROTOCOLS.current;
export const ADOPTABLE_HOST_PROTOCOLS: readonly number[] = HOST_PROTOCOLS.adoptable;

export type HostFrame = { s: number; t: number; k: "o" | "e" | "i" | "c" | "x" | "h"; d: any };
export type HostStatus = { protocol: number; executionId: string; hostPid: number; providerPid: number | null;
  lastSeq: number; exit: { code: number | null; signal: string | null; at: number } | null; journalError: string | null;
  journalBytes?: number };

let activeAdoptedRuns=0;

export function newExecutionId() { return randomBytes(8).toString("hex"); }

/**
 * New Claude runs start in a host on a machine whose supervisor can hold one apart from the
 * coordinator: systemd on Linux, launchd on a Mac whose service names the agent-host app it runs
 * through (so agents keep that app's permissions). `CONCIERGE_EXECUTION_HOSTS=0` returns new runs to
 * direct child processes without touching hosts already running.
 */
export function executionHostsEnabled() {
  if (process.env.CONCIERGE_EXECUTION_HOSTS === "0") return false;
  return process.platform === "linux" || (process.platform === "darwin" && !!macAgentHostLauncher());
}

/** The supervisor that holds hosts on this machine; also the kind of run execution-survival proves. */
export const HOST_SUPERVISOR = process.platform === "darwin" ? "launchd" : "systemd";

/** The signed agent-host app's executable the Mac service itself runs through (install-mac.sh). */
function macAgentHostLauncher(): string | null {
  const launcher = process.env.CONCIERGE_AGENT_HOST_LAUNCHER;
  return launcher && existsSync(launcher) ? launcher : null;
}
const launchdDomain = () => `gui/${process.getuid?.() ?? 0}`;

/** The Claude CLI by absolute path, resolved by the coordinator; a host's supervisor gives it no PATH. */
export function claudeExecutable() {
  const configured = process.env.CONCIERGE_CLAUDE_CODE_EXECUTABLE || "claude";
  const found = configured.includes("/") ? (existsSync(configured) ? configured : null) : Bun.which(configured);
  if (!found) throw new HostUnavailableError(`cannot find the Claude CLI (${configured}) on this coordinator's PATH`);
  return found;
}
export function executionDirectory(stateDir: string, executionId: string) { return join(stateDir, "exec", executionId); }
export function hostSocketPath(directory: string) { return join(directory, "host.sock"); }
/** The supervisor's name for an execution's host: a systemd unit, or a launchd job label on a Mac. */
export function executionUnit(executionId: string) {
  return process.platform === "darwin" ? `com.tejasdc.concierge.exec.${executionId}` : `concierge-exec-${executionId}`;
}

/**
 * Processor seconds every process of an execution has used so far, read from its unit's cgroup;
 * null when the unit is gone or the machine has no cgroups (a Mac). The cgroup stays until the
 * host is released, so a finished command's total is still readable when its watch settles.
 */
export function hostProcessorSeconds(executionId: string): number | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/sys/fs/cgroup/${AGENT_WORK_SLICE}/${executionUnit(executionId)}.service/cpu.stat`, "utf8");
    const usage = /^usage_usec (\d+)$/m.exec(stat)?.[1];
    return usage ? Number(usage) / 1e6 : null;
  } catch { return null; }
}

export class HostUnavailableError extends Error {}
/** The host was certainly not started: nothing to take custody of. */
export class HostNotStartedError extends HostUnavailableError {}

/** One line-delimited JSON connection to a host. */
export class HostConnection implements HostLink {
  private buffer = "";
  private waiting = new Map<string, { resolve: (message: any) => void; reject: (error: Error) => void }>();
  private statusWaiters: Array<(message: any) => void> = [];
  private attachWaiter: ((message: any) => void) | null = null;
  private onFrame: ((frame: HostFrame) => void) | null = null;
  private closedHandlers: Array<(reason: string) => void> = [];
  private closed = false;
  readonly replayWriteOutcomes = new Map<string, "written" | "failed">();
  fenced = false;
  /** The protocol this connection speaks, learned from the host at attach. */
  protocol: number | null = null;

  private constructor(private readonly socket: Socket) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.read(chunk));
    socket.on("error", () => {});
    socket.on("close", () => this.end(this.fenced ? "fenced" : "connection closed"));
  }

  static connect(socketPath: string, timeoutMs = 5_000): Promise<HostConnection> {
    return new Promise((resolve, reject) => {
      if (!existsSync(socketPath)) { reject(new HostUnavailableError(`no host socket at ${socketPath}`)); return; }
      const socket = createConnection(socketPath);
      const timer = setTimeout(() => { socket.destroy(); reject(new HostUnavailableError("host did not accept the connection")); }, timeoutMs);
      socket.once("connect", () => { clearTimeout(timer); resolve(new HostConnection(socket)); });
      socket.once("error", error => { clearTimeout(timer); reject(new HostUnavailableError(error.message)); });
    });
  }

  private read(chunk: string) {
    this.buffer += chunk;
    // Searching the whole pending frame on every chunk copies a long frame once per chunk.
    if (!chunk.includes("\n")) return;
    let index: number;
    while ((index = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, index); this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let message: any; try { message = JSON.parse(line); } catch { continue; }
      if (message.op === "write_outcome") {
        if (typeof message.id === "string" && (message.outcome === "written" || message.outcome === "failed"))
          this.replayWriteOutcomes.set(message.id, message.outcome);
        continue;
      }
      if (message.op === "frame") { this.onFrame?.(message as HostFrame); continue; }
      if (message.op === "attached" || (message.op === "refused" && this.attachWaiter && !message.id)) {
        const waiter = this.attachWaiter; this.attachWaiter = null; waiter?.(message); continue;
      }
      if (message.op === "status") { this.statusWaiters.shift()?.(message); continue; }
      if (message.op === "fenced") { this.fenced = true; continue; }
      if (typeof message.id === "string" && this.waiting.has(message.id)) {
        const waiter = this.waiting.get(message.id)!; this.waiting.delete(message.id);
        if (message.op === "refused") waiter.reject(new Error(`host refused: ${message.reason}`));
        else waiter.resolve(message);
      }
    }
  }

  private send(message: unknown) {
    if (this.closed) throw new HostUnavailableError("host connection is closed");
    this.socket.write(`${JSON.stringify(message)}\n`);
  }

  status(timeoutMs = 3_000): Promise<HostStatus> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new HostUnavailableError("host status timed out")), timeoutMs);
      this.statusWaiters.push(message => { clearTimeout(timer); resolve(message); });
      try { this.send({ op: "status" }); } catch (error) { clearTimeout(timer); reject(error); }
    });
  }

  /** Attach as the one coordinator of this execution; frames from `from` onward, replay then live. */
  async attach(from: number, onFrame: (frame: HostFrame) => void): Promise<HostStatus & { until: number; streamingReplay?: boolean }> {
    // Speak the protocol this host was started with, never this release's newest: a host from an
    // earlier release keeps its own protocol for life, and this release must be one that adopts it.
    const { protocol } = await this.status();
    if (!ADOPTABLE_HOST_PROTOCOLS.includes(protocol)) throw new HostUnavailableError(`host protocol ${protocol} is not adoptable by this release`);
    this.protocol = protocol;
    this.onFrame = onFrame;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new HostUnavailableError("host did not answer the attach")), 10_000);
      this.attachWaiter = message => {
        clearTimeout(timer);
        if (message.op === "refused") reject(new HostUnavailableError(`host refused the attach: ${message.reason}`));
        else resolve(message);
      };
      try { this.send({ op: "attach", protocol, from }); } catch (error) { clearTimeout(timer); reject(error); }
    });
  }

  command(message: { op: string; id: string; [key: string]: unknown }): Promise<any> {
    return new Promise((resolve, reject) => {
      this.waiting.set(message.id, { resolve, reject });
      // What the provider is told rests on ledger rows (its turn, its input); they reach the disk
      // first. The barrier releases in call order, so commands keep their order.
      void ledgerDurable().then(() => this.send(message)).catch(error => { this.waiting.delete(message.id); reject(error as Error); });
    });
  }

  onClosed(handler: (reason: string) => void) { if (this.closed) handler("connection closed"); else this.closedHandlers.push(handler); }

  private end(reason: string) {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.waiting.values()) waiter.reject(new HostUnavailableError(`host connection ended: ${reason}`));
    this.waiting.clear();
    for (const handler of this.closedHandlers) handler(reason);
  }

  close() { this.socket.end(); }
}

export type HostLaunch = {
  executionId: string; directory: string; unit: string; hostScript: string; runtime: string;
  manifestDigest: string;
  /** The protocol the started host speaks, when it may differ from this release's (a runner's host). */
  protocol?: number;
};

/** Where a host for this release lives: beside the router helpers this run is pinned to. */
/** What the host program is, by content: two releases with an identical host run the same host. */
export function hostScriptDigest(path: string): string | null {
  try { return createHash("sha256").update(readFileSync(path)).digest("hex"); } catch { return null; }
}

export function hostScriptPath(routerBotDir: string) {
  for (const name of ["scripts/execution-host.js", "scripts/execution-host.ts"]) {
    const path = join(routerBotDir, name);
    if (existsSync(path)) return path;
  }
  throw new HostUnavailableError(`no execution host in ${routerBotDir}`);
}

/**
 * Start the host under the machine's supervisor, outside the coordinator's own lifetime.
 * Linux: one transient system service per execution, its unit name the one-start lock.
 */
async function supervisorCommand(file: string, args: string[], timeout: number) {
  try {
    const result = await promisify(execFile)(file, args, { encoding: "utf8", timeout, maxBuffer: 1024 * 1024 });
    return { status: 0, stdout: result.stdout, stderr: result.stderr, error: null as Error | null, signal: null as string | null };
  } catch (error: any) {
    return { status: typeof error?.code === "number" ? error.code : null,
      stdout: String(error?.stdout || ""), stderr: String(error?.stderr || ""),
      error: typeof error?.code === "number" ? null : error as Error,
      signal: error?.signal ? String(error.signal) : null };
  }
}

/**
 * `waiter` is a command that only waits for something (a watch): its unit gets the smallest
 * processor weight (1 against an agent's 100) and nice 19, so it takes almost no time from agents
 * or Concierge. On 2026-11-03 a watch that re-read 17 hours of journal every minute used about two
 * hours of processor at normal priority during a saturated stretch, and nothing showed it. Not
 * `CPUWeight=idle`: the host in the same unit must still answer status within seconds when the
 * server is saturated, and an idle group gets nothing then. Disk weights are not set because the
 * server's RAID device ignores them (see agent-work-slice).
 */
export type HostPriority = "agent" | "waiter";

export async function startHost(input: {
  stateDir: string; executionId: string; routerBotDir: string; runtime?: string; priority?: HostPriority;
  /** Paths the host's unit cannot see at all (systemd InaccessiblePaths); a runner hides the owner's state. */
  hiddenPaths?: string[];
  manifest: { executable: string; args: string[]; cwd: string; environment: Record<string, string>; initialInput: string; initialMeta?: Record<string, unknown>;
    /** On a runner: the file where the runner records each time it reached the owner, and how long the host waits without one. */
    ownerContact?: { file: string; fenceMs: number } };
}): Promise<HostLaunch> {
  const directory = executionDirectory(input.stateDir, input.executionId);
  // Everything before the supervisor is asked is a definite refusal: nothing can be running.
  let bytes: string, hostScript: string;
  try {
    mkdirSync(join(input.stateDir, "exec"), { recursive: true, mode: 0o700 });
    mkdirSync(directory, { mode: 0o700 });
    const manifest = { version: 1, executionId: input.executionId, ...input.manifest };
    bytes = JSON.stringify(manifest);
    writeFileSync(join(directory, "manifest.json"), bytes, { mode: 0o600, flag: "wx" });
    chmodSync(directory, 0o700);
    hostScript = hostScriptPath(input.routerBotDir);
  } catch (error) { throw new HostNotStartedError(error instanceof Error ? error.message : String(error)); }
  const runtime = input.runtime ?? process.execPath;
  const unit = executionUnit(input.executionId);
  // The execution record and its turn must be on disk before a host can start working on them.
  await ledgerDurable();
  if (process.platform === "linux") {
    const result = await supervisorCommand("systemd-run", [
      `--unit=${unit}`, `--slice=${AGENT_WORK_SLICE}`, "--service-type=exec", "--collect", "--quiet",
      "--property=Restart=no", "--property=KillMode=control-group", "--property=IOAccounting=yes",
      ...(input.priority === "waiter" ? ["--nice=19", "--property=CPUWeight=1"] : []),
      ...(input.hiddenPaths ?? []).map(path => `--property=InaccessiblePaths=-${path}`),
      `--description=Concierge agent execution ${input.executionId}`,
      `--working-directory=${directory}`,
      ...agentLedgerImageCommand([runtime, "run", hostScript, directory]),
    ], 30_000);
    // A refusal the supervisor stated means no unit; a timeout or a lost answer does not, and is
    // left to custody (hostCustody), which asks the supervisor what actually exists.
    if (result.error || result.signal) throw new HostUnavailableError(`systemd-run did not answer: ${String(result.error ?? result.signal)}`);
    if (result.status !== 0) throw new HostNotStartedError(`systemd-run refused the host: ${(result.stderr || result.stdout).trim()}`);
  } else if (process.platform === "darwin") {
    // One launchd job per execution, started through the agent-host app like the service itself, so
    // macOS attributes the agent's permissions to that app. Its label is the one-start lock.
    const launcher = macAgentHostLauncher();
    if (!launcher) throw new HostNotStartedError("this Mac's service names no agent-host launcher");
    const plist = join(directory, "job.plist");
    try { writeFileSync(plist, launchdJob(unit, [launcher, runtime, "run", hostScript, directory], directory, input.priority ?? "agent"), { mode: 0o644, flag: "wx" }); }
    catch (error) { throw new HostNotStartedError(error instanceof Error ? error.message : String(error)); }
    const result = await supervisorCommand("launchctl", ["bootstrap", launchdDomain(), plist], 30_000);
    if (result.error || result.signal) throw new HostUnavailableError(`launchctl did not answer: ${String(result.error ?? result.signal)}`);
    if (result.status !== 0) {
      // Only a label launchd says it does not hold proves nothing started.
      if (await launchdJobState(input.executionId) === "missing") throw new HostNotStartedError(`launchd refused the host: ${(result.stderr || result.stdout).trim()}`);
      throw new HostUnavailableError(`launchd answered ${result.status} for a job it holds: ${(result.stderr || result.stdout).trim()}`);
    }
  } else {
    throw new HostNotStartedError(`no execution host supervisor on ${process.platform}`);
  }
  return { executionId: input.executionId, directory, unit, hostScript, runtime,
    manifestDigest: createHash("sha256").update(bytes).digest("hex") };
}

/**
 * What the machine's supervisor says about an execution's host. Only an answer it gave counts:
 * a query that failed or timed out is `unknown`, never "gone".
 */
export type SupervisorView = "alive" | "gone" | "unknown";
export async function hostSupervisorView(executionId: string): Promise<SupervisorView> {
  if (process.platform === "darwin") {
    const state = await launchdJobState(executionId);
    return state === "running" ? "alive" : state === "stopped" || state === "missing" ? "gone" : "unknown";
  }
  if (process.platform !== "linux") return "unknown";
  const result = await supervisorCommand("systemctl", ["show", `${executionUnit(executionId)}.service`, "--property=ActiveState", "--property=LoadState"], 10_000);
  if (result.status !== 0 || result.error) return "unknown";
  // Read by name: systemd prints properties in its own order, not the order asked for.
  const properties = new Map(result.stdout.trim().split("\n").map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1).trim()] as const));
  const active = properties.get("ActiveState") ?? "", load = properties.get("LoadState") ?? "";
  if (["active", "activating", "deactivating", "reloading", "refreshing"].includes(active)) return "alive";
  // A transient unit that ended is collected: it reads as not found and inactive.
  if ((active === "inactive" || active === "failed") && (load === "not-found" || load === "loaded")) return "gone";
  return "unknown";
}

/**
 * What launchd says about an execution's job: `missing` only when it answers that it holds no such
 * label (exit 113), `stopped` when the job is loaded and its process has ended.
 */
async function launchdJobState(executionId: string): Promise<"running" | "stopped" | "missing" | "unknown"> {
  const result = await supervisorCommand("launchctl", ["print", `${launchdDomain()}/${executionUnit(executionId)}`], 10_000);
  if (result.error || result.signal) return "unknown";
  if (result.status === 113) return "missing";
  if (result.status !== 0) return "unknown";
  // The job's own state is the first, least indented `state =` line; nested sections repeat the key.
  const state = /^\tstate = (.+)$/m.exec(result.stdout)?.[1]?.trim();
  if (state === "running") return "running";
  if (state === "not running") return "stopped";
  return "unknown";
}

/**
 * Removes a finished execution's launchd job, which launchd keeps loaded after its process ends.
 * Only a job launchd reports as stopped is removed, because removing a running job would end it.
 */
export async function retireHostJob(executionId: string): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const state = await launchdJobState(executionId);
  if (state === "stopped") await supervisorCommand("launchctl", ["bootout", `${launchdDomain()}/${executionUnit(executionId)}`], 10_000);
  return state === "missing" || (state === "stopped" && await launchdJobState(executionId) === "missing");
}

function launchdJob(label: string, programArguments: string[], directory: string, priority: HostPriority) {
  const text = (value: string) => `<string>${value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key>${text(label)}
  <key>AssociatedBundleIdentifiers</key><array>${text("com.tejasdc.agent-host")}</array>
  <key>ProgramArguments</key><array>${programArguments.map(text).join("")}</array>
  <key>WorkingDirectory</key>${text(directory)}
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><false/>
  <key>ProcessType</key>${text(priority === "waiter" ? "Background" : "Interactive")}
  <key>StandardOutPath</key>${text(join(directory, "host.log"))}
  <key>StandardErrorPath</key>${text(join(directory, "host.log"))}
  <key>SoftResourceLimits</key><dict><key>NumberOfFiles</key><integer>65536</integer></dict>
</dict></plist>
`;
}

/**
 * The one decision about a host that does not answer, used at startup and by a live run that lost
 * its connection: alive or unknown keeps custody (the agent may still act); positively gone settles
 * from the record when it holds the provider's exit, and only otherwise is the run lost.
 */
export type HostCustody = "answering" | "held" | "settle-from-record" | "dead";
export async function hostCustody(directory: string, executionId: string): Promise<HostCustody> {
  try {
    const connection = await HostConnection.connect(hostSocketPath(directory), 3_000);
    try { if ((await connection.status()).executionId === executionId) return "answering"; }
    finally { connection.close(); }
  } catch { /* decided by the supervisor and the record */ }
  if (await hostSupervisorView(executionId) !== "gone") return "held";
  try { for await (const frame of streamJournal(directory)) if (frame.k === "x") return "settle-from-record"; } catch {}
  return "dead";
}

/** The release file a running host was started from, read from the process itself. */
export function hostScriptOfProcess(hostPid: number): string | null {
  try { return readFileSync(`/proc/${hostPid}/cmdline`, "utf8").split("\0")[2] || null; } catch { return null; }
}

export async function connectWhenReady(socketPath: string): Promise<HostConnection> {
  const startedAtMs = Date.now();
  let last: unknown = null;
  for (let attempt = 1; ; attempt++) {
    const connected = await HostConnection.connect(socketPath).catch(error => { last = error; return null; });
    if (connected) return connected;
    const next = nextRetry({ policy: RETRY_POLICIES.hostStart, attempt, startedAtMs, nowMs: Date.now(), classification: "transient" });
    if (next.action === "stop") break;
    await new Promise(resolve => setTimeout(resolve, Math.max(0, next.atMs - Date.now())));
  }
  throw new HostUnavailableError(`the execution host never opened its socket: ${last instanceof Error ? last.message : String(last)}`);
}

/**
 * A host on this coordinator's own machine: started under systemd or launchd, reached through its
 * socket, its journal read from disk. Exactly the behaviour every hosted run had before runners.
 */
export class LocalHostAccess implements HostAccess {
  readonly place = "local" as const;
  readonly directory: string;
  constructor(private readonly stateDir: string, readonly executionId: string, private readonly routerBotDir?: string,
    private readonly priority?: HostPriority) {
    this.directory = executionDirectory(stateDir, executionId);
  }
  launch(manifest: HostManifest): Promise<HostLaunch> {
    if (!this.routerBotDir) throw new HostNotStartedError("the run names no release helper folder to start its host from");
    const { inheritEnvironment, ...rest } = manifest;
    // A local host starts from the coordinator's own environment, as a child process would.
    const environment = { ...(inheritEnvironment ? process.env as Record<string, string> : {}), ...manifest.environment };
    dropCredentialsOutrankingClaudeToken(environment, manifest.environment);
    return startHost({ stateDir: this.stateDir, executionId: this.executionId, routerBotDir: this.routerBotDir, priority: this.priority,
      manifest: { ...rest, environment } });
  }
  connectWhenReady() { return connectWhenReady(hostSocketPath(this.directory)); }
  connect(timeoutMs?: number) { return HostConnection.connect(hostSocketPath(this.directory), timeoutMs); }
  custody() { return hostCustody(this.directory, this.executionId); }
  journal() { return streamJournal(this.directory); }
  release() { return releaseHost(this.directory, this.executionId); }
  stopSuperseded() { return stopSupersededHost(this.directory, this.executionId); }
  supervisorView() { return hostSupervisorView(this.executionId); }
}

export type HostedExecution = {
  /** Start a new execution, attach to one still running, or settle one whose host left a finished record. */
  mode: "launch" | "adopt" | "adopt-record";
  executionId: string;
  /**
   * The provider CLI by absolute path: the host's supervisor gives it no PATH of its own. Only a
   * launch needs it; taking back a running execution must not depend on finding the CLI again.
   */
  executable?: string;
  stateDir: string;
  /** The release's helper folder the host program is taken from; by default the run's own pinned one. */
  routerBotDir?: string;
  /** Where the host is; by default this machine (LocalHostAccess). */
  access?: HostAccess;
  /** Ledger custody steps; each is called once, in order, never for a replayed fact. */
  onLaunched?: (launch: HostLaunch) => void;
  onAttached?: (status: HostStatus & { until: number }) => void;
  onExited?: (exit: { code: number | null; signal: string | null }) => void;
  onReleased?: () => void;
};

/**
 * A provider transport whose process lives in a host. Within one coordinator it behaves exactly
 * like a child process: lines out, lines in, close, signals, exit. Across a coordinator restart
 * the next coordinator attaches in `adopt` mode, and the frames already recorded are replayed
 * through the same handlers with their original times, so its state is rebuilt, not guessed.
 */
export class HostedClaudeCodeTransport implements ClaudeCodeTransport {
  private readonly access: HostAccess;
  private link: HostLink | null = null;
  constructor(private readonly execution: HostedExecution,
    /** `inactivityMs: null` sets no limit: an outside run is watched, never policed (outside-codex.ts). */
    private readonly timeouts: { inactivityMs?: number | null; shutdownGraceMs?: number } = {},
    /** Files the provider reads by path, written where the host runs (a runner writes its own copy). */
    private readonly files: HostRunnerFile[] = []) {
    this.access = execution.access ?? new LocalHostAccess(execution.stateDir, execution.executionId, execution.routerBotDir);
  }

  /**
   * Claude's transcript is read where Claude runs. A runner's link follows it there and sends each
   * pickup back; on this machine the caller reads the transcript itself (null).
   */
  transcriptWatcher(): ((input: { sessionUuid: string; fromStart: boolean; onPickup: (pickup: any) => void }) => () => void) | null {
    if (this.access.place !== "runner") return null;
    return input => {
      // A resumed conversation asks before the host is attached; the watch starts on each link.
      const watch = { input, stop: null as (() => void) | null, stopped: false };
      this.watches.add(watch);
      if (this.link?.watchTranscript) watch.stop = this.link.watchTranscript(input);
      return () => { watch.stopped = true; this.watches.delete(watch); watch.stop?.(); };
    };
  }
  private readonly watches = new Set<{ input: { sessionUuid: string; fromStart: boolean; onPickup: (pickup: any) => void }; stop: (() => void) | null; stopped: boolean }>();
  private linkAttached(link: HostLink) {
    this.link = link;
    for (const watch of this.watches) if (!watch.stopped && link.watchTranscript) { watch.stop?.(); watch.stop = link.watchTranscript(watch.input); }
  }

  run(input: Parameters<ClaudeCodeTransport["run"]>[0]): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    const execution = this.execution;
    const inactivityMs = this.timeouts.inactivityMs === null ? null : this.timeouts.inactivityMs ?? 30 * 60_000;
    const shutdownGraceMs = this.timeouts.shutdownGraceMs ?? 2_000;
    const access = this.access;
    if (execution.mode === "adopt-record") return this.runFromRecord(input);
    return new Promise((resolve, reject) => {
      const adopted=execution.mode==="adopt";
      if(adopted)activeAdoptedRuns++;
      let connection: HostLink | null = null;
      let settled = false, exited = false, inputClosing = false;
      let terminationError: Error | null = null;
      let inactivity: ReturnType<typeof setTimeout> | null = null;
      const timers: Array<ReturnType<typeof setTimeout>> = [];
      const clear = () => { if (inactivity) clearTimeout(inactivity); inactivity = null; for (const timer of timers.splice(0)) clearTimeout(timer); };
      const finish = (error: Error | null, exit?: { code: number | null; signal: NodeJS.Signals | null }) => {
        if (settled) return;
        settled = true; clear();
        if(adopted)activeAdoptedRuns--;
        if (error) reject(error); else resolve(exit!);
      };
      const signal = (name: "SIGTERM" | "SIGKILL") => {
        if (exited || !connection) return;
        void connection.command({ op: "signal", id: `signal-${name}-${randomUUID()}`, signal: name }).catch(() => {});
      };
      const scheduleKill = () => { timers.push(setTimeout(() => signal("SIGKILL"), shutdownGraceMs)); };
      const terminateWithError = (error: unknown) => {
        if (terminationError || exited) return;
        terminationError = error instanceof Error ? error : new Error(String(error));
        if (inactivity) clearTimeout(inactivity); inactivity = null;
        closeInput(false);
        signal("SIGTERM"); scheduleKill();
      };
      const closeInput = (graceful = true) => {
        if (inputClosing || !connection) return;
        inputClosing = true;
        void connection.command({ op: "close", id: `close-${execution.executionId}` }).catch(() => {});
        if (graceful) timers.push(setTimeout(() => { signal("SIGTERM"); scheduleKill(); }, shutdownGraceMs));
      };
      // No provider activity is the provider's silence, not the host's: a host that stopped reading
      // because its disk is full is waiting on space, and the timer waits with it.
      const resetInactivity = () => {
        if (!replayEnded || inactivityMs === null) return;
        if (inactivity) clearTimeout(inactivity);
        inactivity = setTimeout(() => {
          if (settled) return;
          void (connection?.status().catch(() => null) ?? Promise.resolve(null)).then(status => {
            if (status?.journalError) { resetInactivity(); return; }
            terminateWithError(new Error(`claude-code produced no provider activity for ${inactivityMs}ms`));
          });
        }, inactivityMs);
      };
      const write = (value: string, meta?: TransportFrameMeta) => {
        if (!connection || inputClosing || exited) return Promise.reject(new HostWriteRefusedError("claude-code stdin is closed"));
        const line = value.endsWith("\n") ? value.slice(0, -1) : value;
        return connection.command({ op: "submit", id: meta?.commandId ?? randomUUID(), line, meta: meta ?? null }).then(receipt => {
          if (receipt.written === true) return;
          // `false` is the host's record that the line was never written; anything else is not proof.
          if (receipt.written === false) throw new HostWriteRefusedError(`claude-code stdin refused the write: ${receipt.error ?? "not written"}`);
          throw new WriteOutcomeUnknownError("the host has not confirmed this write");
        }, error => { throw new WriteOutcomeUnknownError(`the host connection ended before confirming this write: ${error instanceof Error ? error.message : String(error)}`); });
      };

      // ---- frames -------------------------------------------------------------------------
      // Frames up to the host's sequence at attach (`replayUntil`) are the predecessor's history.
      // They are collected whole, so each recorded write is replayed with its recorded outcome,
      // and handed over only after this run's writer exists; then the run is told the history
      // ended. Nothing in between can act on the live process (design §3.1 step 4).
      let replayUntil = 0, ready = false, replayEnded = false, lastSeen = 0, received = 0;
      let replayFrames=0,replayBytes=0,replayMaxFrameMs=0,journalBytes:number|null=null;
      let providerPid:number|null=null,spawnError:string|null=null,initialWritten=false;
      let streamingReplay = false;
      let replayOutcomes = new Map<string, "written" | "failed">();
      // Frames can arrive in the same chunk as the attach answer, before the history's end is known
      // here; they wait unsorted until it is (`early`), then are sorted once.
      const early: HostFrame[] = [];
      const history: HostFrame[] = [];
      const pendingLive: HostFrame[] = [];
      const handle = (frame: HostFrame, replayed: boolean, outcomes?: Map<string, "written" | "failed">) => {
        const started=performance.now();
        lastSeen = frame.s;
        if(replayed){replayFrames++;if(frame.k==="o"||frame.k==="e")replayBytes+=Buffer.byteLength(String(frame.d));}
        if (frame.k === "o") input.onStdout(`${frame.d}\n`, replayed ? frame.t : undefined);
        else if (frame.k === "e") input.onStderr(String(frame.d));
        else if (frame.k === "h" && typeof frame.d?.providerPid === "number") providerPid=frame.d.providerPid;
        else if (frame.k === "c" && frame.d?.op === "spawn-error") spawnError=String(frame.d.error??'provider spawn failed');
        else if (frame.k === "c" && frame.d?.op === "written" && frame.d?.id === "initial") initialWritten=true;
        else if (frame.k === "i" && replayed && frame.d?.id !== "initial") {
          const outcome = outcomes?.get(frame.d.id) ?? "unknown";
          // A write the host recorded as failed never reached the provider and rebuilds nothing.
          if (outcome !== "failed") input.onReplayedInput?.(frame.d.line, frame.d.meta ?? null, frame.t, outcome);
        } else if (frame.k === "x") {
          exited = true;
          const exit = { code: frame.d?.code ?? null, signal: (frame.d?.signal ?? null) as NodeJS.Signals | null };
          execution.onExited?.(exit);
          // The host keeps its record until the turn's result is durably settled; the turn's owner
          // releases it afterwards (releaseHost), so a crash in between still finds it.
          if (!replayEnded) { replayEnded = true; input.onReplayEnd?.(); }
          if (terminationError) finish(terminationError);
          else if (spawnError && providerPid === null && !initialWritten)
            finish(new ProviderDispatchError({message:`The provider command could not start: ${spawnError}`,
              failureClass:"retryable",terminalConfirmed:true,toolsUsed:[],localPrerequisiteUnavailable:true}));
          else finish(null, exit);
          return;
        }
        if (!replayed && (frame.k === "o" || frame.k === "e")) resetInactivity();
        if(replayed)replayMaxFrameMs=Math.max(replayMaxFrameMs,performance.now()-started);
      };
      const recordReplay=()=>log("info","execution_replay_workload",{
        execution_id:execution.executionId,replay_frames:replayFrames,replay_bytes:replayBytes,
        journal_bytes:journalBytes,max_frame_ms:Math.round(replayMaxFrameMs),active_adopted_runs:activeAdoptedRuns,
      });
      const endHistory = () => {
        if (replayEnded || !ready) return;
        // Sequences are contiguous, so the history is complete exactly when the last frame sorted
        // into it reaches the boundary; what has merely been received (perhaps in one chunk with
        // the attach answer) does not count until it has been sorted.
        if ((streamingReplay ? lastSeen : (history.at(-1)?.s ?? lastSeen)) < replayUntil) return;
        if (streamingReplay) {
          replayEnded = true;
          recordReplay();
          input.onReplayEnd?.();
          replayOutcomes.clear();
          resetInactivity();
          for (const frame of pendingLive.splice(0)) sort(frame);
          return;
        }
        const outcomes = new Map<string, "written" | "failed">();
        for (const frame of history) if (frame.k === "c" && typeof frame.d?.id === "string") {
          if (frame.d.op === "written") outcomes.set(frame.d.id, "written");
          if (frame.d.op === "write-failed") outcomes.set(frame.d.id, "failed");
        }
        for (const frame of history.splice(0)) { if (settled) return; try { handle(frame, true, outcomes); } catch (error) { terminateWithError(error); } }
        if (!replayEnded) { replayEnded = true; input.onReplayEnd?.(); }
        recordReplay();
        resetInactivity();
        for (const frame of pendingLive.splice(0)) sort(frame);
      };
      // Every frame is taken once, in sequence, whichever connection carried it.
      const dispatch = (frame: HostFrame) => {
        if (frame.s <= received || settled) return;
        received = frame.s;
        sort(frame);
      };
      const sort = (frame: HostFrame) => {
        if (!ready) { early.push(frame); return; }
        if (frame.s <= replayUntil && !replayEnded) {
          if (streamingReplay) {
            try { handle(frame, true, replayOutcomes); } catch (error) { terminateWithError(error); }
          } else history.push(frame);
          endHistory(); return;
        }
        if (!replayEnded) { pendingLive.push(frame); return; }
        try { handle(frame, false); } catch (error) { terminateWithError(error); }
      };

      // ---- connection and custody ------------------------------------------------------------
      const attachTo = async (next: HostLink) => {
        connection = next;
        this.linkAttached(next);
        replayOutcomes = next.replayWriteOutcomes;
        const attached = await next.attach(received + 1, dispatch);
        next.onClosed(reason => {
          if (settled) return;
          if (next.fenced) { finish(new HostUnavailableError("another Concierge attached to this execution")); return; }
          void keepCustody(reason);
        });
        return attached;
      };
      // The host keeps the provider when only the connection breaks. Whether it is still there is
      // decided the same way as at startup: answering reattaches, alive or unknown keeps trying
      // (the run stays held; the agent may still be acting), positively gone settles from its
      // record when the record holds the exit, and only otherwise is the run lost.
      const keepCustody = async (reason: string) => {
        for (let attempt = 0; !settled; attempt++) {
          const custody = await access.custody();
          if (custody === "answering") {
            try { await establish(await access.connect(3_000)); return; } catch { /* decide again */ }
          } else if (custody === "settle-from-record") {
            // The record is the evidence; no socket is needed to read it. A run that never attached
            // gets its boundary and a writer that refuses (the provider has exited) from the record.
            const record = access.journal();
            let lastRecordSeq = 0;
            const outcomes = new Map<string, "written" | "failed">();
            for await (const frame of record) {
              lastRecordSeq = frame.s;
              if (frame.k === "c" && typeof frame.d?.id === "string") {
                if (frame.d.op === "written") outcomes.set(frame.d.id, "written");
                if (frame.d.op === "write-failed") outcomes.set(frame.d.id, "failed");
              }
            }
            if (!ready) {
              if (execution.mode === "adopt") replayUntil = lastRecordSeq;
              input.onInterruptReady?.(async () => { throw new HostWriteRefusedError("the provider has exited"); });
              input.onStdinReady?.(() => Promise.reject(new HostWriteRefusedError("the provider has exited")), () => {});
              ready = true;
              for (const frame of early.splice(0)) sort(frame);
            }
            streamingReplay = true;
            replayOutcomes = outcomes;
            for await (const frame of access.journal()) dispatch(frame);
            endHistory();
            if (!settled) finish(new HostUnavailableError("the execution host left a record that ends without the provider's exit"));
            return;
          } else if (custody === "dead") {
            finish(new HostLostError(`the execution host stopped without recording the provider's exit (${reason})`));
            return;
          }
          await new Promise(resolve => setTimeout(resolve, attempt < 3 ? 1_000 : 30_000));
        }
      };

      let launched = false;
      // The first attachment, whichever path reaches it, sets the history boundary and hands the
      // run its writer; later attachments only continue the frames.
      const establish = async (next: HostLink) => {
        const attached = await attachTo(next);
        if (ready) return;
        // The host computes `until` in the same synchronous step that starts the replay, so it is
        // exactly the predecessor's history; anything later is live. A launch has no history.
        if (execution.mode === "adopt") replayUntil = attached.until;
        streamingReplay = attached.streamingReplay === true;
        journalBytes=typeof attached.journalBytes==="number"?attached.journalBytes:null;
        execution.onAttached?.(attached);
        input.onInterruptReady?.(async () => {
          if (exited || !connection) throw new HostWriteRefusedError("the provider has exited");
          await connection.command({ op: "signal", id: `interrupt-${randomUUID()}`, signal: "SIGINT" });
          timers.push(setTimeout(() => { signal("SIGTERM"); scheduleKill(); }, 5_000));
        });
        input.onStdinReady?.((value: string, meta?: TransportFrameMeta) => write(value, meta), () => closeInput());
        input.onProtocolActivityReady?.(resetInactivity);
        ready = true;
        for (const frame of early.splice(0)) sort(frame);
        endHistory();
      };
      const begin = async () => {
        if (execution.mode === "launch") {
          const executable = execution.executable;
          if (!executable) throw new HostUnavailableError("the run names no provider executable to launch");
          if (access.place === "local" && !(execution.routerBotDir ?? input.environment?.CONCIERGE_ROUTER_BOT_DIR))
            throw new HostUnavailableError("the run names no release helper folder to start its host from");
          // From here a host may exist even if this call fails (a supervisor that accepted the start
          // but whose answer was lost); only the launch's own definite refusals mean it does not.
          launched = true;
          // The coordinator's own environment never leaves its machine: a local host inherits it
          // (as a child process would), a runner builds the provider's environment from its own.
          const launch = await (execution.access ? access : new LocalHostAccess(execution.stateDir, execution.executionId,
            execution.routerBotDir ?? input.environment?.CONCIERGE_ROUTER_BOT_DIR)).launch({ executable, args: input.args, cwd: input.cwd,
              environment: input.environment ?? {}, inheritEnvironment: input.inheritEnvironment !== false,
              initialInput: input.stdin.endsWith("\n") ? input.stdin.slice(0, -1) : input.stdin,
              initialMeta: { kind: "initial" } }, this.files);
          execution.onLaunched?.(launch);
          await establish(await access.connectWhenReady());
        } else {
          await establish(await access.connect());
        }
      };
      begin().catch(error => {
        // Once a host may exist, no failure to reach or record it unwinds the run: custody decides.
        if ((execution.mode === "adopt" || (launched && !(error instanceof HostNotStartedError))) && !settled) {
          void keepCustody(error instanceof Error ? error.message : String(error)); return;
        }
        finish(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  /**
   * The host is gone but its record holds the provider's exit: the run is rebuilt from the record
   * alone and settles from its own evidence, never as an interruption (it cannot write any more).
   */
  private async runFromRecord(input: Parameters<ClaudeCodeTransport["run"]>[0]): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
    let exit: HostFrame | null = null;
    const outcomes = new Map<string, "written" | "failed">();
    for await (const frame of this.access.journal()) {
      if (frame.k === "x") exit = frame;
      if (frame.k === "c" && typeof frame.d?.id === "string") {
        if (frame.d.op === "written") outcomes.set(frame.d.id, "written");
        if (frame.d.op === "write-failed") outcomes.set(frame.d.id, "failed");
      }
    }
    if (!exit) throw new HostUnavailableError("the execution's record holds no exit");
    input.onInterruptReady?.(async () => { throw new HostWriteRefusedError("the provider has exited"); });
    input.onStdinReady?.(() => Promise.reject(new HostWriteRefusedError("the provider has exited")), () => {});
    for await (const frame of this.access.journal()) {
      if (frame.k === "o") input.onStdout(`${frame.d}\n`, frame.t);
      else if (frame.k === "e") input.onStderr(String(frame.d));
      else if (frame.k === "i" && frame.d?.id !== "initial") {
        const outcome = outcomes.get(frame.d.id) ?? "unknown";
        if (outcome !== "failed") input.onReplayedInput?.(frame.d.line, frame.d.meta ?? null, frame.t, outcome);
      }
    }
    input.onReplayEnd?.();
    this.execution.onExited?.({ code: exit.d?.code ?? null, signal: exit.d?.signal ?? null });
    return { code: exit.d?.code ?? null, signal: (exit.d?.signal ?? null) as NodeJS.Signals | null };
  }
}

/** The host is positively gone and recorded no exit: what the provider did is unconfirmed. */
export class HostLostError extends Error {}

/** Two-pass recovery can scan a journal without retaining its output frames in memory. */
export async function* streamJournal(directory: string): AsyncGenerator<HostFrame> {
  let rest = "";
  for await (const chunk of createReadStream(join(directory, "journal"), { encoding: "utf8", highWaterMark: 64 * 1024 })) {
    rest += chunk;
    const lines = rest.split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (!line) continue;
      try { yield JSON.parse(line) as HostFrame; } catch { /* torn tail */ }
    }
  }
}

/** Ends a host's custody once the turn's outcome is durably the owner's; refused while it still runs. */
export async function releaseHost(directory: string, executionId: string): Promise<boolean> {
  try {
    const connection = await HostConnection.connect(hostSocketPath(directory), 3_000);
    try { await connection.attach(Number.MAX_SAFE_INTEGER, () => {}); await connection.command({ op: "release", id: `release-${executionId}` }); return true; }
    finally { connection.close(); }
  } catch { return false; }
}

/** Stop an abandoned provider only when a later turn already entered its conversation. */
export async function stopSupersededHost(directory: string, executionId: string): Promise<boolean> {
  const stopUnit = async () => {
    // The unit name is derived from the exact execution ID and owns the provider process group.
    if (process.platform === 'linux')
      await supervisorCommand('systemctl',['stop',`${executionUnit(executionId)}.service`],10_000);
    else if (process.platform === 'darwin')
      await supervisorCommand('launchctl',['bootout',`${launchdDomain()}/${executionUnit(executionId)}`],10_000);
    if (await hostSupervisorView(executionId) === 'gone') return true;
    await new Promise(resolve => setTimeout(resolve,1_000));
    return await hostSupervisorView(executionId) === 'gone';
  };
  const connection = await HostConnection.connect(hostSocketPath(directory), 3_000).catch(() => null);
  if (!connection) return stopUnit();
  try {
    const status = await connection.status();
    if (status.executionId !== executionId) return false;
    if (status.exit) return true;
    await connection.attach(Number.MAX_SAFE_INTEGER, () => {});
    await connection.command({ op: "signal", id: `superseded-term-${executionId}`, signal: "SIGTERM" });
    await new Promise(resolve => setTimeout(resolve, 5_000));
    if ((await connection.status()).exit) return true;
    await connection.command({ op: "signal", id: `superseded-kill-${executionId}`, signal: "SIGKILL" });
    await new Promise(resolve => setTimeout(resolve, 1_000));
    return !!(await connection.status()).exit;
  } catch {
    return stopUnit();
  } finally { connection.close(); }
}

/** A write the host recorded as never made: the input provably did not reach the provider. */
export class HostWriteRefusedError extends Error {}
/** A write whose outcome nobody recorded (connection lost, unconfirmed): it may have reached the provider. */
export class WriteOutcomeUnknownError extends Error {}
