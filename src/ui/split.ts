/**
 * The full-width editor gives the diff more room. Keep its horizontal
 * split separate from the sidebar and the stacked layout.
 *
 * Persisted in `localStorage` rather than the plugin store on purpose — it is
 * a pure display preference with no back-end field, and a failed write must
 * never break the panel. Every read is defensive: a corrupted or absent value
 * falls back to the default instead of throwing.
 */
import { useCallback, useLayoutEffect, useMemo, useState } from 'react';

const splitKey = (wideEditor: boolean) => wideEditor ? 'orca-git.workspaceSplit' : 'orca-git.split';
export const DEFAULT_SPLIT = 55;
export const WORKSPACE_SPLIT = 38;
export const MIN_SPLIT = 30;
export const MAX_SPLIT = 75;

export function clampSplit(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_SPLIT;
  return Math.min(MAX_SPLIT, Math.max(MIN_SPLIT, value));
}

export function readSplit(wideEditor = false): number {
  const fallback = wideEditor ? WORKSPACE_SPLIT : DEFAULT_SPLIT;
  try {
    const raw = window.localStorage.getItem(splitKey(wideEditor));
    const parsed = Number.parseFloat(raw ?? '');
    return Number.isFinite(parsed) ? clampSplit(parsed) : fallback;
  } catch {
    // Private mode, disabled storage, or a non-browser test environment.
    return fallback;
  }
}

function writeSplit(value: number, wideEditor: boolean): void {
  try {
    window.localStorage.setItem(splitKey(wideEditor), String(value));
  } catch {
    // A display preference that cannot be persisted is not an error worth a
    // toast: the value still applies for this session.
  }
}

export interface SplitController {
  /** Percentage of the container given to the list pane. */
  split: number;
  setSplit: (next: number) => void;
  /** Return to the current layout's default on double-click. */
  resetSplit: () => void;
}

export function useSplit(wideEditor = false): SplitController {
  // Memoised: the handle's drag callbacks depend on this object, and a fresh
  // object each render invalidated them mid-drag (the effect below the
  // listeners then tore the drag down on the very next pointermove).
  const [split, setSplitState] = useState<number>(DEFAULT_SPLIT);

  useLayoutEffect(() => {
    setSplitState(readSplit(wideEditor));
  }, [wideEditor]);

  const setSplit = useCallback((next: number) => {
    const clamped = clampSplit(next);
    setSplitState(clamped);
    writeSplit(clamped, wideEditor);
  }, [wideEditor]);

  const resetSplit = useCallback(() => {
    setSplit(wideEditor ? WORKSPACE_SPLIT : DEFAULT_SPLIT);
  }, [setSplit, wideEditor]);

  return useMemo(() => ({ split, setSplit, resetSplit }), [split, setSplit, resetSplit]);
}

/**
 * New ratio for a pointer position inside the container.
 *
 * `direction` names how the two panes are laid out, which decides the axis the
 * divider moves along:
 *
 *   'row'     panes side by side, divider moves horizontally → ratio from x
 *   'column'  panes stacked,       divider moves vertically   → ratio from y
 */
export function splitFromPointer(
  direction: 'row' | 'column',
  clientX: number,
  clientY: number,
  rect: { left: number; top: number; width: number; height: number },
): number {
  if (direction === 'row') {
    if (rect.width <= 0) return DEFAULT_SPLIT;
    return clampSplit(((clientX - rect.left) / rect.width) * 100);
  }
  if (rect.height <= 0) return DEFAULT_SPLIT;
  return clampSplit(((clientY - rect.top) / rect.height) * 100);
}
