import { create } from 'zustand';
import type { StoreApi, UseBoundStore } from 'zustand';
import type { CanopyClient, SessionViewModel } from '@canopy/app-core';
import type {
  RemoteControlChangedFiles,
  RemoteControlPrStatus,
} from '@canopy/protocol/remote-control/shell';
import { createClientStore } from '../create-client-store';
import { resolveActivitySectionOrder } from './section-order';

export interface ActivityState {
  readonly snapshot: SessionViewModel | null;
  readonly sectionOrderOverrides: Readonly<Record<string, readonly string[]>>;
  hydrate(snapshot: SessionViewModel | null): void;
  patch(patch: Partial<SessionViewModel>): void;
  setSectionOrder(workspaceLocalId: string, order: readonly string[]): void;
}

function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) {
      return false;
    }
  }
  return true;
}

export function selectSectionOrder(
  state: ActivityState,
  workspaceLocalId: string,
): string[] {
  const override = state.sectionOrderOverrides[workspaceLocalId];
  if (override) {
    return [...override];
  }
  const workspace = state.snapshot?.workspaces.find(
    (w) => w.localId === workspaceLocalId,
  );
  return resolveActivitySectionOrder(workspace?.activitySectionOrder);
}

export function selectChangedFiles(
  state: ActivityState,
  worktreeLocalId: string,
): RemoteControlChangedFiles | undefined {
  return state.snapshot?.changedFiles[worktreeLocalId];
}

export function selectPrStatus(
  state: ActivityState,
  worktreeLocalId: string,
): RemoteControlPrStatus | undefined {
  return state.snapshot?.prStatuses[worktreeLocalId];
}

export function selectWorktreeItems<T extends { worktreeLocalId?: string }>(
  items: readonly T[] | undefined,
  worktreeLocalId: string,
): T[] {
  return (items ?? []).filter(
    (item) => item.worktreeLocalId === worktreeLocalId,
  );
}

export function createActivityStore(
  client: CanopyClient,
): UseBoundStore<StoreApi<ActivityState>> {
  return create<ActivityState>((set) => ({
    snapshot: null,
    sectionOrderOverrides: {},

    hydrate(snapshot): void {
      set((state) => {
        if (!snapshot) {
          return { snapshot };
        }
        const overrides = { ...state.sectionOrderOverrides };
        let changed = false;
        for (const [wsId, override] of Object.entries(overrides)) {
          const workspace = snapshot.workspaces.find((w) => w.localId === wsId);
          const confirmed = resolveActivitySectionOrder(
            workspace?.activitySectionOrder,
          );
          if (sameOrder(confirmed, override)) {
            delete overrides[wsId];
            changed = true;
          }
        }
        return changed
          ? { snapshot, sectionOrderOverrides: overrides }
          : { snapshot };
      });
    },

    patch(patch): void {
      set((state) => ({
        snapshot: state.snapshot ? { ...state.snapshot, ...patch } : null,
      }));
    },

    setSectionOrder(workspaceLocalId, order): void {
      const next = resolveActivitySectionOrder(order);
      set((state) => ({
        sectionOrderOverrides: {
          ...state.sectionOrderOverrides,
          [workspaceLocalId]: next,
        },
      }));
      void client
        .command('activity.setSectionOrder', {
          workspaceLocalId,
          order: next,
        })
        .catch((): void => {});
    },
  }));
}

export const useActivityStore = createClientStore(createActivityStore);
