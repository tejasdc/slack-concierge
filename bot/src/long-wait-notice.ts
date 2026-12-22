/**
 * A background `router-actions.sh wait` of half an hour or more keeps the run open for its whole
 * length, with nothing registered to wake the session when it ends. On 2026-12-22 a session held a
 * request for an hour that way and its requester read it as stalled. This tells the agent, just
 * before the command starts, about the watch that does the same job without holding the run. It
 * never refuses a call: agents are never handcuffed [decision: agents-are-never-handcuffed].
 */
export const LONG_WAIT_MINUTES = 30;

const WAIT_COMMAND = /(?:\brouter-actions\.sh\b|\$\{?CONCIERGE_ROUTER_ACTIONS\}?)[^\n;&|]*?\bwait\b[^\n;&|]*?--timeout[= ]\s*(\d+(?:\.\d+)?)\s*(s|m|h)?\b/;

/** The minutes a `router-actions.sh wait --timeout` asks for, or null when the command is not one. */
export function waitTimeoutMinutes(command: string): number | null {
  const match = WAIT_COMMAND.exec(command);
  if (!match) return null;
  const amount = Number(match[1]);
  const unit = match[2] ?? 's';
  return unit === 'h' ? amount * 60 : unit === 'm' ? amount : amount / 60;
}

export const LONG_WAIT_ADVICE = 'This background wait keeps your run open until it ends, and nothing wakes you if the run is stopped or the work outlasts it. For work that runs for hours, register a watch that wakes you when it ends (router-actions.sh sessions watch command --cwd <dir> --until <deadline> -- tail --pid=<pid> -f /dev/null, or sessions watch file on its result file), name it with --waiting-on-watch <watch-id> in a --partial on each open request, and end your turn instead.';

export function longWaitNotice(toolName: string, input: Record<string, any>, command: string | null): string | null {
  if (toolName !== 'Bash' || input.run_in_background !== true || !command) return null;
  const minutes = waitTimeoutMinutes(command);
  return minutes !== null && minutes >= LONG_WAIT_MINUTES ? LONG_WAIT_ADVICE : null;
}
