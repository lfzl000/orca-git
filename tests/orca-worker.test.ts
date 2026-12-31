import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostResult } from 'orca/host';
import type { OrcaWorkerApi, PanelRequestContext, PluginHooks } from 'orca/worker';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import activate from '../src/orca/worker.js';
import { openPanel, openWorkspace } from '../src/orca/open.js';
import type { McpToolCallResponse } from '../src/server/tools.js';
import { runGit } from '../src/shared/git.js';
import { PluginStore } from '../src/shared/store.js';

vi.mock('../src/orca/open.js', () => ({
  openPanel: vi.fn(async () => 'opened'),
  openWorkspace: vi.fn(async () => {}),
}));

type Workspace = HostResult<'workspace.list'>['workspaces'][number];
type Agent = HostResult<'agents.list'>['agents'][number];
type Tool = PluginHooks['agent.tool.after']['event'];
type PanelHandler = (input: unknown, ctx: PanelRequestContext) => unknown;

function workerHost(repo: string, other: string) {
  const workspaces: Workspace[] = [
    { id: 'one', name: 'One', kind: 'worktree', path: repo, branch: 'main', hostId: 'local' },
    { id: 'two', name: 'Two', kind: 'worktree', path: other, branch: 'main', hostId: 'local' },
    { id: 'ssh', name: 'Remote', kind: 'worktree', path: repo, branch: 'main', hostId: 'ssh:host' },
  ];
  const agents: Agent[] = [
    { terminalId: 't1', agent: 'Codex', state: 'working', stateStartedAt: 1, sessionId: 'A', title: 'Session A' },
    { terminalId: 't2', agent: 'Claude', state: 'working', stateStartedAt: 2, sessionId: 'B', title: 'Session B' },
  ];
  const state = { focused: 'one', agents, workspaces };
  const hooks = new Map<string, (event: Tool) => unknown>();
  const events = new Map<string, (event: unknown) => unknown>();
  const panels = new Map<string, PanelHandler>();
  const commands = new Map<string, () => Promise<string>>();
  const post = vi.fn();
  const log = vi.fn();
  const runCommand = vi.fn(async (_params: unknown) => ({ ran: true }));
  const call = vi.fn(async (name: string, params?: { workspaceId?: string; action?: string }) => {
    switch (name) {
      case 'workspace.list': return { workspaces: state.workspaces, truncated: false };
      case 'workspace.readContext': return { workspaceId: state.focused, branch: 'main', displayName: state.focused, terminals: [] };
      case 'agents.list': return { agents: params?.workspaceId === 'one' ? state.agents : [] };
      case 'statusBar.update': return {};
      case 'commands.run': return runCommand(params);
      default: throw new Error('Unexpected host call ' + name);
    }
  });
  // Only host connections are faked. The plugin worker registers the same
  // hooks and panel handlers used by Orca, and all Git operations are real.
  activate({
    commands: { register: commands.set.bind(commands) }, host: { call }, log,
    hooks: { on: hooks.set.bind(hooks) },
    events: { on: events.set.bind(events) },
    panels: { handle: panels.set.bind(panels), post },
  } as unknown as OrcaWorkerApi);

  const request = async (name: string, input: unknown, panelId = 'panel', surface: 'panel' | 'editor' = 'panel') => panels.get(name)!(input, {
    panel: { id: panelId, contributionId: surface === 'panel' ? 'git' : 'git-workspace', surface },
    signal: new AbortController().signal,
  });
  return {
    state, call, post, log, request, commands, runCommand,
    emit: async (name: string, event: unknown) => events.get(name)!(event),
    tool: async (phase: 'before' | 'after', e: Tool) => hooks.get('agent.tool.' + phase)!(e),
    git: async (name: string, args: Record<string, unknown> = {}, workspaceId?: string) =>
      await request('git.call', { name, args, workspaceId }) as McpToolCallResponse,
    editor: async (name: string, args: Record<string, unknown> = {}, workspaceId?: string) =>
      await request('git.call', { name, args, workspaceId }, 'editor', 'editor') as McpToolCallResponse,
  };
}

describe('Orca worker, hooks and panel bridge', { timeout: 20000 }, () => {
  let dir: string;
  let repo: string;
  let other: string;
  let host: ReturnType<typeof workerHost>;
  let store: PluginStore;
  const event: Tool = {
    agent: 'codex', terminalId: 't1', workspaceId: 'one', tool: 'apply_patch',
    input: { patch: '*** Begin Patch\n*** Update File: shared.txt\n*** End Patch' }, callId: 'edit-1',
  };
  const write = (text: string) => fs.writeFileSync(path.join(repo, 'shared.txt'), text);
  const git = async (cwd: string, ...args: string[]) => (await runGit(cwd, args)).stdout.trimEnd();
  const edit = async (e: Tool, text: string) => {
    await host.tool('before', e);
    write(text);
    await host.tool('after', e);
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'orca-worker-')));
    repo = path.join(dir, 'one');
    other = path.join(dir, 'two');
    vi.stubEnv('ORCA_GIT_DATA_DIR', path.join(dir, 'data'));
    store = new PluginStore();
    for (const cwd of [repo, other]) {
      fs.mkdirSync(cwd);
      await git(cwd, 'init', '-b', 'main');
      await git(cwd, 'config', 'user.name', 'Orca Worker Test');
      await git(cwd, 'config', 'user.email', 'worker@example.com');
      await git(cwd, 'config', 'commit.gpgsign', 'false');
      await git(cwd, 'config', 'core.hooksPath', path.join(dir, 'empty-hooks'));
      fs.writeFileSync(path.join(cwd, 'shared.txt'), 'one\ntwo\n');
      await git(cwd, 'add', 'shared.txt');
      await git(cwd, 'commit', '-m', 'init');
    }
    host = workerHost(repo, other);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('offers a one-time status bar preview only for a unique session in the focused workspace', async () => {
    const open = host.commands.get('showGit')!;
    await edit(event, 'ONE\ntwo\n');
    await open();
    expect((await host.editor('app_refresh_state')).structuredContent?.initialTab).toBeUndefined();
    const ambiguous = await host.git('app_refresh_state');
    expect(ambiguous.structuredContent?.initialTab).toBe('changes');
    expect(ambiguous.structuredContent?.reviewIntent).toBeUndefined();
    host.state.agents = [host.state.agents[0]];
    await open();
    const panel = await host.git('app_refresh_state');
    expect(panel.structuredContent?.reviewIntent).toMatchObject({sessionId:'A'});
    expect((await host.git('app_refresh_state')).structuredContent?.reviewIntent).toBeUndefined();
    host.state.focused = 'two';
    await open();
    expect((await host.git('app_refresh_state', {}, 'one')).structuredContent?.reviewIntent).toBeUndefined();
    expect(await git(repo, 'log', '-1', '--format=%s')).toBe('init');
  });

  it('opens only the fixed editor file, then hides the sidebar and transfers the view once in each direction', async () => {
    write('edited\n');
    const view = {
      tab: 'changes', branch: 'main', selected: ['shared.txt'], sessionId: 'A',
      stagedOnly: false, diffPath: 'shared.txt', diffStaged: false,
    };
    const result = await host.git('view.open', { repoPath: repo, path: path.join(other, 'shared.txt'), ...view });
    expect(result).toEqual({ content: [] });
    expect(openWorkspace).toHaveBeenCalledWith(path.join(repo, '.git', 'Orca Git.orcagit'));
    expect(openWorkspace).toHaveBeenCalledBefore(host.runCommand);
    expect(host.runCommand).toHaveBeenCalledWith({ action: 'sidebar.right.toggle' });
    expect((await host.git('app_refresh_state')).structuredContent?.view).toBeUndefined();
    const editor = await host.editor('app_refresh_state');
    expect(editor.structuredContent?.view).toEqual({ ...view, workspaceId: '' });
    expect((await host.editor('app_refresh_state')).structuredContent?.view).toBeUndefined();

    const back = await host.editor('view.open', { repoPath: repo, tab: 'overview', branch: 'main' });
    expect(back).toEqual({ content: [] });
    expect(openPanel).toHaveBeenCalledTimes(1);
    expect(openWorkspace).toHaveBeenCalledTimes(1);
    expect(host.runCommand).toHaveBeenCalledTimes(1);
    expect((await host.git('app_refresh_state')).structuredContent?.view).toMatchObject({ tab: 'overview', workspaceId: '' });
    expect((await host.git('app_refresh_state')).structuredContent?.view).toBeUndefined();
  });

  it('keeps the chat workspace as the editor location and transfers a pinned repository only there', async () => {
    const result = await host.git('view.open', { repoPath: other, tab: 'settings', branch: 'main' }, 'two');
    expect(result.isError).toBeUndefined();
    expect(openWorkspace).toHaveBeenCalledWith(path.join(repo, '.git', 'Orca Git.orcagit'));
    expect(fs.existsSync(path.join(other, '.git', 'Orca Git.orcagit'))).toBe(false);
    host.state.focused = 'two';
    expect((await host.editor('app_refresh_state')).structuredContent?.view).toBeUndefined();
    host.state.focused = 'one';
    const editor = await host.editor('app_refresh_state');
    expect(editor.structuredContent).toMatchObject({
      repo: { repoRoot: other }, workspaceId: 'two', view: { workspaceId: 'two', tab: 'settings' },
    });
  });

  it('rejects mismatched, unknown and remote view targets before opening or hiding anything', async () => {
    expect((await host.git('view.open', { repoPath: other })).isError).toBe(true);
    expect((await host.git('view.open', { repoPath: repo }, 'two')).isError).toBe(true);
    expect((await host.git('view.open', { repoPath: repo }, 'missing')).isError).toBe(true);
    expect((await host.git('view.open', { repoPath: repo }, 'ssh')).isError).toBe(true);
    expect(openWorkspace).not.toHaveBeenCalled();
    expect(host.runCommand).not.toHaveBeenCalled();
  });

  it('keeps the sidebar open and clears the pending view when opening the editor fails', async () => {
    vi.mocked(openWorkspace).mockRejectedValueOnce(new Error('editor unavailable'));
    const result = await host.git('view.open', { repoPath: repo, tab: 'overview' });
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('editor unavailable');
    expect(host.runCommand).not.toHaveBeenCalled();
    expect((await host.editor('app_refresh_state')).structuredContent?.view).toBeUndefined();
  });

  it('does not query the host when observing read-only tools', async () => {
    await host.tool('before', { ...event, tool: 'read_file' });
    await host.tool('after', { ...event, tool: 'read_file' });
    expect(host.call).not.toHaveBeenCalled();
    expect(host.post).not.toHaveBeenCalled();
  });

  it('tracks a terminal through the workspace list mapping and commits only its previewed lines', async () => {
    await host.emit('agent.status.changed', {
      workspaceId: 'internal', workspaceListId: 'one', state: 'working', paneKey: 'pane', receivedAt: 1,
    });
    await edit({ ...event, workspaceId: 'internal' }, 'ONE\ntwo\n');
    await edit({
      agent: 'Claude', terminalId: 't2', workspaceId: 'one', tool: 'Write', input: { file_path: 'shared.txt' },
    }, 'ONE\nTWO\n');
    host.state.focused = 'internal';
    expect(host.log).not.toHaveBeenCalled();
    expect(host.post).toHaveBeenCalledWith('git.changed', null);
    const panel = await host.git('app_refresh_state');
    expect(panel.structuredContent).toMatchObject({
      workspaceId: 'one', repo: { repoRoot: repo }, workspaces: [{ id: 'one' }, { id: 'two' }],
    });
    expect(panel.structuredContent?.sessions).toEqual(expect.arrayContaining([
      expect.objectContaining({ conversationId: 'A', title: 'Session A', isCurrent: false }),
      expect.objectContaining({ conversationId: 'B', title: 'Session B', isCurrent: false }),
    ]));
    const scope = { repoPath: repo, sessionId: 'A' };
    const preview = await host.git('git_session_preview', scope);
    expect(preview.structuredContent?.splitFiles).toEqual(['shared.txt']);
    expect(preview.structuredContent?.diff).toContain('+ONE');
    expect(preview.structuredContent?.diff).not.toContain('+TWO');
    expect(preview.structuredContent?.message).toBeTruthy();
    const submission = { ...scope, message: 'feat: scoped change', token: preview.structuredContent?.token };
    const result = await host.git('git_session_commit', submission);
    expect(result.structuredContent?.commit).toMatchObject({ committedFiles: ['shared.txt'] });
    expect(await git(repo, 'show', 'HEAD:shared.txt')).toEqual('ONE\ntwo');
    expect(await git(repo, 'diff')).toContain('+TWO');
    expect((await host.git('git_session_commit', submission)).isError).toBe(true);
  });

  it('refuses stale targets after a workspace switch, removed workspaces, and SSH rows', async () => {
    await edit(event, 'ONE\ntwo\n');
    const scope = { repoPath: repo, sessionId: 'A' };
    const preview = await host.git('git_session_preview', scope);
    expect(preview.structuredContent?.token).toBeTruthy();
    host.state.focused = 'two';
    await host.emit('workspace.changed', { context: { workspaceId: 'two' } });
    const submission = { ...scope, message: 'wrong repo', token: preview.structuredContent?.token };
    expect((await host.git('git_session_commit', submission)).isError).toBe(true);
    expect((await host.git('git_session_commit', submission, 'ssh')).isError).toBe(true);
    host.state.workspaces = host.state.workspaces.filter(row => row.id !== 'one');
    expect((await host.git('git_session_commit', submission, 'one')).isError).toBe(true);
    for (const cwd of [repo, other]) expect(await git(cwd, 'log', '-1', '--format=%s')).toBe('init');
  });

  it('does not guess authors from focus, agent type or the only visible session', async () => {
    const [person] = host.state.agents;
    host.state.agents = [person];
    await edit({ ...event, terminalId: undefined }, 'no terminal\n');
    await edit({ ...event, terminalId: 'missing' }, 'other terminal\n');
    await edit({ ...event, agent: 'Claude' }, 'wrong agent\n');
    host.state.agents = [{ ...person, sessionId: null }];
    await edit(event, 'no session\n');
    host.state.agents = [person, { ...person, sessionId: 'duplicate' }];
    await edit(event, 'ambiguous\n');
    expect(store.getSessions(repo)).toEqual({});
    const panel = await host.git('app_refresh_state');
    expect(panel.structuredContent?.sessions).toMatchObject([{ isUnassigned: true }]);
    expect((await host.git('git_session_preview', { repoPath: repo, sessionId: 'A' })).isError).toBe(true);
  });

  it('suspends ownership when two shells overlap, then resumes on a clean pair', async () => {
    const first = { ...event, tool: 'exec_command', input: { cmd: 'generate' } };
    const second = { ...event, terminalId: 't2', agent: 'Claude', tool: 'Bash', input: {}, callId: 'two' };
    await host.tool('before', first);
    await host.tool('before', second);
    write('ambiguous\ntwo\n');
    await Promise.all([host.tool('after', second), host.tool('after', first)]);
    expect(store.getSessions(repo)).toEqual({});
    await edit(event, 'ambiguous\nTWO\n');
    const p = await host.git('git_session_preview', { repoPath: repo, sessionId: 'A' });
    expect(p.structuredContent?.diff).not.toContain('ambiguous');
    expect(p.structuredContent?.diff).toContain('+TWO');
  });

  it('never credits an anonymous writer to an overlapping identified shell', async () => {
    const shell = { ...event, tool: 'exec_command', input: { cmd: 'generate' } };
    const otherTool = { ...event, terminalId: undefined, callId: 'anonymous' };
    await host.tool('before', shell);
    await host.tool('before', otherTool);
    write('anonymous\ntwo\n');
    await host.tool('after', shell);
    await host.tool('after', otherTool);
    expect(store.getSessions(repo)).toEqual({});
    await edit(event, 'anonymous\nTWO\n');
    const p = await host.git('git_session_preview', { repoPath: repo, sessionId: 'A' });
    expect(p.structuredContent?.diff).toContain('+TWO');
    expect(p.structuredContent?.diff).not.toContain('anonymous');
  });

  it('keeps large previews private to their panel and expires them after the last chunk', async () => {
    await edit(event, 'x'.repeat(60_000) + '\ntwo\n');
    const reply = await host.request('git.call', {
      name: 'git_session_preview', args: { repoPath: repo, sessionId: 'A' },
    }) as { chunkId: string; length: number };
    expect(reply.chunkId).toBeTruthy();
    const chunk = (offset: number, panel?: string) =>
      host.request('git.chunk', { id: reply.chunkId, offset }, panel) as Promise<string>;
    await expect(chunk(0, 'other-panel')).rejects.toThrow();
    let raw = '';
    while (raw.length < reply.length) {
      const part = await chunk(raw.length);
      expect(part.length).toBeGreaterThan(0);
      raw += part;
    }
    expect(JSON.parse(raw).structuredContent.diff).toContain('x'.repeat(60_000));
    await expect(chunk(0)).rejects.toThrow();
  });
});
