import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { assertPathInsideRepo, getRepoStatus, runGit } from '../shared/git.js';

// Bind an AI result to the exact worktree/index and branch it described. The
// model only sees a bounded patch, so hashing the prompt alone is insufficient.
export async function scopeStamp(repo: string, paths: string[], staged: boolean) {
  const status = await getRepoStatus(repo);
  const files = [...new Set(paths)].sort();
  if (!files.length || status.hasConflicts || status.isDetached) throw new Error('提交范围或分支状态无效。');
  const head = status.isInitialCommit ? '' : (await runGit(repo, ['rev-parse', 'HEAD'])).stdout.trim();
  const current = new Map(status.files.map(f => [f.path, f]));
  const hash = createHash('sha256');
  hash.update(JSON.stringify([repo, status.branch, head, files, staged]));
  hash.update((await runGit(repo, ['ls-files','--stage','-z','--', ...files])).stdout);
  for (const name of files) {
    const entry = current.get(name);
    if (!entry || (staged && !entry.staged)) throw new Error('提交范围已变化，请刷新后重试。');
    if (staged) continue;
    const {absPath} = assertPathInsideRepo(repo,name);
    const stat = fs.lstatSync(absPath,{bigint:true,throwIfNoEntry:false});
    if (stat && !stat.isFile()) throw new Error('特殊文件需要手动确认提交。');
    hash.update(JSON.stringify([name, entry.origPath, entry.statusCode, stat?.mode.toString(),
      stat?.size.toString(), stat?.ctimeNs.toString(), stat?.mtimeNs.toString()]));
  }
  return hash.digest('hex');
}
