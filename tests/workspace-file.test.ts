import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { workspaceFile } from '../src/orca/workspace-file.js';
import { runGit } from '../src/shared/git.js';

describe('Orca Git workspace editor file', () => {
  let dir: string;
  let repo: string;
  let sub: string;
  const entry = 'Orca Git.orcagit';
  const status = async (cwd: string) => (await runGit(cwd, ['status', '--porcelain', '-uall'])).stdout;

  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-workspace-')));
    repo = path.join(dir, 'repo');
    sub = path.join(repo, 'src');
    fs.mkdirSync(sub, { recursive: true });
    await runGit(repo, ['init', '-b', 'main']);
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('binds the exact marker to a separate Orca entry with the same React page', () => {
    const { panels, customEditors } = JSON.parse(fs.readFileSync('dist/orca-plugin.json', 'utf8')).contributes;
    expect(customEditors[0].filenames).toEqual([entry]);
    expect(customEditors[0].entry).not.toBe(panels[0].entry);
    const html = (file: string) => fs.readFileSync(path.join('dist', file), 'utf8');
    expect(html(customEditors[0].entry)).toBe(html(panels[0].entry));
  });

  it('reuses one empty file inside .git without changing the working tree', async () => {
    const file = path.join(repo, '.git', entry);
    expect(workspaceFile(repo)).toBe(file);
    const created = fs.statSync(file);
    expect(created.size).toBe(0);
    expect(workspaceFile(repo)).toBe(file);
    expect(fs.statSync(file).ino).toBe(created.ino);
    expect(await status(repo)).toBe('');
  });

  it('keeps the entry inside a linked worktree and leaves the .git pointer alone', async () => {
    const linked = path.join(dir, 'linked');
    await runGit(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com',
      '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-m', 'initial']);
    await runGit(repo, ['worktree', 'add', '--detach', linked]);
    const pointer = path.join(linked, '.git');
    const before = fs.readFileSync(pointer, 'utf8');
    expect(workspaceFile(linked)).toBe(path.join(linked, '.orca-git', entry));
    expect(fs.readFileSync(pointer, 'utf8')).toBe(before);
    expect(await status(linked)).toBe('');
  });

  it('ignores only the two plugin files in a workspace subdirectory', async () => {
    const folder = path.join(sub, '.orca-git');
    expect(workspaceFile(sub)).toBe(path.join(folder, entry));
    expect(workspaceFile(sub)).toBe(path.join(folder, entry));
    expect(await status(repo)).toBe('');
    fs.writeFileSync(path.join(folder, 'user.txt'), 'keep');
    expect(await status(repo)).toBe('?? src/.orca-git/user.txt\n');
  });

  it('does not alter an existing file or adopt an unrelated .orca-git directory', () => {
    const file = path.join(repo, '.git', entry);
    fs.writeFileSync(file, 'keep');
    expect(() => workspaceFile(repo)).toThrow(/占用/);
    expect(fs.readFileSync(file, 'utf8')).toBe('keep');
    const folder = path.join(sub, '.orca-git');
    fs.mkdirSync(folder);
    expect(() => workspaceFile(sub)).toThrow(/占用/);
    expect(fs.readdirSync(folder)).toEqual([]);
    const rules = path.join(folder, '.gitignore');
    fs.writeFileSync(rules, '*\n');
    expect(() => workspaceFile(sub)).toThrow(/占用/);
    expect(fs.readFileSync(rules, 'utf8')).toBe('*\n');
  });

  it('does not restore a deleted file from the index', async () => {
    const folder = path.join(sub, '.orca-git');
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, entry), 'mine');
    await runGit(repo, ['add', '-f', 'src/.orca-git']);
    fs.rmSync(folder, { recursive: true });
    expect(() => workspaceFile(sub)).toThrow(/跟踪/);
    expect(fs.existsSync(folder)).toBe(false);
  });

  it('refuses linked fallback rules and linked empty entry files', () => {
    const file = workspaceFile(sub);
    const rules = path.join(path.dirname(file), '.gitignore');
    fs.linkSync(file, path.join(dir, 'linked-entry'));
    expect(() => workspaceFile(sub)).toThrow(/占用/);
    fs.unlinkSync(file);
    const outside = path.join(dir, 'rules');
    fs.renameSync(rules, outside);
    fs.symlinkSync(outside, rules);
    expect(() => workspaceFile(sub)).toThrow(/占用/);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('rejects symlinks at the workspace, Git directory, fallback directory and file', () => {
    const alias = path.join(dir, 'alias');
    fs.symlinkSync(repo, alias, 'dir');
    expect(() => workspaceFile(alias)).toThrow();
    const outside = path.join(dir, 'outside');
    fs.mkdirSync(outside);
    fs.symlinkSync(outside, path.join(sub, '.orca-git'), 'dir');
    expect(() => workspaceFile(sub)).toThrow();
    const git = path.join(repo, '.git');
    fs.symlinkSync(path.join(outside, 'missing'), path.join(git, entry));
    expect(() => workspaceFile(repo)).toThrow();
    fs.renameSync(git, path.join(dir, 'metadata'));
    fs.symlinkSync(outside, git, 'dir');
    expect(() => workspaceFile(repo)).toThrow();
    expect(fs.readdirSync(outside)).toEqual([]);
  });
});
