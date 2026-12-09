'use client';

// ---------------------------------------------------------------------------
// A directly controlled computer's plan, script, hook, pipeline and summary
// rows (CAN-5985).
//
// The web panels read those rows from the shell state (`plans`, `pipelines`,
// `pipelineRuns`, `hookDescriptors`, `hookRuns`, `scriptDescriptors`,
// `scriptRuns`, `worktreeSummaries`). A Portal session fills them from its
// worktree snapshot and event stream. Here, when the worktree view asks for a
// worktree (`portal.state.request` scope `worktree`, or one panel's scope),
// the computer's own client reads that worktree's rows (`worktree.activity`:
// the entity envelopes Portal's snapshot carries, built by the same readers)
// and they are applied with Portal's own entity projection, so each panel
// lists the rows a Portal session would.
//
// One `worktree.activityChanged` subscription per session re-reads a worktree
// asked for when the computer announces a change to it (a pipeline run, a
// plan, a hook or script run, the summary) or this client made one (a log
// read, a hook pause), at most once a second, with one read of a worktree at
// a time. The shell asks for every listed worktree's scripts and pipelines,
// so a change that names neither a project nor a worktree re-reads only the
// few asked for most recently. Nothing is kept across a reconnect: every opening is its own
// epoch.
// ---------------------------------------------------------------------------

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CanopyClient } from '@canopy/app-core';
import {
  applyRemoteControlEntity,
  emptyRemoteControlShellState,
  type RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import {
  rememberRecentWorktree,
  WORKTREE_READ_TIMEOUT_MS,
  withReadTimeout,
} from '@/lib/remote-control-direct/computer-refresh';

const CHANGE_REFRESH_MS = 1_000;

/** Panel scopes a state request may name for one worktree. */
const ACTIVITY_SCOPES: ReadonlySet<unknown> = new Set([
  'worktree',
  'plans',
  'scripts',
  'hooks',
  'pipelines',
]);

/** The shell state rows this projection owns, for one worktree. */
type ActivityRows = Pick<
  RemoteControlSessionShellState,
  | 'plans'
  | 'pipelines'
  | 'pipelineRuns'
  | 'hookDescriptors'
  | 'hookRuns'
  | 'scriptDescriptors'
  | 'scriptRuns'
  | 'worktreeSummaries'
>;

interface WorktreeKey {
  readonly workspaceLocalId: string;
  readonly worktreeLocalId: string;
}

interface ActivityProjection {
  readonly child: CanopyClient;
  readonly epoch: number;
  /** Each requested worktree and its rows, by `workspace|worktree`. */
  readonly rows: Readonly<
    Record<
      string,
      { readonly worktree: WorktreeKey; readonly rows: ActivityRows }
    >
  >;
}

function keyOf(worktree: WorktreeKey): string {
  return `${worktree.workspaceLocalId}|${worktree.worktreeLocalId}`;
}

function rowsOf(state: RemoteControlSessionShellState): ActivityRows {
  return {
    plans: state.plans,
    pipelines: state.pipelines,
    pipelineRuns: state.pipelineRuns,
    hookDescriptors: state.hookDescriptors,
    hookRuns: state.hookRuns,
    scriptDescriptors: state.scriptDescriptors,
    scriptRuns: state.scriptRuns,
    worktreeSummaries: state.worktreeSummaries,
  };
}

/** Whether a row belongs to a worktree whose rows this projection owns. */
function ownedBy(
  row: {
    readonly workspaceLocalId?: string;
    readonly worktreeLocalId?: string;
  },
  owned: readonly WorktreeKey[],
): boolean {
  for (const worktree of owned) {
    if (
      row.worktreeLocalId === worktree.worktreeLocalId &&
      (row.workspaceLocalId === undefined ||
        row.workspaceLocalId === worktree.workspaceLocalId)
    )
      return true;
  }
  return false;
}

export interface DirectActivityProjection {
  readonly project: (
    state: RemoteControlSessionShellState | null,
  ) => RemoteControlSessionShellState | null;
  /**
   * Serves a worktree (or one panel's) state request; returns whether it
   * did. The worktree's rows land in the projected state once read.
   */
  readonly request: (
    scope: unknown,
    target: Readonly<Record<string, string | undefined>> | undefined,
  ) => boolean;
}

export function useDirectActivityProjection(input: {
  readonly child: CanopyClient | null;
  readonly open: boolean;
  readonly epoch: number;
}): DirectActivityProjection {
  const { child, open, epoch } = input;
  const served =
    open && child !== null && child.capabilities.worktreeActivityRows === true;
  const [projection, setProjection] = useState<ActivityProjection | null>(null);
  const readerRef = useRef<((worktree: WorktreeKey) => void) | null>(null);

  useEffect(() => {
    if (!served || child === null) {
      readerRef.current = null;
      return undefined;
    }
    let cancelled = false;
    const watched = new Map<string, WorktreeKey>();
    const recent = new Map<string, WorktreeKey>();
    const timers = new Map<string, ReturnType<typeof setTimeout>>();
    const readRows = async (worktree: WorktreeKey): Promise<ActivityRows> => {
      const { entities } = await child.query('worktree.activity', {
        projectId: worktree.workspaceLocalId,
        worktreeId: worktree.worktreeLocalId,
      });
      return rowsOf(
        entities.reduce(
          (state, entity) => applyRemoteControlEntity(state, entity),
          emptyRemoteControlShellState('active'),
        ),
      );
    };
    // One read of a worktree at a time: a read asked for while one runs
    // starts once it settles, so the latest change is still read.
    const slots = new Map<string, { again: boolean }>();
    const read = (worktree: WorktreeKey): void => {
      const key = keyOf(worktree);
      const running = slots.get(key);
      if (running !== undefined) {
        running.again = true;
        return;
      }
      const slot = { again: false };
      slots.set(key, slot);
      // A read that times out frees the slot, and its late result is
      // dropped so it can never replace a newer read's rows.
      void withReadTimeout(readRows(worktree), WORKTREE_READ_TIMEOUT_MS)
        .then((rows) => {
          if (cancelled) return;
          setProjection((current) => ({
            child,
            epoch,
            rows: {
              ...(current !== null &&
              current.child === child &&
              current.epoch === epoch
                ? current.rows
                : {}),
              [key]: { worktree, rows },
            },
          }));
        })
        .catch(() => undefined)
        .finally(() => {
          if (slots.get(key) === slot) slots.delete(key);
          if (slot.again && !cancelled) read(worktree);
        });
    };
    const reader = (worktree: WorktreeKey): void => {
      watched.set(keyOf(worktree), worktree);
      rememberRecentWorktree(recent, keyOf(worktree), worktree);
      read(worktree);
    };
    const refreshSoon = (worktree: WorktreeKey): void => {
      const key = keyOf(worktree);
      if (timers.has(key)) return;
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          if (!cancelled) read(worktree);
        }, CHANGE_REFRESH_MS),
      );
    };
    const stop = child.subscribe('worktree.activityChanged', (event) => {
      // A notice that names a project re-reads that project's watched
      // worktrees; one that names nothing re-reads only the recent few.
      const candidates =
        event.worktreeId === undefined && event.projectId === undefined
          ? recent
          : watched;
      for (const worktree of candidates.values()) {
        if (
          (event.projectId === undefined ||
            event.projectId === worktree.workspaceLocalId) &&
          (event.worktreeId === undefined ||
            event.worktreeId === worktree.worktreeLocalId)
        )
          refreshSoon(worktree);
      }
    });
    readerRef.current = reader;
    return (): void => {
      cancelled = true;
      readerRef.current = null;
      stop();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      slots.clear();
    };
  }, [served, child, epoch]);

  const request = useCallback(
    (
      scope: unknown,
      target: Readonly<Record<string, string | undefined>> | undefined,
    ): boolean => {
      const reader = readerRef.current;
      if (
        reader === null ||
        !ACTIVITY_SCOPES.has(scope) ||
        target?.workspaceLocalId === undefined ||
        target.worktreeLocalId === undefined
      )
        return false;
      reader({
        workspaceLocalId: target.workspaceLocalId,
        worktreeLocalId: target.worktreeLocalId,
      });
      return true;
    },
    [],
  );

  const project = useCallback(
    (
      state: RemoteControlSessionShellState | null,
    ): RemoteControlSessionShellState | null => {
      if (
        state === null ||
        !served ||
        projection === null ||
        projection.child !== child ||
        projection.epoch !== epoch
      )
        return state;
      const entries = Object.values(projection.rows);
      const owned = entries.map((entry) => entry.worktree);
      const rows = entries.map((entry) => entry.rows);
      const keep = <
        T extends { workspaceLocalId?: string; worktreeLocalId?: string },
      >(
        list: readonly T[],
      ): T[] => list.filter((row) => !ownedBy(row, owned));
      return {
        ...state,
        plans: [...keep(state.plans), ...rows.flatMap((r) => r.plans)],
        pipelines: [
          ...keep(state.pipelines),
          ...rows.flatMap((r) => r.pipelines),
        ],
        pipelineRuns: [
          ...keep(state.pipelineRuns),
          ...rows.flatMap((r) => r.pipelineRuns),
        ],
        hookDescriptors: [
          ...keep(state.hookDescriptors),
          ...rows.flatMap((r) => r.hookDescriptors),
        ],
        hookRuns: [...keep(state.hookRuns), ...rows.flatMap((r) => r.hookRuns)],
        scriptDescriptors: [
          ...keep(state.scriptDescriptors),
          ...rows.flatMap((r) => r.scriptDescriptors),
        ],
        scriptRuns: [
          ...keep(state.scriptRuns),
          ...rows.flatMap((r) => r.scriptRuns),
        ],
        worktreeSummaries: [
          ...keep(state.worktreeSummaries),
          ...rows.flatMap((r) => r.worktreeSummaries),
        ],
      };
    },
    [served, projection, child, epoch],
  );

  return useMemo(() => ({ project, request }), [project, request]);
}
