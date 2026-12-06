import {execFile} from 'node:child_process';
import {join} from 'node:path';

const UNKNOWN = 'unknown';
type ConsoleState = 'on-console' | 'off-console' | 'unavailable' | typeof UNKNOWN;
type WindowState = 'present' | 'absent' | 'unavailable' | typeof UNKNOWN;

export function preauthFailure(body: string) {
    if (body.startsWith('PREAUTH_BROWSER_UNAVAILABLE:')) return 'browser-unavailable';
    if (body.startsWith('PREAUTH_ENTRANCE_BLOCKED:')) return 'entrance-blocked';
    return null;
}

/** Only facts already returned by the browser tool in this attempt can name its binding. */
export const renewalDiagnosticInstructions =
    'For either pre-auth failure, preserve the exact safe error code and words in the same failed reply. '
    + 'Omit any URLs, window titles, page text, or credentials from the error. '
    + 'If the existing tool response shows the browser integration connection or selected binding, end the reply with '
    + 'BROWSER_EVIDENCE: connection=connected binding=tab:123 (use connected, disconnected, host-unavailable, or unknown; '
    + 'use the observed numeric tab ID, chrome if only the selected browser was visible, or unknown). '
    + 'Use unknown when the tool did not report it. '
    + 'Make no additional browser call for evidence.';

export function renewalDiagnostic(body: string, raw: unknown, identity: {
    requestId: string; inputId: string; runId: string; observedAt: string;
}) {
    const snapshot = raw as {console?: ConsoleState; chromeWindow?: WindowState} | null;
    const consoleState = snapshot?.console;
    const chromeWindow = snapshot?.chromeWindow;
    // A single, final, strictly typed line. Free text remains in the original failure reply.
    const browser = /\nBROWSER_EVIDENCE: connection=(connected|disconnected|host-unavailable|unknown) binding=(tab:[0-9]{1,10}|chrome|unknown)\s*$/.exec(body);
    const hostUnavailable = body.includes('The browser access host is unavailable');
    return {
        kind: 'mac-signin-preauth-v1',
        ...identity,
        failure: preauthFailure(body),
        console: consoleState === 'on-console' || consoleState === 'off-console' || consoleState === 'unavailable' ? consoleState : UNKNOWN,
        chromeWindow: chromeWindow === 'present' || chromeWindow === 'absent' || chromeWindow === 'unavailable' ? chromeWindow : UNKNOWN,
        browserConnection: hostUnavailable ? 'host-unavailable' : browser?.[1] ?? UNKNOWN,
        selectedBinding: browser?.[2] ?? UNKNOWN,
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
