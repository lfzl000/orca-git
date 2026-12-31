import { generateInChat, listChats, readChatSnapshot, type OrcaCommand } from '../orca/chat.js';
import { markEdits } from '../orca/manual.js';
import { scopeStamp } from '../orca/scope.js';
import fs from 'node:fs';
import path from 'node:path';
import {
  BranchNotMergedError,
  checkoutBranch,
  commitFiles,
  createTag,
  deleteBranch,
  discardFiles,
  dropStash,
  fetchRemote,
  findRepoRoot,
  getCommitDetail,
  getCommitFileDiff,
  getChangeStats,
  getCommitSummary,
  getFileDiff,
  getFilesCombinedDiff,
  getLog,
  getRepoStatus,
  listBranches,
  listStashes,
  listTags,
  previewResetLoss,
  popStash,
  pullRemote,
  pushRemote,
  pushStash,
  resetToCommit,
  revertCommit,
  runGit,
  stageAll,
  stageFiles,
  unstageAll,
  unstageFiles,
} from '../shared/git.js';
import { describeHistoryCommitRules, generateRuleBasedDraft, resolveCommitRules } from '../shared/commit-rules.js';
import type { PluginStore } from '../shared/store.js';
import { COMMIT_RULE_SOURCES, GENERATION_MODES, UI_LOCALES, getCommitRuleSource } from '../shared/types.js';
import type { CommitLogEntry, CommitRuleInfo, PanelData, PanelTab, SessionChangeGroup, UserPrefs } from '../shared/types.js';
import { chatCompletion, normalizeApiUrl } from './openai.js';
import { geminiInput, type GeminiKeys } from '../orca/gemini-key.js';
import { checkedGeminiModel, listGeminiModels } from './gemini.js';
import { generateAiCommitDraft, testGeminiConnection } from './ai-draft.js';
import { previewSession, commitSession } from '../orca/selection.js';

export interface ToolRequestContext {
  signal?: AbortSignal;
  orcaCommand?: OrcaCommand;
  geminiKeys?: GeminiKeys;
  /** Prepared by the overview from its private index, never taken from MCP arguments. */
  selectedDiff?: string;
  roots?: string[];
  metaWorkspacePaths?: string[];
  conversationId?: string;

}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface McpToolCallResponse {
  content: Array<{ type: 'text'; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

const apiFields = {
  openaiBaseUrl: { type: 'string' },
  openaiModel: { type: 'string' },
  openaiApiKey: { type: 'string', description: '省略保留同一地址的已有密钥，空字符串清除。' },
};

export const TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'open_git_panel',
    title: 'Git 会话管理',
    description:
      '打开 Orca 右侧 Git 面板（跟随当前工作区）：查看按会话分组的改动、基于 AGENTS.md 自动生成 commit message、执行按会话隔离提交、切换分支、管理 Stash 与查看提交历史。',
    inputSchema: { type: 'object', properties: {} },
    _meta: {
      ui: { visibility: ['model'] },
    },
  },
  {
    name: 'git_status',
    title: '查看 Git 与会话变更状态',
    description:
      '获取当前仓库分支、同步状态以及按 Orca 会话（conversationId）分组的未提交文件列表（包含多会话共用文件警告与未归属文件）。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string', description: '可选：仓库路径' },
        conversationId: { type: 'string', description: '可选：当前会话 ID，用于高亮本会话改动' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'git_commit_context',
    title: '获取提交规则与变更上下文',
    description:
      '读取设置中选定的提交规则，并聚合指定会话或文件的精简 git diff 与会话意图。',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: '面板发起生成时只传此编号，读取该次请求的差异与回填参数。' },
        stagedOnly: { type: 'boolean', description: '仅使用暂存区快照' },
        repoPath: { type: 'string', description: '可选：仓库路径' },
        sessionId: { type: 'string', description: '可选：目标会话 ID（如当前会话或 unassigned）' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：指定要生成 commit 的文件相对路径列表',
        },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'set_commit_draft',
    title: '写入 Commit 草稿到侧边栏面板',
    description:
      '将生成的 commit message 保存到面板草稿区，打开或刷新面板后可预览、微调并提交。',
    inputSchema: {
      type: 'object',
      properties: {
        requestId: { type: 'string', description: '面板提供的草稿请求编号，原样传入' },
        stagedOnly: { type: 'boolean', description: '仅使用暂存区快照' },
        repoPath: { type: 'string', description: '可选：仓库路径' },
        message: { type: 'string', description: '生成的 commit message 内容' },
        sessionId: { type: 'string', description: '可选：关联的会话 ID' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：关联的文件列表',
        },
      },
      required: ['message'],
    },
    _meta: {
      ui: {
        visibility: ['model', 'app'],
      },
    },
  },
  {
    name: 'git_commit',
    title: '执行 Git 提交（支持按会话隔离提交）',
    description:
      '执行 git commit。files 提交所选整文件或不传时提交暂存区。会话隔离请改用 git_session_preview 和 git_session_commit；可附带 Orca-Session trailer 便于溯源。',
    inputSchema: {
      type: 'object',
      properties: {
        expectedStaged: { type: 'array', items: { type: 'string' }, description: '提交暂存区前核对文件列表' },
        repoPath: { type: 'string', description: '可选：仓库路径' },
        message: { type: 'string', description: '提交说明（commit message）' },
        sessionId: { type: 'string', description: '可选：仅用于所选整文件的会话溯源' },
        files: {
          type: 'array',
          items: { type: 'string' },
          description: '可选：明确指定要提交的文件路径列表（整文件）',
        },
        stageAll: { type: 'boolean', description: '可选：未传 files/sessionId 时是否先暂存全部改动' },
        includeSessionTrailer: {
          type: 'boolean',
          description: '可选：是否附带 Orca-Session trailer。自定义规则禁止时不附带。',
        },
        amend: { type: 'boolean', description: '可选：是否追加修改上一次提交（git commit --amend）' },
      },
      required: ['message'],
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'git_stage',
    title: '暂存文件 (git add)',
    description: '暂存指定文件、某个会话的全部文件，或暂存整个工作区改动。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        sessionId: { type: 'string' },
        all: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'git_unstage',
    title: '取消暂存 (git reset)',
    description: '将指定文件、某个会话的文件或全部暂存区文件移出暂存区。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        sessionId: { type: 'string' },
        all: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'git_branch',
    title: '分支管理',
    description: '列出本地与远程分支、切换到指定分支、基于当前 HEAD 创建新分支，或删除本地非当前分支（删除须显式传 confirm: true）。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        action: { type: 'string', enum: ['list', 'checkout', 'create', 'delete'] },
        name: { type: 'string', description: 'checkout、create 或 delete 时的分支名' },
        force: {
          type: 'boolean',
          description: 'delete 时是否强制删除未合并分支（git branch -D）；默认 false（安全删除 -d）',
        },
        confirm: {
          type: 'boolean',
          description: 'delete 时的明确确认标记，必须显式传入 true 才会执行删除。',
        },
      },
      required: ['action'],
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'git_sync',
    title: '远程同步 (fetch / pull / push)',
    description: '执行 git fetch、git pull 或 git push 同步远程仓库。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        action: { type: 'string', enum: ['fetch', 'pull', 'push'] },
        setUpstream: { type: 'boolean', description: 'push 时是否附带 -u origin <branch>' },
      },
      required: ['action'],
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'git_stash',
    title: '管理 Git Stash',
    description: '列出、创建（push）、弹出（pop）或删除（drop）Git 暂存栈条目。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        action: { type: 'string', enum: ['list', 'push', 'pop', 'drop'] },
        message: { type: 'string', description: 'push 时的备注说明' },
        ref: { type: 'string', description: 'pop/drop 时的 stash 引用，如 stash@{0}' },
        includeUntracked: { type: 'boolean', description: 'push 时是否包含未跟踪文件（默认 true）' },
      },
      required: ['action'],
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  {
    name: 'git_log',
    title: '查看提交历史',
    description: '查看最近提交记录，并自动解析其中的 Orca-Session 溯源标记。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        limit: { type: 'number', description: '返回条数（1-100，默认 25）' },
      },
    },
    _meta: { ui: { visibility: ['model', 'app'] } },
  },
  // ---- App-only UI helper tools ----
  {
    name: 'app_refresh_state',
    title: '刷新面板状态',
    description: '供 Orca 面板 刷新仓库状态、会话分组、分支、Stash 与历史数据。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        requestId: { type: 'string' },
        contextOnly: { type: 'boolean' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_list_chats',
    description: '列出当前 Orca 窗口工作区的本地聊天。',
    inputSchema: { type:'object', properties:{repoPath:{type:'string'}} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_generate_ai_draft',
    title: '生成 Commit 草稿',
    description: '按提交规则和选定范围的 Diff 生成提交说明，默认由当前 Orca 对话生成。',
    inputSchema: {
      type: 'object',
      properties: {
        chatId: { type: 'string' },
        generationMode: { type: 'string', enum: GENERATION_MODES },
        geminiModel: { type: 'string' },
        openaiBaseUrl: { type: 'string' },
        requestId: { type: 'string', description: '面板提供的草稿请求编号，原样传入' },
        stagedOnly: { type: 'boolean', description: '仅使用暂存区快照' },
        repoPath: { type: 'string' },
        sessionId: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_file_diff',
    title: '获取单文件 Diff',
    description: '供 Orca 面板 按需获取单个文件的 unified diff。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        filePath: { type: 'string' },
        staged: { type: 'boolean' },
      },
      required: ['filePath'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_commit_detail',
    title: '获取提交详情 Diff',
    description: '供 Orca 面板 按需获取某次提交的改动摘要与 patch。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        hash: { type: 'string' },
      },
      required: ['hash'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_commit_summary',
    title: '获取提交文件列表与统计',
    description:
      '供 Orca 面板 展示某次提交的文件列表与 +N −M 增删行统计（一次调用返回全部文件，不按文件批量拉取）。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        hash: { type: 'string' },
      },
      required: ['hash'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_revert_commit',
    title: '还原此提交',
    description:
      '供 Orca 面板 在用户确认后还原指定提交（新增一个 revert 提交，不重写历史）。冲突或目标文件被未提交改动占用时自动取消并保持工作区不变。合并提交需要主线，面板不支持，会直接拒绝。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        hash: { type: 'string' },
        confirm: {
          type: 'boolean',
          description: '必须显式为 true；缺省时拒绝执行（供 UI 的二次确认使用）',
        },
      },
      required: ['hash', 'confirm'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_reset_commit',
    title: '重置到此提交',
    description:
      '供 Orca 面板 在用户确认后把当前分支移到指定提交。mode=soft 保留改动在暂存区，mixed 保留在工作区，hard 丢弃已跟踪文件的未提交改动，遇到未跟踪路径冲突会拒绝执行。',
    inputSchema: {
      type: 'object',
      properties: {
        expectedLoss: { type: 'array', items: { type: 'string' } },
        repoPath: { type: 'string' },
        hash: { type: 'string' },
        mode: { type: 'string', enum: ['soft', 'mixed', 'hard'], description: '默认 mixed' },
        confirm: {
          type: 'boolean',
          description: '必须显式为 true；hard 模式还要求 confirmHard=true',
        },
        confirmHard: {
          type: 'boolean',
          description: 'mode=hard 时必须为 true，表示用户已看到将被丢弃的文件列表',
        },
      },
      required: ['hash', 'confirm'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_preview_reset',
    title: '预览重置将丢弃的改动',
    description: '供 Orca 面板 在重置确认框里列出 hard 重置会丢弃的已跟踪文件，及未跟踪路径冲突。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        hash: { type: 'string' },
      },
      required: ['hash'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_create_tag',
    title: '创建标签',
    description:
      '供 Orca 面板 在用户确认后于指定提交创建标签。填了 message 创建附注标签（annotated），否则创建轻量标签。已存在的标签不会被移动。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        hash: { type: 'string' },
        name: { type: 'string' },
        message: { type: 'string', description: '可选：填写后创建附注标签' },
        confirm: {
          type: 'boolean',
          description: '必须显式为 true；缺省时拒绝执行',
        },
      },
      required: ['hash', 'name', 'confirm'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_commit_log',
    title: '按引用读取提交历史',
    description: '供 Orca 面板 在总览里按分支 / 标签 / HEAD 读取提交历史（含父提交与装饰信息）。',
    inputSchema: {
      type: 'object',
      properties: {
        skip: { type: 'integer', minimum: 0 },
        repoPath: { type: 'string' },
        ref: { type: 'string', description: '分支、标签或 HEAD；省略时为 HEAD' },
        limit: { type: 'number', description: '返回条数（1-400，默认 60）' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_commit_file_diff',
    title: '获取提交中单文件 Diff',
    description: '供 Orca 面板 查看某次提交里单个文件的 patch（合并提交按第一父提交计算）。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        hash: { type: 'string' },
        filePath: { type: 'string' },
        origPath: { type: 'string', description: '重命名/复制前的路径，用于让 patch 路径过滤同时命中两侧' },
      },
      required: ['hash', 'filePath'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_generate_fast_draft',
    title: '即时规则生成 Commit 草稿',
    description: '供 Orca 面板 根据 AGENTS.md 规则、选中文件和会话标题即时生成 commit 草稿。',
    inputSchema: {
      type: 'object',
      properties: {
        stagedOnly: { type: 'boolean', description: '仅使用暂存区快照' },
        repoPath: { type: 'string' },
        sessionId: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_save_draft',
    title: '持久化草稿',
    description: '供 Orca 面板 保存正在编辑的 commit message 草稿。',
    inputSchema: {
      type: 'object',
      properties: {
        stagedOnly: { type: 'boolean', description: '仅使用暂存区快照' },
        repoPath: { type: 'string' },
        message: { type: 'string' },
        sessionId: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_discard_files',
    title: '放弃工作区改动',
    description:
      '供 Orca 面板 在用户确认后放弃指定文件的未提交修改。默认只丢弃工作区一侧（默认 side=worktree），暂存区的快照保留；传 side="all" 才连暂存区一起丢弃。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        side: {
          type: 'string',
          enum: ['worktree', 'all'],
          description: '可选：worktree 只丢弃工作区改动（默认），all 连同暂存区一起丢弃',
        },
      },
      required: ['files'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_reassign_files',
    title: '调整文件会话归属',
    description: '供 Orca 面板 将指定文件归属到目标会话或设为未归属。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        targetSessionId: { type: ['string', 'null'] },
      },
      required: ['files'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_list_gemini_models',
    title: '刷新 Gemini 模型',
    description: '查询 Gemini 文本生成模型，不发送仓库内容或保存设置。',
    inputSchema: { type:'object', properties:{ geminiApiKey:{type:'string'} } },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_test_gemini',
    title: '测试 Gemini API 连接',
    description: '用简短的测试消息检查 Gemini 模型，不发送仓库内容或保存设置。',
    inputSchema: { type:'object', properties:{ geminiApiKey:{type:'string'}, geminiModel:{type:'string'} } },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_test_openai',
    title: '测试 API 连接',
    description: '用简短的测试消息检查模型是否可用，不读取仓库，也不保存设置。',
    inputSchema: { type: 'object', properties: apiFields, required: ['openaiBaseUrl', 'openaiModel'] },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'app_update_prefs',
    title: '更新用户偏好',
    description: '供 Orca 面板 持久化提交信息生成方式、溯源标记、最近仓库和自定义提交规则。',
    inputSchema: {
      type: 'object',
      properties: {
        repoPath: { type: 'string' },
        includeSessionTrailer: { type: 'boolean' },
        customCommitRules: { type: 'string', description: '全局提交规则内容。' },
        commitRuleSource: { type: 'string', enum: COMMIT_RULE_SOURCES },
        generationMode: { type: 'string', enum: GENERATION_MODES },
        locale: { type: 'string', enum: UI_LOCALES },
        cliModel: { type: 'string' },
        geminiModel: {type:'string', description:'Gemini 模型 ID，空串表示自动。'},
        geminiApiKey: {type:'string', description:'省略保留已保存的密钥，空字符串清除。'},
        ...apiFields,
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'git_edit_begin',
    title: '为缺少工具事件的聊天开始记录',
    description: '仅供没有终端钩子的聊天使用。在编辑前列出文件，返回新的 sessionId。五分钟内调用 git_edit_end，勿与其他操作重叠。',
    inputSchema: { type: 'object', properties: { repoPath: {type:'string'}, files: { type:'array', items: {type:'string'}, minItems:1, maxItems:200 } }, required:['files'] },
  },
  {
    name: 'git_edit_end',
    title: '结束聊天的文件记录',
    description: '传回 git_edit_begin 的 sessionId 和简短任务标题。取消时传 cancel=true。不会提交文件。',
    inputSchema: { type: 'object', properties: {
      repoPath:{type:'string'},sessionId:{type:'string'},title:{type:'string'},cancel:{type:'boolean'}
    }, required:['sessionId'] },
  },
  {
    name: 'git_session_preview',
    title: '预览会话隔离提交',
    description: '预览一个会话的专属改动与按行拆分的差异，返回用于 git_session_commit 的 token。没有可靠记录时拒绝推断。',
    inputSchema: { type: 'object', properties: { repoPath: { type: 'string' }, sessionId: { type: 'string' } }, required: ['sessionId'] },
  },
  {
    name: 'git_session_commit',
    title: '提交预览过的会话改动',
    description: '仅提交 git_session_preview 返回的改动。提交前必须核对差异，需提供原 token 及 message。',
    inputSchema: { type: 'object', properties: {
      repoPath: { type: 'string' }, sessionId: { type: 'string' }, message: { type: 'string' }, token: { type: 'string' },
    }, required: ['sessionId','message','token'] },
  },
];

async function firstRepo(paths: Array<string | undefined>): Promise<string | null> {
  for (const candidate of paths) {
    if (!candidate || !fs.existsSync(candidate)) continue;
    const root = await findRepoRoot(candidate);
    if (root) return root;
  }
  return null;
}

// A live identity bounds the search. Falling through to another conversation,
// an environment project, or a recently opened repo can target the wrong tree.
export async function resolveTargetRepo(
  store: PluginStore,
  requestedRepoPath?: string,
  ctx: ToolRequestContext = {},
): Promise<string | null> {
  if (requestedRepoPath !== undefined) return firstRepo([requestedRepoPath]);
  const paths = [...new Set([...(ctx.metaWorkspacePaths ?? []), ...(ctx.roots ?? [])])];
  // A missing or ambiguous target must never fall through to another window's repository.
  return paths.length === 1 ? firstRepo(paths) : null;
}

function getActiveConversationId(
  _store: PluginStore, explicitConvId?: string, ctx?: ToolRequestContext,
): string | null {
  return explicitConvId?.trim() || ctx?.conversationId?.trim() || null;
}

async function resolveFilesForSession(
  store: PluginStore,
  repoRoot: string,
  sessionId: string,
  ctx?: ToolRequestContext,
): Promise<{ files: string[]; group?: SessionChangeGroup }> {
  const status = await getRepoStatus(repoRoot);
  const groups = await store.buildSessionGroups(
    repoRoot,
    status.files,
    getActiveConversationId(store, undefined, ctx),
  );
  const matched = groups.find((g) => g.conversationId === sessionId);
  return {
    files: matched ? matched.files.map((f) => f.path) : [],
    group: matched,
  };
}

const HISTORY_RULE_LOG_LIMIT = 20;

async function resolveRulesForRepo(
  repoRoot: string | null,
  targetFiles: string[],
  prefs: UserPrefs,
  existingLogs?: CommitLogEntry[],
): Promise<CommitRuleInfo> {
  if (getCommitRuleSource(prefs) === 'history') {
    const logs = existingLogs ?? (repoRoot ? await getLog(repoRoot, HISTORY_RULE_LOG_LIMIT).catch(() => []) : []);
    return resolveCommitRules(repoRoot, targetFiles, prefs, logs);
  }
  return resolveCommitRules(repoRoot, targetFiles, prefs);
}

export async function buildPanelData(
  store: PluginStore,
  opts: {
    repoPath?: string;
    tab?: PanelTab;
    conversationId?: string;
    ctx?: ToolRequestContext;
  } = {},
): Promise<PanelData> {
  const prefs = store.getPrefs();
  const keyFlags = await opts.ctx?.geminiKeys?.flags();
  const activeConversationId = getActiveConversationId(store, opts.conversationId, opts.ctx);
  const ctx = opts.conversationId?.trim()
    ? { ...opts.ctx, conversationId: opts.conversationId.trim() }
    : opts.ctx;
  const repoRoot = await resolveTargetRepo(store, opts.repoPath, ctx);

  if (!repoRoot) {
    const ruleSource = getCommitRuleSource(prefs);
    return {
      repo: null,
      activeConversationId,
      sessions: [],
      commitRules: ruleSource === 'project' || ruleSource === 'history' ? null : resolveCommitRules(null, [], prefs),
      draft: null,
      branches: [],
      stashes: [],
      logs: [],
      tags: [],
      prefs: { ...prefs, ...keyFlags },
      initialTab: opts.tab,
      error:
        '未检测到当前会话正在使用的 Git 工作区。请在编辑器中打开一个 Git 项目后再打开本面板；' +
        '面板会自动跟随所在工作区，无需手动选择仓库。',
    };
  }

  const [repo, branches, stashes, logs, tags] = await Promise.all([
    getRepoStatus(repoRoot),
    listBranches(repoRoot),
    listStashes(repoRoot),
    getLog(repoRoot, 25),
    listTags(repoRoot),
  ]);

  const sessions = await store.buildSessionGroups(
    repoRoot,
    repo.files,
    activeConversationId,
  );

  // Both numbers the stats bar needs: the line totals (two numstat diffs) and
  // the newest change time. A repository with no changes still gets a stats
  // object, so the bar can tell "0 files" apart from "not computed".
  const stats = await getChangeStats(repoRoot, repo.files).catch(() => undefined);

  const currentPrefs = store.getPrefs();
  const commitRules = resolveCommitRules(
    repoRoot,
    repo.files.map((f) => f.path),
    currentPrefs,
    logs,
  );
  const draft = store.getDraft(repoRoot);
  return {
    repo,
    activeConversationId,
    sessions,
    commitRules,
    projectRules: commitRules.source === 'project' ? commitRules :
      resolveCommitRules(repoRoot, repo.files.map(f => f.path), { ...currentPrefs, commitRuleSource: 'project' }),
    historyRules: commitRules.source === 'history' ? commitRules : describeHistoryCommitRules(logs),
    draft,
    branches,
    stashes,
    logs,
    tags,
    ...(stats ? { stats } : {}),
    prefs: { ...currentPrefs, ...keyFlags },
    initialTab: opts.tab,
  };
}

function summarizePanelText(data: PanelData): string {
  if (!data.repo) {
    return data.error || '当前未找到 Git 仓库。';
  }
  const sessionLines = data.sessions.map(
    (s) =>
      `- ${s.isCurrent ? '[当前会话] ' : ''}${s.title} (${s.conversationId}): ${s.files.length} 个文件`,
  );
  const ruleSummary = data.commitRules?.source === 'global'
    ? '已启用全局提交规则'
    : data.commitRules?.source === 'history'
      ? data.commitRules.previewExcerpt
        ? '已启用历史提交参考规则'
        : '已启用历史提交参考规则（暂无历史提交）'
      : data.commitRules?.source === 'default'
        ? '已启用默认提交规则'
        : data.commitRules?.sourceFiles.length
          ? `已加载规范：${data.commitRules.sourceFiles.join(', ')}`
          : '未发现 AGENTS.md（默认 Conventional Commits）';

  return [
    `仓库：${data.repo.repoName} (${data.repo.repoRoot})`,
    `分支：${data.repo.branch}${data.repo.upstream ? ` -> ${data.repo.upstream} (↑${data.repo.ahead} ↓${data.repo.behind})` : ''}`,
    `未提交文件：${data.repo.files.length} 个 | ${ruleSummary}`,
    ...(sessionLines.length > 0 ? ['会话分组：', ...sessionLines] : ['工作区干净，暂无未提交改动。']),
  ].join('\n');
}

async function syncRepoTrackingAfterGitWrite(store: PluginStore, repoRoot: string): Promise<void> {
  await store.withRepoLock(repoRoot, async () => {
    const status = await getRepoStatus(repoRoot);
    const head = status.isInitialCommit ? '' : (await runGit(repoRoot, ['rev-parse', 'HEAD'])).stdout.trim();
    const dirtyPaths = new Set(status.files.map((f) => f.path));
    store.pruneCleanSessionFiles(repoRoot, dirtyPaths);

    const prev = store.getSnapshot(repoRoot);
    const headChanged = prev.head !== undefined && prev.head !== head;
    const nextFiles: typeof prev.files = Object.create(null);
    for (const [relPath, info] of Object.entries(prev.files)) {
      if (!dirtyPaths.has(relPath)) continue;
      nextFiles[relPath] = headChanged
        ? { status: info.status, mtimeMs: info.mtimeMs, size: info.size }
        : info;
    }
    store.saveSnapshot(repoRoot, {
      ...prev,
      head,
      updatedAt: new Date().toISOString(),
      files: nextFiles,
    });
  });
}

export async function handleToolCall(
  store: PluginStore,
  name: string,
  rawArgs: Record<string, unknown> = {},
  ctx: ToolRequestContext = {},
): Promise<McpToolCallResponse> {
  try {
    if (name === 'open_git_panel') {
      const repoPath = typeof rawArgs.repoPath === 'string' ? rawArgs.repoPath : undefined;
      const tab = typeof rawArgs.tab === 'string' ? (rawArgs.tab as PanelTab) : undefined;
      const data = await buildPanelData(store, {
        repoPath,
        tab,
        ctx,
      });
      return {
        content: [{ type: 'text', text: summarizePanelText(data) }],
        structuredContent: data as unknown as Record<string, unknown>,
      };
    }

    if (name === 'app_refresh_state') {
      if (rawArgs.contextOnly === true) {
        return {
          content: [],
          structuredContent: { activeConversationId: getActiveConversationId(store, undefined, ctx) },
        };
      }
      const repoPath = typeof rawArgs.repoPath === 'string' ? rawArgs.repoPath : undefined;
      const data = await buildPanelData(store, { repoPath, ctx });
      if (data.repo && typeof rawArgs.requestId === 'string') {
        data.draft = store.getDraftReply(data.repo.repoRoot, rawArgs.requestId);
      }
      return {
        content: [{ type: 'text', text: summarizePanelText(data) }],
        structuredContent: data as unknown as Record<string, unknown>,
      };
    }

    if (name === 'git_status') {
      const repoPath = typeof rawArgs.repoPath === 'string' ? rawArgs.repoPath : undefined;
      const conversationId = typeof rawArgs.conversationId === 'string' ? rawArgs.conversationId : undefined;
      const data = await buildPanelData(store, { repoPath, conversationId, ctx });
      return {
        content: [{ type: 'text', text: summarizePanelText(data) }],
        structuredContent: {
          repo: data.repo,
          activeConversationId: data.activeConversationId,
          sessions: data.sessions,
          commitRules: data.commitRules,
        },
      };
    }

    if (name === 'app_test_gemini' || name === 'app_list_gemini_models') {
      const input = geminiInput(rawArgs.geminiApiKey);
      const key = input === undefined ? await ctx.geminiKeys?.saved() : input || undefined;
      if (name === 'app_list_gemini_models') {
        const catalog = await listGeminiModels(key, ctx.signal);
        return {content:[{type:'text',text:'已刷新 Gemini 模型'}], structuredContent:catalog};
      }
      const selected = rawArgs.geminiModel === undefined ? store.getPrefs().geminiModel : checkedGeminiModel(rawArgs.geminiModel, key);
      const model = await testGeminiConnection(key, selected, ctx.signal);
      return {content:[{type:'text',text:'Gemini 连接成功'}], structuredContent:{model}};
    }

    if (name === 'app_update_prefs' || name === 'app_test_openai') {
      const patch: Partial<UserPrefs> = {};
      if (rawArgs.locale !== undefined) {
        const requestedLocale = UI_LOCALES.find((l) => l === rawArgs.locale);
        if (!requestedLocale) {
          return { isError: true, content: [{ type: 'text', text: '无效的界面语言。' }] };
        }
        patch.locale = requestedLocale;
      }
      if (rawArgs.generationMode !== undefined) {
        const mode = GENERATION_MODES.find((m) => m === rawArgs.generationMode);
        if (!mode) throw new Error('无效的提交信息生成方式');
        patch.generationMode = mode;
      }
      if (typeof rawArgs.cliModel === 'string') patch.cliModel = rawArgs.cliModel.trim() || undefined;
      const geminiApiKey = geminiInput(rawArgs.geminiApiKey);
      if ((geminiApiKey !== undefined || rawArgs.geminiModel !== undefined) &&
          (name !== 'app_update_prefs' || patch.generationMode !== 'gemini' ||
          rawArgs.openaiApiKey !== undefined || rawArgs.openaiBaseUrl !== undefined || rawArgs.openaiModel !== undefined)) {
        throw new Error('请在 Gemini API 设置中单独保存 Gemini 密钥及模型。');
      }
      if (rawArgs.geminiModel !== undefined) {
        patch.geminiModel = checkedGeminiModel(rawArgs.geminiModel, geminiApiKey);
      }
      const apiKey = typeof rawArgs.openaiApiKey === 'string' ? rawArgs.openaiApiKey.trim() : undefined;
      if (name === 'app_test_openai' || patch.generationMode === 'openai' || apiKey !== undefined ||
          rawArgs.openaiBaseUrl !== undefined || rawArgs.openaiModel !== undefined) {
        const baseUrl = normalizeApiUrl(typeof rawArgs.openaiBaseUrl === 'string' ? rawArgs.openaiBaseUrl.trim() : '');
        const model = typeof rawArgs.openaiModel === 'string' ? rawArgs.openaiModel.trim() : '';
        if (!model) throw new Error('请填写模型名称');
        if (name === 'app_test_openai') {
          await chatCompletion({ baseUrl, model, apiKey: apiKey ?? store.getOpenaiKey(baseUrl) }, 'Reply only OK.', 15_000);
          return { content: [{ type: 'text', text: '模型连接成功' }] };
        }
        patch.openaiBaseUrl = baseUrl;
        patch.openaiModel = model;
      }
      let commitRules: CommitRuleInfo | null | undefined;
      if (typeof rawArgs.includeSessionTrailer === 'boolean') {
        patch.includeSessionTrailer = rawArgs.includeSessionTrailer;
      }
      if (typeof rawArgs.customCommitRules === 'string') {
        patch.customCommitRules = rawArgs.customCommitRules.trim() || undefined;
      }
      const requestedSource = COMMIT_RULE_SOURCES.find((source) => source === rawArgs.commitRuleSource);
      if (rawArgs.commitRuleSource !== undefined && !requestedSource) {
        return { isError: true, content: [{ type: 'text', text: '无效的提交规则来源。' }] };
      }
      if (requestedSource) patch.commitRuleSource = requestedSource;
      if (requestedSource || typeof rawArgs.customCommitRules === 'string') {
        const repoRoot = typeof rawArgs.repoPath === 'string' && rawArgs.repoPath
          ? await findRepoRoot(rawArgs.repoPath)
          : null;
        const files = repoRoot ? (await getRepoStatus(repoRoot)).files.map((file) => file.path) : [];
        const nextPrefs = { ...store.getPrefs(), ...patch };
        const source = getCommitRuleSource(nextPrefs);
        if (source === 'global' && !nextPrefs.customCommitRules?.trim()) {
          return { isError: true, content: [{ type: 'text', text: '请先填写全局提交规则。' }] };
        }
        commitRules = (source === 'project' || source === 'history') && !repoRoot
          ? null
          : await resolveRulesForRepo(repoRoot, files, nextPrefs);
      }
      if (geminiApiKey !== undefined && !ctx.geminiKeys) throw new Error('请在 Orca Git 插件设置中保存 Gemini 密钥。');
      const savePrefs = () => store.updatePrefs(patch, apiKey);
      const prefs = geminiApiKey !== undefined && ctx.geminiKeys
        ? await ctx.geminiKeys.update(geminiApiKey, savePrefs)
        : savePrefs();
      if (ctx.geminiKeys) Object.assign(prefs, await ctx.geminiKeys.flags());
      return {
        content: [{ type: 'text', text: '偏好已保存。' }],
        structuredContent: { prefs, ...(commitRules === undefined ? {} : { commitRules }) },
      };
    }

    if (name === 'git_commit_context' && rawArgs.requestId !== undefined) {
      const data = readChatSnapshot(store, String(rawArgs.requestId), rawArgs.repoPath);
      return { content:[{type:'text', text:JSON.stringify(data)}], structuredContent:{...data} };
    }

    // All remaining tools require a valid Git repository.
    const repoPathArg = typeof rawArgs.repoPath === 'string' ? rawArgs.repoPath : undefined;
    // An explicit target cannot fall back to another live/recent repository.
    // findRepoRoot walks up missing paths, so check existence before calling.
    const repoRoot = repoPathArg === undefined
      ? await resolveTargetRepo(store, undefined, ctx)
      : fs.existsSync(repoPathArg) ? await findRepoRoot(repoPathArg) : null;
    if (!repoRoot) {
      return {
        isError: true,
        content: [{ type: 'text', text: '未检测到有效的 Git 仓库，请传入有效的 repoPath。' }],
      };
    }

    if (name === 'git_edit_begin' || name === 'git_edit_end') {
      return await markEdits(store, repoRoot, name, rawArgs);
    }

    if (name === 'git_session_preview' || name === 'git_session_commit') {
      const sid = String(rawArgs.sessionId ?? '').trim();
      if (!sid || sid === 'unassigned' || /[\r\n]/.test(sid)) throw new Error('请选择有记录的会话');
      if (name === 'git_session_preview') {
        const preview = await previewSession(store, repoRoot, sid);
        const prefs = store.getPrefs();
        const rules = await resolveRulesForRepo(repoRoot, preview.files, prefs);
        const status = await getRepoStatus(repoRoot);
        const group = store.getSessions(repoRoot)[sid];
        const message = generateRuleBasedDraft(status.files.filter(f => preview.files.includes(f.path)), rules,
          { title: group?.title, branch: status.branch });
        const result = { ...preview, message, sessionId: sid, repoPath: repoRoot };
        return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
      const message = typeof rawArgs.message === 'string' ? rawArgs.message.trim() : '';
      const token = typeof rawArgs.token === 'string' ? rawArgs.token : '';
      if (!message || !token) throw new Error('请先预览并填写提交信息');
      const prefs = store.getPrefs();
      const rules = await resolveRulesForRepo(repoRoot, Object.keys(store.getSessions(repoRoot)[sid]?.files ?? {}), prefs);
      const trailer = prefs.includeSessionTrailer && rules.allowSessionTrailer ? sid : undefined;
      const commit = await commitSession(store, repoRoot, sid, message, token, trailer);
      return { content: [{ type: 'text', text: '已提交 ' + commit.shortHash + ' ' + commit.subject }], structuredContent: { commit } };
    }

    if (name === 'git_commit_context') {
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : undefined;
      const explicitFiles = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];

      const status = await getRepoStatus(repoRoot);
      const activeConvId = getActiveConversationId(store, undefined, ctx);
      const groups = await store.buildSessionGroups(repoRoot, status.files, activeConvId,
      );

      let targetGroup: SessionChangeGroup | undefined;
      let targetFiles: string[] = explicitFiles;

      if (targetFiles.length === 0 && sessionId) {
        targetGroup = groups.find((g) => g.conversationId === sessionId);
        targetFiles = targetGroup ? targetGroup.files.map((f) => f.path) : [];
      } else if (targetFiles.length === 0) {
        // Default to staged files, or current session files, or all dirty files.
        const staged = status.files.filter((f) => f.staged).map((f) => f.path);
        const currentGroup = groups.find((g) => g.isCurrent);
        if (staged.length > 0) {
          targetFiles = staged;
        } else if (currentGroup && currentGroup.files.length > 0) {
          targetGroup = currentGroup;
          targetFiles = currentGroup.files.map((f) => f.path);
        } else {
          targetFiles = status.files.map((f) => f.path);
        }
      } else if (sessionId) {
        targetGroup = groups.find((g) => g.conversationId === sessionId);
      }

      const rules = await resolveRulesForRepo(repoRoot, targetFiles, store.getPrefs());
      const diff =
        targetFiles.length > 0
          ? await getFilesCombinedDiff(repoRoot, targetFiles, 28 * 1024, rawArgs.stagedOnly === true)
          : '(没有检测到待提交改动)';

      const sharedWarnings: string[] = [];
      if (targetGroup) {
        for (const f of targetGroup.files) {
          if (targetFiles.includes(f.path) && f.sharedWith.length > 0) {
            sharedWarnings.push(`${f.path} 同时被其他会话修改 (${f.sharedWith.join(', ')})`);
          }
        }
      }

      const text = [
        `# Commit 生成上下文 (${path.basename(repoRoot)})`,
        `- 仓库：${repoRoot}`,
        `- 分支：${status.branch}`,
        `- 目标会话：${targetGroup ? `${targetGroup.title} (${targetGroup.conversationId})` : sessionId || '未指定'}`,
        `- 目标文件 (${targetFiles.length})：${targetFiles.join(', ') || '无'}`,
        ...(sharedWarnings.length > 0 ? [`- ⚠️ 多会话共用文件警告：\n  ${sharedWarnings.join('\n  ')}`] : []),
        '',
        rules.source === 'history' ? '## 参考的历史提交' : '## 生效的提交规则',
        rules.rawExcerpt || '(项目未发现 AGENTS.md，默认使用 Conventional Commits 规范)',
        '',
        '## 变更 Diff',
        '```diff',
        diff,
        '```',
      ].join('\n');

      return {
        content: [{ type: 'text', text }],
        structuredContent: {
          repoRoot,
          branch: status.branch,
          sessionId: targetGroup?.conversationId ?? sessionId ?? null,
          sessionTitle: targetGroup?.title ?? null,
          files: targetFiles,
          sharedWarnings,
          commitRules: rules,
          diff,
        },
      };
    }

    if (name === 'set_commit_draft') {
      const message = typeof rawArgs.message === 'string' ? rawArgs.message.trim() : '';
      if (!message) {
        return { isError: true, content: [{ type: 'text', text: '草稿内容 message 不能为空。' }] };
      }
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : undefined;
      const files = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string')
        : undefined;

      const reply = {
        message,
        requestId: typeof rawArgs.requestId === 'string' ? rawArgs.requestId : undefined,
        stagedOnly: rawArgs.stagedOnly === true,
        targetSessionId: sessionId,
        files,
        updatedAt: new Date().toISOString(),
        source: 'ai' as const,
      };
      if (reply.requestId) {
        store.saveDraftReply(repoRoot, reply);
        return { content: [{ type: 'text', text: '草稿已返回请求面板' }], structuredContent: { draft: reply } };
      }
      store.saveDraft(repoRoot, reply);

      return {
        content: [
          {
            type: 'text',
            text: `已将 Commit 草稿写入侧边栏面板：\n\n${message}`,
          },
        ],
        structuredContent: { draft: reply },
      };
    }

    if (name === 'app_list_chats') {
      const chats = await listChats(ctx.orcaCommand, ctx.signal);
      return { content:[], structuredContent:{ chats } };
    }

    if (name === 'app_generate_ai_draft') {
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : undefined;
      const explicitFiles = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];

      const status = await getRepoStatus(repoRoot);
      const activeConvId = getActiveConversationId(store, undefined, ctx);
      const groups = await store.buildSessionGroups(repoRoot, status.files, activeConvId,
      );

      let targetGroup: SessionChangeGroup | undefined;
      let targetFiles = explicitFiles;

      if (targetFiles.length === 0 && sessionId) {
        targetGroup = groups.find((g) => g.conversationId === sessionId);
        targetFiles = targetGroup ? targetGroup.files.map((f) => f.path) : [];
      } else if (targetFiles.length === 0) {
        const staged = status.files.filter((f) => f.staged).map((f) => f.path);
        const currentGroup = groups.find((g) => g.isCurrent);
        if (staged.length > 0) {
          targetFiles = staged;
        } else if (currentGroup && currentGroup.files.length > 0) {
          targetGroup = currentGroup;
          targetFiles = currentGroup.files.map((f) => f.path);
        } else {
          targetFiles = status.files.map((f) => f.path);
        }
      } else if (sessionId) {
        targetGroup = groups.find((g) => g.conversationId === sessionId);
      }

      if (targetFiles.length === 0) {
        return {
          isError: true,
          content: [{ type: 'text', text: '当前没有可供生成 Commit 的未提交改动。' }],
        };
      }

      const prefs = store.getPrefs();
      const mode = prefs.generationMode ?? 'orca';
      if ((rawArgs.generationMode !== undefined && rawArgs.generationMode !== mode) ||
          (mode === 'gemini' && rawArgs.geminiModel !== undefined && rawArgs.geminiModel !== (prefs.geminiModel ?? '')) ||
          (mode === 'openai' && rawArgs.openaiBaseUrl !== undefined && rawArgs.openaiBaseUrl !== prefs.openaiBaseUrl)) {
        throw new Error('生成设置已在其他面板更改，请刷新后重试');
      }
      const rules = await resolveRulesForRepo(repoRoot, targetFiles, prefs);
      let selectedDiff = ctx.selectedDiff;
      if (rawArgs.previewToken !== undefined) {
        if (!sessionId) throw new Error('缺少会话标识');
        const preview = await previewSession(store, repoRoot, sessionId);
        if (preview.token !== rawArgs.previewToken || JSON.stringify(preview.files) !== JSON.stringify(targetFiles)) {
          throw new Error('会话改动已变化，请重新预览');
        }
        selectedDiff = preview.diff.slice(0, 14 * 1024);
      }
      const expectedScope = rawArgs.autoCommit === true
        ? await scopeStamp(repoRoot, targetFiles, rawArgs.stagedOnly === true) : undefined;
      const diff = selectedDiff ?? await getFilesCombinedDiff(repoRoot, targetFiles, 14 * 1024, rawArgs.stagedOnly === true);
      const aiRes = await generateAiCommitDraft({
        repoRoot,
        branch: status.branch,
        files: targetFiles,
        commitRules: rules,
        diff,
        sessionTitle: targetGroup && !targetGroup.isUnassigned ? targetGroup.title : undefined,
      }, {
        mode,
        signal: ctx.signal,
        geminiModel: mode === 'gemini' ? prefs.geminiModel : undefined,
        geminiApiKey: mode === 'gemini' ? await ctx.geminiKeys?.saved() : undefined,
        currentChat: prompt => generateInChat(store, repoRoot, prompt, String(rawArgs.chatId ?? ''), ctx.signal, ctx.orcaCommand),
        cliModel: mode === 'cli' ? prefs.cliModel : undefined,
        openai: mode === 'openai' && prefs.openaiBaseUrl && prefs.openaiModel ? {
          baseUrl: prefs.openaiBaseUrl,
          model: prefs.openaiModel,
          apiKey: store.getOpenaiKey(prefs.openaiBaseUrl),
        } : undefined,
      });

      if (aiRes.ok) {
        const draft = {
          message: aiRes.message,
          requestId: typeof rawArgs.requestId === 'string' ? rawArgs.requestId : undefined,
          stagedOnly: rawArgs.stagedOnly === true,
          targetSessionId: sessionId,
          files: targetFiles,
          updatedAt: new Date().toISOString(),
          source: 'ai' as const,
        };
        if (!draft.requestId) store.saveDraft(repoRoot, draft);
        return {
          content: [{ type: 'text', text: aiRes.message }],
          structuredContent: {
            ok: true,
            draft,
            model: aiRes.model,
            provider: aiRes.provider,
            expectedScope,
          },
        };
      }

      return {
        content: [{ type: 'text', text: aiRes.reason }],
        structuredContent: {
          ok: false,
          reason: aiRes.reason,
          repoRoot,
          targetFiles,
          sessionId: sessionId ?? null,
        },
      };
    }

    if (name === 'app_save_draft') {
      const message = typeof rawArgs.message === 'string' ? rawArgs.message : '';
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : undefined;
      const files = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string')
        : undefined;
      let updatedAt: string | null = null;
      if (!message.trim()) {
        store.saveDraft(repoRoot, null);
      } else {
        updatedAt = new Date().toISOString();
        store.saveDraft(repoRoot, {
          message,
          stagedOnly: rawArgs.stagedOnly === true,
          targetSessionId: sessionId,
          files,
          updatedAt,
          source: 'user',
        });
      }
      return {
        content: [{ type: 'text', text: updatedAt ? '草稿已保存' : '草稿已清空' }],
        structuredContent: { ok: true, updatedAt },
      };
    }

    if (name === 'app_generate_fast_draft') {
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : undefined;
      const explicitFiles = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      const status = await getRepoStatus(repoRoot);
      const activeConvId = getActiveConversationId(store, undefined, ctx);
      const groups = await store.buildSessionGroups(
        repoRoot,
        status.files,
        activeConvId,
      );

      let group: SessionChangeGroup | undefined;
      if (sessionId) {
        group = groups.find((g) => g.conversationId === sessionId);
      } else if (explicitFiles.length > 0) {
        const matchingGroups = groups.filter(
          (g) =>
            !g.isUnassigned &&
            explicitFiles.every((filePath) => g.files.some((f) => f.path === filePath)),
        );
        if (matchingGroups.length === 1) {
          group = matchingGroups[0];
        } else {
          const currentGroup = matchingGroups.find((g) => g.isCurrent);
          if (currentGroup) {
            group = currentGroup;
          }
        }
      } else {
        group = groups.find((g) => g.isCurrent) ?? groups[0];
      }

      const fileSet = new Set(
        explicitFiles.length > 0 ? explicitFiles : group ? group.files.map((f) => f.path) : status.files.map((f) => f.path),
      );
      const selectedEntries = status.files.filter((f) => fileSet.has(f.path)).map(file =>
        rawArgs.stagedOnly === true
          ? { ...file, unstaged: false, workTreeStatus: ' ', statusCode: file.indexStatus }
          : file,
      );
      const rules = await resolveRulesForRepo(repoRoot, Array.from(fileSet), store.getPrefs());
      const draftMessage = generateRuleBasedDraft(selectedEntries, rules, {
        title: group && !group.isUnassigned ? group.title : undefined,
        userInput: group?.subtitle,
        branch: status.branch,
      });

      const draft = {
        message: draftMessage,
        stagedOnly: rawArgs.stagedOnly === true,
        targetSessionId: sessionId ?? (group && !group.isUnassigned ? group.conversationId : undefined),
        files: Array.from(fileSet),
        updatedAt: new Date().toISOString(),
        source: 'rule' as const,
      };
      store.saveDraft(repoRoot, draft);

      return {
        content: [{ type: 'text', text: draftMessage }],
        structuredContent: { draft, commitRules: rules },
      };
    }

    if (name === 'git_commit') {
      const message = typeof rawArgs.message === 'string' ? rawArgs.message : '';
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId.trim() : undefined;
      const explicitFiles = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        : [];
      const stageAllFlag = rawArgs.stageAll === true;
      const amend = rawArgs.amend === true;

      const filesToCommit = explicitFiles;
      if (sessionId && !filesToCommit.length) {
        throw new Error('请先使用 git_session_preview 预览，再用 git_session_commit 隔离提交。');
      }
      if (rawArgs.files !== undefined && !filesToCommit.length) throw new Error('请明确选择要提交的文件。');
      if (sessionId && /[\r\n]/.test(sessionId)) throw new Error('无效的会话标识');

      const prefs = store.getPrefs();
      const expectedStaged = Array.isArray(rawArgs.expectedStaged) ? rawArgs.expectedStaged.map(String) : undefined;
      const rules = resolveCommitRules(repoRoot, expectedStaged ?? filesToCommit, prefs);
      const requestedTrailer =
        typeof rawArgs.includeSessionTrailer === 'boolean'
          ? rawArgs.includeSessionTrailer
          : prefs.includeSessionTrailer && rules.allowSessionTrailer;
      const wantTrailer = requestedTrailer && rules.allowSessionTrailer;

      const trailerId =
        wantTrailer && sessionId && sessionId !== 'unassigned'
          ? sessionId
          : undefined;

      if (rawArgs.expectedScope !== undefined) {
        const actual = await scopeStamp(repoRoot, expectedStaged ?? filesToCommit, !!expectedStaged);
        if (actual !== rawArgs.expectedScope) throw new Error('生成期间内容或暂存区已变化，已停止自动提交。请重新核对。');
      }
      const result = await commitFiles(repoRoot, {
        message,
        files: filesToCommit.length > 0 ? filesToCommit : undefined,
        stageAll: stageAllFlag,
        expectedStaged,
        amend,
        sessionTrailer: trailerId,
      });

      store.saveDraft(repoRoot, null);
      await syncRepoTrackingAfterGitWrite(store, repoRoot).catch(() => undefined);
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });

      return {
        content: [
          {
            type: 'text',
            text: `提交成功 [${result.shortHash}] ${result.subject}（共 ${result.committedFiles.length} 个文件）`,
          },
        ],
        structuredContent: {
          commit: result,
          panelData,
        },
      };
    }

    if (name === 'git_stage') {
      const files = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string')
        : [];
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : undefined;
      if (rawArgs.all === true) {
        await stageAll(repoRoot);
      } else if (files.length > 0) {
        await stageFiles(repoRoot, files);
      } else if (sessionId) {
        const resolved = await resolveFilesForSession(store, repoRoot, sessionId, ctx);
        await stageFiles(repoRoot, resolved.files);
      } else {
        return { isError: true, content: [{ type: 'text', text: '请提供 files、sessionId 或 all: true。' }] };
      }
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [{ type: 'text', text: '暂存完成。' }],
        structuredContent: { panelData },
      };
    }

    if (name === 'git_unstage') {
      const files = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string')
        : [];
      const sessionId = typeof rawArgs.sessionId === 'string' ? rawArgs.sessionId : undefined;
      if (rawArgs.all === true) {
        await unstageAll(repoRoot);
      } else if (files.length > 0) {
        await unstageFiles(repoRoot, files);
      } else if (sessionId) {
        const resolved = await resolveFilesForSession(store, repoRoot, sessionId, ctx);
        await unstageFiles(repoRoot, resolved.files);
      } else {
        return { isError: true, content: [{ type: 'text', text: '请提供 files、sessionId 或 all: true。' }] };
      }
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [{ type: 'text', text: '已取消暂存。' }],
        structuredContent: { panelData },
      };
    }

    if (name === 'git_branch') {
      const action = String(rawArgs.action ?? 'list');
      const branchName = typeof rawArgs.name === 'string' ? rawArgs.name : '';
      if (action === 'checkout') {
        await checkoutBranch(repoRoot, branchName, false);
      } else if (action === 'create') {
        await checkoutBranch(repoRoot, branchName, true);
      } else if (action === 'delete') {
        if (rawArgs.confirm !== true) {
          return {
            isError: true,
            content: [{ type: 'text', text: '删除分支需要显式传入 confirm: true。' }],
          };
        }
        try {
          await deleteBranch(repoRoot, branchName, rawArgs.force === true);
        } catch (err) {
          if (err instanceof BranchNotMergedError) {
            return {
              isError: true,
              content: [{ type: 'text', text: err.message }],
              structuredContent: { code: err.code, branch: err.branch, unmerged: true },
            };
          }
          throw err;
        }
      }
      const branches = await listBranches(repoRoot);
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      const text =
        action === 'list'
          ? branches.map((b) => `${b.current ? '* ' : '  '}${b.name}`).join('\n')
          : `分支操作 (${action} ${branchName}) 已完成。`;
      return {
        content: [{ type: 'text', text }],
        structuredContent: { branches, panelData },
      };
    }

    if (name === 'git_sync') {
      const action = String(rawArgs.action ?? 'fetch');
      let output = '';
      if (action === 'fetch') output = await fetchRemote(repoRoot);
      else if (action === 'pull') output = await pullRemote(repoRoot);
      else if (action === 'push') output = await pushRemote(repoRoot, rawArgs.setUpstream === true);
      else return { isError: true, content: [{ type: 'text', text: `不支持的同步动作：${action}` }] };

      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [{ type: 'text', text: output }],
        structuredContent: { message: output, panelData },
      };
    }

    if (name === 'git_stash') {
      const action = String(rawArgs.action ?? 'list');
      let output = '';
      if (action === 'push') {
        output = await pushStash(
          repoRoot,
          typeof rawArgs.message === 'string' ? rawArgs.message : undefined,
          rawArgs.includeUntracked !== false,
        );
      } else if (action === 'pop') {
        output = await popStash(repoRoot, typeof rawArgs.ref === 'string' ? rawArgs.ref : 'stash@{0}');
      } else if (action === 'drop') {
        output = await dropStash(repoRoot, String(rawArgs.ref ?? ''));
      }
      const stashes = await listStashes(repoRoot);
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [
          {
            type: 'text',
            text:
              action === 'list'
                ? stashes.length > 0
                  ? stashes.map((s) => `${s.ref}: ${s.message}`).join('\n')
                  : '当前没有 Stash 记录。'
                : output,
          },
        ],
        structuredContent: { stashes, message: output, panelData },
      };
    }

    if (name === 'git_log') {
      const limit = typeof rawArgs.limit === 'number' ? rawArgs.limit : 25;
      const logs = await getLog(repoRoot, limit);
      const text =
        logs.length > 0
          ? logs
              .map(
                (l) =>
                  `${l.shortHash} ${l.subject} (${l.author}, ${l.date})${l.sessionId ? ` [session:${l.sessionId.slice(0, 8)}]` : ''}`,
              )
              .join('\n')
          : '暂无提交历史。';
      return {
        content: [{ type: 'text', text }],
        structuredContent: { logs },
      };
    }

    if (name === 'app_file_diff') {
      const filePath = String(rawArgs.filePath ?? '');
      const staged = rawArgs.staged === true;
      const diff = await getFileDiff(repoRoot, filePath, { staged });
      return {
        content: [{ type: 'text', text: diff }],
        structuredContent: { filePath, staged, diff },
      };
    }

    if (name === 'app_commit_detail') {
      const hash = String(rawArgs.hash ?? '');
      const detail = await getCommitDetail(repoRoot, hash);
      return {
        content: [{ type: 'text', text: detail }],
        structuredContent: { hash, detail },
      };
    }

    // ---- History-rewriting actions ----
    // Each one requires an explicit `confirm: true`, so a model calling the
    // tool on its own initiative (without the UI's confirmation step) cannot
    // move HEAD or write refs by accident.
    if (name === 'app_revert_commit') {
      if (rawArgs.confirm !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: '还原提交需要显式确认（confirm: true），本次未执行。' }],
        };
      }
      const hash = String(rawArgs.hash ?? '');
      const result = await revertCommit(repoRoot, hash);
      await syncRepoTrackingAfterGitWrite(store, repoRoot).catch(() => undefined);
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [
          {
            type: 'text',
            text: `已还原 ${hash.slice(0, 7)} → 新提交 [${result.shortHash}] ${result.subject}`,
          },
        ],
        structuredContent: { ...result, panelData },
      };
    }

    if (name === 'app_reset_commit') {
      const mode = rawArgs.mode === 'soft' || rawArgs.mode === 'hard' ? rawArgs.mode : 'mixed';
      if (rawArgs.confirm !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: '重置分支需要显式确认（confirm: true），本次未执行。' }],
        };
      }
      if (mode === 'hard' && rawArgs.confirmHard !== true) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: 'hard 重置会丢弃未提交的改动，需要 confirmHard: true（先让用户看到将被丢弃的文件列表）。',
            },
          ],
        };
      }
      const hash = String(rawArgs.hash ?? '');
      const result = await resetToCommit(repoRoot, hash, mode, Array.isArray(rawArgs.expectedLoss) ? rawArgs.expectedLoss.map(String) : undefined);
      await syncRepoTrackingAfterGitWrite(store, repoRoot).catch(() => undefined);
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      const lost =
        result.lostFiles.length > 0 ? `，丢弃了 ${result.lostFiles.length} 个文件的未提交改动` : '';
      return {
        content: [
          { type: 'text', text: `已将 ${mode} 重置到 ${result.shortHash}${lost}。` },
        ],
        structuredContent: { ...result, mode, panelData },
      };
    }

    if (name === 'app_preview_reset') {
      const hash = String(rawArgs.hash ?? '');
      const preview = await previewResetLoss(repoRoot, hash);
      return {
        content: [
          {
            type: 'text',
            text:
              preview.collisions.length > 0
                ? '硬重置已阻止，存在路径冲突：' + preview.collisions.join('、')
                : preview.files.length > 0
                ? `hard 重置会丢弃这些文件的未提交改动：${preview.files.join('、')}`
                : 'hard 重置不会丢弃任何未提交的改动。',
          },
        ],
        structuredContent: { hash, ...preview },
      };
    }

    if (name === 'app_create_tag') {
      if (rawArgs.confirm !== true) {
        return {
          isError: true,
          content: [{ type: 'text', text: '创建标签需要显式确认（confirm: true），本次未执行。' }],
        };
      }
      const name_ = String(rawArgs.name ?? '');
      const hash = String(rawArgs.hash ?? '');
      const message = typeof rawArgs.message === 'string' ? rawArgs.message : undefined;
      const result = await createTag(repoRoot, name_, hash, { message });
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [
          {
            type: 'text',
            text: `已创建${message?.trim() ? '附注' : '轻量'}标签 ${result.name} → ${result.shortHash}`,
          },
        ],
        structuredContent: { ...result, panelData },
      };
    }

    if (name === 'app_commit_log') {
      const ref = typeof rawArgs.ref === 'string' ? rawArgs.ref : undefined;
      const limit = typeof rawArgs.limit === 'number' ? rawArgs.limit : 60;
      const skip = typeof rawArgs.skip === 'number' ? rawArgs.skip : 0;
      const logs = await getLog(repoRoot, limit, { ref, skip });
      return {
        content: [
          { type: 'text', text: logs.length > 0 ? `已读取 ${logs.length} 条提交` : '该引用下没有提交。' },
        ],
        structuredContent: { ref: ref ?? 'HEAD', logs },
      };
    }

    if (name === 'app_commit_summary') {
      const hash = String(rawArgs.hash ?? '');
      const summary = await getCommitSummary(repoRoot, hash);
      const text =
        summary.files.length > 0
          ? `[${summary.hash.slice(0, 7)}] ${summary.files.length} 个文件` +
            `${summary.additions > 0 ? ` +${summary.additions}` : ''}` +
            `${summary.deletions > 0 ? ` −${summary.deletions}` : ''}` +
            `${summary.hasBinary ? '（含二进制文件）' : ''}` +
            `${summary.truncated ? '（列表已截断）' : ''}`
          : '该提交没有文件变更。';
      return {
        content: [{ type: 'text', text }],
        structuredContent: summary as unknown as Record<string, unknown>,
      };
    }

    if (name === 'app_commit_file_diff') {
      const hash = String(rawArgs.hash ?? '');
      const filePath = String(rawArgs.filePath ?? '');
      const origPath = typeof rawArgs.origPath === 'string' ? rawArgs.origPath : undefined;
      const diff = await getCommitFileDiff(repoRoot, hash, { path: filePath, origPath });
      return {
        content: [{ type: 'text', text: diff }],
        structuredContent: { hash, filePath, origPath: origPath ?? null, diff },
      };
    }

    if (name === 'app_discard_files') {
      const files = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string')
        : [];
      const side = rawArgs.side === 'all' ? 'all' : 'worktree';
      await discardFiles(repoRoot, files, { side });
      await syncRepoTrackingAfterGitWrite(store, repoRoot).catch(() => undefined);
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [
          {
            type: 'text',
            text:
              side === 'all'
                ? `已放弃 ${files.length} 个文件的工作区与暂存区改动。`
                : `已放弃 ${files.length} 个文件的工作区改动（暂存区快照保留）。`,
          },
        ],
        structuredContent: { panelData, side },
      };
    }

    if (name === 'app_reassign_files') {
      const files = Array.isArray(rawArgs.files)
        ? rawArgs.files.filter((x): x is string => typeof x === 'string')
        : [];
      const targetSessionId =
        rawArgs.targetSessionId === null || rawArgs.targetSessionId === ''
          ? null
          : typeof rawArgs.targetSessionId === 'string'
            ? rawArgs.targetSessionId
            : null;
      store.reassignFilesToSession(repoRoot, files, targetSessionId);
      const panelData = await buildPanelData(store, { repoPath: repoRoot, ctx });
      return {
        content: [{ type: 'text', text: '已更新文件会话归属。' }],
        structuredContent: { panelData },
      };
    }

    return {
      isError: true,
      content: [{ type: 'text', text: `未知工具：${name}` }],
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      isError: true,
      content: [{ type: 'text', text: `操作失败：${msg}` }],
    };
  }
}
