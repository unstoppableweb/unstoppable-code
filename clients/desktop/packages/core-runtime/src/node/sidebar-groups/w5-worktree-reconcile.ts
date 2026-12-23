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

/*
 * CAN-9912 (Ruling 14:12 Q2/Q4): the daemon's settings editor
 * reconciles membership, branch stacks and order under the sidecar lock.
 */

export interface W5WorktreeSidebarGroups {
  /** Ignore metadata-only edits, including activity stamps. */
  affectsGroups(
    previous: W5WorktreeSettingsRow[],
    next: W5WorktreeSettingsRow[],
  ): boolean;
  /** Takes the sidecar's lock; release runs (and logs a failed) write, then unlocks. */
  hold(
    workspaceId: string,
  ): Promise<(persist?: () => Promise<void>) => Promise<void>>;
  /** The rows and any sidecar write due after the list commits. */
  reconcile<T extends Row>(
    workspaceId: string,
    previous: T[],
    next: T[],
    unavailable: () => never,
  ): Promise<{ rows: T[]; afterWrite?: () => Promise<void> }>;
}

/** What the daemon host supplies (its desktop-shared pure helpers). */
export interface W5WorktreeSidebarGroupHost {
  /** `groupChildBranchesWithBase`; `undefined` when it can't be read. */
  readGroupChildBranchesWithBase(): Promise<boolean | undefined>;
  stackUnits: (rows: readonly Row[], grouped: boolean) => string[][];
  orderGroups: (state: {
    groups: SidebarItemGroup[];
    order: string[];
    pinnedIds?: ReadonlySet<string>;
  }) => SidebarItemGroup[];
}

export interface W5WorktreeSidebarGroupsOptions extends W5WorktreeSidebarGroupHost {
  /** The W5 root (`<data>/workspaces`); a sidecar sits beside its list. */
  root: string;
  /** `<data>/app-workspaces`: a Bot project's sidecar (CAN-9912 L6 W5). */
  appWorkspacesRoot?: string;
  /** The manifest's `itemSortMode`, as main's read: manual unless readable. */
  readItemSortMode: (workspaceId: string) => Promise<'manual' | 'last-updated'>;
  warn: (event: string) => void;
}

export function createW5WorktreeSidebarGroups(
  options: W5WorktreeSidebarGroupsOptions,
): W5WorktreeSidebarGroups {
  // The daemon process's only sidecar store host.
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
      await writeBotFileAtomically(path, text, { durable: true });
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
      // A lock never taken (timed out) rejects here, before any decision.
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
      // A Bot project's sidecar is not beside its list; main keeps its
      // grouping saves in process.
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
        // Inside the caller's lock (`hold`).
        write: (id, groups, inventory) =>
          writeSidebarItemGroups(id, groups, inventory, { locked: true }),
        readPreference: () => Promise.resolve(grouped),
        readSortMode: options.readItemSortMode,
        // The decision already matched the list to its verified capture.
        requireAppliedInventory: () => Promise.resolve(),
        // Worktree reconciles pass the previous units; never read.
        readWorkEntries: () => Promise.resolve({ entries: [] }),
      }).worktrees(workspaceId, previous, next);
    },
  };
}
