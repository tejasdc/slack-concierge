import {execFile} from 'node:child_process';
import {chmod, link, lstat, mkdir, mkdtemp, open, readdir, realpath, rmdir, unlink} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import {promisify} from 'node:util';
import {logToStderr} from './log';

const serverProjects = '/root/.claude/projects';
export const serverClaudeArchive = '/root/transcript-archive/claude-projects';
const uuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const copy = promisify(execFile);

async function entry(path: string) {
  try { return await lstat(path, {bigint: true}); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function uniqueTranscript(root: string, name: string) {
  let match: string | null = null;
  for (const project of await readdir(root, {withFileTypes: true})) {
    if (!project.isDirectory()) continue;
    const path = join(root, project.name, name);
    const info = await entry(path);
    if (!info) continue;
    if (!info.isFile()) throw new Error('INVALID_CLAUDE_TRANSCRIPT_FILE');
    if (match) throw new Error('AMBIGUOUS_CLAUDE_TRANSCRIPT');
    match = path;
  }
  return match;
}

/** The archive is authoritative only for the physical projects directory it mirrors. */
async function sharedProjects(configDir: string, sessionId: string, projectsRoot: string) {
  if (process.platform !== 'linux' || !uuid.test(sessionId)) return null;
  const projects = await realpath(join(configDir, 'projects')).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  });
  return projects === projectsRoot ? projects : null;
}

async function hasLiveTranscript(projects: string, sessionId: string, cwd: string) {
  const name = `${sessionId}.jsonl`;
  const project = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  const expected = await entry(join(projects, project, name));
  if (expected && !expected.isFile()) throw new Error('INVALID_CLAUDE_TRANSCRIPT_FILE');
  return !!expected || !!await uniqueTranscript(projects, name);
}

async function findArchivedTranscript(archive: string, sessionId: string) {
  if (!(await entry(archive))?.isDirectory()) return null;
  return uniqueTranscript(archive, `${sessionId}.jsonl`);
}

export async function archivedClaudeTranscript(configDir: string, sessionId: string, cwd: string) {
  const projects = await sharedProjects(configDir, sessionId, serverProjects);
  if (!projects || await hasLiveTranscript(projects, sessionId, cwd)) return null;
  return findArchivedTranscript(serverClaudeArchive, sessionId);
}

/** Publish a private writable copy, preserving nanosecond mtime and leaving the archive inode alone. */
export async function restoreArchivedClaudeTranscript(configDir: string, sessionId: string, cwd: string,
  roots = {projects: serverProjects, archive: serverClaudeArchive}) {
  const projects = await sharedProjects(configDir, sessionId, roots.projects);
  if (!projects || await hasLiveTranscript(projects, sessionId, cwd)) return false;
  const source = await findArchivedTranscript(roots.archive, sessionId);
  if (!source) {
    if (await hasLiveTranscript(projects, sessionId, cwd)) return false;
    throw new Error('CLAUDE_ARCHIVE_TRANSCRIPT_UNAVAILABLE');
  }
  const project = join(roots.projects, basename(dirname(source)));
  await mkdir(project, {mode: 0o700}).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  });
  if (!(await entry(project))?.isDirectory()) throw new Error('INVALID_CLAUDE_TRANSCRIPT_PROJECT');
  const before = await entry(source);
  if (!before?.isFile()) throw new Error('CLAUDE_ARCHIVE_TRANSCRIPT_CHANGED');
  const staging = await mkdtemp(join(project, '.concierge-restore-'));
  const temporary = join(staging, 'transcript');
  const destination = join(project, `${sessionId}.jsonl`);
  try {
    await copy('/usr/bin/cp', ['--no-dereference', '--preserve=timestamps', '--', source, temporary]);
    await copy('/usr/bin/cmp', ['--silent', '--', source, temporary]).catch(() => {
      throw new Error('CLAUDE_ARCHIVE_TRANSCRIPT_COPY_MISMATCH');
    });
    const [after, staged] = await Promise.all([entry(source), entry(temporary)]);
    if (!after?.isFile() || !staged?.isFile() || before.ino !== after.ino || before.dev !== after.dev
      || before.ctimeNs !== after.ctimeNs || before.mtimeNs !== after.mtimeNs
      || before.size !== staged.size || before.mtimeNs !== staged.mtimeNs)
      throw new Error('CLAUDE_ARCHIVE_TRANSCRIPT_CHANGED');
    await chmod(temporary, 0o600);
    const file = await open(temporary, 'r');
    try { await file.sync(); } finally { await file.close(); }
    try { await link(temporary, destination); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && (await entry(destination))?.isFile()) return false;
      throw error;
    }
    const directory = await open(project, 'r');
    try { await directory.sync(); } finally { await directory.close(); }
    logToStderr('info', 'claude_archive_transcript_restored', {session_uuid: sessionId, bytes: Number(before.size)});
    return true;
  } finally {
    await unlink(temporary).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
    await rmdir(staging);
  }
}
