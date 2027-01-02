import { create } from 'zustand';
import type { WorkspaceReadinessIssue } from '@canopy/desktop-shared/types';
import {
  WORKSPACE_READINESS_LAUNCHES_STORAGE_KEY,
  isSameLaunchedReadinessFix,
  launchedReadinessFixKey,
  launchedReadinessFixesForTarget,
  parseLaunchedReadinessFixes,
  resolvedLaunchedReadinessFixes,
  serializeLaunchedReadinessFixes,
  type LaunchedReadinessFix,
  type LaunchedReadinessFixes,
  type WorkspaceReadinessLaunchResolution,
  type WorkspaceReadinessLaunchResolver,
} from '@/lib/workspaceReadinessLaunches';

function readLaunches(
  fallback: LaunchedReadinessFixes = {},
): LaunchedReadinessFixes {
  try {
    return parseLaunchedReadinessFixes(
      window.localStorage.getItem(WORKSPACE_READINESS_LAUNCHES_STORAGE_KEY),
    );
  } catch {
    return fallback;
  }
}

function writeLaunches(records: LaunchedReadinessFixes): void {
  try {
    window.localStorage.setItem(
      WORKSPACE_READINESS_LAUNCHES_STORAGE_KEY,
      serializeLaunchedReadinessFixes(records),
    );
  } catch {}
}

type KeySet = Readonly<Record<string, true>>;

function withoutKeys(source: KeySet, keys: readonly string[]): KeySet {
  if (!keys.some((key) => source[key])) return source;
  const next: Record<string, true> = { ...source };
  for (const key of keys) delete next[key];
  return next;
}

function withKey(source: KeySet, key: string, present: boolean): KeySet {
  if (Boolean(source[key]) === present) return source;
  return present ? { ...source, [key]: true } : withoutKeys(source, [key]);
}

interface WorkspaceReadinessLaunchState {
  readonly records: LaunchedReadinessFixes;
  readonly pendingSendKeys: KeySet;
  readonly failedSendKeys: KeySet;
  readonly recordLaunch: (record: LaunchedReadinessFix) => void;
  readonly removeLaunches: (records: readonly LaunchedReadinessFix[]) => void;
  readonly setSendPending: (key: string, pending: boolean) => void;
  readonly setSendFailed: (key: string, failed: boolean) => void;
  readonly hydrate: () => void;
}

export const useWorkspaceReadinessLaunchStore =
  create<WorkspaceReadinessLaunchState>((set) => ({
    records: readLaunches(),
    pendingSendKeys: {},
    failedSendKeys: {},
    recordLaunch: (record): void =>
      set((state) => {
        const key = launchedReadinessFixKey(record);
        const records = { ...state.records, [key]: record };
        writeLaunches(records);
        return {
          records,
          failedSendKeys: withoutKeys(state.failedSendKeys, [key]),
        };
      }),
    removeLaunches: (targets): void =>
      set((state) => {
        const removed: string[] = [];
        for (const target of targets) {
          const key = launchedReadinessFixKey(target);
          const current = state.records[key];
          if (current && isSameLaunchedReadinessFix(current, target)) {
            removed.push(key);
          }
        }
        if (removed.length === 0) return state;
        const records: Record<string, LaunchedReadinessFix> = {
          ...state.records,
        };
        for (const key of removed) delete records[key];
        writeLaunches(records);
        return {
          records,
          pendingSendKeys: withoutKeys(state.pendingSendKeys, removed),
          failedSendKeys: withoutKeys(state.failedSendKeys, removed),
        };
      }),
    setSendPending: (key, pending): void =>
      set((state) => {
        const pendingSendKeys = withKey(state.pendingSendKeys, key, pending);
        return pendingSendKeys === state.pendingSendKeys
          ? state
          : { pendingSendKeys };
      }),
    setSendFailed: (key, failed): void =>
      set((state) => {
        const failedSendKeys = withKey(state.failedSendKeys, key, failed);
        return failedSendKeys === state.failedSendKeys
          ? state
          : { failedSendKeys };
      }),
    hydrate: (): void =>
      set((state) => ({ records: readLaunches(state.records) })),
  }));

export function snapshotWorkspaceReadinessLaunches(
  workspaceId: string,
  baseWorktreeId: string | undefined,
  resolver?: WorkspaceReadinessLaunchResolver,
): LaunchedReadinessFix[] {
  return launchedReadinessFixesForTarget(
    useWorkspaceReadinessLaunchStore.getState().records,
    workspaceId,
    baseWorktreeId,
    resolver,
  );
}

export function pruneResolvedWorkspaceReadinessLaunches(
  snapshot: readonly LaunchedReadinessFix[],
  reportedIssues: readonly WorkspaceReadinessIssue[],
  complete: boolean | undefined,
): void {
  if (complete !== true) return;
  const resolved = resolvedLaunchedReadinessFixes(snapshot, reportedIssues);
  if (resolved.length > 0) {
    useWorkspaceReadinessLaunchStore.getState().removeLaunches(resolved);
  }
}

export function selectWorkspaceReadinessLaunch(
  state: Pick<WorkspaceReadinessLaunchState, 'records'>,
  workspaceId: string,
  baseWorktreeId: string | undefined,
  issueKey: string,
  resolver: WorkspaceReadinessLaunchResolver,
): WorkspaceReadinessLaunchResolution | undefined {
  return resolver.findForTarget(
    state.records,
    workspaceId,
    baseWorktreeId,
    issueKey,
  );
}
