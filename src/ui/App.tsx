import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { request, type Response as CallToolResult } from './bridge';
import { Modal } from './components/Controls';
import { SessionDialog, type SessionReview } from './components/SessionDialog';
import {
  normalizeLocale,
  type BranchInfo,
  type CommitDraft,
  type CommitLogEntry,
  type CommitRuleInfo,
  type CommitRuleSource,
  type CommitSummary,
  type GitFileEntry,
  type PanelData,
  type PanelTab,
  type ResetMode,
  type UiLocale,
  type UserPrefs,
} from '../shared/types';
import {
  getGenerationLabels, requestAiDraft, scopeKey, type ChatTarget, type DraftScope, type GenerationInput, type GeminiCatalog,
} from './generation';
import { getMessages, LOCALE_STORAGE_KEY, LocaleContext, useI18n } from './i18n';
import { ChangesPage } from './components/ChangesPage';
import { DeleteBranchDialog } from './components/DeleteBranchDialog';
import { DiscardDialog } from './components/DiscardDialog';
import { DiffDrawer } from './components/DiffDrawer';
import { Header } from './components/Header';
import { ResetDialog, RevertDialog, TagDialog } from './components/HistoryActions';
import { Icon } from './components/Icon';
import { OverviewTab } from './components/OverviewTab';
import { SettingsPage } from './components/SettingsPage';
import { StashDialog } from './components/StashDialog';
import { Workspace } from './components/Workspace';
import {
  groupChanges,
  groupSessions,
  normalizeViewMode,
  type ChangeGroupInput,
  type ChangeViewMode,
} from './changes-tree';
import {
  EMPTY_HISTORY_FILTER,
  filterHistory,
  isHistoryFiltered,
  HISTORY_PAGE_SIZE,
  refKeyOf,
  type HistoryFilter,
  type RefRow,
} from './history';
import { modeOf, usePanelLayout } from './layout';
import { useSplit } from './split';

interface ToastState {
  type: 'info' | 'success' | 'error';
  text: string;
}

class ToolCallError extends Error {
  readonly structuredContent?: Record<string, unknown>;

  constructor(message: string, structuredContent?: Record<string, unknown>) {
    super(message);
    this.name = 'ToolCallError';
    this.structuredContent = structuredContent;
  }
}

function FloatingNotice({ type, text, onClose }: {
  type: ToastState['type'] | 'warn';
  text: string;
  onClose?: () => void;
}) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState(false);
  if (dismissed) return null;
  return (
    <div className={`toast ${type}`}>
      <span role={type === 'error' || type === 'warn' ? 'alert' : 'status'}>{text}</span>
      <button
        type="button"
        className="btn btn-xs btn-ghost"
        onClick={onClose ?? (() => setDismissed(true))}
        aria-label={t.app.dismissNotice}
      >
        <Icon name="close" />
      </button>
    </div>
  );
}

interface DiffDrawerState {
  title: string;
  filePath?: string;
  stagedMode?: boolean;
  diffText: string;
  loading: boolean;
  /** Force the overlay viewer even in a two-pane layout. The overview has no
   *  diff pane of its own, so a commit's file diff is a peek, not a pane. */
  overlay?: boolean;
}

/** localStorage key for the flat/tree presentation of the change list. */
const CHANGE_VIEW_KEY = 'orca-git.changesView';

function extractTextFromResult(result: CallToolResult): string {
  const firstText = result.content?.find((c) => c.type === 'text');
  return firstText && 'text' in firstText ? firstText.text : '';
}

function readEditorState() {
  const state = window.orca?.document?.getViewState?.();
  if (!state || typeof state !== 'object' || Array.isArray(state)) return;
  return {
    workspaceId: typeof state.workspaceId === 'string' ? state.workspaceId : '',
    tab: state.tab === 'overview' || state.tab === 'settings' ? state.tab : 'changes',
  } as const;
}

export default function App() {
  const [editorState] = useState(readEditorState);
  const inEditor = !!window.orca?.document;
  const [workspaceId, setWorkspaceId] = useState(editorState?.workspaceId ?? '');
  const [review, setReview] = useState<SessionReview | null>(null);
  const draftSaveTimerRef = useRef<number | null>(null);
  const flushDraftRef = useRef<(() => Promise<void>) | null>(null);
  const lastDraftTimestampRef = useRef<string | null>(null);
  const dirtyMessageRef = useRef(false);
  const lastRepoRootRef = useRef<string | null>(null);
  const aiJobIdRef = useRef(0);
  const generationRef = useRef<AbortController | null>(null);
  const [chatPicker, setChatPicker] = useState<{ chats: ChatTarget[]; choose: (id: string) => void } | null>(null);

  const [connected, setConnected] = useState(false);
  const [panelData, setPanelData] = useState<PanelData | null>(null);
  const [locale, setLocale] = useState<UiLocale>(() => {
    try {
      return normalizeLocale(window.localStorage.getItem(LOCALE_STORAGE_KEY));
    } catch {
      return 'zh';
    }
  });
  const t = getMessages(locale);
  const tRef = useRef(t);
  tRef.current = t;
  const localeRef = useRef(locale);
  localeRef.current = locale;

  useEffect(() => {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
    document.title = t.app.documentTitle;
    try {
      window.localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    } catch {
      // Ignore storage failures in restricted host iframes.
    }
  }, [locale, t.app.documentTitle]);
  // Land on the changes tab: the panel's first job is showing what the last
  // turn touched, and the session grouping is one click away.
  const [activeTab, setActiveTab] = useState<PanelTab | 'settings'>(editorState?.tab ?? 'changes');
  useEffect(() => {
    window.orca?.document?.setViewState?.({workspaceId, tab: activeTab});
  }, [workspaceId, activeTab]);
  const [selectedFiles, setSelectedFiles] = useState<Set<string>>(new Set());
  const [focusedSessionId, setFocusedSessionId] = useState<string | undefined>(undefined);
  const [commitMessage, setCommitMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const [aiGenerating, setAiGenerating] = useState(false);
  const [autoCommitting, setAutoCommitting] = useState(false);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [diffDrawer, setDiffDrawer] = useState<DiffDrawerState | null>(null);
  const transferredDiff = useRef<{ path: string; staged?: boolean } | null>(null);
  // Changes page presentation. The view mode is a display preference, not
  // repository state, so it lives in localStorage rather than in the plugin
  // store (which the model also reads): collapsing/expanding groups is even
  // more transient and is reset by switching repositories.
  const [changeView, setChangeView] = useState<ChangeViewMode>(() => {
    try {
      return normalizeViewMode(window.localStorage.getItem(CHANGE_VIEW_KEY));
    } catch {
      return 'tree';
    }
  });
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(new Set());
  const [scope, setScope] = useState<'selected' | 'staged' | null>(null);
  const [draftScope, setDraftScope] = useState<string | null>(null);
  const refreshSeq = useRef(0);
  const resetSeq = useRef(0);
  const workDiffSeq = useRef(0);
  const branchRef = useRef<string | undefined>(undefined);
  const [repoRevision, setRepoRevision] = useState(0);
  /** Paths awaiting confirmation before a bulk worktree discard. */
  const [discardPrompt, setDiscardPrompt] = useState<{ repo: string; paths: string[] } | null>(null);
  /** Local branch awaiting confirmation before deletion. */
  const [deleteBranchPrompt, setDeleteBranchPrompt] = useState<{
    repo: string;
    branch: BranchInfo;
    requiresForce: boolean;
    error: string | null;
  } | null>(null);
  const [deleteBranchBusy, setDeleteBranchBusy] = useState(false);

  // Overview tab: the followed ref, the selected commit, and that commit's
  // file list. Kept here (not in the component) because the diff pane and the
  // drawer are rendered by this shell, outside the tab body.
  // `selectedRef` is the selected COMMIT hash; `followedRef` is the branch or
  // tag whose history the list is showing (null = HEAD).
  const [selectedRef, setSelectedRef] = useState<string | null>(null);
  const [followedRef, setFollowedRef] = useState<RefRow | null>(null);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>(EMPTY_HISTORY_FILTER);
  const [overviewEntries, setOverviewEntries] = useState<CommitLogEntry[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [commitSummary, setCommitSummary] = useState<CommitSummary | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [stashOpen, setStashOpen] = useState(false);
  // Which history action's confirmation is open. One field, because opening a
  // dialog closes the previous one by construction.
  const [actionDialog, setActionDialog] = useState<'revert' | 'reset' | 'tag' | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [resetPreview, setResetPreview] = useState<{ files: string[]; collisions: string[] } | null>(null);
  const [resetPreviewLoading, setResetPreviewLoading] = useState(false);
  // Generation tokens: a slow response for a ref or commit the user already
  // moved away from must not overwrite the newer one.
  const historySeqRef = useRef(0);
  const summarySeqRef = useRef(0);
  const commitDiffSeqRef = useRef(0);

  // Layout is measured from the panel's own container, never from the viewport:
  // the auxiliary pane and the global view are two different geometries inside
  // the same host window, and the pane can be dragged narrower at any time.
  const [rootEl, setRootEl] = useState<HTMLDivElement | null>(null);
  const layout = usePanelLayout(rootEl);
  const mode = modeOf(layout);
  const overviewMode = layout.width >= 960 ? 'wide' : layout.width > 620 ? 'stacked' : 'narrow';
  const split = useSplit(inEditor && mode === 'wide');

  const showToast = useCallback((type: ToastState['type'], text: string) => {
    setToast({ type, text });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = window.setTimeout(() => setToast(null), 4200);
    return () => window.clearTimeout(t);
  }, [toast]);

  const closeDiff = useCallback(() => {
    workDiffSeq.current++;
    commitDiffSeqRef.current++;
    setDiffDrawer(null);
  }, []);

  const cancelGeneration = useCallback(() => {
    aiJobIdRef.current++;
    generationRef.current?.abort();
    setAiGenerating(false);
    setAutoCommitting(false);
  }, []);

  const applyPanelPayload = useCallback(
    (next: PanelData, opts: { forceDraftSync?: boolean } = {}) => {
      const nextRoot = next.repo?.repoRoot ?? null;
      const repoChanged = nextRoot !== lastRepoRootRef.current;
      const branchChanged = branchRef.current !== next.repo?.branch;
      branchRef.current = next.repo?.branch;
      refreshSeq.current++;
      setRepoRevision((n) => n + 1);
      if (repoChanged || branchChanged) {
        transferredDiff.current = null;
        cancelGeneration();
        closeDiff();
        setReview(null);
        setDiscardPrompt(null);
        setDeleteBranchPrompt(null);
        setStashOpen(false);
        setActionDialog(null);
        setResetPreview(null);
        resetSeq.current++;
        historySeqRef.current++;
        summarySeqRef.current++;
        setFollowedRef(null);
        setOverviewEntries([]);
        setSelectedRef(null);
        setCommitSummary(null);
        setHistoryFilter(EMPTY_HISTORY_FILTER);
        setHasMore(false);
        setScope(null);
        setCollapsedGroups(new Set());
        setCollapsedDirs(new Set());
        setToast(null);
      }
      if (repoChanged) {
        if (draftSaveTimerRef.current !== null) window.clearTimeout(draftSaveTimerRef.current);
        flushDraftRef.current = null;
        lastRepoRootRef.current = nextRoot;
        lastDraftTimestampRef.current = null;
        dirtyMessageRef.current = false;
        setCommitMessage(next.draft?.message ?? '');
        setFocusedSessionId(undefined);
        setDraftScope(null);
      }

      setPanelData(next);
      if (next.prefs?.locale) {
        setLocale(normalizeLocale(next.prefs.locale));
      }
      if (next.initialTab) {
        setActiveTab(next.initialTab);
      }

      const liveSet = new Set((next.repo?.files ?? []).map((f) => f.path));
      if (repoChanged) {
        const initial =
          next.sessions.find((s) => s.isCurrent);
        const draft = next.draft;
        setFocusedSessionId(initial?.isUnassigned ? undefined : initial?.conversationId);
        const picked =
          draft?.files?.length && !draft.stagedOnly ? draft.files : (initial?.files.filter(f => !f.sharedWith.length).map((f) => f.path) ?? []);
        setSelectedFiles(new Set(picked.filter((path) => liveSet.has(path))));
        if (draft?.files?.length) {
          setScope(draft.stagedOnly ? 'staged' : 'selected');
          setDraftScope(scopeKey(draft.files, !!draft.stagedOnly));
        }
      } else {
        setSelectedFiles((prev) => new Set([...prev].filter((path) => liveSet.has(path))));
      }

      if (next.view) {
        const view = next.view;
        setWorkspaceId(view.workspaceId);
        setActiveTab(view.tab);
        if (view.branch === next.repo?.branch) {
          setSelectedFiles(new Set(view.selected.filter(path => liveSet.has(path))));
          setScope(view.stagedOnly ? 'staged' : 'selected');
          setFocusedSessionId(view.sessionId);
          if (inEditor && view.diffPath && liveSet.has(view.diffPath)) {
            transferredDiff.current = { path: view.diffPath, staged: view.diffStaged };
          }
        }
      }
      if (next.draft?.message) {
        const isNewDraft = next.draft.updatedAt !== lastDraftTimestampRef.current;
        const isAiUpdate = next.draft.source === 'ai' && isNewDraft;
        if (repoChanged || next.view || opts.forceDraftSync || isAiUpdate || (!dirtyMessageRef.current && isNewDraft)) {
          lastDraftTimestampRef.current = next.draft.updatedAt;
          setCommitMessage(next.draft.message);
          setDraftScope(next.draft.files?.length ? scopeKey(next.draft.files, !!next.draft.stagedOnly) : null);
          dirtyMessageRef.current = false;
        }
      } else if (repoChanged || next.view) {
        setCommitMessage('');
        setDraftScope(null);
        dirtyMessageRef.current = false;
      }
    },
    [cancelGeneration, closeDiff, inEditor],
  );

  const callTool = useCallback(async (name: string, args: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const result = await request(name, args, workspaceId, signal);
    if (result.isError) {
      throw new ToolCallError(
        extractTextFromResult(result) || tRef.current.app.toolExecFailed(name),
        result.structuredContent as Record<string, unknown> | undefined,
      );
    }
    return result;
  }, [workspaceId]);

  const currentRepoRoot = panelData?.repo?.repoRoot;

  const refreshState = useCallback(
    async (opts: { silent?: boolean; forceDraftSync?: boolean } = {}) => {
      const seq = ++refreshSeq.current;
      if (!opts.silent) setBusy(true);
      try {
        const result = await callTool('app_refresh_state', {});
        const sc = result.structuredContent as unknown as PanelData | undefined;
        if (sc && seq === refreshSeq.current) applyPanelPayload(sc, { forceDraftSync: opts.forceDraftSync });
      } catch (err) {
        if (!opts.silent) {
          showToast('error', err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!opts.silent) setBusy(false);
      }
    },
    [applyPanelPayload, callTool, showToast],
  );

  useEffect(() => {
    setConnected(true);
    void refreshState();
    return () => {
      refreshSeq.current++;
      aiJobIdRef.current++;
      generationRef.current?.abort();
      if (draftSaveTimerRef.current !== null) window.clearTimeout(draftSaveTimerRef.current);
    };
  }, [refreshState]);

  useEffect(() => {
    if (!connected || busy || actionBusy || aiGenerating || review) return;
    let timer: number | undefined;
    const refresh = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!document.hidden) void refreshState({ silent: true });
      }, 250);
    };
    const subscription = window.orca?.plugin.on('git.changed', refresh);
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      subscription?.dispose();
      window.clearTimeout(timer);
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [actionBusy, busy, connected, aiGenerating, refreshState, review]);

  const runPanelMutation = useCallback(
    async (fn: () => Promise<{ successMsg?: string; nextPanel?: PanelData }>): Promise<boolean> => {
      refreshSeq.current++;
      const origin = lastRepoRootRef.current;
      setBusy(true);
      try {
        const { successMsg, nextPanel } = await fn();
        if (origin !== lastRepoRootRef.current) return false;
        if (nextPanel) applyPanelPayload(nextPanel);
        if (successMsg) showToast('success', successMsg);
        return true;
      } catch (err) {
        showToast('error', err instanceof Error ? err.message : String(err));
        return false;
      } finally {
        setBusy(false);
      }
    },
    [applyPanelPayload, showToast],
  );

  const handleChangeMessage = (val: string) => {
    setCommitMessage(val);
    setDraftScope(val.trim() && commitPaths.length ? scopeKey(commitPaths, stagedOnly) : null);
    dirtyMessageRef.current = true;
    if (!currentRepoRoot) return;
    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }

    // Moving to a tab can immediately unload this page. Flush the pending
    // write with the scope that was selected when the text was edited.
    let saving: Promise<void> | undefined;
    const persist = () => {
      saving ??= callTool('app_save_draft', {
        repoPath: currentRepoRoot,
        message: val,
        sessionId: commitSessionId,
        files: commitPaths,
        stagedOnly,
      }).then((res) => {
        const sc = res.structuredContent as { updatedAt?: string | null } | undefined;
        if (flushDraftRef.current === persist && sc && 'updatedAt' in sc) {
          lastDraftTimestampRef.current = sc.updatedAt ?? null;
        }
      }).catch(error => {
        saving = undefined;
        throw error;
      });
      return saving;
    };
    flushDraftRef.current = persist;
    const save = () => void persist().catch(() => undefined);

    if (!val.trim()) {
      lastDraftTimestampRef.current = null;
      save();
      return;
    }

    draftSaveTimerRef.current = window.setTimeout(save, 400);
  };

  const handleSync = (action: 'fetch' | 'pull' | 'push', setUpstream = false) => {
    if (!currentRepoRoot) return;
    void runPanelMutation(async () => {
      const res = await callTool('git_sync', {
        repoPath: currentRepoRoot,
        action,
        setUpstream,
      });
      const sc = res.structuredContent as { message?: string; panelData?: PanelData } | undefined;
      return {
        successMsg: sc?.message || extractTextFromResult(res) || t.app.syncDone(action),
        nextPanel: sc?.panelData,
      };
    });
  };

  const handleStageFiles = (files: string[], all = false) => {
    if (!currentRepoRoot) return;
    void runPanelMutation(async () => {
      const res = await callTool('git_stage', {
        repoPath: currentRepoRoot,
        ...(all ? { all: true } : { files }),
      });
      const sc = res.structuredContent as { panelData?: PanelData } | undefined;
      return {
        successMsg: all ? t.app.stagedAll : t.app.stagedFiles(files.length),
        nextPanel: sc?.panelData,
      };
    });
  };

  const handleUnstageFiles = (files: string[], all = false) => {
    if (!currentRepoRoot) return;
    void runPanelMutation(async () => {
      const res = await callTool('git_unstage', {
        repoPath: currentRepoRoot,
        ...(all ? { all: true } : { files }),
      });
      const sc = res.structuredContent as { panelData?: PanelData } | undefined;
      return {
        successMsg: all ? t.app.unstagedAll : t.app.unstagedFiles(files.length),
        nextPanel: sc?.panelData,
      };
    });
  };

  /** Merge a preference patch into the panel payload without a round trip:
   *  the server has already been told, so the local copy just catches up. */
  const nextPanelWithPrefs = (patch: Partial<PanelData['prefs']>) =>
    panelData ? { nextPanel: { ...panelData, prefs: { ...panelData.prefs, ...patch } } } : {};

  const handleCheckoutBranch = (name: string) => {
    if (!currentRepoRoot) return;
    void runPanelMutation(async () => {
      const res = await callTool('git_branch', { repoPath: currentRepoRoot, action: 'checkout', name });
      const sc = res.structuredContent as { panelData?: PanelData } | undefined;
      return { successMsg: t.app.checkedOutBranch(name), nextPanel: sc?.panelData };
    });
  };

  const handleCreateBranch = (name: string): Promise<boolean> => {
    if (!currentRepoRoot) return Promise.resolve(false);
    return runPanelMutation(async () => {
      const res = await callTool('git_branch', { repoPath: currentRepoRoot, action: 'create', name });
      const sc = res.structuredContent as { panelData?: PanelData } | undefined;
      return { successMsg: t.app.createdBranch(name), nextPanel: sc?.panelData };
    });
  };

  const handleRequestDeleteBranch = (name: string) => {
    if (!currentRepoRoot || !panelData) return;
    const target = panelData.branches.find((b) => !b.remote && !b.current && b.name === name);
    if (!target) return;
    setDeleteBranchPrompt({
      repo: currentRepoRoot,
      branch: target,
      requiresForce: false,
      error: null,
    });
  };

  const handleConfirmDeleteBranch = useCallback(
    async (force: boolean) => {
      if (
        !deleteBranchPrompt ||
        deleteBranchPrompt.repo !== lastRepoRootRef.current ||
        deleteBranchPrompt.repo !== currentRepoRoot
      ) {
        return;
      }
      const targetName = deleteBranchPrompt.branch.name;
      const origin = deleteBranchPrompt.repo;
      refreshSeq.current++;
      setDeleteBranchBusy(true);
      setDeleteBranchPrompt((prev) => (prev ? { ...prev, error: null } : null));
      try {
        const res = await callTool('git_branch', {
          repoPath: origin,
          action: 'delete',
          name: targetName,
          confirm: true,
          ...(force ? { force: true } : {}),
        });
        if (origin !== lastRepoRootRef.current) return;
        const sc = res.structuredContent as { panelData?: PanelData } | undefined;
        if (followedRef?.kind === 'branch' && followedRef.name === targetName) {
          setFollowedRef(null);
        }
        if (sc?.panelData) applyPanelPayload(sc.panelData);
        else await refreshState({ silent: true });
        setDeleteBranchPrompt(null);
        showToast('success', tRef.current.app.deletedBranch(targetName));
      } catch (err) {
        if (origin !== lastRepoRootRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        const isUnmerged =
          !force &&
          ((err instanceof ToolCallError &&
            (err.structuredContent?.code === 'BRANCH_NOT_MERGED' || err.structuredContent?.unmerged === true)) ||
            /尚未合并|not fully merged/i.test(message));
        setDeleteBranchPrompt((prev) =>
          prev
            ? {
                ...prev,
                requiresForce: isUnmerged ? true : prev.requiresForce,
                error: isUnmerged ? null : message,
              }
            : null,
        );
      } finally {
        setDeleteBranchBusy(false);
      }
    },
    [applyPanelPayload, callTool, currentRepoRoot, deleteBranchPrompt, followedRef, refreshState, showToast],
  );

  const handlePushStash = (message: string) => {
    if (!currentRepoRoot) return;
    void runPanelMutation(async () => {
      const res = await callTool('git_stash', {
        repoPath: currentRepoRoot,
        action: 'push',
        message: message || undefined,
        includeUntracked: true,
      });
      const sc = res.structuredContent as { message?: string; panelData?: PanelData } | undefined;
      return { successMsg: sc?.message || t.app.stashCreated, nextPanel: sc?.panelData };
    });
  };

  const handlePopStash = (ref: string) => {
    if (!currentRepoRoot) return;
    void runPanelMutation(async () => {
      const res = await callTool('git_stash', { repoPath: currentRepoRoot, action: 'pop', ref });
      const sc = res.structuredContent as { message?: string; panelData?: PanelData } | undefined;
      return { successMsg: sc?.message || t.app.stashPopped(ref), nextPanel: sc?.panelData };
    });
  };

  const handleDropStash = (ref: string) => {
    if (!currentRepoRoot) return;
    void runPanelMutation(async () => {
      const res = await callTool('git_stash', { repoPath: currentRepoRoot, action: 'drop', ref });
      const sc = res.structuredContent as { message?: string; panelData?: PanelData } | undefined;
      return { successMsg: sc?.message || t.app.stashDropped(ref), nextPanel: sc?.panelData };
    });
  };

  const handleToggleTrailer = (checked: boolean) => {
    void runPanelMutation(async () => {
      await callTool('app_update_prefs', { includeSessionTrailer: checked });
      return nextPanelWithPrefs({ includeSessionTrailer: checked });
    });
  };

  const handleChangeLocale = async (nextLocale: UiLocale) => {
    if (nextLocale === localeRef.current) return;
    const prevLocale = localeRef.current;
    setLocale(nextLocale);
    setPanelData((prev) => (prev ? { ...prev, prefs: { ...prev.prefs, locale: nextLocale } } : prev));
    try {
      const result = await callTool('app_update_prefs', { locale: nextLocale });
      const saved = result.structuredContent as { prefs?: UserPrefs } | undefined;
      if (saved?.prefs) {
        setPanelData((prev) => (prev ? { ...prev, prefs: saved.prefs! } : prev));
      }
    } catch (err) {
      setLocale(prevLocale);
      setPanelData((prev) => (prev ? { ...prev, prefs: { ...prev.prefs, locale: prevLocale } } : prev));
      showToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveSettings = async (
    commitRuleSource: CommitRuleSource, customCommitRules?: string, generation?: GenerationInput,
  ) => {
    setBusy(true);
    try {
      const result = await callTool('app_update_prefs', {
        ...(currentRepoRoot ? { repoPath: currentRepoRoot } : {}),
        commitRuleSource,
        ...generation,
        ...(customCommitRules === undefined ? {} : { customCommitRules }),
      });
      const saved = result.structuredContent as
        { prefs?: UserPrefs; commitRules?: CommitRuleInfo | null } | undefined;
      if (!saved?.prefs) throw new Error(tRef.current.app.settingsNotReturned);
      const { prefs, commitRules } = saved;
      setPanelData((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          prefs,
          commitRules:
            prev.repo?.repoRoot === currentRepoRoot && commitRules !== undefined ? commitRules : prev.commitRules,
          historyRules:
            prev.repo?.repoRoot === currentRepoRoot && commitRules?.source === 'history'
              ? commitRules
              : prev.historyRules,
        };
      });
      showToast('success', tRef.current.app.settingsSaved);
    } finally {
      setBusy(false);
    }
  };

  const handleFastDraft = async (overrideSessionId?: string, overrideFiles?: string[]) => {
    if (!currentRepoRoot) return;
    setBusy(true);
    try {
      const targetFiles = overrideFiles ?? commitPaths;
      const onlyIndex = !overrideFiles && stagedOnly;
      if (!targetFiles.length) return;
      if (draftSaveTimerRef.current !== null) window.clearTimeout(draftSaveTimerRef.current);
      const res = await callTool('app_generate_fast_draft', {
        repoPath: currentRepoRoot,
        sessionId: overrideFiles ? overrideSessionId : commitSessionId,
        files: targetFiles,
        stagedOnly: onlyIndex,
      });
      if (currentRepoRoot !== lastRepoRootRef.current) return;
      const sc = res.structuredContent as { draft?: CommitDraft } | undefined;
      if (sc?.draft?.message) {
        lastDraftTimestampRef.current = sc.draft.updatedAt;
        setCommitMessage(sc.draft.message);
        setDraftScope(scopeKey(targetFiles, onlyIndex));
        dirtyMessageRef.current = false;
        showToast('success', tRef.current.app.fastDraftGenerated);
      }
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const performCommit = useCallback(
    async (
      messageText: string,
      opts: { files?: string[]; expectedStaged?: string[]; sessionId?: string; amend?: boolean; expectedScope?: string } = {},
    ) => {
      const trimmed = messageText.trim();
      if (!currentRepoRoot || !trimmed) return;
      if (currentRepoRoot !== lastRepoRootRef.current) return;
      if (draftSaveTimerRef.current !== null) window.clearTimeout(draftSaveTimerRef.current);
      await runPanelMutation(async () => {
        const res = await callTool('git_commit', {
          repoPath: currentRepoRoot,
          message: trimmed,
          expectedStaged: opts.expectedStaged,
          expectedScope: opts.expectedScope,
          ...(opts.files && opts.files.length > 0 ? { files: opts.files } : {}),
          ...(opts.files && opts.files.length > 0 && opts.sessionId ? { sessionId: opts.sessionId } : {}),
          ...(opts.amend ? { amend: true } : {}),
          includeSessionTrailer: panelData?.prefs.includeSessionTrailer ?? true,
        });
        const sc = res.structuredContent as
          { commit?: { shortHash: string; subject: string }; panelData?: PanelData } | undefined;
        if (currentRepoRoot !== lastRepoRootRef.current) return {};
        setCommitMessage('');
        setScope(null);
        setDraftScope(null);
        dirtyMessageRef.current = false;
        setSelectedFiles(new Set());
        lastDraftTimestampRef.current = null;
        return {
          successMsg: sc?.commit
            ? tRef.current.app.commitSuccessWithInfo(Boolean(opts.amend), sc.commit.shortHash, sc.commit.subject)
            : tRef.current.app.commitSuccess(Boolean(opts.amend)),
          nextPanel: sc?.panelData,
        };
      });
    },
    [callTool, currentRepoRoot, panelData?.prefs.includeSessionTrailer, runPanelMutation],
  );

  const generationMode = panelData?.prefs.generationMode ?? 'orca';

  const generateDraft = async (scope: DraftScope) => {
    generationRef.current?.abort();
    const controller = new AbortController();
    const { signal } = controller;
    generationRef.current = controller;
    try {
      return await requestAiDraft(scope, panelData?.prefs ?? {}, locale, signal, callTool,
        chats => new Promise<string>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          setChatPicker({ chats, choose: id => { setChatPicker(null); resolve(id); } });
        }));
    } catch (err) {
      if (signal.aborted) throw new Error(t.app.generationCancelled);
      throw err;
    } finally {
      if (generationRef.current === controller) {
        generationRef.current = null;
        setChatPicker(null);
      }
    }
  };

  const handleAiGenerate = async (autoCommit = false) => {
    if (!currentRepoRoot || !commitPaths.length) return;
    const jobId = ++aiJobIdRef.current;
    const contextFiles = commitPaths;
    const targetSessionId = commitSessionId;
    const commitArgs = stagedOnly
      ? { expectedStaged: contextFiles }
      : { files: contextFiles, sessionId: targetSessionId };
    if (draftSaveTimerRef.current !== null) {
      window.clearTimeout(draftSaveTimerRef.current);
      draftSaveTimerRef.current = null;
    }
    setAiGenerating(true);
    setAutoCommitting(autoCommit);
    const saveResult = (message: string) => {
      void callTool('app_save_draft', {
        repoPath: currentRepoRoot,
        message,
        files: contextFiles,
        sessionId: targetSessionId,
        stagedOnly,
      }).catch(() => showToast('error', tRef.current.app.draftSaveFailed));
    };

    try {
      const { draft, expectedScope } = await generateDraft({
        stagedOnly, repoPath: currentRepoRoot, sessionId: targetSessionId, files: contextFiles, autoCommit,
      });
      if (aiJobIdRef.current !== jobId) return;
      setAiGenerating(false);
      setAutoCommitting(false);
      const generatedMessage = draft.message.trim();
      lastDraftTimestampRef.current = draft.updatedAt;
      setCommitMessage(generatedMessage);
      setDraftScope(scopeKey(contextFiles, stagedOnly));
      dirtyMessageRef.current = false;
      if (autoCommit) {
        showToast('info', tRef.current.app.aiAutoCommitting);
        await performCommit(generatedMessage, { ...commitArgs, expectedScope });
      } else {
        saveResult(generatedMessage);
        showToast('success', tRef.current.app.aiDraftFilled(getGenerationLabels(localeRef.current)[generationMode]));
      }
    } catch (err) {
      if (aiJobIdRef.current !== jobId) return;
      setAiGenerating(false);
      setAutoCommitting(false);
      showToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  // A real conversation owns at least one file; the synthetic "unassigned"
  // group means nothing is attributed, and the status view says more.
  const hasSessionAttribution = (panelData?.sessions ?? []).some((s) => !s.isUnassigned);

  const stagedFiles = useMemo(
    () => (panelData?.repo?.files ?? []).filter((f) => f.staged),
    [panelData?.repo?.files],
  );
  const selectedList = useMemo(() => Array.from(selectedFiles), [selectedFiles]);

  // The groups the list renders: conversation attribution when it exists,
  // status buckets otherwise. Both produce the same `ChangeGroupInput` shape,
  // so the list component never learns which one it is showing.
  const changeGroups: ChangeGroupInput[] = useMemo(
    () =>
      hasSessionAttribution
        ? groupSessions(panelData?.sessions ?? [], locale)
        : groupChanges(panelData?.repo?.files ?? [], locale),
    [hasSessionAttribution, panelData?.sessions, panelData?.repo?.files, locale],
  );

  const allDiscardTargets = useMemo(
    () => (panelData?.repo?.files ?? []).filter((f) => f.unstaged || f.untracked).map((f) => f.path),
    [panelData?.repo?.files],
  );

  const filesByPath = useMemo(
    () => new Map((panelData?.repo?.files ?? []).map((f) => [f.path, f])),
    [panelData?.repo?.files],
  );
  const pickedFiles = useMemo(
    () => selectedList.map((path) => filesByPath.get(path)).filter((f): f is GitFileEntry => Boolean(f)),
    [selectedList, filesByPath],
  );
  // Batch targets split by what the operation can do to them: staging only makes
  // sense for a worktree change, unstaging only for a staged one, discarding
  // only for a file that still has an unstaged side. A single "do what fits"
  // button would silently no-op on half a selection.
  const stageTargets = useMemo(
    () => pickedFiles.filter((f) => !f.staged || f.unstaged).map((f) => f.path),
    [pickedFiles],
  );
  const unstageTargets = useMemo(() => pickedFiles.filter((f) => f.staged).map((f) => f.path), [pickedFiles]);
  const discardTargets = useMemo(
    () => pickedFiles.filter((f) => f.unstaged || f.untracked).map((f) => f.path),
    [pickedFiles],
  );

  const stagedOnly = scope === 'staged' || (scope === null && stagedFiles.length > 0);
  const commitPaths = stagedOnly ? stagedFiles.map((f) => f.path) : selectedList;
  const selectedSession = panelData?.sessions.find((group) => group.conversationId === focusedSessionId);
  const commitSessionId =
    !stagedOnly &&
    selectedSession &&
    commitPaths.every((path) => selectedSession.files.some((f) => f.path === path))
      ? focusedSessionId
      : undefined;
  const staleDraft = !!commitMessage.trim() && !!draftScope && draftScope !== scopeKey(commitPaths, stagedOnly);
  const pickedShared = !stagedOnly && !!panelData?.sessions.some(g =>
    g.files.some(f => f.sharedWith.length > 0 && selectedFiles.has(f.path)));
  const canCommit = !panelData?.repo?.isDetached && !pickedShared && commitPaths.length > 0 && !staleDraft && !panelData?.repo?.hasConflicts;
  const commitModeLabel = stagedOnly ? t.app.commitStaged(commitPaths.length) : t.app.commitSelected(commitPaths.length);

  const executeCommit = (amend = false) => {
    if (!currentRepoRoot || busy || aiGenerating || !canCommit) return;
    const trimmed = commitMessage.trim();
    if (!trimmed) {
      if (!amend) void handleAiGenerate(true);
      return;
    }
    void performCommit(trimmed, {
      ...(stagedOnly ? { expectedStaged: commitPaths } : { files: commitPaths, sessionId: commitSessionId }),
      amend,
    });
  };

  const handleViewFileDiff = async (file: GitFileEntry, forceStaged?: boolean) => {
    if (!currentRepoRoot) return;
    const seq = ++workDiffSeq.current;
    const staged = typeof forceStaged === 'boolean' ? forceStaged : file.staged && (!file.unstaged || stagedOnly);
    setDiffDrawer({
      title: file.path,
      filePath: file.path,
      stagedMode: staged,
      diffText: '',
      loading: true,
    });
    try {
      const res = await callTool('app_file_diff', {
        repoPath: currentRepoRoot,
        filePath: file.path,
        staged,
      });
      if (seq !== workDiffSeq.current) return;
      const sc = res.structuredContent as { diff?: string } | undefined;
      setDiffDrawer({
        title: file.path,
        filePath: file.path,
        stagedMode: staged,
        diffText: sc?.diff ?? extractTextFromResult(res),
        loading: false,
      });
    } catch (err) {
      if (seq !== workDiffSeq.current) return;
      setDiffDrawer({
        title: file.path,
        filePath: file.path,
        stagedMode: staged,
        diffText: tRef.current.app.diffLoadFailed(err instanceof Error ? err.message : String(err)),
        loading: false,
      });
    }
  };

  // A drawer is only opened by an explicit click. Invalidate both pending
  // requests when the surface changes before the browser paints it.
  React.useLayoutEffect(() => {
    closeDiff();
    autoDiffForRef.current = -1;
  }, [mode, activeTab, closeDiff]);
  const autoDiffForRef = useRef<number>(-1);
  useEffect(() => {
    if (activeTab !== 'changes') return;
    if (mode === 'narrow' || !currentRepoRoot) return;
    const incoming = transferredDiff.current;
    transferredDiff.current = null;
    const restored = incoming && filesByPath.get(incoming.path);
    if (restored) {
      autoDiffForRef.current = repoRevision;
      void handleViewFileDiff(restored, restored.staged && restored.unstaged ? incoming.staged : undefined);
      return;
    }
    const current = !diffDrawer?.overlay && diffDrawer?.filePath && filesByPath.get(diffDrawer.filePath);
    if (current && autoDiffForRef.current === repoRevision) return;
    const files = panelData?.repo?.files;
    const target = current || files?.find((f) => selectedFiles.has(f.path)) || (inEditor ? files?.[0] : undefined);
    autoDiffForRef.current = repoRevision;
    if (target)
      void handleViewFileDiff(
        target,
        current && current.staged && current.unstaged ? diffDrawer?.stagedMode : undefined,
      );
    else closeDiff();
  }, [mode, activeTab, currentRepoRoot, repoRevision, selectedFiles, filesByPath, closeDiff, inEditor]);

  /**
   * Load (or extend) the commit page for a ref.
   *
   * `ref` is the full ref name to follow — a branch, a tag, or `HEAD` — and
   * `skip` moves forward on each page. A generation token discards a
   * response that arrives after the user already picked another ref, which is
   * the same stale-response bug the file diff had.
   */
  const loadHistory = useCallback(
    async (ref: string | null, limit: number, skip = 0) => {
      if (!currentRepoRoot) return;
      const seq = ++historySeqRef.current;
      setHistoryLoading(true);
      try {
        const res = await callTool('app_commit_log', {
          repoPath: currentRepoRoot,
          ...(ref ? { ref } : {}),
          limit,
          skip,
        });
        if (historySeqRef.current !== seq) return;
        const sc = res.structuredContent as { logs?: CommitLogEntry[] } | undefined;
        const page = sc?.logs ?? [];
        setOverviewEntries((previous) => (skip ? previous.concat(page) : page));
        setHasMore(page.length === limit);
      } catch (err) {
        if (historySeqRef.current !== seq) return;
        if (!skip) setOverviewEntries([]);
        setHasMore(false);
        showToast('error', err instanceof Error ? err.message : String(err));
      } finally {
        if (historySeqRef.current === seq) setHistoryLoading(false);
      }
    },
    [callTool, currentRepoRoot, showToast],
  );

  /** Load the file list + line counts for one commit. */
  const loadCommitSummary = useCallback(
    async (hash: string) => {
      if (!currentRepoRoot) return;
      const seq = ++summarySeqRef.current;
      setSummaryLoading(true);
      setSummaryError(null);
      try {
        const res = await callTool('app_commit_summary', {
          repoPath: currentRepoRoot,
          hash,
        });
        if (summarySeqRef.current !== seq) return;
        setCommitSummary(res.structuredContent as unknown as CommitSummary);
      } catch (err) {
        if (summarySeqRef.current !== seq) return;
        setCommitSummary(null);
        setSummaryError(err instanceof Error ? err.message : String(err));
      } finally {
        if (summarySeqRef.current === seq) setSummaryLoading(false);
      }
    },
    [callTool, currentRepoRoot],
  );

  const handleSelectCommit = useCallback(
    (entry: CommitLogEntry) => {
      setSelectedRef(entry.hash);
      setCommitSummary(null);
      void loadCommitSummary(entry.hash);
      // Clear a previously opened commit file so the diff pane does not keep
      // showing a file from another commit under the new commit's title.
      closeDiff();
    },
    [loadCommitSummary, closeDiff],
  );

  const handleFollowRef = (row: RefRow | null) => {
    setFollowedRef(row);
    setSelectedRef(null);
    setOverviewEntries([]);
    setHasMore(false);
    setHistoryFilter(EMPTY_HISTORY_FILTER);
  };

  const handleOpenCommitFile = useCallback(
    async (path: string, origPath?: string) => {
      if (!currentRepoRoot || !selectedRef) return;
      const hash = selectedRef;
      // Its own token: opening a file must not cancel the summary request for
      // the commit it belongs to (the two arrive independently).
      const seq = ++commitDiffSeqRef.current;
      setDiffDrawer({
        title: path,
        filePath: path,
        diffText: '',
        loading: true,
        overlay: true,
      });
      try {
        const res = await callTool('app_commit_file_diff', {
          repoPath: currentRepoRoot,
          hash,
          filePath: path,
          ...(origPath && origPath !== path ? { origPath } : {}),
        });
        if (commitDiffSeqRef.current !== seq) return;
        const sc = res.structuredContent as { diff?: string } | undefined;
        setDiffDrawer({
          title: path,
          filePath: path,
          diffText: sc?.diff ?? extractTextFromResult(res),
          loading: false,
          overlay: true,
        });
      } catch (err) {
        if (commitDiffSeqRef.current !== seq) return;
        setDiffDrawer({
          title: path,
          filePath: path,
          diffText: tRef.current.app.diffLoadFailed(err instanceof Error ? err.message : String(err)),
          loading: false,
          overlay: true,
        });
      }
    },
    [callTool, currentRepoRoot, selectedRef],
  );

  const filteredEntries = useMemo(
    () => filterHistory(overviewEntries, historyFilter),
    [overviewEntries, historyFilter],
  );
  const [actionTarget, setActionTarget] = useState<{ repo: string; hash: string } | null>(null);
  const actionCommit = useMemo(
    () => filteredEntries.find((entry) => entry.hash === selectedRef) ?? null,
    [filteredEntries, selectedRef],
  );

  const openActionDialog = useCallback(
    async (which: 'revert' | 'reset' | 'tag') => {
      if (!currentRepoRoot || !actionCommit) return;
      setActionError(null);
      const seq = ++resetSeq.current;
      setActionTarget({ repo: currentRepoRoot, hash: actionCommit.hash });
      setActionDialog(which);
      if (which !== 'reset') return;
      // Load the loss list before the user can confirm a hard reset.
      setResetPreview(null);
      setResetPreviewLoading(true);
      try {
        const res = await callTool('app_preview_reset', {
          repoPath: currentRepoRoot,
          hash: actionCommit.hash,
        });
        if (resetSeq.current !== seq) return;
        const sc = res.structuredContent as { files?: string[]; collisions?: string[] } | undefined;
        if (!Array.isArray(sc?.files) || !Array.isArray(sc.collisions))
          throw new Error(tRef.current.app.resetPreviewIncomplete);
        setResetPreview({ files: sc.files, collisions: sc.collisions });
      } catch (err) {
        if (resetSeq.current !== seq) return;
        // A preview failure must not block the dialog: soft/mixed stay safe, and
        // a hard reset keeps its confirm button disabled until a list exists.
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        if (resetSeq.current === seq) setResetPreviewLoading(false);
      }
    },
    [actionCommit, callTool, currentRepoRoot],
  );

  const closeActionDialog = useCallback(() => {
    resetSeq.current++;
    setActionTarget(null);
    setActionDialog(null);
    setActionError(null);
    setResetPreview(null);
  }, []);

  /** Shared post-write step: refresh the panel so HEAD, branch and history all
   *  reflect the new state, then reload the history page. */
  const finishHistoryAction = useCallback(
    async (successMessage: string, nextPanel?: PanelData) => {
      if (nextPanel) applyPanelPayload(nextPanel);
      showToast('success', successMessage);
      closeActionDialog();
      if (!nextPanel) await refreshState({ silent: true });
    },
    [applyPanelPayload, closeActionDialog, refreshState, showToast],
  );

  const runHistoryAction = useCallback(
    async (fn: () => Promise<{ message: string; nextPanel?: PanelData }>) => {
      if (
        !actionTarget ||
        actionTarget.repo !== lastRepoRootRef.current ||
        actionTarget.hash !== actionCommit?.hash
      )
        return;
      setActionBusy(true);
      setActionError(null);
      try {
        const { message, nextPanel } = await fn();
        if (actionTarget.repo === lastRepoRootRef.current) await finishHistoryAction(message, nextPanel);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setActionBusy(false);
      }
    },
    [actionTarget, actionCommit, finishHistoryAction],
  );

  const handleRevertCommit = useCallback(() => {
    const entry = actionCommit;
    if (!currentRepoRoot || !entry) return;
    void runHistoryAction(async () => {
      const res = await callTool('app_revert_commit', {
        repoPath: currentRepoRoot,
        hash: entry.hash,
        confirm: true,
      });
      const sc = res.structuredContent as
        { shortHash?: string; subject?: string; panelData?: PanelData } | undefined;
      return {
        message: tRef.current.app.revertedCommit(entry.shortHash, sc?.shortHash ?? '', sc?.subject ?? ''),
        nextPanel: sc?.panelData,
      };
    });
  }, [actionCommit, callTool, currentRepoRoot, runHistoryAction]);

  const handleResetCommit = useCallback(
    (mode: ResetMode) => {
      const entry = actionCommit;
      if (!currentRepoRoot || !entry) return;
      void runHistoryAction(async () => {
        const res = await callTool('app_reset_commit', {
          repoPath: currentRepoRoot,
          hash: entry.hash,
          mode,
          confirm: true,
          ...(mode === 'hard' ? { confirmHard: true } : {}),
          expectedLoss: mode === 'hard' ? resetPreview?.files : undefined,
        });
        const sc = res.structuredContent as
          { shortHash?: string; lostFiles?: string[]; panelData?: PanelData } | undefined;
        const lost = sc?.lostFiles?.length ?? 0;
        return {
          message: tRef.current.app.resetCommit(mode, sc?.shortHash ?? entry.shortHash, lost),
          nextPanel: sc?.panelData,
        };
      });
    },
    [actionCommit, callTool, currentRepoRoot, runHistoryAction, resetPreview],
  );

  const handleCreateTag = useCallback(
    (name: string, message: string) => {
      const entry = actionCommit;
      if (!currentRepoRoot || !entry) return;
      void runHistoryAction(async () => {
        const res = await callTool('app_create_tag', {
          repoPath: currentRepoRoot,
          hash: entry.hash,
          name,
          confirm: true,
          ...(message ? { message } : {}),
        });
        const sc = res.structuredContent as
          { name?: string; shortHash?: string; panelData?: PanelData } | undefined;
        return {
          message: tRef.current.app.createdTag(sc?.name ?? name, sc?.shortHash ?? entry.shortHash),
          nextPanel: sc?.panelData,
        };
      });
    },
    [actionCommit, callTool, currentRepoRoot, runHistoryAction],
  );

  const handleOpenFileInEditor = async (relPath: string) => {
    if (!currentRepoRoot) return;
    try {
      await callTool('editor.open', { repoPath: currentRepoRoot, path: relPath });
    } catch (err) {
      showToast('error', err instanceof Error ? err.message : String(err));
    }
  };

  const handleToggleFile = (filePath: string) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      if (next.has(filePath)) next.delete(filePath);
      else next.add(filePath);
      return next;
    });
  };

  /** Add or remove every path in a group/directory in one state update. */
  const applySelection = useCallback((paths: string[], select: boolean) => {
    setSelectedFiles((prev) => {
      const next = new Set(prev);
      for (const path of paths) {
        if (select) next.add(path);
        else next.delete(path);
      }
      return next;
    });
  }, []);

  const handleToggleGroup = useCallback(
    (files: GitFileEntry[], select: boolean) =>
      applySelection(
        files.map((f) => f.path),
        select,
      ),
    [applySelection],
  );
  const handleToggleDir = handleToggleGroup;

  const handleToggleGroupCollapse = useCallback((key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handleToggleDirCollapse = useCallback((key: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const handlePickView = useCallback((next: ChangeViewMode) => {
    setChangeView(next);
    try {
      window.localStorage.setItem(CHANGE_VIEW_KEY, next);
    } catch {
      // A host with storage disabled still gets the in-memory switch.
    }
  }, []);

  const handleDiscardMany = useCallback(
    (paths: string[]) => {
      if (paths.length && currentRepoRoot) setDiscardPrompt({ paths, repo: currentRepoRoot });
    },
    [currentRepoRoot],
  );

  const confirmDiscardMany = useCallback(async () => {
    if (!discardPrompt || discardPrompt.repo !== lastRepoRootRef.current || discardPrompt.repo !== currentRepoRoot)
      return;
    const { paths } = discardPrompt;
    await runPanelMutation(async () => {
      const res = await callTool('app_discard_files', {
        repoPath: currentRepoRoot,
        files: paths,
        side: 'worktree',
      });
      const sc = res.structuredContent as { panelData?: PanelData } | undefined;
      return {
        successMsg: tRef.current.app.discardedWorktree(paths.length),
        nextPanel: sc?.panelData,
      };
    });
    setDiscardPrompt(null);
  }, [callTool, currentRepoRoot, discardPrompt, runPanelMutation]);

  /** Session-group actions address the group by the key the list hands back. */
  const sessionByKey = useCallback(
    (key: string) =>
      (panelData?.sessions ?? []).find((session) => `session:${session.conversationId}` === key) ?? null,
    [panelData?.sessions],
  );

  const handleSelectOnlySessionGroup = useCallback(
    (key: string) => {
      const group = sessionByKey(key);
      if (!group) return;
      setScope('selected');
      setFocusedSessionId(group.isUnassigned ? undefined : group.conversationId);
      setSelectedFiles(new Set(group.files.map((f) => f.path)));
      setActiveTab('changes');
    },
    [sessionByKey],
  );

  const handleDraftForSessionGroup = useCallback(
    (key: string) => {
      const group = sessionByKey(key);
      if (!group) return;
      const paths = group.files.map((f) => f.path);
      const sid = group.isUnassigned ? undefined : group.conversationId;
      setScope('selected');
      setFocusedSessionId(sid);
      setSelectedFiles(new Set(paths));
      void handleFastDraft(sid, paths);
    },
    [handleFastDraft, sessionByKey],
  );

  const handleStageSessionGroup = useCallback(
    (key: string) => {
      const group = sessionByKey(key);
      if (!group) return;
      handleStageFiles(group.files.map((f) => f.path));
    },
    [handleStageFiles, sessionByKey],
  );

  // The panel payload and the log are separate requests. Every accepted
  // refresh invalidates the log, including an unchanged repo after checkout.
  useEffect(() => {
    if (activeTab !== 'overview' || !currentRepoRoot) return;
    void loadHistory(followedRef?.name ?? null, HISTORY_PAGE_SIZE);
    return () => {
      historySeqRef.current++;
    };
  }, [activeTab, currentRepoRoot, followedRef, repoRevision, loadHistory]);

  const loadNextPage = useCallback(() => {
    void loadHistory(
      followedRef?.name ?? null,
      isHistoryFiltered(historyFilter) ? 200 : HISTORY_PAGE_SIZE,
      overviewEntries.length,
    );
  }, [loadHistory, followedRef, historyFilter, overviewEntries.length]);

  useEffect(() => {
    if (
      activeTab !== 'overview' ||
      !isHistoryFiltered(historyFilter) ||
      !hasMore ||
      historyLoading ||
      filteredEntries.length
    )
      return;
    const timer = window.setTimeout(loadNextPage, 300);
    return () => window.clearTimeout(timer);
  }, [activeTab, historyFilter, hasMore, historyLoading, filteredEntries.length, loadNextPage]);

  useEffect(() => {
    if (activeTab !== 'overview') return;
    if (!filteredEntries.length) {
      summarySeqRef.current++;
      setSelectedRef(null);
      setCommitSummary(null);
      setSummaryLoading(false);
      return;
    }
    if (selectedRef && filteredEntries.some((entry) => entry.hash === selectedRef)) return;
    handleSelectCommit(filteredEntries[0]!);
  }, [activeTab, filteredEntries, selectedRef, handleSelectCommit]);

  useEffect(() => {
    if (actionTarget && (actionTarget.repo !== currentRepoRoot || actionTarget.hash !== actionCommit?.hash))
      closeActionDialog();
  }, [actionTarget, actionCommit, currentRepoRoot, closeActionDialog]);
  const locked = busy || aiGenerating || actionBusy || deleteBranchBusy;

  const diffFile = diffDrawer?.filePath ? filesByPath.get(diffDrawer.filePath) : undefined;
  const mixedDiff = !!(diffFile?.staged && diffFile.unstaged);
  const totalFiles = panelData?.repo?.files.length ?? 0;

  const repo = panelData?.repo;
  const openView = () => void runPanelMutation(async () => {
    if (!repo) return {};
    if (dirtyMessageRef.current) await flushDraftRef.current?.();
    await callTool('view.open', {
      repoPath: repo.repoRoot, branch: repo.branch, tab: activeTab,
      selected: selectedList, stagedOnly, sessionId: focusedSessionId,
      diffPath: diffDrawer?.overlay ? undefined : diffDrawer?.filePath,
      diffStaged: diffDrawer?.stagedMode,
    });
    return {};
  });
  const viewTitle = inEditor ? t.app.openSidebar : t.app.openWorkspace;
  const viewButton = (
    <button type="button" className="view-button" title={viewTitle} aria-label={viewTitle}
      onClick={openView} disabled={locked}>
      <Icon name={inEditor ? 'sidebar' : 'expand'} />
      <span>{inEditor ? t.app.openSidebar : t.app.expand}</span>
    </button>
  );
  const emptyDiffHint = mode === 'stacked' ? t.app.emptyDiffStacked : t.app.emptyDiffWide;

  const repoWarning = pickedShared ? t.changes.splitWarning : repo?.hasConflicts
    ? t.app.conflictWarning
    : repo?.isDetached
      ? t.app.detachedWarning
      : null;
  const lastCommitAt = panelData?.logs?.[0]?.date;

  const tabBody = repo && (
    <ChangesPage
      mode={mode}
      repo={repo}
      stats={panelData.stats}
      lastCommitAt={lastCommitAt}
      key={currentRepoRoot}
      activePath={diffDrawer?.filePath}
      stagedOnly={stagedOnly}
      staleDraft={staleDraft}
      onChangeScope={setScope}
      onCancelGeneration={() => {
        cancelGeneration();
        showToast('info', tRef.current.app.generationCancelled);
      }}
      groups={changeGroups}
      view={changeView}
      selectedFiles={selectedFiles}
      busy={locked}
      stageTargets={stageTargets}
      unstageTargets={unstageTargets}
      discardTargets={discardTargets}
      allDiscardTargets={allDiscardTargets}
      hasStaged={stagedFiles.length > 0}
      collapsedGroups={collapsedGroups}
      collapsedDirs={collapsedDirs}
      emptyHint={hasSessionAttribution ? t.app.emptySessionHint : undefined}
      commitMessage={commitMessage}
      selectedCount={selectedList.length}
      stagedCount={stagedFiles.length}
      generationMode={generationMode}
      commitModeLabel={commitModeLabel}
      commitRules={panelData.commitRules}
      includeTrailer={panelData.prefs.includeSessionTrailer}
      onToggleTrailer={handleToggleTrailer}
      aiGenerating={aiGenerating}
      autoCommitting={autoCommitting}
      canCommit={canCommit}
      canAmend={!panelData.repo?.isInitialCommit}
      onToggleFile={handleToggleFile}
      onToggleDir={handleToggleDir}
      onToggleGroup={handleToggleGroup}
      onViewDiff={(f) => void handleViewFileDiff(f)}
      onOpenFile={(p) => void handleOpenFileInEditor(p)}
      onStageFile={(p) => handleStageFiles([p])}
      onUnstageFile={(p) => handleUnstageFiles([p])}
      onStageDirectory={handleStageFiles}
      onDiscardFile={(path) => handleDiscardMany([path])}
      onStagePicked={() => handleStageFiles(stageTargets)}
      onStageAll={() => handleStageFiles([], true)}
      onUnstagePicked={() => handleUnstageFiles(unstageTargets)}
      onUnstageAll={() => handleUnstageFiles([], true)}
      onDiscardPicked={() => void handleDiscardMany(discardTargets)}
      onDiscardAll={() => void handleDiscardMany(allDiscardTargets)}
      onPickView={handlePickView}
      onToggleGroupCollapse={handleToggleGroupCollapse}
      onToggleDirCollapse={handleToggleDirCollapse}
      onIsolate={(key) => void previewGroup(key)}
      onSelectOnlySession={handleSelectOnlySessionGroup}
      onDraftForSession={handleDraftForSessionGroup}
      onStageGroup={handleStageSessionGroup}
      onChangeMessage={handleChangeMessage}
      onFastDraft={() => void handleFastDraft()}
      onAiGenerate={() => void handleAiGenerate()}
      onClearMessage={() => handleChangeMessage('')}
      onCommit={() => executeCommit(false)}
      onAmendCommit={() => executeCommit(true)}
    />
  );

  // The overview brings its own three columns (refs / history / commit), so it
  // does not use the changes tab's list+diff Workspace. Rendering it inside
  // that shell would give it a fourth column and a second scroll container.
  const overviewNode =
    repo && activeTab === 'overview' ? (
      <OverviewTab
        mode={overviewMode}
        key={currentRepoRoot}
        branches={panelData.branches}
        tags={panelData.tags ?? []}
        stashes={panelData.stashes}
        entries={overviewEntries}
        filter={historyFilter}
        onFilterChange={setHistoryFilter}
        selectedHash={selectedRef}
        onSelectCommit={handleSelectCommit}
        summary={commitSummary?.hash === selectedRef ? commitSummary : null}
        summaryLoading={summaryLoading}
        summaryError={summaryError}
        activeFilePath={diffDrawer?.overlay ? diffDrawer.filePath ?? null : null}
        onOpenCommitFile={(path, origPath) => void handleOpenCommitFile(path, origPath)}
        selectedRef={followedRef ? refKeyOf(followedRef) : null}
        onFollowRef={handleFollowRef}
        busy={locked || historyLoading}
        hasMore={hasMore}
        onLoadMore={loadNextPage}
        loadingMore={historyLoading}
        onCheckout={handleCheckoutBranch}
        onCreateBranch={handleCreateBranch}
        onDeleteBranch={handleRequestDeleteBranch}
        onOpenStashes={() => setStashOpen(true)}
        onRevertCommit={() => void openActionDialog('revert')}
        onResetCommit={() => void openActionDialog('reset')}
        onCreateTag={() => void openActionDialog('tag')}
      />
    ) : null;

  const chooseWorkspace = (next: string) => {
    if (next === workspaceId) { void refreshState(); return; }
    setWorkspaceId(next);
    setPanelData(null);
    setBusy(true);
  };

  const previewGroup = useCallback(async (key: string) => {
    const group = sessionByKey(key);
    if (!group || !currentRepoRoot) return;
    setBusy(true);
    try {
      const res = await callTool('git_session_preview', {repoPath: currentRepoRoot, sessionId: group.conversationId});
      const data = res.structuredContent as unknown as SessionReview;
      if (data?.token && lastRepoRootRef.current === data.repoPath) setReview({ ...data, title: group.title });
    } catch (error) {
      showToast('error', error instanceof Error ? error.message : String(error));
    } finally { setBusy(false); }
  }, [callTool, currentRepoRoot, sessionByKey, showToast]);

  const handledReview = useRef<string | null>(null);
  useEffect(() => {
    const intent = panelData?.reviewIntent;
    if (!panelData || !intent || handledReview.current === intent.id || locked) return;
    handledReview.current = intent.id;
    if (review || actionDialog || discardPrompt || deleteBranchPrompt || stashOpen) return;
    const group = panelData.sessions.find(session => session.isCurrent && !session.isUnassigned &&
      session.conversationId === intent.sessionId && session.files.length);
    if (group) void previewGroup('session:' + group.conversationId);
  }, [panelData, locked, review, actionDialog, discardPrompt, deleteBranchPrompt, stashOpen, previewGroup]);

  const confirmSession = async (message: string) => {
    if (!review) return;
    setBusy(true);
    try {
      const result = await callTool('git_session_commit', { repoPath: review.repoPath, token: review.token,
        sessionId: review.sessionId, message });
      setReview(null);
      setSelectedFiles(new Set());
      await refreshState({ silent:true });
      showToast('success', extractTextFromResult(result));
    } finally { setBusy(false); }
  };

  return (
    <LocaleContext.Provider value={locale}>
      <div className="app-shell" ref={setRootEl} data-layout={mode}>
        {repo && <div className="workspace-bar">
          <div className="workspace-picker">
            <select aria-label={t.changes.pick} value={workspaceId} disabled={locked}
              title={currentRepoRoot ?? t.changes.pick}
              onChange={event => chooseWorkspace(event.target.value)}>
              <option value="">{t.changes.follow}</option>
              {panelData.workspaces?.map(row =>
                <option key={row.id} value={row.id} title={row.path}>
                  {[...new Set([row.project, row.name, row.branch].filter(Boolean))].join(' · ')}
                </option>)}
            </select>
          </div>
          {viewButton}
          <Header
            repo={repo}
            busy={locked}
            onRefresh={() => void refreshState({ forceDraftSync: false })}
            onSync={handleSync}
          />
        </div>}

        <nav className="tabs" role="tablist" aria-label={t.app.tabsLabel}>
          {(
            [
              { id: 'overview', label: t.app.tabOverview },
              { id: 'changes', label: t.app.tabChanges },
              { id: 'settings', label: t.app.tabSettings },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={activeTab === tab.id}
              className={`tab-btn ${activeTab === tab.id ? 'active' : ''}`}
              onClick={() => setActiveTab(tab.id)}
            >
              {tab.label}
              {tab.id === 'changes' && totalFiles > 0 && <span className="tab-badge">{totalFiles}</span>}
            </button>
          ))}
        </nav>

        <div className="toast-layer">
          {toast && <FloatingNotice {...toast} onClose={() => setToast(null)} />}
          {activeTab === 'changes' && repoWarning && (
            <FloatingNotice key={`${currentRepoRoot}:${repoWarning}`} type="warn" text={repoWarning} />
          )}
          {activeTab === 'changes' && staleDraft && (
            <FloatingNotice key={currentRepoRoot} type="warn" text={t.app.staleDraftWarning} />
          )}
        </div>

        <main
          className={`main-body main-body--${mode}${
            panelData?.repo && activeTab === 'changes' ? ' main-body--changes' : ''
          }${activeTab === 'settings' ? ' main-body--settings' : ''}`}
        >
          {connected && panelData && (
            <div hidden={activeTab !== 'settings'}>
              <SettingsPage
                locale={locale}
                prefs={panelData.prefs}
                commitRules={
                  panelData.projectRules ??
                  (panelData.commitRules?.source === 'project' ? panelData.commitRules : null)
                }
                historyRules={
                  panelData.historyRules ??
                  (panelData.commitRules?.source === 'history' ? panelData.commitRules : null)
                }
                busy={locked}
                onChangeLocale={handleChangeLocale}
                onSaveSettings={handleSaveSettings}
                onListGeminiModels={async (geminiApiKey) => {
                  const reply = await callTool('app_list_gemini_models', { geminiApiKey });
                  return reply.structuredContent as unknown as GeminiCatalog;
                }}
                onTestApi={async (input) => {
                  if (input.generationMode === 'gemini') {
                    const { geminiApiKey, geminiModel } = input;
                    const reply = await callTool('app_test_gemini', { geminiApiKey, geminiModel });
                    return reply.structuredContent?.model as string | undefined;
                  } else if (input.generationMode === 'openai') {
                    const { openaiBaseUrl, openaiModel, openaiApiKey } = input;
                    await callTool('app_test_openai', { openaiBaseUrl, openaiModel, openaiApiKey });
                  } else return;
                  showToast('success', tRef.current.app.apiTestSuccess);
                }}
                onSaveError={(message) => showToast('error', message)}
              />
            </div>
          )}
          {!connected ? (
            <div className="empty-state">{t.app.connecting}</div>
          ) : activeTab === 'settings' ? null : !panelData?.repo ? (
            <section className="repo-chooser">
              <div className="repo-chooser-heading">
                <Icon name="branch" />
                <strong>{t.changes.choose}</strong>
                <button className="tool-btn" disabled={locked} aria-label={t.header.refresh}
                  title={t.header.refresh} onClick={() => void refreshState()}>
                  <Icon name="refresh" className={busy ? 'icon--spin' : undefined} />
                </button>
              </div>
              <p>{busy ? t.app.connecting : panelData?.workspaces?.length ? t.changes.chooseHint : t.changes.noLocal}</p>
              {workspaceId && <button className="btn btn-sm" onClick={() => chooseWorkspace('')}>{t.changes.follow}</button>}
              {panelData?.workspaces?.map(row =>
                <button type="button" className="repo-choice" key={row.id} disabled={locked}
                  title={row.path} onClick={() => chooseWorkspace(row.id)}>
                  <Icon name="folder" />
                  <span>
                    <strong>{row.project || row.name}</strong>
                    <small>{row.path}</small>
                  </span>
                  {row.branch && <code>{row.branch}</code>}
                  <Icon name="chevron-right" />
                </button>
              )}
            </section>
          ) : activeTab === 'overview' ? (
            overviewNode
          ) : (
          <>
            {mode === 'narrow' ? (
              /* Narrow keeps the pre-existing single column; the drawer below
                 the shell renders the diff. */
              tabBody
            ) : (
              <Workspace
                mode={mode}
                split={split}
                container={rootEl}
                diff={{
                  title: diffDrawer?.title ?? null,
                  diffText: diffDrawer?.diffText ?? '',
                  loading: diffDrawer?.loading ?? false,
                  stagedMode: diffDrawer?.stagedMode,
                  canToggleStaged: mixedDiff,
                  onToggleStaged: diffDrawer?.filePath
                    ? (nextStaged) => {
                        const target = panelData.repo?.files.find((f) => f.path === diffDrawer.filePath);
                        if (target) void handleViewFileDiff(target, nextStaged);
                      }
                    : undefined,
                  onOpenFile: diffDrawer?.filePath
                    ? () => void handleOpenFileInEditor(diffDrawer.filePath!)
                    : undefined,
                  emptyHint: emptyDiffHint,
                }}
              >
                {tabBody}
              </Workspace>
            )}
          </>
        )}
      </main>
      {review && <SessionDialog review={review} busy={busy} generationMode={generationMode}
        onCancelGeneration={cancelGeneration}
        onGenerate={async () => {
          const { draft } = await generateDraft({
            repoPath: review.repoPath, sessionId: review.sessionId, files: review.files, previewToken: review.token,
          });
          return draft.message.trim();
        }} onClose={() => setReview(null)} onConfirm={confirmSession} />}

      {chatPicker && <Modal label={t.generation.pick} onClose={cancelGeneration}>
        <div className="overlay__panel">
          <div className="overlay__header">
            <strong className="overlay__title">{t.generation.pick}</strong>
            <button type="button" className="btn btn-xs" onClick={cancelGeneration}>{t.common.cancel}</button>
          </div>
          <div className="overlay__body">
            <p className="overlay__note">{t.generation.pickNote}</p>
            {chatPicker.chats.map(chat => (
              <button key={chat.id} className="repo-choice" type="button" disabled={chat.busy}
                title={chat.title} onClick={() => chatPicker.choose(chat.id)}>
                <Icon name="sparkle" />
                <span>
                  <strong>{chat.title || chat.agent}</strong>
                  <small>{chat.agent} · {chat.id.slice(0, 8)}</small>
                </span>
                {chat.busy ? <code>{t.generation.busy}</code> : <Icon name="chevron-right" />}
              </button>
            ))}
          </div>
        </div>
      </Modal>}

      {actionDialog === 'revert' && actionCommit && actionTarget?.hash === actionCommit.hash && (
        <RevertDialog
          entry={actionCommit}
          busy={actionBusy}
          error={actionError}
          onConfirm={handleRevertCommit}
          onClose={closeActionDialog}
        />
      )}

      {actionDialog === 'reset' && actionCommit && actionTarget?.hash === actionCommit.hash && (
        <ResetDialog
          entry={actionCommit}
          busy={actionBusy}
          error={actionError}
          lostFiles={resetPreview?.files ?? null}
          collisions={resetPreview?.collisions ?? []}
          previewLoading={resetPreviewLoading}
          onConfirm={handleResetCommit}
          onClose={closeActionDialog}
        />
      )}

      {actionDialog === 'tag' && actionCommit && actionTarget?.hash === actionCommit.hash && (
        <TagDialog
          entry={actionCommit}
          busy={actionBusy}
          error={actionError}
          onCreate={handleCreateTag}
          onClose={closeActionDialog}
        />
      )}

      {discardPrompt && (
        <DiscardDialog
          paths={discardPrompt.paths}
          keepStaged={stagedFiles.length > 0}
          busy={busy}
          onConfirm={() => void confirmDiscardMany()}
          onClose={() => setDiscardPrompt(null)}
        />
      )}

      {deleteBranchPrompt && (
        <DeleteBranchDialog
          branch={deleteBranchPrompt.branch}
          busy={deleteBranchBusy}
          error={deleteBranchPrompt.error}
          requiresForce={deleteBranchPrompt.requiresForce}
          onConfirm={(force) => void handleConfirmDeleteBranch(force)}
          onClose={() => setDeleteBranchPrompt(null)}
        />
      )}

      {stashOpen && panelData?.repo && (
        <StashDialog
          stashes={panelData.stashes}
          busy={busy}
          onPush={handlePushStash}
          onPop={handlePopStash}
          onDrop={handleDropStash}
          onClose={() => setStashOpen(false)}
        />
      )}

      {/* The drawer shows in the narrow layout (where it replaces the diff
          pane) and whenever the state demands an overlay (a commit file diff
          peeked from the overview, which owns no diff pane). */}
      {diffDrawer && (mode === 'narrow' || diffDrawer.overlay) && (
        <DiffDrawer
          expandButton={!inEditor && !diffDrawer.overlay ? viewButton : undefined}
          title={diffDrawer.title}
          diffText={diffDrawer.diffText}
          loading={diffDrawer.loading}
          canToggleStaged={Boolean(diffDrawer.filePath) && !diffDrawer.overlay && mixedDiff}
          stagedMode={diffDrawer.stagedMode}
          onToggleStaged={
            diffDrawer.filePath && !diffDrawer.overlay
              ? (nextStaged) => {
                  const target = panelData?.repo?.files.find((f) => f.path === diffDrawer.filePath);
                  if (target) void handleViewFileDiff(target, nextStaged);
                }
              : undefined
          }
          onOpenFile={diffDrawer.filePath ? () => void handleOpenFileInEditor(diffDrawer.filePath!) : undefined}
          onClose={closeDiff}
        />
      )}
      </div>
    </LocaleContext.Provider>
  );
}
