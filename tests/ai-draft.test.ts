import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { chatCompletion, normalizeApiUrl } from '../src/server/openai.js';
import { cleanModelCommitOutput, generateAiCommitDraft } from '../src/server/ai-draft.js';
import {
  TOOL_DEFINITIONS,
  handleToolCall,
} from '../src/server/tools.js';
import { runGit } from '../src/shared/git.js';
import { PluginStore } from '../src/shared/store.js';

const SERVER_SOURCE = fs.readFileSync(
  path.resolve(process.cwd(), 'src/server/tools.ts'),
  'utf8',
);

const tempDirs: string[] = [];
const servers: http.Server[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return fs.realpathSync(dir);
}

async function createTempRepo(prefix: string): Promise<string> {
  const dir = createTempDir(prefix);
  await runGit(dir, ['init', '-b', 'main']);
  await runGit(dir, ['config', 'user.name', 'Test User']);
  await runGit(dir, ['config', 'user.email', 'test@example.com']);
  fs.writeFileSync(path.join(dir, 'README.md'), '# test\n', 'utf8');
  await runGit(dir, ['add', '-A']);
  await runGit(dir, ['commit', '-m', 'chore: init']);
  return dir;
}

afterEach(async () => {
  while (servers.length > 0) {
    const s = servers.pop();
    if (s) {
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('background AI commit draft & repo resolution', () => {
  it('routes ordinary, automatic and isolated drafts through the current chat by default', async () => {
    const { requestAiDraft } = await import('../src/ui/generation.js');
    const scope = { repoPath: '/project', sessionId: 'file-owner', files: ['a.ts'] };
    const controller = new AbortController();
    const { signal } = controller;
    const pick = vi.fn(async () => 'second');
    let chats = [{ id: 'first', busy: false }];
    let faultyReply = false;
    const call = vi.fn(async (tool: string, args: Record<string, unknown>, received: AbortSignal) => {
      expect(received).toBe(signal);
      if (tool === 'app_list_chats') return { structuredContent: { chats } };
      expect(tool).toBe('app_generate_ai_draft');
      return { structuredContent: {
        ok: true, expectedScope: 'matched',
        draft: { source: 'ai', files: args.files, targetSessionId: args.sessionId, message: 'fix: target chat',
          requestId: faultyReply ? 'stale' : args.requestId },
      }};
    });
    const run = (extra = {}) => requestAiDraft({ ...scope, ...extra }, {}, 'en', signal, call, pick);
    expect((await run()).draft.message).toBe('fix: target chat');
    expect(pick).not.toHaveBeenCalled();
    expect(call).toHaveBeenLastCalledWith('app_generate_ai_draft', expect.objectContaining({
      generationMode: 'orca', chatId: 'first', sessionId: 'file-owner',
    }), signal);

    chats[0].busy = true;
    await expect(run()).rejects.toThrow(/busy/i);
    expect(call).toHaveBeenCalledTimes(3);
    chats = [...chats, { id: 'second', busy: false }];
    expect((await run({ autoCommit: true })).expectedScope).toBe('matched');
    await run({ previewToken: 'isolated' });
    expect(pick).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenLastCalledWith('app_generate_ai_draft', expect.objectContaining({
      generationMode: 'orca', chatId: 'second', previewToken: 'isolated',
    }), signal);
    faultyReply = true;
    await expect(run({ autoCommit: true })).rejects.toThrow(/scope/);
    faultyReply = false;
    pick.mockImplementationOnce(async () => { controller.abort(); return 'second'; });
    await expect(run()).rejects.toMatchObject({ name: 'AbortError' });
    expect(call.mock.calls.at(-1)?.[0]).toBe('app_list_chats');

    const app = fs.readFileSync(path.resolve('src/ui/App.tsx'), 'utf8');
    expect(app).toContain('onAiGenerate={() => void handleAiGenerate()}');
    expect(app).toContain('if (!amend) void handleAiGenerate(true)');
    const handler = app.slice(app.indexOf('const handleAiGenerate'), app.indexOf('const hasSessionAttribution'));
    expect(handler).toMatch(/await generateDraft[\s\S]*?if \(aiJobIdRef.current !== jobId\) return;[\s\S]*?await performCommit/);
    expect(handler).not.toContain('handleFastDraft');
  });

  it('uses a separate CLI turn with the prompt on stdin and discards partial results on failure', async () => {
    const dir = createTempDir('agy-git-cli-');
    const cliPath = path.join(dir, 'agy');
    const capture = path.join(dir, 'input.json');
    const request = {
      repoRoot: dir, branch: 'main', files: ['sample.ts'], diff: '+private change',
      commitRules: {
        sourceFiles: [], rawExcerpt: '中文', detectedStyle: 'conventional' as const,
        language: 'zh' as const, allowSessionTrailer: true, hints: [],
      },
    };
    const deps = { cliPath, mode: 'cli' as const, cliModel: 'custom-cli', geminiApiKey: 'unused' };
    fs.writeFileSync(cliPath, `#!/usr/bin/env node
const fs = require('node:fs');
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({
  input, args: process.argv.slice(2), cwd: process.cwd(), project: process.env.ANTIGRAVITY_PROJECT_ID
}));
console.log(JSON.stringify({event: 'step_update', response: 'partial'}));
console.log(JSON.stringify({event: 'result', result: {
  status: input.message.content.includes('+fail') ? 'ERROR' : 'SUCCESS',
  response: 'feat: 后台生成'
}}));
`, { mode: 0o755 });

    vi.stubEnv('ANTIGRAVITY_PROJECT_ID', 'desktop-project');
    try {
      const result = await generateAiCommitDraft(request, deps);
      expect(result).toMatchObject({ ok: true, provider: 'agy-cli', message: 'feat: 后台生成' });
      const { input, args, cwd, project } = JSON.parse(fs.readFileSync(capture, 'utf8'));
      expect(input.event).toBe('user');
      expect(input.message.content).toContain(request.diff);
      expect(args).toContain('--print');
      expect(args[args.indexOf('--model') + 1]).toBe('custom-cli');
      expect(args).toContain('--disable-slash-commands');
      expect(args.join(' ')).not.toMatch(/--continue|--conversation|--resume|private change/);
      expect(project).toBeUndefined();
      expect(cwd).not.toBe(dir);
      expect(fs.existsSync(cwd)).toBe(false);
      expect(await generateAiCommitDraft({ ...request, diff: '+fail' }, deps)).toMatchObject({ ok: false });
      fs.unlinkSync(cliPath);
      expect(await generateAiCommitDraft(request, deps)).toMatchObject({ ok: false });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe('panel request boundaries', () => {
  it('never discards in a fallback repo when an explicit target has disappeared', async () => {
    const fallback = await createTempRepo('agy-fallback-');
    const store = new PluginStore(createTempDir('agy-fallback-store-'));
    const file = path.join(fallback, 'README.md');
    fs.writeFileSync(file, 'keep this work');
    const result = await handleToolCall(store, 'app_discard_files', {
      repoPath: path.join(fallback, 'deleted-repository'), files: ['README.md'],
    }, { roots: [fallback] });
    expect(result.isError).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('keep this work');
  });

  it('keeps a late AI response separate from the saved draft and other requests', async () => {
    const repoPath = await createTempRepo('agy-reply-');
    const dir = createTempDir('agy-reply-store-');
    const store = new PluginStore(dir);
    await handleToolCall(store, 'app_save_draft', { repoPath, message: 'manual' });
    await handleToolCall(store, 'set_commit_draft', {
      repoPath, requestId: 'job-a', files: ['a'], stagedOnly: true, message: 'AI',
    });
    const reader = new PluginStore(dir);
    const result = await handleToolCall(reader, 'app_refresh_state', { repoPath, requestId: 'job-a' });
    expect(result.structuredContent?.draft).toMatchObject({ message: 'AI', files: ['a'], stagedOnly: true });
    expect(reader.getDraftReply(repoPath, 'job-b')).toBeNull();
    expect(reader.getDraft(repoPath)?.message).toBe('manual');
  });

  it('uses the correct side of a partially staged file and rechecks staged paths', async () => {
    const repoPath = await createTempRepo('agy-scope-');
    const store = new PluginStore(createTempDir('agy-scope-store-'));
    const file = path.join(repoPath, 'README.md');
    fs.writeFileSync(file, 'staged version\n');
    await runGit(repoPath, ['add', 'README.md']);
    fs.writeFileSync(file, 'working version\n');
    for (const stagedOnly of [true, false]) {
      const result = await handleToolCall(store, 'git_commit_context', {
        repoPath, files: ['README.md'], stagedOnly,
      });
      const diff = String(result.structuredContent?.diff);
      expect(diff).toContain(stagedOnly ? '+staged version' : '+working version');
      expect(diff).not.toContain(stagedOnly ? 'working version' : 'staged version');
    }
    fs.writeFileSync(path.join(repoPath, 'other'), 'another session');
    await runGit(repoPath, ['add', 'other']);
    const result = await handleToolCall(store, 'git_commit', {
      repoPath, message: 'unsafe', expectedStaged: ['README.md'],
    });
    expect(result.isError).toBe(true);
    expect((await runGit(repoPath, ['log', '-1', '--format=%s'])).stdout.trim()).toBe('chore: init');
  });

  it('loads older history without repeating the first page and previews project rules without saving', async () => {
    const repoPath = await createTempRepo('agy-history-page-');
    const store = new PluginStore(createTempDir('agy-history-store-'));
    await runGit(repoPath, ['commit', '--allow-empty', '-m', 'newer']);
    const result = await handleToolCall(store, 'app_commit_log', { repoPath, skip: 1, limit: 1 });
    expect(result.structuredContent?.logs).toMatchObject([{subject: 'chore: init'}]);
    fs.writeFileSync(path.join(repoPath,'AGENTS.md'), '## Git Commit\nUse Conventional Commits.\n');
    store.updatePrefs({commitRuleSource: 'default'});
    const panel = await handleToolCall(store, 'app_refresh_state', { repoPath });
    expect(panel.structuredContent?.projectRules).toMatchObject({source: 'project'});
    expect(store.getPrefs().commitRuleSource).toBe('default');
  });
});

describe('commit generation settings', () => {
  it('persists mode and model, keeps the secret out of responses and scopes it to one URL', async () => {
    const store = new PluginStore(createTempDir('agy-prefs-'));
    const call = (args: Record<string, unknown>) => handleToolCall(store, 'app_update_prefs', args);
    const config = { generationMode: 'openai', openaiBaseUrl: 'https://example.com/v1', openaiModel: 'model' };
    expect((await call({ generationMode: 'invalid' })).isError).toBe(true);
    expect((await call({ ...config, openaiModel: ' ' })).isError).toBe(true);
    const saved = await call({ ...config, openaiApiKey: 'secret-value' });
    expect(JSON.stringify(saved)).not.toContain('secret-value');
    expect(saved.structuredContent?.prefs).toMatchObject({ ...config, hasOpenaiKey: true });
    expect(fs.statSync(path.join(store.dataDir, 'state.json')).mode & 0o777).toBe(0o600);
    await call({ generationMode: 'gemini', includeSessionTrailer: false });
    const reader = new PluginStore(store.dataDir);
    expect(reader.getPrefs()).toMatchObject({ generationMode: 'gemini', includeSessionTrailer: false });
    expect(reader.getOpenaiKey(config.openaiBaseUrl)).toBe('secret-value');
    await call({ generationMode: 'cli', cliModel: 'm' });
    expect(reader.getPrefs()).toMatchObject({ generationMode: 'cli', cliModel: 'm' });
    await call(config);
    expect(reader.getOpenaiKey(config.openaiBaseUrl)).toBe('secret-value');
    await call({ ...config, openaiApiKey: '' });
    expect(reader.getPrefs().hasOpenaiKey).toBe(false);
    await call({ ...config, openaiApiKey: 'replacement' });
    await call({ ...config, openaiBaseUrl: 'https://other.example/v1' });
    expect(reader.getPrefs().hasOpenaiKey).toBe(false);
    expect(reader.getOpenaiKey('https://other.example/v1')).toBeUndefined();
  });

  it('tests without a repo and sends only the staged scope to the configured Chat Completions endpoint', async () => {
    const requests: Array<{ url?: string; auth?: string; model: string; prompt: string }> = [];
    const server = http.createServer(async (req, res) => {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const payload = JSON.parse(raw);
      requests.push({ url: req.url, auth: req.headers.authorization, model: payload.model, prompt: payload.messages[0].content });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: 'feat: 新增示例' } }] }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('missing port');
    const base = 'http://127.0.0.1:' + addr.port + '/v1';
    const config = { openaiBaseUrl: base + '/chat/completions/', openaiModel: 'demo' };
    const store = new PluginStore(createTempDir('agy-api-'));
    const call = (name: string, args: Record<string, unknown>) => handleToolCall(store, name, args);
    const probe = await call('app_test_openai', config);
    expect(probe.isError).toBeFalsy();
    expect(store.getPrefs().generationMode).toBeUndefined();
    expect(requests[0]).toEqual({ url: '/v1/chat/completions', auth: undefined, model: 'demo', prompt: 'Reply only OK.' });
    await call('app_update_prefs', { ...config, generationMode: 'openai', openaiApiKey: 'test-key' });
    const repoPath = await createTempRepo('agy-api-repo-');
    fs.appendFileSync(path.join(repoPath, 'README.md'), 'staged-example\n');
    await runGit(repoPath, ['add', 'README.md']);
    fs.appendFileSync(path.join(repoPath, 'README.md'), 'private-unstaged\n');
    const args = { repoPath, files: ['README.md'], requestId: 'draft', stagedOnly: true, generationMode: 'openai' };
    const stale = await call('app_generate_ai_draft', { ...args, generationMode: 'gemini' });
    expect(stale.isError).toBe(true);
    const result = await call('app_generate_ai_draft', args);
    expect(result.structuredContent).toMatchObject({
      ok: true, provider: 'openai', model: 'demo', draft: { requestId: 'draft', message: 'feat: 新增示例', stagedOnly: true },
    });
    expect(requests).toHaveLength(2);
    expect(requests[1].auth).toBe('Bearer test-key');
    expect(requests[1].prompt).toContain('staged-example');
    expect(requests[1].prompt).not.toContain('private-unstaged');
    expect(store.getDraft(repoPath)).toBeNull();
    expect(JSON.stringify(await call('app_refresh_state', { repoPath }))).not.toContain('test-key');
  });

  it('rejects unsafe URLs, incomplete output and errors without reflecting provider secrets', async () => {
    for (const url of ['http://example.com/v1', 'https://x:y@example.com', 'https://example.com/?key=abc', 'file:///tmp']) {
      expect(() => normalizeApiUrl(url)).toThrow();
    }
    const config = { baseUrl: 'https://example.com/v1', model: 'demo' };
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response('secret-value', { status: 401 }))
      .mockResolvedValueOnce(Response.json({ choices: [{ finish_reason: 'length', message: { content: 'partial' } }] })));
    try {
      await expect(chatCompletion(config, 'test')).rejects.toThrow(/^API 请求失败（HTTP 401），请检查密钥和权限$/);
      await expect(chatCompletion(config, 'test')).rejects.toThrow(/完整/);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
