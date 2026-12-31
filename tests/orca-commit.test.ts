import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { commitFiles, discardFiles, runGit, stageFiles, unstageFiles } from '../src/shared/git.js';

describe('Orca selected-file commits', { timeout: 15000 }, () => {
  let root: string;
  let repo: string;
  const git = async (...args: string[]) => (await runGit(repo, args)).stdout.trimEnd();
  const write = (file: string, text: string) => fs.writeFileSync(path.join(repo, file), text);
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-commit-')));
    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    fs.mkdirSync(path.join(root, 'hooks'));
    await git('init', '-b', 'main');
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'commit.gpgsign', 'false');
    await git('config', 'core.hooksPath', path.join(root, 'hooks'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function partialIndex() {
    write('other.txt', 'staged\n');
    write('target.txt', 'previous\n');
    await git('add', '.');
    write('other.txt', 'working\n');
    write('target.txt', 'selected\n');
    write('new.txt', 'also selected\n');
  }

  it('keeps an unrelated staged blob and its separate worktree edit on the first commit', async () => {
    await partialIndex();
    const saved = await git('ls-files', '--stage', '--', 'other.txt');
    await commitFiles(repo, { message: 'first', files: ['target.txt', 'new.txt'] });
    expect(await git('ls-tree', '-r', '--name-only', 'HEAD')).toBe('new.txt\ntarget.txt');
    expect(await git('show', 'HEAD:target.txt')).toBe('selected');
    expect(await git('ls-files', '--stage', '--', 'other.txt')).toBe(saved);
    expect(await git('diff', '--cached', '--name-only')).toBe('other.txt');
    expect(await git('diff', '--name-only')).toBe('other.txt');
    expect(read('other.txt')).toBe('working\n');
  });

  it('keeps the entire original index when a first-commit hook rejects the selection', async () => {
    await partialIndex();
    const saved = await git('ls-files', '--stage');
    fs.writeFileSync(path.join(root, 'hooks/pre-commit'), '#!/bin/sh\necho rejected >&2\nexit 1\n', { mode: 0o755 });
    await expect(commitFiles(repo, { message: 'reject', files: ['target.txt', 'new.txt'] })).rejects.toThrow('rejected');
    expect(await git('ls-files', '--stage')).toBe(saved);
    expect(await git('ls-files', '--others', '--exclude-standard')).toBe('new.txt');
    expect(read('target.txt')).toBe('selected\n');
    expect(read('other.txt')).toBe('working\n');
  });

  it('treats *, [], and :(glob) as literal filenames for commit, staging and discard', async () => {
    const targets = ['*.txt', '[ab].txt', ':(glob)*.md'];
    const neighbors = ['a.txt', 'b.txt', 'other.md'];
    const all = [...targets, ...neighbors];
    for (const name of all) write(name, 'initial\n');
    await commitFiles(repo, { message: 'first', files: targets });
    expect((await git('ls-tree', '-r', '--name-only', 'HEAD')).split('\n').sort()).toEqual([...targets].sort());
    await git('add', '.');
    await git('commit', '-m', 'neighbors');
    for (const name of all) write(name, 'change\n');
    await stageFiles(repo, targets);
    expect((await git('diff', '--cached', '--name-only')).split('\n').sort()).toEqual([...targets].sort());
    await unstageFiles(repo, targets);
    await commitFiles(repo, { message: 'only literal paths', files: targets });
    expect((await git('diff', '--name-only')).split('\n').sort()).toEqual(neighbors);
    for (const name of targets) write(name, 'discard\n');
    await discardFiles(repo, targets);
    for (const name of all) expect(read(name)).toBe('change\n');
    expect((await git('diff', '--name-only')).split('\n').sort()).toEqual(neighbors);
  });
});
