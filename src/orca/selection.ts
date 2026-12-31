import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileStamp, readHead, sameFile, type TrackedSnapshot } from '../hook/index.js';
import { prepareSelection, type Selection } from '../overview/selection.js';
import { assertNoOperationInProgress, getRepoStatus, type CommitResult } from '../shared/git.js';
import { projectLines } from '../shared/line-history.js';
import type { PluginStore } from '../shared/store.js';
import { hasPendingTools, validSession } from './tracker.js';

export interface SessionPreview {
  files: string[];
  splitFiles: string[];
  diff: string;
  token: string;
}

type Prepared = Awaited<ReturnType<typeof prepareSelection>>;
const changed = '会话、分支或文件已变化，请重新预览';

async function withSelection<T>(
  store: PluginStore, repo: string, sessionId: string,
  action: (preview: SessionPreview, prepared: Prepared, staged: Set<string>) => Promise<T>,
): Promise<T> {
  if (!validSession(sessionId)) throw new Error('无法识别会话，请手动选择文件');
  return store.withRepoLock(repo, async () => {
    const snapshot: TrackedSnapshot = store.getSnapshot(repo);
    if (hasPendingTools(snapshot)) throw new Error('仓库仍有工具运行，请稍后重新预览');
    const status = await getRepoStatus(repo);
    if (status.hasConflicts || status.isDetached) throw new Error('仓库存在冲突或处于游离 HEAD 状态');
    await assertNoOperationInProgress(repo);
    const groups = await store.buildSessionGroups(repo, status.files, sessionId);
    const entries = groups.find(group => group.isCurrent)?.files;
    if (!entries?.length) throw new Error('本会话暂无可安全提交的改动');
    const head = await readHead(repo, status);
    if (head !== snapshot.head || status.branch !== snapshot.branch) throw new Error(changed);
    const selection: Selection = new Map();
    const files: string[] = [];
    const splitFiles: string[] = [];
    const staged = new Set<string>();
    const stamps: unknown[] = [];
    for (const entry of entries) {
      const file = entry.path;
      if (entry.origPath || (entry.staged && entry.unstaged)) {
        throw new Error(file + ' 存在重命名或部分暂存，请手动确认');
      }
      const info = snapshot.files[file];
      if (!info || !sameFile(fileStamp(repo, file, entry.statusCode), info)) throw new Error(file + ' 的改动已变化，请重新确认');
      if (info.size === -1 && info.deletedBy === sessionId && entry.statusCode === 'D' && !entry.sharedWith.length) {
        // Only an intentional deletion of a previously clean regular path.
      } else {
        const history = info.lines;
        if (history?.conflict) throw new Error(file + ' 的行改动存在重叠，请手动确认');
        if (!history?.tags) throw new Error(file + ' 缺少可靠的行记录，请手动确认');
        const added = entry.untracked || entry.indexStatus === 'A';
        const projected = await projectLines(repo, file, added, history, sessionId);
        if (!projected.changed && !(added && info.size === 0 && info.createdBy === sessionId)) continue;
        selection.set(file, projected);
        if (projected.next.tags.some(tag => tag !== '=')) splitFiles.push(file);
      }
      files.push(file);
      if (entry.staged) staged.add(file);
      stamps.push([file, info.ctimeNs, info.size, entry.indexStatus, entry.workTreeStatus]);
    }
    if (!files.length) throw new Error('本会话暂无可安全提交的改动');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orca-git-index-'));
    try {
      const prepared = await prepareSelection(repo, head || null, files, selection, path.join(dir, 'index'));
      // Bind confirmation to the entire tree, not just a possibly abbreviated
      // rendered diff. Recheck the workspace after preparing the private index.
      const live = await getRepoStatus(repo);
      if (live.branch !== status.branch || live.hasConflicts || await readHead(repo, live) !== head) throw new Error(changed);
      const byPath = new Map(live.files.map(entry => [entry.path, entry]));
      const now = files.map(file => {
        const entry = byPath.get(file);
        if (!entry) throw new Error(changed);
        const info = fileStamp(repo, file, entry.statusCode);
        return [file, info.ctimeNs, info.size, entry.indexStatus, entry.workTreeStatus];
      });
      if (JSON.stringify(now) !== JSON.stringify(stamps)) throw new Error(changed);
      const token = createHash('sha256').update(JSON.stringify([
        repo, sessionId, status.branch, head, stamps, splitFiles, prepared.tree,
      ])).digest('hex');
      return await action({ files, splitFiles, diff: prepared.diff, token }, prepared, staged);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

export function previewSession(store: PluginStore, repo: string, sessionId: string): Promise<SessionPreview> {
  return withSelection(store, repo, sessionId, async preview => preview);
}

export function commitSession(
  store: PluginStore, repo: string, sessionId: string, message: string, token: string, trailer?: string,
): Promise<CommitResult> {
  if (!message?.trim() || !token) return Promise.reject(new Error('请先预览并确认提交信息'));
  return withSelection(store, repo, sessionId, async (preview, prepared, staged) => {
    if (preview.token !== token) throw new Error(changed);
    return prepared.commit(store, message.trim(), trailer, staged, sessionId);
  });
}
