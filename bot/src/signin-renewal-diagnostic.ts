import {execFile} from 'node:child_process';
import {join} from 'node:path';

const UNKNOWN = 'unknown';
const CONSOLE_STATES = ['on-console','off-console','unavailable',UNKNOWN] as const;
const WINDOW_STATES = ['present','absent','unavailable',UNKNOWN] as const;
const LOCK_STATES = ['locked','unlocked',UNKNOWN] as const;
const CONNECTION_STATES = ['connected','disconnected','host-unavailable',UNKNOWN] as const;
const BINDING = /^(?:tab:[0-9]{1,10}|chrome|unknown)$/;
const BROWSER_EVIDENCE = /\nBROWSER_EVIDENCE: connection=(connected|disconnected|host-unavailable|unknown) binding=(tab:[0-9]{1,10}|chrome|unknown)[ \t\r\n]*$/;
const BROWSER_UNAVAILABLE = 'PREAUTH_BROWSER_UNAVAILABLE:';
const ENTRANCE_BLOCKED = 'PREAUTH_ENTRANCE_BLOCKED:';
const HOST_UNAVAILABLE = 'The browser access host is unavailable';

export function preauthFailure(body: string) {
    // Keep the same precedence for historical results and for new writes.
    if (body.startsWith(BROWSER_UNAVAILABLE)
      || (body.includes('No task tab was created') && body.includes('no account was switched')
        && body.includes('no sign-in link or code was accessed'))) return 'browser-unavailable';
    if (body.startsWith(ENTRANCE_BLOCKED)
      || (body.includes('Journal to open today') && body.includes('Accounts was not accessible')
        && body.includes('no provider sign-in was started') && body.includes('no link or code was obtained')))
        return 'entrance-blocked';
    return null;
}

// Match the entire designated line. A word in copied prose or a URL is not an error report.
const SAFE_ERRORS = [
    [/^(?:-10005(?: cgWindowNotFound)?|cgWindowNotFound)$/, '-10005 cgWindowNotFound'],
    [/^The user changed Google Chrome$/, 'The user changed Google Chrome'],
    [/^Computer Use cannot target Tejas[’']s personal browser$/, 'Computer Use cannot target Tejas’s personal browser'],
    [/^Cannot read properties of undefined \(reading ['"]?map['"]?\)$/, 'Cannot read properties of undefined (reading map)'],
    [/^(?:Browser operation timed out|Computer Use timed out opening a tab|timed out|timeout)$/i, 'Browser operation timed out'],
] as const;

function preauthErrorLine(body: string) {
    const prefix = [BROWSER_UNAVAILABLE, ENTRANCE_BLOCKED].find(candidate => body.startsWith(candidate));
    if (!prefix) return '';
    return body.slice(prefix.length).split('\n', 1)[0]!.trim().replace(/\.$/, '');
}

export function isRenewalWindowUnavailable(body:string):boolean {
    return preauthErrorLine(body)==='-10005 cgWindowNotFound';
}

function browserConnection(body: string, browser: RegExpExecArray | null) {
    return browser?.[1] ?? (preauthErrorLine(body) === HOST_UNAVAILABLE ? 'host-unavailable' : UNKNOWN);
}

export function sanitizePreauthError(body: unknown) {
    if (typeof body !== 'string') return null;
    const failure = preauthFailure(body);
    if (!failure) return null;
    const prefix = failure === 'browser-unavailable' ? BROWSER_UNAVAILABLE : ENTRANCE_BLOCKED;
    const line = preauthErrorLine(body);
    const error = SAFE_ERRORS.find(([match]) => match.test(line))?.[1];
    const detail = error ?? (browserConnection(body, BROWSER_EVIDENCE.exec(body)) === 'host-unavailable'
        ? HOST_UNAVAILABLE : 'No recognized safe error detail');
    return `${prefix} ${detail}.`;
}

/** Only facts already returned by the browser tool in this attempt can name its binding. */
export const renewalDiagnosticInstructions =
    'For either pre-auth failure, put one exact safe error code or description immediately after the prefix on the first line. '
    + 'Concierge retains only recognized error details from that line. '
    + 'Omit any URLs, window titles, page text, or credentials from the error. '
    + 'If the existing tool response shows the browser integration connection or selected binding, end the reply with '
    + 'BROWSER_EVIDENCE: connection=connected binding=tab:123 (use connected, disconnected, host-unavailable, or unknown; '
    + 'use the observed numeric tab ID, chrome if only the selected browser was visible, or unknown). '
    + 'Use unknown when the tool did not report it. '
    + 'Make no additional browser call for evidence.';

type ReplyIdentity = {requestId: string; inputId: string; runId: string};
function observed<const T extends readonly string[]>(value: unknown, states: T): T[number] | typeof UNKNOWN {
    return typeof value === 'string' && states.includes(value) ? value : UNKNOWN;
}

export function renewalDiagnostic(body: string, raw: unknown, identity: ReplyIdentity & {observedAt: string}) {
    const snapshot = raw as Record<string, unknown> | null;
    const browser = BROWSER_EVIDENCE.exec(body);
    return {
        kind: 'mac-signin-preauth-v1' as const,
        ...identity,
        failure: preauthFailure(body),
        console: observed(snapshot?.console, CONSOLE_STATES),
        chromeWindow: observed(snapshot?.chromeWindow, WINDOW_STATES),
        screenLocked: observed(snapshot?.screenLocked, LOCK_STATES),
        browserConnection: observed(browserConnection(body, browser), CONNECTION_STATES),
        selectedBinding: browser?.[2] ?? UNKNOWN,
    };
}

export type RenewalDiagnostic = ReturnType<typeof renewalDiagnostic>;

/** Project only bounded host fields and only for the reply's exact source. */
export function boundRenewalDiagnostic(raw: unknown, failure: ReturnType<typeof preauthFailure>, identity: ReplyIdentity): RenewalDiagnostic | undefined {
    const value = raw as Partial<RenewalDiagnostic> | null;
    if (!failure || typeof identity.inputId !== 'string' || !identity.inputId || typeof identity.runId !== 'string' || !identity.runId
      || value?.kind !== 'mac-signin-preauth-v1'
      || value.requestId !== identity.requestId || value.inputId !== identity.inputId
      || value.runId !== identity.runId || value.failure !== failure
      || typeof value.observedAt !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value.observedAt)) return;
    return {
        kind: value.kind, ...identity, observedAt: value.observedAt, failure,
        console: observed(value.console, CONSOLE_STATES),
        chromeWindow: observed(value.chromeWindow, WINDOW_STATES),
        screenLocked: observed(value.screenLocked, LOCK_STATES),
        browserConnection: observed(value.browserConnection, CONNECTION_STATES),
        selectedBinding: typeof value.selectedBinding === 'string' && BINDING.test(value.selectedBinding) ? value.selectedBinding : UNKNOWN,
    };
}

/** The installed helper prints only enums. A failure to observe never blocks the reply. */
export function readRenewalDesktop(stateDir = process.env.CONCIERGE_STATE_DIR): Promise<unknown> {
    if (!stateDir) return Promise.resolve(null);
    return new Promise(resolve => {
        execFile(join(stateDir, 'capture', 'mac-capture'), ['renewal-desktop-status'],
            {timeout: 750, killSignal: 'SIGKILL', maxBuffer: 1024}, (error, stdout) => {
                if (!error) {
                    try { resolve(JSON.parse(stdout)); return; } catch { /* Helper output is unavailable. */ }
                }
                resolve(null);
            });
    }).catch(() => null);
}
