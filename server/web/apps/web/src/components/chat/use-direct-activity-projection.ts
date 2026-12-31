'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteControlSidebarTarget } from '@/components/remote-control/remote-control-target-types';
import { isTargetAvailable } from '@/components/remote-control/remote-control-targets';
import { reportWebAppError } from '@/lib/web-app-error';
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
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000];

const ACTIVITY_SCOPES: ReadonlySet<unknown> = new Set([
  'worktree',
  'plans',
  'scripts',
  'hooks',
  'pipelines',
]);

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
  readonly request: (
    scope: unknown,
    target: Readonly<Record<string, string | undefined>> | undefined,
    refresh?: boolean,
  ) => boolean;
}

export function useDirectActivityProjection(input: {
  readonly base: RemoteControlSessionShellState | null;
  readonly selectedWorktree:
    | Extract<RemoteControlSidebarTarget, { kind: 'worktree' }>
    | undefined;
  readonly child: CanopyClient | null;
  readonly deviceId: string | null;
  readonly open: boolean;
  readonly epoch: number;
}): DirectActivityProjection {
  const { base, selectedWorktree, child, deviceId, open, epoch } = input;
  const served =
    open &&
    deviceId !== null &&
    child?.capabilities.worktreeActivityRows === true;
  const [projection, setProjection] = useState<ActivityProjection | null>(null);
  const pendingRef = useRef(
    new Map<
      string,
      { deviceId: string; epoch: number; worktree: WorktreeKey }
    >(),
  );
  const readerRef = useRef<{
    deviceId: string;
    epoch: number;
    selectedKey: string | undefined;
    read: (worktree: WorktreeKey, refresh?: boolean) => void;
  } | null>(null);

  useEffect(() => {
    if (!served || child === null || deviceId === null) {
      readerRef.current = null;
      if (!open || child !== null) pendingRef.current.clear();
      return undefined;
    }
    let cancelled = false;
    const watched = new Map<string, WorktreeKey>();
    const needsRead = new Set<string>();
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
    const slots = new Map<string, { again: boolean }>();
    const read = (worktree: WorktreeKey, attempt = 0): void => {
      const key = keyOf(worktree);
      const running = slots.get(key);
      if (running !== undefined) {
        running.again = true;
        return;
      }
      needsRead.delete(key);
      clearTimeout(timers.get(key));
      timers.delete(key);
      const slot = { again: false };
      slots.set(key, slot);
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
        .catch((error: unknown) => {
          if (cancelled || slot.again || timers.has(key)) return;
          const delay = RETRY_DELAYS_MS[attempt];
          if (delay === undefined) {
            needsRead.add(key);
            reportWebAppError(error);
          } else schedule(worktree, delay, attempt + 1);
        })
        .finally(() => {
          if (slots.get(key) === slot) slots.delete(key);
          if (slot.again && !cancelled) read(worktree);
        });
    };
    const reader = (worktree: WorktreeKey, refresh = false): void => {
      const key = keyOf(worktree);
      rememberRecentWorktree(recent, key, worktree);
      if (!refresh && watched.has(key) && !needsRead.has(key)) return;
      watched.set(key, worktree);
      read(worktree);
    };
    const schedule = (
      worktree: WorktreeKey,
      delay: number,
      attempt = 0,
    ): void => {
      const key = keyOf(worktree);
      if (timers.has(key)) return;
      timers.set(
        key,
        setTimeout(() => {
          timers.delete(key);
          if (!cancelled) read(worktree, attempt);
        }, delay),
      );
    };
    const stop = child.subscribe('worktree.activityChanged', (event) => {
      if (event.worktreeId === undefined && event.projectId === undefined) {
        for (const key of watched.keys()) {
          if (!recent.has(key)) needsRead.add(key);
        }
        for (const worktree of recent.values())
          schedule(worktree, CHANGE_REFRESH_MS);
        return;
      }
      for (const worktree of watched.values()) {
        if (
          (event.projectId === undefined ||
            event.projectId === worktree.workspaceLocalId) &&
          (event.worktreeId === undefined ||
            event.worktreeId === worktree.worktreeLocalId)
        )
          schedule(worktree, CHANGE_REFRESH_MS);
      }
    });
    readerRef.current = {
      deviceId,
      epoch,
      selectedKey: undefined,
      read: reader,
    };
    for (const pending of pendingRef.current.values()) {
      if (pending.deviceId === deviceId && pending.epoch === epoch)
        reader(pending.worktree);
    }
    pendingRef.current.clear();
    return (): void => {
      cancelled = true;
      readerRef.current = null;
      stop();
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      slots.clear();
    };
  }, [open, served, child, deviceId, epoch]);

  useEffect(() => {
    const reader = readerRef.current;
    if (!reader) return;
    if (!selectedWorktree) {
      reader.selectedKey = undefined;
      return;
    }
    const key = keyOf(selectedWorktree);
    if (reader.selectedKey === key) return;
    reader.selectedKey = undefined;
    if (!base || !isTargetAvailable(selectedWorktree, base)) return;
    reader.selectedKey = key;
    reader.read(selectedWorktree);
  }, [base, selectedWorktree, open, served, child, deviceId, epoch]);

  const request = useCallback(
    (
      scope: unknown,
      target: Readonly<Record<string, string | undefined>> | undefined,
      refresh = false,
    ): boolean => {
      const reader = readerRef.current;
      if (
        !open ||
        deviceId === null ||
        (reader !== null &&
          (reader.deviceId !== deviceId || reader.epoch !== epoch)) ||
        (child !== null && !served) ||
        !ACTIVITY_SCOPES.has(scope) ||
        target?.workspaceLocalId === undefined ||
        target.worktreeLocalId === undefined
      )
        return false;
      const worktree = {
        workspaceLocalId: target.workspaceLocalId,
        worktreeLocalId: target.worktreeLocalId,
      };
      if (reader === null)
        pendingRef.current.set(keyOf(worktree), { deviceId, epoch, worktree });
      else reader.read(worktree, refresh || scope !== 'worktree');
      return true;
    },
    [open, child, deviceId, served, epoch],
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
