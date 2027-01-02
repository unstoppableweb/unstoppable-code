import { join } from 'node:path';
import type { W5WorktreeSettingsRow } from '../w5/workspace-metadata/worktree-settings';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  isSidebarItemGroupId,
  type SidebarItemGroup,
} from '@canopy/protocol/sidebar';
import { writeBotFileAtomically } from '../bots/registry-store';
import {
  createSidebarGroupRegistryReconcilers,
  type SidebarGroupWorkEntryRow,
  type SidebarGroupWorktreeRow as Row,
} from './registry-reconcile';
import {
  configureSidebarGroupSidecarStore,
  readSidebarItemGroupsEnvelope,
  withSidebarItemGroupsLock,
  writeSidebarItemGroups,
} from './sidecar-store';

export interface W5WorktreeSidebarGroups {
  affectsGroups(
    previous: W5WorktreeSettingsRow[],
    next: W5WorktreeSettingsRow[],
  ): boolean;
  hold(
    workspaceId: string,
  ): Promise<(persist?: () => Promise<void>) => Promise<void>>;
  reconcile<T extends Row>(
    workspaceId: string,
    previous: T[],
    next: T[],
    unavailable: () => never,
  ): Promise<{ rows: T[]; afterWrite?: () => Promise<void> }>;
}

export interface W5WorktreeSidebarGroupHost {
  readGroupChildBranchesWithBase(): Promise<boolean | undefined>;
  stackUnits: (rows: readonly Row[], grouped: boolean) => string[][];
  orderGroups: (state: {
    groups: SidebarItemGroup[];
    order: string[];
    pinnedIds?: ReadonlySet<string>;
  }) => SidebarItemGroup[];
  syncDirectory: (directoryPath: string) => Promise<void>;
}

export interface W5WorktreeSidebarGroupsOptions extends W5WorktreeSidebarGroupHost {
  root: string;
  appWorkspacesRoot?: string;
  readItemSortMode: (workspaceId: string) => Promise<'manual' | 'last-updated'>;
  warn: (event: string) => void;
}

export function createW5WorktreeSidebarGroups(
  options: W5WorktreeSidebarGroupsOptions,
): W5WorktreeSidebarGroups {
  configureSidebarGroupSidecarStore({
    sidecarPath: (id) =>
      join(
        isBotProjectId(id) && options.appWorkspacesRoot !== undefined
          ? options.appWorkspacesRoot
          : options.root,
        id,
        'sidebar-item-groups.json',
      ),
    writeFileAtomically: async (path, text, write) => {
      await write.beforeInstall?.();
      await writeBotFileAtomically(path, text, {
        durable: true,
        syncDirectory: options.syncDirectory,
      });
    },
    warn: options.warn,
  });
  return {
    affectsGroups(previous, next) {
      return (
        previous.length !== next.length ||
        next.some((row, index) => {
          const old = previous[index];
          return (
            !old ||
            row.uuid !== old.uuid ||
            row.pinned !== old.pinned ||
            row.hidden !== old.hidden ||
            row.branchGroupingOverride !== old.branchGroupingOverride ||
            row.branchGroupingParentWorktreeId !==
              old.branchGroupingParentWorktreeId ||
            row.trackedBaseBranch !== old.trackedBaseBranch ||
            row.trackedRepoBaseBranches !== old.trackedRepoBaseBranches
          );
        })
      );
    },
    async hold(workspaceId) {
      let unlock = (): void => undefined;
      const unlocked = new Promise<void>((resolve) => (unlock = resolve));
      let held: Promise<void> = unlocked;
      await new Promise<void>((taken, failed) => {
        held = withSidebarItemGroupsLock(workspaceId, async () => {
          taken();
          await unlocked;
        });
        held.catch(failed);
      });
      return async (persist) => {
        try {
          await persist?.();
        } catch (error) {
          options.warn(
            `sidebar_item_groups_reconcile_failed:${error instanceof Error ? error.name : 'unknown'}`,
          );
        } finally {
          unlock();
          await held;
        }
      };
    },
    async reconcile(workspaceId, previous, next, unavailable) {
      if (isBotProjectId(workspaceId)) return { rows: next };
      const grouped = await options.readGroupChildBranchesWithBase();
      if (grouped === undefined) return unavailable();
      const units = (rows: Row[]): string =>
        JSON.stringify(options.stackUnits(rows, grouped));
      const eligibilityChanged = next.some(
        (row, index) =>
          row.pinned !== previous[index]?.pinned ||
          row.hidden !== previous[index]?.hidden,
      );
      if (!eligibilityChanged && units(previous) === units(next))
        return { rows: next };
      return createSidebarGroupRegistryReconcilers<
        (typeof next)[number],
        SidebarGroupWorkEntryRow
      >({
        parseGroupId: (groupId) => {
          if (!isSidebarItemGroupId(groupId))
            throw new Error('Invalid sidebar group id');
        },
        orderGroups: options.orderGroups,
        stackUnits: options.stackUnits,
        readEnvelope: (id) => readSidebarItemGroupsEnvelope(id),
        write: (id, groups, inventory) =>
          writeSidebarItemGroups(id, groups, inventory, { locked: true }),
        readPreference: () => Promise.resolve(grouped),
        readSortMode: options.readItemSortMode,
        requireAppliedInventory: () => Promise.resolve(),
        readWorkEntries: () => Promise.resolve({ entries: [] }),
      }).worktrees(workspaceId, previous, next);
    },
  };
}
