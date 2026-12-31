import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRepoStatus, runGit } from '../src/shared/git.js';
import { PluginStore } from '../src/shared/store.js';
import { trackTool, type ToolEvent } from '../src/orca/tracker.js';

describe('Orca tool tracking', { timeout: 15000 }, () => {
  let root: string;
  let repo: string;
  let store: PluginStore;
  const write = (name: string, text = 'demo\n') => fs.writeFileSync(path.join(repo, name), text);
  const tool = (sessionId: string, toolName: string, args?: unknown, callId?: string) =>
    (phase: ToolEvent['phase'], error = false) =>
      trackTool(store, { sessionId, repo, phase, toolName, args, callId, error });
  beforeEach(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-hook-')));
    repo = path.join(root, 'repo');
    fs.mkdirSync(repo);
    store = new PluginStore(path.join(root, 'store'));
    await runGit(repo, ['init', '-b', 'main']);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('groups explicit tools, generated files and shared files while leaving manual edits alone', async () => {
    const edit = tool('a', 'Edit', { file_path: 'README.md' });
    const apply = tool('a', 'mcp_fast_apply_edits', { edits: [{ path: 'shared.ts' }] });
    const shell = tool('a', 'run_command');
    const other = tool('b', 'write_to_file', { TargetFile: path.join(repo, 'shared.ts') });
    await edit('before');
    write('README.md');
    write('side.txt');
    await edit('after');
    await apply('before');
    write('shared.ts');
    await apply('after');
    write('manual.txt');
    await shell('before');
    write('generated.json');
    await shell('after');
    await other('before');
    write('shared.ts', 'demo\nnext\n');
    await other('after');

    const status = await getRepoStatus(repo);
    const groups = await store.buildSessionGroups(repo, status.files, 'a');
    const a = groups.find(group => group.isCurrent);
    expect(a?.files.map(file => file.path).sort()).toEqual(['README.md', 'generated.json', 'shared.ts']);
    expect(a?.files.find(file => file.path === 'shared.ts')?.sharedWith).toEqual(['b']);
    expect(groups.find(group => group.isUnassigned)?.files.map(file => file.path).sort()).toEqual(['manual.txt', 'side.txt']);
  });

  it('ignores failed calls, unchanged targets, read-only calls, unknown tools and missing pairs', async () => {
    write('manual.txt');
    const call = tool('a', 'Write', { file_path: 'manual.txt' });
    await call('before');
    await call('after');
    await call('before');
    write('manual.txt', 'changed\n');
    await call('after', true);
    for (const name of ['Read', 'unidentified_writer', 'apply_patch']) {
      const unknown = tool('a', name);
      await unknown('before');
      write(name);
      await unknown('after');
    }
    write('orphan.txt');
    await tool('a', 'Bash')('after');
    expect(store.getSessions(repo)).toEqual({});
  });

  it('leaves overlapping commands anonymous across independent plugin instances', async () => {
    const start = tool('a', 'Bash', undefined, 'one');
    const next = tool('b', 'exec_command', undefined, 'two');
    await start('before');
    write('first.txt');
    store = new PluginStore(store.dataDir);
    await next('before');
    write('second.txt');
    await Promise.all([next('after'), start('after')]);
    expect(store.getSessions(repo)).toEqual({});
    await start('before');
    write('third.txt');
    await start('after');
    expect(Object.keys(store.getSessions(repo).a.files)).toEqual(['third.txt']);
  });

  it('treats session changes within a single tool call as anonymous without blocking the next call', async () => {
    const input = { repo, terminalId: 'terminal-1', toolName: 'Bash' };
    await trackTool(store, { ...input, phase: 'before', sessionId: 'a' });
    write('anonymous.txt');
    await trackTool(store, { ...input, phase: 'after', sessionId: '' });
    await trackTool(store, { ...input, phase: 'before', sessionId: 'b' });
    write('known.txt');
    await trackTool(store, { ...input, phase: 'after', sessionId: 'b' });
    expect(Object.keys(store.getSessions(repo))).toEqual(['b']);
    expect(Object.keys(store.getSessions(repo).b.files)).toEqual(['known.txt']);
  });

  it('does not persist invocation text or file contents', async () => {
    const call = tool('a', 'Write', { file_path: 'demo.txt', content: 'private_input_token' });
    await call('before');
    write('demo.txt', 'private_contents_token');
    await call('after');
    const state = JSON.stringify([store.getSnapshot(repo), store.getSessions(repo)]);
    expect(state).not.toContain('private_input_token');
    expect(state).not.toContain('private_contents_token');
  });
});
