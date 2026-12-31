import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { OrcaWorkerApi, PluginHooks } from 'orca/worker';
import type { HostResult } from 'orca/host';
import { assertPathInsideRepo, findRepoRoot } from '../shared/git.js';
import { PluginStore } from '../shared/store.js';
import type { GitView } from '../shared/types.js';
import { handleToolCall, TOOL_DEFINITIONS } from '../server/tools.js';
import { trackTool, validSession } from './tracker.js';
import { GeminiKeys } from './gemini-key.js';
import { expireChatSnapshots } from './chat.js';
import { ignoreTool } from '../hook/index.js';
import { openPanel, openWorkspace } from './open.js';
import { workspaceFile } from './workspace-file.js';

type Workspace = HostResult<'workspace.list'>['workspaces'][number];
type Agent = HostResult<'agents.list'>['agents'][number];
type Tool = PluginHooks['agent.tool.after']['event'];
const local = (row: Workspace) => (!row.hostId || row.hostId === 'local') && path.isAbsolute(row.path);
const fail = (message: string) => ({ isError: true, content: [{type: 'text', text: message}] });
const json = (value: unknown) => JSON.parse(JSON.stringify(value));
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

export function matchSession(agents: Agent[], event?: Tool): Agent | undefined {
  // A workspace may contain unrelated agents. Never infer a tool's author from
  // the last window, the last tool name, or simply a single visible session.
  if (event && !event.terminalId) return;
  const rows = event ? agents.filter(a => a.terminalId === event.terminalId &&
    (!a.agent || !event.agent || a.agent.toLowerCase() === event.agent.toLowerCase())) : agents;
  if (rows.length !== 1 || !rows[0]?.sessionId || !validSession(rows[0].sessionId)) return;
  return rows[0];
}

async function rootFor(row?: Workspace) {
  if (!row || !local(row) || !fs.existsSync(row.path)) return null;
  return findRepoRoot(row.path);
}

export default function activate(orca: OrcaWorkerApi) {
  const store = new PluginStore();
  const geminiKeys = new GeminiKeys(orca.host);
  try { expireChatSnapshots(store); } catch { orca.log('无法清理过期草稿请求。'); }
  const workspaces = async () => (await orca.host.call('workspace.list')).workspaces.filter(local);
  const agents = async (workspaceId: string) => (await orca.host.call('agents.list', { workspaceId })).agents;
  const queue = new Map<string, Promise<void>>();
  const listIds = new Map<string, string>();
  const notify = () => orca.panels.post('git.changed', null);
  let pendingView: {
    surface: 'editor' | 'panel'; anchor: string; repo: string; view: GitView; expires: number;
  } | undefined;
  let pendingReview: { workspaceId: string; expires: number } | undefined;
  orca.commands.register('showGit', async () => {
    const focused = await orca.host.call('workspace.readContext');
    pendingReview = focused?.workspaceId ? { workspaceId: focused.workspaceId, expires: Date.now() + 8000 } : undefined;
    try {
      const opened = await openPanel();
      notify();
      return opened;
    } catch (err) {
      pendingReview = undefined;
      throw err;
    }
  });
  orca.events.on('workspace.changed', () => notify());
  orca.events.on('agent.status.changed', (e) => {
    if (e.workspaceId && e.workspaceListId) listIds.set(e.workspaceId, e.workspaceListId);
    if (e.state !== 'working') notify();
  });

  function observe(phase: 'before' | 'after', e: Tool) {
    if (!e.workspaceId || ignoreTool(e.tool) || /(?:orca[-_]git|git[-_]sessions)/i.test(e.tool)) return;
    const key = e.workspaceId;
    // Keep delivery order even when host lookups for the completion are faster.
    const task = (queue.get(key) ?? Promise.resolve()).then(async () => {
      const rows = await workspaces();
      const id = rows.some(w => w.id === key) ? key : listIds.get(key) ?? key;
      const people = await agents(id).catch(() => []);
      const workspace = rows.find(r => r.id === id);
      const person = matchSession(people, e);
      if (!workspace) return;
      const repo = await rootFor(workspace);
      if (!repo) return;
      const out = object(e.output);
      await trackTool(store, {
        phase, repo, sessionId: person?.sessionId ?? '', title: person?.title || person?.task?.title || undefined,
        toolName: e.tool, terminalId: e.terminalId, callId: e.callId, cwd: workspace.path, args: e.input,
        error: out.isError === true || out.is_error === true || !!out.error || out.success === false ||
          (typeof out.exit_code === 'number' && out.exit_code !== 0) || (typeof out.exitCode === 'number' && out.exitCode !== 0),
      });
      if (phase === 'after') notify();
    }).catch(() => orca.log('未能核实工具的会话或改动范围，本次跳过自动归属。'));
    queue.set(key, task);
    void task.finally(() => { if (queue.get(key) === task) queue.delete(key); });
    return task;
  }
  orca.hooks.on('agent.tool.before', e => observe('before', e));
  orca.hooks.on('agent.tool.after', e => observe('after', e));

  // Orca limits individual IPC payloads. Bound cached chunks to the calling
  // panel and only keep them long enough for one read, including large diffs.
  const chunks = new Map<string, { panel: string; text: string; expires: number }>();
  const chunkSize = 48000;
  function pack(value: unknown, panel: string) {
    const text = JSON.stringify(value);
    if (text.length <= chunkSize) return JSON.parse(text);
    for (const [id, item] of chunks) if (item.expires < Date.now()) chunks.delete(id);
    if (text.length > 16_000_000 || chunks.size >= 6) return fail('数据过大，请缩小查看范围后重试');
    const id = randomUUID();
    chunks.set(id, {panel, text, expires: Date.now() + 60000});
    setTimeout(() => chunks.delete(id), 61000).unref();
    return {chunkId:id, length:text.length};
  }
  orca.panels.handle('git.chunk', (input, {panel}) => {
    const { id, offset } = object(input);
    const item = chunks.get(String(id));
    if (!item || item.panel !== panel.id || item.expires < Date.now() || typeof offset !== 'number') {
      throw new Error('数据已过期，请刷新');
    }
    const part = item.text.slice(offset, offset + chunkSize);
    if (offset + part.length >= item.text.length) chunks.delete(String(id));
    return part;
  });

  orca.panels.handle('git.call', async (input, {panel, signal}) => {
    const { name, args: raw, workspaceId } = object(input);
    const args = object(raw);
    try {
      if (typeof name !== 'string' || !(name === 'editor.open' || name === 'view.open' || TOOL_DEFINITIONS.some(t => t.name === name))) {
        return fail('未注册的 Git 操作');
      }
      if (name === 'app_test_gemini' || name === 'app_list_gemini_models') {
        return pack(await handleToolCall(store, name, args, {signal, geminiKeys}), panel.id);
      }
      const [focused, rows] = await Promise.all([orca.host.call('workspace.readContext'), workspaces()]);
      const refresh = name === 'app_refresh_state';
      const lookup = (id?: string) => rows.find(w => w.id === id) ?? rows.find(w => w.id === listIds.get(id ?? ''));
      const current = lookup(focused?.workspaceId);
      const transfer = refresh && pendingView?.surface === panel.surface &&
        pendingView.anchor === current?.id && pendingView.expires > Date.now() ? pendingView : undefined;
      const pinned = transfer?.view.workspaceId ?? workspaceId;
      const row = typeof pinned === 'string' && pinned ? lookup(pinned) : current;
      const repo = await rootFor(row);
      if (args.repoPath !== undefined && args.repoPath !== repo) {
        return fail('工作区已切换，请刷新后重新操作');
      }
      if (!refresh && !['app_update_prefs','app_test_openai'].includes(name) && (!row || !repo || args.repoPath !== repo)) {
        return fail('请在 Orca 中选择本地 Git 工作区。');
      }
      if (name === 'view.open' && row && repo) {
        const expand = panel.surface === 'panel';
        // Keep the chat's workspace active when the picker points at a different repo.
        const anchor = current && (current === row || await rootFor(current)) ? current : row;
        const view: GitView = {
          workspaceId: workspaceId || anchor !== row ? row.id : '',
          tab: args.tab === 'overview' || args.tab === 'settings' ? args.tab : 'changes',
          branch: typeof args.branch === 'string' ? args.branch : '',
          selected: Array.isArray(args.selected) ? args.selected.filter(p => typeof p === 'string') : [],
          stagedOnly: args.stagedOnly === true,
          sessionId: typeof args.sessionId === 'string' ? args.sessionId : undefined,
          diffPath: typeof args.diffPath === 'string' ? args.diffPath : undefined,
          diffStaged: args.diffStaged === true,
        };
        const target = expand ? 'editor' : 'panel';
        const intent = { surface: target, anchor: anchor.id, repo, view, expires: Date.now() + 15_000 } as const;
        pendingView = intent;
        try {
          if (expand) {
            await openWorkspace(workspaceFile(anchor.path));
            // Only toggle from a live sidebar, after the editor actually opened.
            if (!signal.aborted) await orca.host.call('commands.run', {action: 'sidebar.right.toggle'});
          } else {
            await openPanel();
          }
          notify();
          return {content: []};
        } catch (err) {
          if (pendingView === intent) pendingView = undefined;
          throw err;
        }
      }
      if (name === 'editor.open' && row && repo) {
        const { absPath } = assertPathInsideRepo(repo, String(args.path ?? ''));
        const rel = path.relative(fs.realpathSync(row.path), absPath);
        if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return fail('文件不在当前工作区');
        await orca.host.call('editor.open', { workspaceId: row.id, path: rel });
        return {content:[]};
      }
      const members = row && repo ? await agents(row.id).catch(() => []) : [];
      const conversationId = matchSession(members)?.sessionId ?? undefined;
      if (signal.aborted) return fail('操作已取消');
      const result = await handleToolCall(store, name, {...args, repoPath:repo ?? undefined}, {conversationId, signal, geminiKeys});
      // The panel reads the structured diff. MCP clients also need the text form.
      if (name === 'git_session_preview' && !result.isError) result.content = [];
      const panelData = refresh ? result.structuredContent : result.structuredContent?.panelData;
      if (panelData && typeof panelData === 'object' && 'repo' in panelData) {
        const data = panelData as Record<string, unknown>;
        data.workspaces = rows.filter(w => w.kind === 'worktree' || !!w.branch ||
          fs.existsSync(path.join(w.path, '.git')) || (w.id === row?.id && !!repo)).map(w => ({
          id:w.id, name:w.name, project:w.project, branch:w.branch, path:w.path,
        }));
        data.workspaceId = row?.id ?? null;
        if (transfer && transfer === pendingView && repo === transfer.repo && !signal.aborted) {
          data.view = transfer.view;
          pendingView = undefined;
        }
        if (refresh && panel.surface === 'panel' && pendingReview) {
          const intent = pendingReview;
          pendingReview = undefined;
          if (Date.now() < intent.expires && focused?.workspaceId === intent.workspaceId) {
            data.initialTab = 'changes';
            // Don't offer a shortcut into a different pinned workspace or guess
            // which agent to review when several are present.
            if (row && conversationId && (row.id === intent.workspaceId || row.id === listIds.get(intent.workspaceId))) {
              data.reviewIntent = { id: randomUUID(), sessionId: conversationId };
            }
          }
        }
        if (!repo) data.error = '请在上方选择本地 Git 工作区，或在 Orca 中打开一个 Git 项目。';
        const files = (data.repo as {files?: unknown[]}|null)?.files;
        if (!pinned) void orca.host.call('statusBar.update', {
          id:'git-changes', text:files ? 'Orca Git · ' + files.length : 'Orca Git',
          tooltip:repo && files ? path.basename(repo) + ' · ' + files!.length + ' 个变更，点击预览当前会话或查看变更' : '打开 Orca Git',
        }).catch(() => {});
      }
      return pack(result, panel.id);
    } catch (err) {
      return json(fail(err instanceof Error ? err.message : String(err)));
    }
  });
}
