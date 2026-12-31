import { normalizeGeminiModel } from './gemini.js';
import type { LineHistory } from './line-history.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  CommitDraft,
  GitFileEntry,
  SessionChangeGroup,
  SessionFileEntry,
  SessionRecord,
  UserPrefs,
} from './types.js';

export interface SnapshotFileInfo {
  lines?: LineHistory;
  status: string;
  mtimeMs: number;
  size: number;
}

export interface RepoSnapshot {
  head?: string;
  updatedAt: string;
  files: Record<string, SnapshotFileInfo>;
}

const REPO_LOCK_TIMEOUT_MS = 4000;
const REPO_LOCK_STALE_MS = 10_000;
const inProcessRepoLocks = new Map<string, Promise<void>>();

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveDataDir(explicitDataDir?: string): string {
  if (explicitDataDir && explicitDataDir.trim()) {
    return path.resolve(explicitDataDir.trim());
  }
  if (process.env.ORCA_GIT_DATA_DIR && process.env.ORCA_GIT_DATA_DIR.trim()) {
    return path.resolve(process.env.ORCA_GIT_DATA_DIR.trim());
  }
  return path.join(os.homedir(), '.orca', 'orca-git');
}

function repoHash(repoRoot: string): string {
  return crypto.createHash('sha1').update(path.resolve(repoRoot)).digest('hex').slice(0, 16);
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath: string, data: unknown, mode = 0o600): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), { mode, flag: 'wx' });
  fs.renameSync(tmpPath, filePath);
}

export class PluginStore {
  readonly dataDir: string;

  constructor(dataDir?: string) {
    this.dataDir = resolveDataDir(dataDir);
  }

  private prefsPath(): string {
    return path.join(this.dataDir, 'state.json');
  }

  private repoDir(repoRoot: string): string {
    return path.join(this.dataDir, 'repos', repoHash(repoRoot));
  }

  private sessionsPath(repoRoot: string): string {
    return path.join(this.repoDir(repoRoot), 'sessions.json');
  }

  private snapshotPath(repoRoot: string): string {
    return path.join(this.repoDir(repoRoot), 'snapshot.json');
  }

  private draftPath(repoRoot: string): string {
    return path.join(this.repoDir(repoRoot), 'draft.json');
  }

  private lockPath(repoRoot: string): string {
    return path.join(this.repoDir(repoRoot), '.lock');
  }

  /**
   * Serialize read-modify-write operations on a repository's session/snapshot
   * files both within the current process and across concurrent hook processes.
   * Never modify ownership state without an exclusive lock.
   */
  async withRepoLock<T>(repoRoot: string, fn: () => Promise<T> | T): Promise<T> {
    const lockFile = this.lockPath(repoRoot);
    const prev = inProcessRepoLocks.get(lockFile) ?? Promise.resolve();
    let releaseInProcess!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseInProcess = resolve;
    });
    const tail = prev.then(() => current);
    inProcessRepoLocks.set(lockFile, tail);
    await prev;

    let acquired = false;
    let fd: number | null = null;
    try {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      const deadline = Date.now() + REPO_LOCK_TIMEOUT_MS;
      while (Date.now() < deadline) {
        try {
          fd = fs.openSync(lockFile, 'wx', 0o600);
          fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
          acquired = true;
          break;
        } catch (err: unknown) {
          const code = (err as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'EEXIST') throw err;
          try {
            const stat = fs.statSync(lockFile);
            if (Date.now() - stat.mtimeMs > REPO_LOCK_STALE_MS) {
              const pid = Number(fs.readFileSync(lockFile, 'utf8').split(':')[0]);
              if (Number.isSafeInteger(pid) && pid > 0) {
                try {
                  process.kill(pid, 0);
                  await sleepMs(25);
                  continue;
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== 'ESRCH') break;
                }
              }
              if (fs.statSync(lockFile).ino !== stat.ino) continue;
              fs.rmSync(lockFile, { force: true });
              continue;
            }
          } catch {
            // Lock disappeared between open and stat; retry immediately.
            continue;
          }
          await sleepMs(12 + Math.floor(Math.random() * 18));
        }
      }
      if (!acquired) throw new Error('正在更新此仓库的会话记录，请稍后重试');
      return await fn();
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {
          // Ignore close failure on cleanup.
        }
      }
      if (acquired) {
        try {
          fs.rmSync(lockFile, { force: true });
        } catch {
          // Ignore unlink failure on cleanup.
        }
      }
      releaseInProcess();
      if (inProcessRepoLocks.get(lockFile) === tail) {
        inProcessRepoLocks.delete(lockFile);
      }
    }
  }

  private readSettings() {
    return readJsonSafe<UserPrefs & { openaiApiKey?: string }>(this.prefsPath(), {
      includeSessionTrailer: true,
    });
  }

  getPrefs(): UserPrefs {
    const { openaiApiKey, ...prefs } = this.readSettings();
    // The old automatic option routed requests to external providers.
    if (String(prefs.generationMode) === 'auto') prefs.generationMode = 'orca';
    // Show legacy environment overrides as an initial selection. An explicitly
    // saved empty string means automatic, even if the environment has a model.
    if (prefs.geminiModel === undefined) {
      const initial = normalizeGeminiModel(process.env.ORCA_GIT_MODEL);
      if (initial) prefs.geminiModel = initial;
    }
    return { ...prefs, hasOpenaiKey: Boolean(openaiApiKey) };
  }

  getOpenaiKey(baseUrl: string): string | undefined {
    const saved = this.readSettings();
    return saved.openaiBaseUrl === baseUrl ? saved.openaiApiKey : undefined;
  }

  updatePrefs(patch: Partial<UserPrefs>, apiKey?: string): UserPrefs {
    const saved = this.readSettings();
    const next = { ...saved, ...patch };
    delete next.hasOpenaiKey;
    // Never transfer an existing key to a different endpoint.
    if (apiKey !== undefined || next.openaiBaseUrl !== saved.openaiBaseUrl) {
      next.openaiApiKey = apiKey?.trim() || undefined;
    }
    writeJsonAtomic(this.prefsPath(), next, 0o600);
    return this.getPrefs();
  }

  getSessions(repoRoot: string): Record<string, SessionRecord> {
    return readJsonSafe<Record<string, SessionRecord>>(this.sessionsPath(repoRoot), {});
  }

  recordSessionFiles(
    repoRoot: string,
    conversationId: string,
    relFiles: string[],
    meta: {
      toolName?: string;
      title?: string;
      lastUserInput?: string;
      transcriptPath?: string;
    } = {},
  ): SessionRecord {
    const all = this.getSessions(repoRoot);
    const now = new Date().toISOString();
    const record: SessionRecord = all[conversationId] ?? {
      conversationId,
      createdAt: now,
      updatedAt: now,
      files: {},
    };

    if (meta.title) record.title = meta.title;
    if (meta.transcriptPath) record.transcriptPath = meta.transcriptPath;
    if (meta.lastUserInput) {
      if (!record.firstUserInput) record.firstUserInput = meta.lastUserInput;
      record.lastUserInput = meta.lastUserInput;
    }

    for (const relPath of relFiles) {
      const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
      if (!normalized) continue;
      const prev = record.files[normalized];
      const tools = new Set(prev?.tools ?? []);
      if (meta.toolName) tools.add(meta.toolName);
      record.files[normalized] = {
        firstTouchedAt: prev?.firstTouchedAt ?? now,
        lastTouchedAt: now,
        touchCount: (prev?.touchCount ?? 0) + 1,
        tools: Array.from(tools),
      };
    }

    record.updatedAt = now;
    all[conversationId] = record;
    writeJsonAtomic(this.sessionsPath(repoRoot), all);
    return record;
  }

  reassignFilesToSession(repoRoot: string, relFiles: string[], targetSessionId: string | null): void {
    const all = this.getSessions(repoRoot);
    const now = new Date().toISOString();
    const normalizedSet = new Set(relFiles.map((f) => f.replace(/\\/g, '/').replace(/^\.\//, '')));

    for (const session of Object.values(all)) {
      for (const file of normalizedSet) {
        if (targetSessionId === null || session.conversationId !== targetSessionId) {
          delete session.files[file];
        }
      }
    }

    if (targetSessionId) {
      const target: SessionRecord = all[targetSessionId] ?? {
        conversationId: targetSessionId,
        createdAt: now,
        updatedAt: now,
        files: {},
      };
      for (const file of normalizedSet) {
        const prev = target.files[file];
        const tools = new Set(prev?.tools ?? []);
        tools.add('manual');
        target.files[file] = {
          firstTouchedAt: prev?.firstTouchedAt ?? now,
          lastTouchedAt: now,
          touchCount: (prev?.touchCount ?? 0) + 1,
          tools: Array.from(tools),
        };
      }
      target.updatedAt = now;
      all[targetSessionId] = target;
    }

    writeJsonAtomic(this.sessionsPath(repoRoot), all);
  }

  /**
   * Remove tracked file ownership after files are committed or discarded.
   * When `conversationId` is given, only that session's claim is removed
   * (preserving other sessions' uncommitted line edits in a shared file).
   */
  removeSessionFiles(repoRoot: string, relFiles: string[], conversationId?: string): boolean {
    if (relFiles.length === 0) return false;
    const all = this.getSessions(repoRoot);
    const targets = new Set(relFiles.map(normalizeRelPath).filter(Boolean));
    if (targets.size === 0) return false;

    let changed = false;
    for (const [convId, session] of Object.entries(all)) {
      if (conversationId && convId !== conversationId) continue;
      for (const file of targets) {
        if (Object.prototype.hasOwnProperty.call(session.files, file)) {
          delete session.files[file];
          changed = true;
        }
      }
    }

    if (changed) {
      writeJsonAtomic(this.sessionsPath(repoRoot), all);
    }
    return changed;
  }

  /**
   * Remove stale file ownership for paths that are currently clean in `git status`.
   * Prevents already-committed files from falsely appearing as shared when a
   * later session edits or deletes them.
   */
  pruneCleanSessionFiles(repoRoot: string, dirtyPaths: ReadonlySet<string>): boolean {
    const all = this.getSessions(repoRoot);
    let changed = false;
    for (const session of Object.values(all)) {
      for (const file of Object.keys(session.files)) {
        if (!dirtyPaths.has(file)) {
          delete session.files[file];
          changed = true;
        }
      }
    }
    if (changed) {
      writeJsonAtomic(this.sessionsPath(repoRoot), all);
    }
    return changed;
  }

  getSnapshot(repoRoot: string): RepoSnapshot {
    return readJsonSafe<RepoSnapshot>(this.snapshotPath(repoRoot), {
      updatedAt: new Date(0).toISOString(),
      files: {},
    });
  }

  saveSnapshot(repoRoot: string, snapshot: RepoSnapshot): void {
    writeJsonAtomic(this.snapshotPath(repoRoot), snapshot, 0o600);
  }

  // Conversation and panel tools can run in different server processes.
  // Keep pending replies separate from the user's saved draft. Only the
  // requesting panel may promote a reply after checking its job and scope.
  private replyPath(repoRoot: string, requestId: string) {
    const id = crypto.createHash('sha256').update(requestId).digest('hex');
    return path.join(this.repoDir(repoRoot), 'draft-replies', id + '.json');
  }

  saveDraftReply(repoRoot: string, draft: CommitDraft): void {
    if (!draft.requestId) throw new Error('缺少请求编号');
    const file = this.replyPath(repoRoot, draft.requestId);
    const dir = path.dirname(file);
    writeJsonAtomic(file, draft);
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const candidate = path.join(dir, name);
      const stat = fs.statSync(candidate, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 300_000) fs.rmSync(candidate, { force: true });
    }
  }

  removeDraftReply(repoRoot: string, requestId: string): void {
    fs.rmSync(this.replyPath(repoRoot, requestId), { force: true });
  }

  getDraftReply(repoRoot: string, requestId: string): CommitDraft | null {
    const file = this.replyPath(repoRoot, requestId);
    const reply = readJsonSafe<CommitDraft | null>(file, null);
    return reply?.requestId === requestId ? reply : null;
  }

  getDraft(repoRoot: string): CommitDraft | null {
    return readJsonSafe<CommitDraft | null>(this.draftPath(repoRoot), null);
  }

  saveDraft(repoRoot: string, draft: CommitDraft | null): void {
    if (!draft) {
      const p = this.draftPath(repoRoot);
      if (fs.existsSync(p)) fs.rmSync(p, { force: true });
      return;
    }
    writeJsonAtomic(this.draftPath(repoRoot), draft);
  }

  /**
   * Cross-reference live git status files with tracked session records.
   * Clean files are omitted from display groups; shared files are marked with `sharedWith`.
   */
  async buildSessionGroups(
    repoRoot: string,
    liveFiles: GitFileEntry[],
    activeConversationId: string | null,
    resolveTitle?: (conversationId: string, record: SessionRecord) => Promise<string | undefined>,
  ): Promise<SessionChangeGroup[]> {
    const sessions = this.getSessions(repoRoot);
    const liveByPath = new Map(liveFiles.map((f) => [f.path, f]));

    // Map each live file to all sessions that touched it.
    const fileToSessions = new Map<string, string[]>();
    for (const [convId, record] of Object.entries(sessions)) {
      for (const filePath of Object.keys(record.files)) {
        if (!liveByPath.has(filePath)) continue;
        const list = fileToSessions.get(filePath) ?? [];
        list.push(convId);
        fileToSessions.set(filePath, list);
      }
    }

    const groups: SessionChangeGroup[] = [];
    const assignedPaths = new Set<string>();

    for (const [convId, record] of Object.entries(sessions)) {
      const matchingEntries: SessionFileEntry[] = [];

      for (const [filePath, touch] of Object.entries(record.files)) {
        const live = liveByPath.get(filePath);
        if (!live) continue;
        assignedPaths.add(filePath);
        const owners = fileToSessions.get(filePath) ?? [];
        matchingEntries.push({
          ...live,
          sharedWith: owners.filter((id) => id !== convId),
          tools: touch.tools,
          lastTouchedAt: touch.lastTouchedAt,
        });
      }

      if (matchingEntries.length === 0) continue;

      matchingEntries.sort((a, b) => a.path.localeCompare(b.path));

      let resolvedTitle = record.title;
      if (!resolvedTitle && resolveTitle) {
        try {
          resolvedTitle = await resolveTitle(convId, record);
          if (resolvedTitle) {
            record.title = resolvedTitle;
            sessions[convId] = record;
            writeJsonAtomic(this.sessionsPath(repoRoot), sessions);
          }
        } catch {
          // Non-fatal fallback below.
        }
      }

      const fallbackTitle =
        resolvedTitle ||
        record.firstUserInput?.slice(0, 48) ||
        record.lastUserInput?.slice(0, 48) ||
        `会话 ${convId.slice(0, 8)}`;

      groups.push({
        conversationId: convId,
        title: fallbackTitle,
        subtitle: record.lastUserInput && record.lastUserInput !== fallbackTitle ? record.lastUserInput : undefined,
        isCurrent: Boolean(activeConversationId && convId === activeConversationId),
        isUnassigned: false,
        updatedAt: record.updatedAt,
        files: matchingEntries,
      });
    }

    // Current session first, then most recently updated.
    groups.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });

    // Collect unassigned files (e.g. edited manually outside agent tools).
    const unassignedFiles: SessionFileEntry[] = liveFiles
      .filter((f) => !assignedPaths.has(f.path))
      .map((f) => ({
        ...f,
        sharedWith: [],
        tools: [],
      }))
      .sort((a, b) => a.path.localeCompare(b.path));

    if (unassignedFiles.length > 0) {
      groups.push({
        conversationId: 'unassigned',
        title: '未归属 / 手动改动',
        subtitle: '由编辑器手动修改或插件启用前产生的变更',
        isCurrent: false,
        isUnassigned: true,
        updatedAt: new Date(0).toISOString(),
        files: unassignedFiles,
      });
    }

    return groups;
  }
}
