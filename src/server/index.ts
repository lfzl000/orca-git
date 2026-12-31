import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { fileURLToPath } from 'node:url';
import { isAbsolute } from 'node:path';
import { PluginStore } from '../shared/store.js';
import { openPanel } from '../orca/open.js';
import { TOOL_DEFINITIONS, handleToolCall } from './tools.js';

const store = new PluginStore(process.argv.find(a => a.startsWith('--data_dir='))?.slice(11));
const server = new Server({ name: 'orca-git', version: process.env.ORCA_GIT_VERSION || '0.3.0' }, { capabilities: { tools: {} } });
// The agent and the panel have separate entry points. In particular, credentials,
// reset, discard, and panel preferences are never exposed as model tools.
const tools = TOOL_DEFINITIONS.filter(t => !t.name.startsWith('app_'))
  .map(({ _meta, ...t }) => t);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({params: {name, arguments: args = {}}}) => {
  try {
    if (!tools.some(t => t.name === name)) throw new Error('未知工具');
    if (name === 'open_git_panel') return { content: [{ type:'text', text:await openPanel() }] };
    if (args.repoPath !== undefined && (typeof args.repoPath !== 'string' || !isAbsolute(args.repoPath))) {
      throw new Error('repoPath 必须为仓库绝对路径');
    }
    // Only a live, unguessable panel ticket can resolve its frozen context
    // without a repoPath. Never fall back to the agent's own repository.
    if (name === 'git_commit_context' && args.requestId !== undefined) {
      return { ...await handleToolCall(store, name, args) };
    }
    let roots: string[] = [];
    if (!args.repoPath && server.getClientCapabilities()?.roots) {
      const listed = await server.listRoots(undefined, {timeout: 1500});
      roots = listed.roots.filter(r => r.uri.startsWith('file:')).map(r => fileURLToPath(r.uri));
    }
    if (!args.repoPath && roots.length !== 1) throw new Error('请在 repoPath 中明确提供目标仓库的绝对路径。');
    if (name === 'git_commit' && args.sessionId && !args.files) {
      throw new Error('按会话提交请先调用 git_session_preview，再使用 git_session_commit。');
    }
    const result = await handleToolCall(store, name, args, {roots});
    if (result.structuredContent) delete result.structuredContent.panelData;
    return { ...result };
  } catch (error) {
    return { isError:true, content:[{type:'text', text:error instanceof Error ? error.message : String(error)}] };
  }
});
await server.connect(new StdioServerTransport());
