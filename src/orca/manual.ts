import { randomUUID } from 'node:crypto';
import { assertPathInsideRepo } from '../shared/git.js';
import type { PluginStore } from '../shared/store.js';
import { trackTool } from './tracker.js';

// Explicit edit boundaries for MCP clients with no Orca terminal events.
// Only named files participate. Never claim every dirty file in a repository.
export async function markEdits(store: PluginStore, repo: string, name: string, input: Record<string,unknown>) {
  const begin = name === 'git_edit_begin';
  const sessionId = begin ? 'chat-' + randomUUID() : String(input.sessionId ?? '');
  if (!/^chat-[a-f0-9-]{36}$/.test(sessionId)) throw new Error('请传回 git_edit_begin 的 sessionId');
  const files = Array.isArray(input.files) ? input.files : [];
  if (begin && (!files.length || files.length > 200)) throw new Error('请先列出计划编辑的文件，最多 200 个。');
  const edits = files.map(file => {
    if (typeof file !== 'string' || !file.trim()) throw new Error('无效路径');
    return { path: assertPathInsideRepo(repo, file).relPath };
  });
  if (!begin) {
    const snapshot = store.getSnapshot(repo) as {pendingTools?: {sessionId:string;startedAt:number}[]};
    if (!snapshot.pendingTools?.some(t => t.sessionId === sessionId && Date.now() - t.startedAt < 300000)) {
      throw new Error('记录已结束、过期或不属于这个仓库，请通过 git_status 查看归属。');
    }
  }
  await trackTool(store, { phase:begin ? 'before':'after', repo, sessionId, toolName:'apply_edits',
    callId:sessionId, args:{edits}, error:input.cancel === true,
    title:typeof input.title === 'string' ? input.title.trim().slice(0,80) : undefined });
  const result = { sessionId, files:begin ? edits.map(e => e.path) : Object.keys(store.getSessions(repo)[sessionId]?.files ?? {}),
    note:begin ? '请在五分钟内编辑指定文件，再用 git_edit_end 传回 sessionId 和简短标题。' :
      '只记录观察到的变更。提交前请用 git_session_preview 核对。' };
  return { content:[{type:'text' as const,text:JSON.stringify(result)}], structuredContent:result };
}
