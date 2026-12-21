import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { sessionProjects } from './session-projects';

/**
 * Refusals carry the status and code the owner surfaces; this module stays independent of it.
 * `tried` names every place a reference could have meant, so a surface can say where it looked
 * instead of echoing back the one path a browser happened to compose.
 */
export class WorkspaceFileError extends Error {
  constructor(message: string, readonly status: number, readonly code: string, readonly tried: readonly string[] = []) { super(message); }
}

/**
 * Agents write files into the checkouts under this machine's workspace root, then name one
 * in a message. This reads that file back so a surface can show it, and says which of three
 * kinds it is so the surface does not guess: prose (`markdown`), a self-contained page
 * (`page`), or anything else readable as text.
 *
 * The boundary is deliberately narrow and stated in the refusals below: a known readable
 * kind, never a dotfile, under the workspace root only, after symlinks are resolved. A
 * `page` carries scripts, so the surface showing it owns that containment; this only says
 * what the file is. Nothing here writes, lists a directory, or accepts a path a model
 * composed on a caller's behalf — a human surface passes the path it displayed.
 */
export type WorkspaceFileKind = 'markdown' | 'page' | 'text' | 'image';
export type WorkspaceFile = {
  machine: string;
  path: string;
  name: string;
  project: string | null;
  relativePath: string;
  kind: WorkspaceFileKind;
  size: number;
  modifiedAt: string;
  /** Text for every kind except `image`, whose bytes arrive as base64 (`encoding`). */
  content: string;
  /** Pictures only: the media type to show the bytes as, and how `content` carries them. */
  contentType?: string;
  encoding?: 'base64';
};

/**
 * Every kind here is delivered as text. A page's own scripts run only where a surface
 * decides to run them; nothing is added for that here.
 */
export const VIEWABLE_EXTENSIONS: Readonly<Record<string, WorkspaceFileKind>> = {
  '.md': 'markdown', '.markdown': 'markdown', '.mdx': 'markdown',
  '.html': 'page', '.htm': 'page',
  '.txt': 'text', '.text': 'text', '.log': 'text', '.csv': 'text', '.tsv': 'text',
  '.json': 'text', '.jsonl': 'text', '.ndjson': 'text', '.yaml': 'text', '.yml': 'text',
  '.toml': 'text', '.ini': 'text', '.cfg': 'text', '.xml': 'text', '.svg': 'text',
  '.css': 'text', '.scss': 'text', '.js': 'text', '.mjs': 'text', '.cjs': 'text',
  '.jsx': 'text', '.ts': 'text', '.tsx': 'text', '.py': 'text', '.rb': 'text',
  '.go': 'text', '.rs': 'text', '.swift': 'text', '.java': 'text', '.kt': 'text',
  '.c': 'text', '.h': 'text', '.cc': 'text', '.cpp': 'text', '.sh': 'text',
  '.bash': 'text', '.zsh': 'text', '.sql': 'text', '.graphql': 'text',
  '.diff': 'text', '.patch': 'text',
};
/**
 * Pictures an agent made for him (a screenshot, a mockup) open in thnkr.ing's picture viewer.
 * Tejas, 2026-12-20, after picture paths arrived as text he could not open: "Am I supposed to go
 * over SSH to my server to find the siblings? … So I can just view them right here." Only raster
 * kinds a browser draws as an <img>; `.svg` stays text because it can carry scripts.
 */
export const PICTURE_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
};
/** The kind a file of this extension opens as, or undefined when it cannot be opened here. */
export function viewableKind(extension: string): WorkspaceFileKind | undefined {
  const lower = extension.toLowerCase();
  return VIEWABLE_EXTENSIONS[lower] ?? (PICTURE_TYPES[lower] ? 'image' : undefined);
}
const MAX_BYTES = 8 * 1024 * 1024;

const SENSITIVE_NAMES = /^(?:credentials?|secrets?|tokens?|service[-_.]?account|client[-_.]?secret|api[-_.]?key|private[-_.]?key|google-services|id_(?:rsa|dsa|ecdsa|ed25519))(?:[-_.]|$)/i;

/**
 * Folders agents keep their working copies in: `wt` makes `.wt/<task>` and older checkouts use
 * `.worktrees/<task>`. They hold the same project files as the checkout, and the documents an
 * agent asks him to read are written there, so the folder is passed through while every other
 * dot part (`.env`, `.git`, `.ssh`) and the folder itself as a listed entry stay hidden.
 */
const WORKING_COPY_FOLDERS = new Set(['.wt', '.worktrees']);

/** Filesystem reads are a human browsing surface, never a way to inspect hidden configuration. */
export function isSensitiveWorkspacePath(path: string): boolean {
  const parts = path.split(/[\\/]+/).filter(Boolean);
  return parts.some((part, index) =>
    SENSITIVE_NAMES.test(part)
    || part.startsWith('.') && !(index < parts.length - 1 && WORKING_COPY_FOLDERS.has(part)));
}

/** `~` is this machine's home. Every other path is taken as written. */
export function expandHome(path: string): string {
  return path === '~' ? homedir() : path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
}

const within = (root: string, path: string) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/** The registered project a path sits in, else the workspace root: what a path "from the project" means. */
function projectRootFor(path: string, workspaceRoot: string): string {
  const project = sessionProjects(workspaceRoot).filter(candidate => within(candidate.cwd, path))
    .sort((left, right) => right.cwd.length - left.cwd.length)[0];
  return project?.cwd ?? workspaceRoot;
}

/**
 * The places a relative reference inside `from` could mean, in order.
 *
 * Markdown says a relative link is relative to the document holding it, and that is tried first.
 * Agents write paths from the project root instead — `docs/research/x.md` for a file in the
 * project, written inside a document that already lives in `docs/` — so that is tried next. The
 * file system decides between them; neither is guessed at (Tejas, 2026-11-22, after five such
 * links in one document all resolved one folder too deep and none of them opened).
 *
 * Agents also write paths from the workspace folder that holds every project, naming the
 * project first — `agent-ecology/docs/research/x.md` from a session already working in
 * `agent-ecology` — so the workspace root is the last place tried. Joining that onto the
 * project doubled its name and the link failed (bug report 542e0d0d, 2026-11-27).
 *
 * `../` is left alone: it means the document's own folder and nothing else.
 */
export function referenceCandidates(reference: string, from: string, workspaceRoot: string): string[] {
  const rest = reference.replace(/^\.\//, '');
  const folder = from.slice(0, from.lastIndexOf(sep)) || sep;
  const candidates = [resolve(folder, rest)];
  if (!rest.startsWith('../')) candidates.push(resolve(projectRootFor(from, workspaceRoot), rest), resolve(workspaceRoot, rest));
  return [...new Set(candidates)];
}

/**
 * Reads the file a reference names. A reference written relative to `from` — the document it
 * appears in — is resolved against that document's folder and its project root; the first that
 * exists is the answer, and a name that exists in both is a question rather than a silent pick.
 */
export function readWorkspaceFile(input: { machine: string; workspaceRoot: string; path: string; from?: string }): WorkspaceFile {
  const requested = typeof input.path === 'string' ? input.path.trim() : '';
  if (!requested || requested.includes('\0')) throw new WorkspaceFileError('A file path is required.', 400, 'FILE_PATH_INVALID');
  const from = typeof input.from === 'string' ? input.from.trim() : '';
  if (from && !requested.startsWith('/') && !requested.startsWith('~')) {
    let root: string;
    try { root = realpathSync(input.workspaceRoot); } catch { throw new WorkspaceFileError('This machine has no readable workspace root.', 503, 'WORKSPACE_ROOT_UNAVAILABLE'); }
    const candidates = referenceCandidates(requested, resolve(expandHome(from)), root);
    const found: WorkspaceFile[] = [];
    let refusal: WorkspaceFileError | undefined;
    for (const candidate of candidates) {
      try { found.push(readAbsoluteWorkspaceFile({ ...input, path: candidate })); }
      catch (error) { if (error instanceof WorkspaceFileError && !refusal) refusal = error; }
    }
    if (found.length === 1) return found[0]!;
    if (found.length > 1) throw new WorkspaceFileError(
      `${requested} exists in more than one place. Which one was meant is not decided here:\n${found.map(file => file.path).join('\n')}`,
      409, 'FILE_AMBIGUOUS', found.map(file => file.path));
    // Where it looked belongs in what he reads. Before this, the refusal named the one path a
    // browser had composed, so a wrong guess came back as confirmation of itself.
    if (!refusal || refusal.code === 'FILE_UNAVAILABLE') throw new WorkspaceFileError(
      candidates.length > 1
        ? `There is no file at either place this could mean: ${candidates.join(' or ')}.`
        : `There is no file at ${candidates[0]}.`,
      404, 'FILE_UNAVAILABLE', candidates);
    throw new WorkspaceFileError(refusal.message, refusal.status, refusal.code, candidates);
  }
  return readAbsoluteWorkspaceFile(input);
}

function readAbsoluteWorkspaceFile(input: { machine: string; workspaceRoot: string; path: string }): WorkspaceFile {
  const requested = typeof input.path === 'string' ? input.path.trim() : '';
  if (!requested || requested.includes('\0')) throw new WorkspaceFileError('A file path is required.', 400, 'FILE_PATH_INVALID');
  const path = resolve(expandHome(requested));
  if (!isAbsolute(path)) throw new WorkspaceFileError('A file path must be absolute or start with ~.', 400, 'FILE_PATH_INVALID');
  const name = path.split(sep).pop() ?? path;
  let root: string;
  try { root = realpathSync(input.workspaceRoot); } catch { throw new WorkspaceFileError('This machine has no readable workspace root.', 503, 'WORKSPACE_ROOT_UNAVAILABLE'); }
  // Where it is decides before what it is, so a file outside the workspace is refused for being
  // outside it. The sensitive-name rule reads a path relative to the root, and an outside path
  // makes that `../…`, whose `..` it reads as a hidden name: a Markdown file one folder over was
  // refused as an unreadable kind, which is not why it cannot be opened.
  if (!within(root, path)) throw new WorkspaceFileError(`Only files under ${root} can be opened here.`, 403, 'FILE_OUTSIDE_WORKSPACE');
  // A dotfile is configuration and credentials rather than something an agent asks him to
  // read: `.env` would otherwise arrive as ordinary text.
  const extension = name.toLowerCase().slice(name.toLowerCase().lastIndexOf('.'));
  const kind = isSensitiveWorkspacePath(relative(root,path)) ? undefined : viewableKind(extension);
  if (!kind) throw new WorkspaceFileError('That kind of file cannot be opened here.', 415, 'FILE_TYPE_UNSUPPORTED');
  let real: string;
  let stats: ReturnType<typeof statSync>;
  try { real = realpathSync(path); stats = statSync(real); }
  catch { throw new WorkspaceFileError('That file is not on this machine.', 404, 'FILE_UNAVAILABLE', [path]); }
  // A symlink out of the workspace is still a read outside it.
  if (!within(root, real)) throw new WorkspaceFileError(`Only files under ${root} can be opened here.`, 403, 'FILE_OUTSIDE_WORKSPACE');
  if (!stats.isFile()) throw new WorkspaceFileError('That path is not a file.', 404, 'FILE_UNAVAILABLE', [path]);
  if (stats.size > MAX_BYTES) throw new WorkspaceFileError(`That file is ${Math.round(stats.size / 1024)} KB; this viewer opens files up to ${MAX_BYTES / 1024 / 1024} MB.`, 413, 'FILE_TOO_LARGE');
  const project = sessionProjects(root).filter(candidate => within(candidate.cwd, path))
    .sort((left,right)=>right.cwd.length-left.cwd.length)[0] ?? null;
  return {
    machine: input.machine,
    path,
    name,
    kind,
    project: project?.name ?? null,
    relativePath: relative(project?.cwd ?? root, path),
    size: stats.size,
    modifiedAt: new Date(stats.mtimeMs).toISOString(),
    ...(kind === 'image'
      ? { content: readFileSync(real).toString('base64'), contentType: PICTURE_TYPES[extension]!, encoding: 'base64' as const }
      : { content: readFileSync(real, 'utf8') }),
  };
}

// An absolute or home path that ends in a file kind. Web addresses are blanked out before the
// search, so no part of one (`/+/refs/…/AndroidManifest.xml` in a Git web page) reads as a file.
const LINKED_PATH = /(?<![\w:/.~-])(?:~\/|\/)[^\s`'"<>()[\]{}|*]+\.[A-Za-z0-9]+/g;
// A relative reference that carries a folder and ends in a file kind, as agents write them from the project root.
const RELATIVE_PATH = /(?<![\w:/.~-])(?:\.\/)?[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z0-9]+/g;
const WEB_ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>()[\]{}`'"]+/gi;

export type UnopenableLink = { path: string; code: string; reason: string };

/**
 * The file paths in an agent's message to Tejas that the file viewer would refuse, judged by the
 * same read the viewer makes. thnkr.ing turns these into links he can press, so a path that will
 * not open is a link that says "cannot be opened" the moment he trusts it (the .wt design
 * document, 2026-11-01). The post still goes; the posting agent is told, so it can move the file
 * or send a path that opens.
 */
export function unopenableLinks(text: string, workspaceRoot: string): UnopenableLink[] {
  const seen = new Set<string>();
  const refused: UnopenableLink[] = [];
  for (const match of text.replace(WEB_ADDRESS, ' ').matchAll(LINKED_PATH)) {
    const path = match[0].replace(/[.,;:!?]+$/, '');
    const extension = path.slice(path.lastIndexOf('.')).toLowerCase();
    if (seen.has(path) || !viewableKind(extension)) continue;
    seen.add(path);
    try { readWorkspaceFile({ machine: 'local', workspaceRoot, path }); }
    catch (error) {
      if (error instanceof WorkspaceFileError) refused.push({ path, code: error.code, reason: error.message });
    }
  }
  return refused;
}

/**
 * The same link vocabulary judged by a machine supplied reader, such as the runner's project file call.
 * `relativeFrom` is a folder the posting agent works in: relative references with a folder are
 * judged as they would be read from a document there, so the two places the reader looks are the
 * two places this looks.
 */
export async function unopenableLinksWithReader(text:string,read:(path:string,from?:string)=>Promise<unknown>,relativeFrom?:string):Promise<UnopenableLink[]> {
  const seen=new Set<string>(),refused:UnopenableLink[]=[];
  const blanked=text.replace(WEB_ADDRESS,' ');
  const found=[...blanked.matchAll(LINKED_PATH)].map(match=>({path:match[0],relative:false}));
  if(relativeFrom)found.push(...[...blanked.matchAll(RELATIVE_PATH)].map(match=>({path:match[0],relative:true})));
  for(const {path:raw,relative} of found) {
    const path=raw.replace(/[.,;:!?]+$/,'');
    if(seen.has(path)||!viewableKind(path.slice(path.lastIndexOf('.'))))continue;
    seen.add(path);
    try{await read(path,relative&&relativeFrom?relativeFrom.replace(/\/+$/,'')+'/_':undefined);}catch(error){
      if(error instanceof WorkspaceFileError)refused.push({path,code:error.code,reason:error.message});
      else refused.push({path,code:'FILE_UNAVAILABLE',reason:error instanceof Error?error.message:'This file is unavailable.'});
    }
  }
  return refused;
}
