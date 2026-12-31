import fs from 'node:fs';
import path from 'node:path';
import { appendSessionTrailer, runGit } from '../shared/git.js';
import type { PluginStore } from '../shared/store.js';
import type { projectLines } from '../shared/line-history.js';

export type Selection = Map<string, Awaited<ReturnType<typeof projectLines>>>;

// Caller holds the repository lock from scope validation through index sync.
// Build from HEAD in a private index. The working files are never rewritten.
export async function prepareSelection(
  repo: string, head: string | null, files: string[], selection: Selection, indexFile: string,
) {
  const git = async (args: string[], input?: string) => (await runGit(repo, args, { indexFile, input })).stdout;
  const liveIndex = async () => (await runGit(repo, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', ...files])).stdout;
  const indexBefore = await liveIndex();
  await git(['read-tree', head || '--empty']);
  const removed = files.filter(file => !selection.has(file));
  const entries = await git(['ls-files', '--stage', '-z', '--', ...files]);
  const modes = new Map(entries.split('\0').filter(Boolean).map(entry =>
    [entry.slice(entry.indexOf('\t') + 1), entry.slice(0, 6)]));
  if (removed.length) {
    if (removed.some(file => !['100644', '100755'].includes(modes.get(file) ?? ''))) {
      throw new Error('无法安全删除特殊文件，请手动确认');
    }
    await git(['update-index', '--force-remove', '--', ...removed]);
  }
  const updates: string[] = [];
  for (const [file, { text }] of selection) {
    const mode = modes.get(file) || (fs.statSync(path.join(repo, file)).mode & 0o111 ? '100755' : '100644');
    if (mode !== '100644' && mode !== '100755') throw new Error('文件类型不支持按行提交');
    const blob = (await git(['hash-object', '-w', '--path=' + file, '--stdin'], text)).trim();
    updates.push(mode + ' ' + blob + '\t' + file + '\0');
  }
  if (updates.length) await git(['update-index', '-z', '--index-info'], updates.join(''));
  const diff = await git(['diff', '--cached', '--no-ext-diff', '--no-textconv', '--no-renames']);
  if (!diff.trim()) throw new Error('本会话暂无可提交的改动');
  return {
    tree: (await git(['write-tree'])).trim(),
    diff,
    async commit(
      store: PluginStore,
      message: string,
      trailer: string | undefined,
      staged: Set<string>,
      conversationId: string,
    ) {
      if (await liveIndex() !== indexBefore) throw new Error('暂存区已变化，请重新预览');
      await git(['commit', '-F', '-'], appendSessionTrailer(message, trailer) + '\n');
      const hash = (await git(['rev-parse', 'HEAD'])).trim();
      const shortHash = hash.slice(0, 8);
      try {
        // Fully staged shared files must keep the remaining sessions' blobs.
        const sync = files.filter(file => !staged.has(file));
        if (await liveIndex() !== indexBefore) throw new Error('暂存区已变化');
        if (sync.length) await runGit(repo, ['--literal-pathspecs', 'reset', '-q', hash, '--', ...sync]);
        const snapshot = store.getSnapshot(repo);
        const complete: string[] = [];
        for (const file of files) {
          const next = selection.get(file)?.next;
          if (next?.tags.some(tag => tag !== '=') && snapshot.files[file]) {
            snapshot.files[file].lines = next;
          } else {
            complete.push(file);
            delete snapshot.files[file];
          }
        }
        store.removeSessionFiles(repo, complete);
        store.removeSessionFiles(repo, files, conversationId);
        snapshot.head = hash;
        store.saveSnapshot(repo, snapshot);
      } catch {
        throw new Error('已提交 ' + shortHash + '，同步暂存区或会话记录失败，请检查 Git 面板');
      }
      return { hash, shortHash, subject: message.split(/\r?\n/)[0], committedFiles: files };
    },
  };
}
