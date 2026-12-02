/**
 * No agent moves, removes or overwrites a live provider sign-in. At 14:59:55 ET on 2026-12-02 a
 * "live check with safety timer", run from a Mac agent over ssh, renamed
 * /root/.claude-accounts/hey-tejas-nyc/.credentials.json for a minute to make the account resolver
 * answer "missing". For that minute hey@tejas.nyc really was signed out on the server: the outside
 * monitor's investigator started in the window and failed with "Not logged in", on the day both
 * Claude sign-ins had already been down for five hours
 * (docs/incidents/2026-12-02-claude-signin-lapse-silenced-concierge.md).
 *
 * Sign-ins change only through Concierge's own sign-in path (Accounts, which files a new login and
 * sets the old one aside in process, never through an agent shell). Drills use a throwaway account
 * home or Concierge's drill override, never his files.
 *
 * It matches places written in the command, not intent, like the other guards: a live login file
 * named together with a command or call that moves, removes, truncates, re-permissions or writes
 * over it, or a redirection onto it, or a file tool writing it. Reading (ls, stat, cat, jq, a
 * copy *from* it) stays allowed.
 */

// A login file Claude or Codex reads to sign in, in a live account home or the live root.
const LOGIN_FILE = String.raw`(?:\.claude-accounts\/[^\s'"/]+\/(?:\.credentials\.json|\.oauth-token\.json)|\.claude\/\.credentials\.json|\.codex(?:-accounts\/[^\s'"/]+)?\/auth\.json)`;
const LOGIN = new RegExp(LOGIN_FILE);
// A bare login file name counts when the command runs inside a live account home.
const BARE_LOGIN = /(?:^|[\s'"=/])(?:\.credentials\.json|\.oauth-token\.json|auth\.json)(?=$|[\s'";|&)])/;
const LIVE_HOME = /(?:^|\/)(?:\.claude-accounts\/[^/]+|\.claude|\.codex(?:-accounts\/[^/]+)?)\/?$/;
const MUTATES = /(?:^|[\s;|&(`'"])(?:mv|rm|unlink|truncate|shred|trash|chmod|chown|rename|sed\s+-[^\s]*i|perl\s+-[^\s]*i|tee|dd)(?=\s)|\b(?:os\.(?:rename|replace|remove|unlink|chmod|truncate)|shutil\.(?:move|copy\w*)|renameSync|unlinkSync|rmSync|writeFileSync|truncateSync|copyFileSync|Bun\.write|fs\.(?:rename|unlink|rm|writeFile|truncate|copyFile))\b/;
// A copy or link counts only when the login file is where it lands (the last word).
const LANDS_ON = new RegExp(String.raw`(?:^|[\s;|&(])(?:cp|rsync|install|ln|scp)\s[^;|&]*${LOGIN_FILE}['"]?\s*(?:$|[;|&)])`);
const REDIRECT = new RegExp(String.raw`>{1,2}\s*['"]?[^\s;|&'"]*${LOGIN_FILE}`);
const BARE_REDIRECT = />{1,2}\s*['"]?(?:\.\/)?(?:\.credentials\.json|\.oauth-token\.json|auth\.json)\b/;
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

export const LIVE_CREDENTIAL_REFUSAL = 'Refused: this would move, remove or overwrite a live provider sign-in. '
  + 'On 2026-12-02 an agent\'s live check renamed hey@tejas.nyc\'s Claude login for a minute and really signed the server out. '
  + 'Sign-ins change only through Accounts (router-actions.sh accounts / thnkr.ing Accounts). For a drill use a throwaway account home under /tmp '
  + 'or Concierge\'s sign-in outage drill (router-actions.sh sessions drill claude-signin-outage), never his login files.';

export function liveCredentialRefusal(command: string | null, toolName = '', input: Record<string, unknown> = {}, cwd = ''): string | null {
  if (FILE_TOOLS.has(toolName)) {
    const target = String(input.file_path ?? input.notebook_path ?? input.path ?? '');
    if (target && (LOGIN.test(target) || (LIVE_HOME.test(target.replace(/\/[^/]+$/, '')) && BARE_LOGIN.test(' ' + target.replace(/^.*\//, '')))))
      return LIVE_CREDENTIAL_REFUSAL;
  }
  if (!command) return null;
  const named = LOGIN.test(command);
  const bare = !named && LIVE_HOME.test(cwd) && BARE_LOGIN.test(command);
  if (!named && !bare) return null;
  if (MUTATES.test(command) || LANDS_ON.test(command) || REDIRECT.test(command) || (bare && BARE_REDIRECT.test(command)))
    return LIVE_CREDENTIAL_REFUSAL;
  return null;
}
