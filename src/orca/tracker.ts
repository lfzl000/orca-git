import path from 'node:path';
import { capture, toolScope, type ToolScope, type TrackedSnapshot } from '../hook/index.js';
import { getRepoStatus } from '../shared/git.js';
import type { PluginStore } from '../shared/store.js';

export interface ToolEvent {
  phase: 'before' | 'after';
  repo: string;
  sessionId: string;
  toolName: string;
  callId?: string;
  terminalId?: string;
  cwd?: string;
  args?: unknown;
  title?: string;
  error?: boolean;
}

interface PendingTool {
  sessionId: string;
  toolName: string;
  callId?: string;
  terminalId?: string;
  scope: ToolScope;
  startedAt: number;
  ambiguous?: boolean;
}

interface TrackingSnapshot extends TrackedSnapshot {
  pendingTools?: PendingTool[];
}

const MAX_TOOL_AGE = 5 * 60_000;

export function validSession(id: string) {
  return Boolean(id && id.trim() === id && id !== 'unassigned' && !Object.hasOwn(Object.prototype, id) &&
    id.length <= 512 && !/[\0\r\n]/.test(id));
}

function pendingTools(snapshot: TrackingSnapshot): PendingTool[] {
  return (snapshot.pendingTools ?? []).filter(item => Date.now() - item.startedAt < MAX_TOOL_AGE);
}

export function hasPendingTools(snapshot: TrackingSnapshot) {
  return pendingTools(snapshot).length > 0;
}

// Pair inside the same repository lock as the snapshots. Orca may deliver
// events to different plugin instances, and a host restart can drop an after.
// Never claim changes from overlapping calls or a missing/mismatched pair.
export async function trackTool(store: PluginStore, event: ToolEvent): Promise<void> {
  const startedAt = Date.now();
  const { repo, toolName, callId, terminalId } = event;
  if (!path.isAbsolute(repo) || !toolName) return;
  // An anonymous writer may overlap another session's command. Observe it to
  // invalidate ambiguous intervals, but never assign it files.
  const sessionId = validSession(event.sessionId) ? event.sessionId : '';
  const cwd = event.cwd && path.isAbsolute(event.cwd) ? event.cwd : repo;
  const scope = toolScope(repo, cwd, toolName, event.args);
  if (scope.kind === 'ignore') return;
  await store.withRepoLock(repo, async () => {
    const previous: TrackingSnapshot = store.getSnapshot(repo);
    const pending = pendingTools(previous);
    let trusted: PendingTool | undefined;
    if (event.phase === 'before') {
      if (pending.length) for (const item of pending) item.ambiguous = true;
      pending.push({ sessionId, toolName, callId, terminalId, scope, startedAt, ambiguous: pending.length > 0 });
    } else {
      const index = pending.findIndex(item => item.toolName === toolName && item.callId === callId &&
        (terminalId && item.terminalId ? item.terminalId === terminalId : item.sessionId === sessionId));
      if (index >= 0) {
        const [match] = pending.splice(index, 1);
        if (match.sessionId === sessionId && match.terminalId === terminalId &&
            !event.error && !match.ambiguous && !pending.length) trusted = match;
      }
      // This also handles unmatched completions, which prove that our view
      // of any other active writer is incomplete.
      for (const item of pending) item.ambiguous = true;
    }

    const status = await getRepoStatus(repo);
    const { snapshot, changed, sameBase } = await capture(
      repo, status, previous, trusted?.sessionId, trusted?.scope,
    );
    // Orca proceeds after 2 seconds even for blocking hooks. An unusually
    // slow baseline is too late to trust, regardless of how the call ends.
    if (event.phase === 'before' && Date.now() - startedAt >= 1500) {
      for (const item of pending) item.ambiguous = true;
    }
    const next: TrackingSnapshot = { ...snapshot, pendingTools: pending };
    store.saveSnapshot(repo, next);
    // A checkout or external commit invalidates ownership until new edits
    // can be attributed against the new base.
    const dirty = new Set(sameBase ? status.files.map(file => file.path) : []);
    store.pruneCleanSessionFiles(repo, dirty);
    if (changed.length) store.recordSessionFiles(repo, sessionId, changed, { toolName, title: event.title });
  });
}
