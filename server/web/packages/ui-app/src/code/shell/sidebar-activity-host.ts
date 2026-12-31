import type { CanopyCapabilities } from '@canopy/app-core';
import type {
  SidebarActivityEntry,
  SidebarActivityChatStatus,
  SidebarActivityInventory,
  SidebarActivityLoader,
  SidebarActivitySpaceMuted,
} from '@canopy/app-state';
import { sidebarRowLabel, type SnapshotWorktree } from './worktree-status';

export type SidebarActivityWorktreeStatus = Pick<
  SnapshotWorktree,
  | 'workspaceLocalId'
  | 'localId'
  | 'isStreaming'
  | 'isRunningRun'
  | 'backgroundTasks'
  | 'pipelineStatus'
  | 'awaitingApproval'
>;

export interface SidebarActivityHostInventory {
  readonly inventory: SidebarActivityInventory;
  readonly unreadKeys?: ReadonlySet<string>;
}

export interface SidebarActivityHost {
  readonly sessionKey: string;
  readonly loadInventory: () => Promise<SidebarActivityHostInventory>;
  readonly unreadKeys: ReadonlySet<string>;
  readonly refreshed?: Pick<
    SidebarActivityInventory,
    'chatSummaries' | 'standaloneChats'
  > & { readonly worktrees?: readonly SidebarActivityWorktreeStatus[] };
  readonly liveChats?: ReadonlyMap<string, SidebarActivityChatStatus>;
  readonly unseenFailedWorktrees?: ReadonlySet<string>;
  readonly knownScopes?: ReadonlySet<string>;
  readonly activeChatKey: string | null;
  readonly onOpenChat: (entry: SidebarActivityEntry) => void;
  readonly isSpaceMuted?: SidebarActivitySpaceMuted;
}

export function withSidebarActivitySpaceMute(
  host: SidebarActivityHost | undefined,
  isSpaceMuted: SidebarActivitySpaceMuted | undefined,
): SidebarActivityHost | undefined {
  if (host === undefined || isSpaceMuted === undefined) return host;
  return { ...host, isSpaceMuted };
}

export function isSidebarActivityEntryMuted(
  host: SidebarActivityHost,
  entry: SidebarActivityEntry,
): boolean {
  const { isSpaceMuted } = host;
  if (isSpaceMuted === undefined) return false;
  if (entry.kind === 'worktree-chat')
    return isSpaceMuted(entry.workspaceLocalId, entry.worktreeLocalId);
  return (
    entry.workEntryId !== undefined &&
    isSpaceMuted(entry.projectLocalId, entry.workEntryId)
  );
}

export function isSidebarActivityAvailable(
  capabilities: CanopyCapabilities,
  host: SidebarActivityHost | undefined,
): host is SidebarActivityHost {
  return host !== undefined && capabilities.sidebarActivityMode === true;
}

export function prepareSidebarActivityLoader(
  host: SidebarActivityHost,
): SidebarActivityLoader {
  return async () => ({
    ...(await host.loadInventory()),
    worktreeLabel: sidebarRowLabel,
  });
}
