import fs from 'node:fs';
import path from 'node:path';
import { assertPathInsideRepo, runGit } from '../shared/git.js';
import { observeLines } from '../shared/line-history.js';
import type { RepoSnapshot, SnapshotFileInfo } from '../shared/store.js';
import type { GitRepoSummary } from '../shared/types.js';

// Orca emits paired tool events. Only retain the affected paths, never raw
// patches, shell commands, tool output, prompts or transcripts.
export type ToolScope =
  | { kind: 'files'; paths: string[] }
  | { kind: 'command' | 'unknown' | 'ignore' };

const fileTools = new Set([
  'edit', 'multiedit', 'write', 'notebookedit', 'edit_file', 'write_file',
  'write_to_file', 'delete_file', 'remove_file', 'rename_file', 'move_file',
  'replace_file_content', 'multi_replace_file_content', 'apply_patch', 'patch',
]);
const commands = new Set(['exec_command', 'run_command', 'bash', 'shell', 'shell_command', 'run_shell_command']);
const readOnly = new Set([
  'read', 'read_file', 'view_file', 'view_image', 'ls', 'list_dir', 'glob', 'grep', 'grep_search',
  'search_query', 'websearch', 'webfetch', 'todowrite', 'update_plan', 'askuserquestion',
]);
const pathKeys = [
  'Path', 'path', 'file_path', 'filePath', 'notebook_path', 'TargetFile', 'targetFile',
  'SourcePath', 'sourcePath', 'DestPath', 'destPath', 'OldPath', 'oldPath', 'NewPath', 'newPath',
  'from', 'to',
];

function objectOf(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

function parse(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return value; }
}

function shortName(name: string) {
  return name.trim().toLowerCase().split(/[.:/]/).pop() || '';
}

export function ignoreTool(name: string) {
  const tool = shortName(name);
  return readOnly.has(tool) || /^(?:mcp_+)?(?:orca|agy)[-_]git(?:_|$)/.test(tool);
}

export function toolScope(repo: string, cwd: string, name: string, input: unknown): ToolScope {
  if (ignoreTool(name)) return { kind: 'ignore' };
  const tool = shortName(name);
  if (commands.has(tool)) return { kind: 'command' };
  if (!fileTools.has(tool) && !tool.endsWith('apply_edits')) return { kind: 'unknown' };

  const decoded = parse(input);
  const args = objectOf(decoded);
  const workdir = args.workdir ?? args.cwd;
  const base = typeof workdir === 'string' ? path.resolve(cwd, workdir) : cwd;
  const paths = new Set<string>();
  const add = (raw: unknown) => {
    if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0')) return;
    try {
      const { relPath } = assertPathInsideRepo(repo, path.resolve(base, raw));
      paths.add(relPath);
    } catch { /* Ignore paths in another repository, artifacts or .git. */ }
  };

  for (const key of pathKeys) add(args[key]);
  const edits = parse(args.edits);
  if (Array.isArray(edits)) for (const edit of edits) add(objectOf(edit).path);
  if (tool === 'apply_patch' || tool === 'patch') {
    const patch = typeof decoded === 'string' ? decoded : args.patch ?? args.input ?? args.patchText;
    if (typeof patch === 'string') {
      for (const m of patch.matchAll(/^\*\*\* (?:Update File|Delete File|Add File|Move to): ([^\r\n]+)$/gm)) add(m[1]);
    }
    for (const key of Object.keys(objectOf(args.changes))) add(key);
  }
  return paths.size ? { kind: 'files', paths: [...paths] } : { kind: 'unknown' };
}

export interface TrackedFile extends SnapshotFileInfo {
  ctimeNs?: string;
  deletedBy?: string;
  createdBy?: string;
}

export interface TrackedSnapshot extends RepoSnapshot {
  branch?: string;
  files: Record<string, TrackedFile>;
}

export async function readHead(repo: string, status: GitRepoSummary) {
  return status.isInitialCommit ? '' : (await runGit(repo, ['rev-parse', '--verify', 'HEAD'])).stdout.trim();
}

export function fileStamp(repo: string, file: string, status: string): TrackedFile {
  const { absPath, relPath } = assertPathInsideRepo(repo, file);
  if (file !== relPath) throw new Error('路径不一致，请手动确认');
  const stat = fs.lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
  if (stat && !stat.isFile()) throw new Error(file + ' 不是常规文件');
  return {
    status, size: stat ? Number(stat.size) : -1, mtimeMs: stat ? Number(stat.mtimeMs) : -1,
    ctimeNs: stat?.ctimeNs.toString(),
  };
}

export function sameFile(a: TrackedFile, b: TrackedFile) {
  return a.ctimeNs === b.ctimeNs && a.size === b.size && a.mtimeMs === b.mtimeMs;
}

// Observe other files as anonymous edits, including edits between two calls
// from the same session. The first observation of a dirty file is a baseline.
export async function capture(
  repo: string, status: GitRepoSummary, previous: TrackedSnapshot,
  sessionId?: string, scope?: ToolScope,
) {
  const head = await readHead(repo, status);
  const sameBase = previous.head === head && previous.branch === status.branch;
  const files: TrackedSnapshot['files'] = Object.create(null);
  const targets = scope?.kind === 'files' ? new Set(scope.paths) : undefined;
  const changed: string[] = [];
  let bytes = 4 * 1024 * 1024;
  const deadline = Date.now() + 1000;
  for (const entry of status.files) {
    const file = entry.path;
    const old = sameBase && Object.hasOwn(previous.files, file) ? previous.files[file] : undefined;
    let info: TrackedFile;
    try { info = fileStamp(repo, file, entry.statusCode); }
    catch {
      // A future edit of an unsupported file must not treat it as initially clean.
      files[file] = { status: entry.statusCode, mtimeMs: -1, size: -2 };
      continue;
    }
    files[file] = info;
    if (old && sameFile(old, info)) {
      files[file] = { ...old, status: info.status };
      continue;
    }

    const owner = sameBase && (targets?.has(file) || scope?.kind === 'command') ? sessionId || '' : '';
    if (owner) changed.push(file);
    if (entry.origPath || entry.conflicted || entry.indexStatus === 'T' || entry.workTreeStatus === 'T') continue;
    if (info.size === -1) {
      // Only a clean tracked path can be deleted without losing somebody else's edits.
      if (!old && owner && info.status === 'D') info.deletedBy = owner;
      continue;
    }
    const added = entry.untracked || entry.indexStatus === 'A';
    if (added) info.createdBy = old ? old.createdBy : owner;
    if (info.size > 1024 * 1024 || info.size > bytes || Date.now() >= deadline) continue;
    bytes -= info.size;
    try {
      // If a dirty baseline was unreadable, the first subsequent observation
      // is anonymous too. Never infer ownership from a gap in coverage.
      info.lines = await observeLines(repo, file, added, old?.lines, old && !old.lines ? '' : owner, !old);
    } catch { /* Binary, oversized or unreadable: no automatic commit. */ }
  }
  const snapshot: TrackedSnapshot = {
    head, branch: status.branch, updatedAt: new Date().toISOString(), files,
  };
  return { snapshot, changed, sameBase };
}
