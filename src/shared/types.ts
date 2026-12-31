export interface GitFileEntry {
  path: string;
  origPath?: string;
  indexStatus: string;
  workTreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
  statusCode: string;
}

export interface GitRepoSummary {
  repoRoot: string;
  repoName: string;
  branch: string;
  upstream?: string;
  ahead: number;
  behind: number;
  isInitialCommit: boolean;
  isDetached: boolean;
  hasConflicts: boolean;
  files: GitFileEntry[];
}

export interface SessionFileTouch {
  firstTouchedAt: string;
  lastTouchedAt: string;
  touchCount: number;
  tools: string[];
}

export interface SessionRecord {
  conversationId: string;
  title?: string;
  firstUserInput?: string;
  lastUserInput?: string;
  transcriptPath?: string;
  createdAt: string;
  updatedAt: string;
  files: Record<string, SessionFileTouch>;
}

export interface SessionFileEntry extends GitFileEntry {
  sharedWith: string[];
  tools: string[];
  lastTouchedAt?: string;
}

export interface SessionChangeGroup {
  conversationId: string;
  title: string;
  subtitle?: string;
  isCurrent: boolean;
  isUnassigned: boolean;
  updatedAt: string;
  files: SessionFileEntry[];
}

export interface CommitFormatSpec {
  template?: string;
  allowedTypes?: string[];
  scopeMode: 'required' | 'optional' | 'forbidden';
  bodyMode: 'auto' | 'single-line';
  subjectMaxLength?: number;
  lowercaseSubject?: boolean;
  noTrailingPeriod?: boolean;
}

export const COMMIT_RULE_SOURCES = ['global', 'project', 'history', 'default'] as const;
export type CommitRuleSource = (typeof COMMIT_RULE_SOURCES)[number];

export interface CommitRuleInfo {
  sourceFiles: string[];
  source?: CommitRuleSource;
  rawExcerpt: string;
  /** Only Git commit sections and rules, for the panel preview. */
  previewExcerpt?: string;
  detectedStyle: 'conventional' | 'gitmoji' | 'gitmoji-conventional' | 'custom' | 'freeform';
  language: 'zh' | 'en' | 'auto';
  allowSessionTrailer: boolean;
  hints: string[];
  parsedFormat?: CommitFormatSpec;
}

export interface CommitDraft {
  requestId?: string;
  stagedOnly?: boolean;
  message: string;
  targetSessionId?: string;
  files?: string[];
  updatedAt: string;
  source: 'rule' | 'ai' | 'user';
}

export interface BranchInfo {
  name: string;
  current: boolean;
  remote: boolean;
  upstream?: string;
  lastCommitSubject?: string;
}

export interface StashEntry {
  ref: string;
  index: number;
  branch?: string;
  message: string;
  /** ISO-8601 timestamp. `git --date=relative` renders in the C locale
   *  ("2 hours ago"), so the client formats it instead. */
  date?: string;
}

export interface CommitLogEntry {
  hash: string;
  shortHash: string;
  author: string;
  /** ISO-8601 committer timestamp. `git --date=relative` is localized by git
   *  itself, which pins it to the C locale here; the client formats it. */
  date: string;
  subject: string;
  body: string;
  sessionId?: string;
  /** Full parent hashes, newest commit's own `%P`. The graph needs them to
   *  draw lanes; an empty array marks a root commit. */
  parents: string[];
  /** Decorations with their ref kind split out, so the client can draw a
   *  branch chip, a remote chip and a tag chip differently. */
  refs: CommitRef[];
}

export type CommitRefKind = 'head' | 'branch' | 'remote' | 'tag';

export interface CommitRef {
  /** Display name: `main`, `origin/main`, `v1.2.0`, or `HEAD`. */
  name: string;
  kind: CommitRefKind;
  /** The bracketed ref is the checked-out branch (`HEAD -> main`). */
  current: boolean;
}

export interface RepoTag {
  name: string;
  /** Commit hash the tag points at. */
  hash: string;
  subject?: string;
}

/** How far a reset reaches into uncommitted work. */
export type ResetMode = 'soft' | 'mixed' | 'hard';

/** One file inside a commit, as `--numstat` plus `--name-status` report it. */
export interface CommitFileEntry {
  path: string;
  /** Previous path when Git detected a rename or copy. */
  origPath?: string;
  /** Single-letter status: A / M / D / R / C / T / U. */
  status: string;
  /** Added / deleted line counts. `null` for binary files (Git prints `-`). */
  additions: number | null;
  deletions: number | null;
}

export interface CommitSummary {
  hash: string;
  files: CommitFileEntry[];
  additions: number;
  deletions: number;
  /** True when Git could not produce a line count (binary entries present). */
  hasBinary: boolean;
  /** True when the file list hit the panel's cap and was truncated. */
  truncated: boolean;
}

/**
 * Aggregate size of everything uncommitted, for the changes page's stats bar.
 *
 * Counted from two `--numstat` runs (index vs HEAD, worktree vs index) plus a
 * bounded scan of untracked files, so the numbers describe what the list shows
 * rather than only what Git has staged.
 */
export interface ChangeStats {
  additions: number;
  deletions: number;
  /** At least one entry was binary (`-` in numstat), so the totals are partial. */
  hasBinary: boolean;
  /** The untracked scan or the mtime scan hit its cap: the numbers are a floor. */
  partial: boolean;
  /** Newest modification time among the changed files, ISO-8601. */
  lastChangeAt?: string;
}

export const GENERATION_MODES = ['orca', 'gemini', 'cli', 'openai'] as const;
export type GenerationMode = (typeof GENERATION_MODES)[number];

export const UI_LOCALES = ['zh', 'en'] as const;
export type UiLocale = (typeof UI_LOCALES)[number];

export function normalizeLocale(raw: unknown): UiLocale {
  return raw === 'en' ? 'en' : 'zh';
}

export interface GenerationSettings {
  generationMode?: GenerationMode;
  geminiModel?: string;
  cliModel?: string;
  openaiBaseUrl?: string;
  openaiModel?: string;
}

export interface UserPrefs extends GenerationSettings {
  locale?: UiLocale;
  hasOpenaiKey?: boolean;
  /** Computed in the worker. No Gemini credentials are part of the preferences. */
  hasGeminiKey?: boolean;
  hasGeminiEnvKey?: boolean;
  geminiStorageUnavailable?: boolean;
  includeSessionTrailer: boolean;
  customCommitRules?: string;
  commitRuleSource?: CommitRuleSource;
}

export function getCommitRuleSource(prefs: UserPrefs): CommitRuleSource {
  return prefs.commitRuleSource ?? (prefs.customCommitRules?.trim() ? 'global' : 'project');
}

export const DEFAULT_COMMIT_RULES_TEXT = '使用 Conventional Commits。首行格式为 type(scope): subject。';

export type PanelTab = 'overview' | 'changes';

/** Short-lived view state when moving between Orca's sidebar and editor. */
export interface GitView {
  workspaceId: string;
  tab: PanelTab | 'settings';
  branch: string;
  selected: string[];
  stagedOnly: boolean;
  sessionId?: string;
  diffPath?: string;
  diffStaged?: boolean;
}

export interface PanelData {
  view?: GitView;
  reviewIntent?: { id: string; sessionId: string };
  workspaceId?: string | null;
  workspaces?: { id:string; name:string; project?:string | null; path:string; branch?:string | null }[];
  repo: GitRepoSummary | null;
  activeConversationId: string | null;
  sessions: SessionChangeGroup[];
  commitRules: CommitRuleInfo | null;
  projectRules?: CommitRuleInfo;
  historyRules?: CommitRuleInfo;
  draft: CommitDraft | null;
  branches: BranchInfo[];
  stashes: StashEntry[];
  logs: CommitLogEntry[];
  tags: RepoTag[];
  /** Optional so a panel built against an older server still renders. */
  stats?: ChangeStats;
  prefs: UserPrefs;
  initialTab?: PanelTab;
  error?: string;
}
