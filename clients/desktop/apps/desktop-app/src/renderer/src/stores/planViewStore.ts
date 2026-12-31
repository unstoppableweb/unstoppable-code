import { create } from 'zustand';
import type { PlanCommentThread } from '@canopy/desktop-shared/types';
import type { DiagramNodeRevealRequest } from '@/components/plan-explore/PlanVisualizerPanel';

export type PlanViewInnerTab = 'document' | 'diagram';

export type PlanDiagramKind = DiagramNodeRevealRequest['diagramKind'];

export interface PlanViewTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly planId: string;
}

export interface DeferredThreadsSource {
  readonly incoming: PlanCommentThread[] | undefined;
}

export interface PlanViewEntry {
  refs: number;
  threadsSynced: boolean;
  threadsSource: PlanCommentThread[] | undefined;
  threads: PlanCommentThread[];
  pendingSaves: number;
  deferredSource: DeferredThreadsSource | null;
  saveFailed: boolean;
  submitting: boolean;
  innerTab: PlanViewInnerTab;
  diagramReveal: DiagramNodeRevealRequest | null;
}

export interface PlanViewState {
  entries: Record<string, PlanViewEntry>;
  acquire: (key: string) => void;
  release: (key: string) => void;
  syncPersistedThreads: (
    key: string,
    incoming: PlanCommentThread[] | undefined,
  ) => void;
  mutateThreads: (
    key: string,
    target: PlanViewTarget,
    updater: (current: PlanCommentThread[]) => PlanCommentThread[],
  ) => void;
  beginSubmit: (key: string) => boolean;
  endSubmit: (key: string) => void;
  setInnerTab: (key: string, tab: PlanViewInnerTab) => void;
  requestDiagramReveal: (
    key: string,
    diagramKind: PlanDiagramKind,
    nodeId: string,
  ) => void;
}

export function planViewKey(
  projectId: string,
  worktreeId: string,
  planId: string,
): string {
  return JSON.stringify([projectId, worktreeId, planId]);
}

let lastDiagramRevealId = 0;

function createEntry(): PlanViewEntry {
  return {
    refs: 0,
    threadsSynced: false,
    threadsSource: undefined,
    threads: [],
    pendingSaves: 0,
    deferredSource: null,
    saveFailed: false,
    submitting: false,
    innerTab: 'document',
    diagramReveal: null,
  };
}

type CommentSaveOutcome =
  | { readonly status: 'saved'; readonly persisted: PlanCommentThread[] | null }
  | { readonly status: 'failed' };

function settleCommentSave(
  entry: PlanViewEntry,
  outcome: CommentSaveOutcome,
): PlanViewEntry | null {
  if (entry.refs <= 1) {
    return null;
  }
  const refs = entry.refs - 1;
  const saveFailed = entry.saveFailed || outcome.status === 'failed';
  if (entry.pendingSaves > 1) {
    return {
      ...entry,
      refs,
      pendingSaves: entry.pendingSaves - 1,
      saveFailed,
    };
  }
  const deferred = entry.deferredSource;
  const settled: PlanViewEntry = {
    ...entry,
    refs,
    pendingSaves: 0,
    deferredSource: null,
    saveFailed: false,
    threadsSource: deferred === null ? entry.threadsSource : deferred.incoming,
  };
  if (saveFailed) {
    return settled;
  }
  if (outcome.status === 'saved' && outcome.persisted !== null) {
    return { ...settled, threads: outcome.persisted };
  }
  return deferred === null
    ? settled
    : { ...settled, threads: deferred.incoming ?? [] };
}

function withEntry(
  entries: Record<string, PlanViewEntry>,
  key: string,
  entry: PlanViewEntry,
): Record<string, PlanViewEntry> {
  return { ...entries, [key]: entry };
}

function withoutEntry(
  entries: Record<string, PlanViewEntry>,
  key: string,
): Record<string, PlanViewEntry> {
  const next = { ...entries };
  delete next[key];
  return next;
}

export const usePlanViewStore = create<PlanViewState>((set, get) => ({
  entries: {},

  acquire: (key): void => {
    set((state) => {
      const entry = state.entries[key] ?? createEntry();
      return {
        entries: withEntry(state.entries, key, {
          ...entry,
          refs: entry.refs + 1,
        }),
      };
    });
  },

  release: (key): void => {
    set((state) => {
      const entry = state.entries[key];
      if (!entry) {
        return state;
      }
      if (entry.refs <= 1) {
        return { entries: withoutEntry(state.entries, key) };
      }
      return {
        entries: withEntry(state.entries, key, {
          ...entry,
          refs: entry.refs - 1,
        }),
      };
    });
  },

  syncPersistedThreads: (key, incoming): void => {
    set((state) => {
      const entry = state.entries[key];
      if (!entry || (entry.threadsSynced && entry.threadsSource === incoming)) {
        return state;
      }
      if (entry.pendingSaves > 0) {
        const deferred = entry.deferredSource;
        if (deferred !== null && deferred.incoming === incoming) {
          return state;
        }
        return {
          entries: withEntry(state.entries, key, {
            ...entry,
            deferredSource: { incoming },
          }),
        };
      }
      return {
        entries: withEntry(state.entries, key, {
          ...entry,
          threadsSynced: true,
          threadsSource: incoming,
          threads: incoming ?? [],
        }),
      };
    });
  },

  mutateThreads: (key, target, updater): void => {
    const entry = get().entries[key];
    if (!entry?.threadsSynced) {
      return;
    }
    const next = updater(entry.threads);
    if (next === entry.threads) {
      return;
    }
    set((state) => {
      const current = state.entries[key];
      return current
        ? {
            entries: withEntry(state.entries, key, {
              ...current,
              refs: current.refs + 1,
              pendingSaves: current.pendingSaves + 1,
              threads: next,
            }),
          }
        : state;
    });
    const settle = (outcome: CommentSaveOutcome): void => {
      set((state) => {
        const current = state.entries[key];
        if (!current) {
          return state;
        }
        const settled = settleCommentSave(current, outcome);
        return {
          entries:
            settled === null
              ? withoutEntry(state.entries, key)
              : withEntry(state.entries, key, settled),
        };
      });
    };
    const saved = window.api.activity.plans.saveComments({
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      planId: target.planId,
      commentThreads: next,
    });
    void Promise.resolve(saved).then(
      (plan) => {
        settle({
          status: 'saved',
          persisted: plan ? (plan.commentThreads ?? []) : null,
        });
      },
      () => {
        settle({ status: 'failed' });
      },
    );
  },

  beginSubmit: (key): boolean => {
    const entry = get().entries[key];
    if (!entry || entry.submitting) {
      return false;
    }
    set((state) => {
      const current = state.entries[key];
      return current
        ? {
            entries: withEntry(state.entries, key, {
              ...current,
              submitting: true,
            }),
          }
        : state;
    });
    return true;
  },

  endSubmit: (key): void => {
    set((state) => {
      const entry = state.entries[key];
      if (!entry?.submitting) {
        return state;
      }
      return {
        entries: withEntry(state.entries, key, {
          ...entry,
          submitting: false,
        }),
      };
    });
  },

  setInnerTab: (key, tab): void => {
    set((state) => {
      const entry = state.entries[key];
      if (!entry || entry.innerTab === tab) {
        return state;
      }
      return {
        entries: withEntry(state.entries, key, { ...entry, innerTab: tab }),
      };
    });
  },

  requestDiagramReveal: (key, diagramKind, nodeId): void => {
    if (!get().entries[key]) {
      return;
    }
    lastDiagramRevealId += 1;
    const diagramReveal: DiagramNodeRevealRequest = {
      requestId: lastDiagramRevealId,
      diagramKind,
      nodeId,
    };
    set((state) => {
      const entry = state.entries[key];
      return entry
        ? {
            entries: withEntry(state.entries, key, { ...entry, diagramReveal }),
          }
        : state;
    });
  },
}));
