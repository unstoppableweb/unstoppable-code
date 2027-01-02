import { useCallback, useEffect, useRef, useState } from 'react';
import type { WorkflowRunRow } from '@canopy/ui-app/workflows';
import { automationRunKey } from '@/lib/workflows/run-feed';
import { useNavigationStore } from '@/stores/navigationStore';

export function useRequestedAutomationRun(
  isListed: (activityId: string) => boolean,
): { readonly activityId: string; readonly runId: string } | undefined {
  return useNavigationStore((state) => {
    const focus = state.pendingAutomationRunFocus;
    return focus && isListed(focus.activityId) ? focus : undefined;
  });
}

export interface AutomationRunHighlightOptions {
  readonly runId: string | undefined;
  readonly rows: readonly WorkflowRunRow[];
  readonly feedBusy: boolean;
  readonly hasMore: boolean;
  readonly dialogAnchorRef: (node: HTMLDivElement | null) => void;
}

export function useAutomationRunHighlight({
  runId,
  rows,
  feedBusy,
  hasMore,
  dialogAnchorRef,
}: AutomationRunHighlightOptions): {
  readonly highlightedKey: string | null;
  readonly setSectionRef: (node: HTMLDivElement | null) => void;
} {
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null);
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const setSectionRef = useCallback(
    (node: HTMLDivElement | null): void => {
      sectionRef.current = node;
      dialogAnchorRef(node);
    },
    [dialogAnchorRef],
  );
  useEffect(() => {
    if (runId === undefined) return;
    const key = automationRunKey(runId);
    const listed = rows.some((row) => row.key === key);
    const historySettled = !feedBusy && !hasMore;
    if (!listed && !historySettled) return;
    if (!listed) {
      useNavigationStore.getState().consumeAutomationRunFocus();
      return;
    }
    if (highlightedKey !== key) {
      setHighlightedKey(key);
      return;
    }
    const row = Array.from(
      sectionRef.current?.querySelectorAll<HTMLElement>('[data-run-key]') ?? [],
    ).find((candidate) => candidate.dataset.runKey === key);
    if (!row) return;
    useNavigationStore.getState().consumeAutomationRunFocus();
    row.scrollIntoView?.({ block: 'nearest' });
    row.focus({ preventScroll: true });
  }, [feedBusy, runId, hasMore, highlightedKey, rows]);
  return { highlightedKey, setSectionRef };
}
