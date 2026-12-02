/**
 * Reading `claude setup-token`, the command that issues a one-year sign-in (claude-token-login.ts).
 *
 * Unlike `claude auth login` it is a full-screen terminal program that prints nothing without a
 * terminal, so it runs under `script`. Seen on Claude Code 2.1.330 (2026-12-02): the sign-in page is
 * an OSC-8 hyperlink; words are separated by cursor moves; a pasted code is submitted by a carriage
 * return sent after it; a refused code prints "OAuth error" and waits to retry instead of exiting.
 * The terminal is made very wide so neither the link nor the token is wrapped.
 */
import { CLAUDE_TOKEN_PATTERN } from "./claude-token-login";
import type { InteractiveLoginScreen } from "./auth-login";

const quoted = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export function claudeSetupTokenCommand(executable: string): string {
  return `exec script -qfec ${quoted(`stty cols 1000 rows 50; exec ${quoted(executable)} setup-token`)} /dev/null`;
}

/** The screen as text: cursor-right moves become spaces, every other terminal sequence goes. */
export function plainTerminalText(output: string): string {
  return output
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, " ")
    .replace(/\x1b\[\d*C/g, " ")
    // Colour changes move nothing, so they are not line breaks.
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "\n")
    .replace(/\x1b[78=>]|\x1b\([A-Z0-9]|\x0f/g, "");
}

const PAGE = "https://(?:claude\\.ai|claude\\.com|platform\\.claude\\.com|console\\.anthropic\\.com)/[^\\s\\x07\\x1b]*oauth[^\\s\\x07\\x1b]*";

export const claudeSetupTokenScreen: InteractiveLoginScreen = {
  // The hyperlink's target is the whole address; its visible text may be shortened. Both matches
  // require what ends them, so an address split between two reads is never returned cut off.
  url(output) {
    return output.match(new RegExp(`\\x1b\\]8;[^;\\x07\\x1b]*;(${PAGE})(?:\\x07|\\x1b\\\\)`))?.[1]
      ?? plainTerminalText(output).match(new RegExp(`(${PAGE})(?=\\s)`))?.[1] ?? null;
  },
  submit(write, code) {
    write(code);
    setTimeout(() => write("\r"), 500);
  },
  // A token is taken only from a whole success screen: followed by the line Claude prints under it,
  // or by nothing more because the program ended successfully. Anything else could be half a token.
  result(output, exitedCleanly) {
    const text = plainTerminalText(output);
    const after = exitedCleanly ? "(?![A-Za-z0-9_-])" : "(?=[ \\t\\r]*\\n\\s*Store\\s+this\\s+token\\s+securely)";
    const token = text.match(new RegExp(`${CLAUDE_TOKEN_PATTERN.source}${after}`))?.[0];
    if (token) return { status: "completed", secret: token };
    return /OAuth\s+error/i.test(text) ? { status: "failed" } : null;
  },
};
