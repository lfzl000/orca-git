import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { toolScope } from '../src/hook/index.js';

describe('Orca workspace path resolution', () => {
  let root: string;
  let repo: string;
  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-hook-paths-')));
    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    fs.mkdirSync(path.join(repo, 'src'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('uses the event workspace and tool workdir, never the plugin cwd', () => {
    const expected = { kind: 'files', paths: ['src/文件.ts'] };
    expect(toolScope(repo, path.join(repo, 'src'), 'Edit', { file_path: '文件.ts' })).toEqual(expected);
    expect(toolScope(repo, repo, 'write_to_file', { TargetFile: path.join(repo, 'src/文件.ts') })).toEqual(expected);
    expect(toolScope(repo, repo, 'functions.apply_patch', {
      workdir: 'src', input: '*** Begin Patch\n*** Update File: 文件.ts\n*** End Patch',
    })).toEqual(expected);
    expect(toolScope(repo, repo, 'mcp_fast_apply_edits', {
      cwd: 'src', edits: JSON.stringify([{ path: '文件.ts' }]),
    })).toEqual(expected);
  });

  it('accepts real prefixes and excludes git internals and paths outside the repo', () => {
    const link = path.join(root, 'alias');
    fs.symlinkSync(repo, link);
    fs.symlinkSync(root, path.join(repo, 'outside'));
    expect(toolScope(repo, link, 'Write', { file_path: 'new.txt' })).toEqual({ kind: 'files', paths: ['new.txt'] });
    for (const file_path of ['../out', '.git/config', 'outside/leak', path.join(root, 'other')]) {
      expect(toolScope(repo, repo, 'Write', { file_path })).toEqual({ kind: 'unknown' });
    }
  });

  it('parses Codex patch strings, structured changes and multiple paths', () => {
    const patch = '*** Begin Patch\n*** Update File: a\n*** Move to: b\n*** Add File: c\n*** Delete File: d\n*** End Patch';
    for (const input of [patch, { patch }, JSON.stringify({ input: patch }), { changes: { a: {}, b: {}, c: {}, d: {} } }]) {
      expect(toolScope(repo, repo, 'apply_patch', input)).toEqual({ kind: 'files', paths: ['a', 'b', 'c', 'd'] });
    }
  });
});
