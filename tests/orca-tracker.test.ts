import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runGit } from '../src/shared/git.js';
import { PluginStore } from '../src/shared/store.js';
import { trackTool } from '../src/orca/tracker.js';
import { commitSession, previewSession } from '../src/orca/selection.js';

describe('isolated Orca session commits', { timeout: 20000 }, () => {
  let dir: string;
  let repo: string;
  let store: PluginStore;
  const git = async (...args: string[]) => (await runGit(repo, args)).stdout.trimEnd();
  const write = (file: string, text: string) => fs.writeFileSync(path.join(repo, file), text);
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  const preview = (id = 'A') => previewSession(store, repo, id);
  const commit = async (id = 'A', token?: string) =>
    commitSession(store, repo, id, 'feat: session ' + id, token ?? (await preview(id)).token, id);
  async function edit(id: string, text: string, toolName = 'apply_patch', file = 'shared.txt') {
    const args = toolName === 'apply_patch'
      ? '*** Begin Patch\n*** Update File: ' + file + '\n*** End Patch'
      : { file_path: file };
    const event = { repo, sessionId: id, toolName, args, callId: id + '-tool' };
    await trackTool(store, { ...event, phase: 'before' });
    write(file, text);
    await trackTool(store, { ...event, phase: 'after' });
  }
  beforeEach(async () => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-tracker-')));
    repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    store = new PluginStore(path.join(dir, 'data'));
    await git('init', '-b', 'main');
    await git('config', 'user.name', 'Test');
    await git('config', 'user.email', 'test@example.com');
    await git('config', 'commit.gpgsign', 'false');
    await git('config', 'core.hooksPath', path.join(dir, 'hooks'));
    write('shared.txt', 'one\ntwo\nthree\nfour\n');
    write('remove.txt', 'obsolete\n');
    await git('add', '.');
    await git('commit', '-m', 'init');
    write('staged.txt', 'other staged\n');
    await git('add', 'staged.txt');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('selects only the requested lines and preserves manual work plus the original index', async () => {
    write('shared.txt', 'one\ntwo\nthree\nmanual\n');
    await edit('A', 'ONE\ntwo\nthree\nmanual\n');
    await edit('B', 'ONE\nTWO\nthree\nmanual\n', 'exec_command');
    await edit('A', 'ONE\nTWO\nmanual\n', 'Edit');
    const p = await preview();
    expect(p.splitFiles).toEqual(['shared.txt']);
    expect(p.diff).toContain('+ONE');
    expect(p.diff).toContain('-three');
    expect(p.diff).not.toContain('TWO');
    expect(p.diff).not.toContain('manual');
    expect(p.diff).not.toContain('staged.txt');
    const result = await commit('A', p.token);
    expect(result.committedFiles).toEqual(['shared.txt']);
    expect(await git('show', 'HEAD:shared.txt')).toBe('ONE\ntwo\nfour');
    expect(await git('log', '-1', '--format=%B')).toContain('Orca-Session: A');
    expect(read('shared.txt')).toBe('ONE\nTWO\nmanual\n');
    await commit('B');
    expect(await git('show', 'HEAD:shared.txt')).toBe('ONE\nTWO\nfour');
    expect(await git('diff')).toContain('+manual');
    expect(await git('diff', '--cached', '--name-only')).toBe('staged.txt');
    await expect(preview()).rejects.toThrow('暂无');
  });

  it('preserves fully staged lines by another session and then commits those lines separately', async () => {
    await edit('A', 'ONE\ntwo\nthree\nfour\n', 'Bash');
    await edit('B', 'ONE\ntwo\nthree\nFOUR\n', 'replace_file_content');
    await git('add', 'shared.txt');
    await commit('B');
    expect(await git('show', 'HEAD:shared.txt')).toBe('one\ntwo\nthree\nFOUR');
    expect(await git('diff', '--cached')).toContain('+ONE');
    expect(await git('diff')).toBe('');
    await commit('A');
    expect(await git('diff', '--cached', '--name-only')).toBe('staged.txt');
  });

  it('splits a newly added file, handles deletions, and leaves unrelated files intact', async () => {
    await edit('A', 'one\n', 'Write', '新 文件.txt');
    await edit('B', 'one\ntwo\n', 'Edit', '新 文件.txt');
    const event = { repo, sessionId: 'A', toolName: 'delete_file', args: { Path: 'remove.txt' } };
    await trackTool(store, { ...event, phase: 'before' });
    fs.unlinkSync(path.join(repo, 'remove.txt'));
    await trackTool(store, { ...event, phase: 'after' });
    await commit();
    expect(await git('show', 'HEAD:新 文件.txt')).toBe('one');
    expect(await git('ls-files', 'remove.txt')).toBe('');
    await commit('B');
    expect(await git('show', 'HEAD:新 文件.txt')).toBe('one\ntwo');
    expect(await git('diff', '--cached', '--name-only')).toBe('staged.txt');
  });

  it('rejects overwritten lines and does not fall back to the entire file', async () => {
    await edit('A', 'ONE\ntwo\nthree\nfour\n');
    await edit('B', 'other\ntwo\nthree\nfour\n');
    for (const id of ['A', 'B']) await expect(preview(id)).rejects.toThrow('重叠');
    expect(await git('log', '-1', '--format=%s')).toBe('init');
  });

  it('rejects changed content, confirmations from another scope, partial staging and branch changes', async () => {
    await edit('A', 'ONE\ntwo\nthree\nfour\n');
    const initial = await preview();
    await edit('A', 'ONE\ntwo\nthree\nFOUR\n');
    await expect(commit('A', initial.token)).rejects.toThrow('变化');
    const next = await preview();
    await git('checkout', '-b', 'new');
    await expect(commit('A', next.token)).rejects.toThrow('变化');
    await git('checkout', 'main');
    write('shared.txt', 'intervening edit\n');
    await expect(commit('A', next.token)).rejects.toThrow('变化');
    await git('add', 'shared.txt');
    write('shared.txt', 'further edits\n');
    await expect(preview()).rejects.toThrow('部分暂存');
    expect(await git('log', '-1', '--format=%s')).toBe('init');
    expect(await git('show', ':shared.txt')).toBe('intervening edit');
  });

  it('rejects unsupported files, unproven ownership and a commit attempted during another tool', async () => {
    await edit('A', 'a\0b', 'Write', 'blob');
    await expect(preview()).rejects.toThrow('行记录');
    store.recordSessionFiles(repo, 'unknown', ['staged.txt']);
    await expect(preview('unknown')).rejects.toThrow();
    await edit('B', 'ONE\ntwo\nthree\nfour\n');
    const p = await preview('B');
    await trackTool(store, { repo, phase: 'before', sessionId: 'A', toolName: 'Bash' });
    await expect(commit('B', p.token)).rejects.toThrow('工具运行');
  });

  it('cancels a commit rejected by Git hooks without touching the index, ownership or worktree', async () => {
    await edit('A', 'ONE\ntwo\nthree\nfour\n');
    const p = await preview();
    fs.mkdirSync(path.join(dir, 'hooks'));
    fs.writeFileSync(path.join(dir, 'hooks/pre-commit'), '#!/bin/sh\necho rejected >&2\nexit 1\n', { mode: 0o755 });
    await expect(commit('A', p.token)).rejects.toThrow('rejected');
    expect(await git('diff', '--cached', '--name-only')).toBe('staged.txt');
    expect(await git('log', '-1', '--format=%s')).toBe('init');
    expect(read('shared.txt')).toBe('ONE\ntwo\nthree\nfour\n');
    expect((await preview()).token).toBe(p.token);
  });
});
