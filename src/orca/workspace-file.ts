import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const entry = 'Orca Git.orcagit';
const fallback = '.orca-git';
const ignore = `/.gitignore\n/${entry}\n`;
const stat = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false });
const create = (file: string, text: string) => fs.writeFileSync(file, text, { flag: 'wx', mode: 0o600 });

// Linked worktrees and workspace subdirectories have no local .git directory.
function fallbackDirectory(root: string) {
  const dir = path.join(root, fallback);
  const rules = path.join(dir, '.gitignore');
  const info = stat(dir);
  if (info && !info.isDirectory()) throw new Error('.orca-git 不是普通目录。');

  // An absent file might be a tracked deletion. Never recreate one.
  const tracked = execFileSync('git', ['ls-files', '--', fallback], {
    cwd: root, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000,
  });
  if (tracked.length) throw new Error('.orca-git 已由 Git 跟踪，无法用作插件入口。');
  if (!info) {
    fs.mkdirSync(dir, { mode: 0o700 });
    create(rules, ignore);
  } else {
    const file = stat(rules);
    if (!file?.isFile() || file.nlink !== 1 || file.size !== ignore.length || fs.readFileSync(rules, 'utf8') !== ignore) {
      throw new Error('.orca-git 已被占用，无法用作插件入口。');
    }
  }
  return dir;
}

/** The caller resolves the Git repository from Orca's local workspace list. */
export function workspaceFile(workspacePath: string): string {
  try {
    if (!path.isAbsolute(workspacePath) || !stat(path.resolve(workspacePath))?.isDirectory()) {
      throw new Error('请先选择本地 Git 工作区。');
    }
    const root = fs.realpathSync(workspacePath);
    const git = path.join(root, '.git');
    const info = stat(git);
    if (info && !info.isDirectory() && !info.isFile()) throw new Error('不支持符号链接等特殊的 .git 路径。');
    const file = path.join(info?.isDirectory() ? git : fallbackDirectory(root), entry);
    const existing = stat(file);
    if (!existing) create(file, '');
    else if (!existing.isFile() || existing.nlink !== 1 || existing.size !== 0) {
      throw new Error('Orca Git 入口文件已被占用。');
    }
    return file;
  } catch (error) {
    if (error instanceof Error && !('code' in error || 'status' in error)) throw error;
    throw new Error('无法创建 Orca Git 入口，请检查工作区和写入权限。', { cause: error });
  }
}
