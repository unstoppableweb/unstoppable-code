import type { ChatTabsFile } from '@canopy/desktop-shared/types';

export type ChatTabsWriteObserver = (
  projectId: string,
  worktreeId: string,
  data: ChatTabsFile,
  delta: ChatTabsWriteDelta | undefined,
  revision: number,
  isCurrent?: () => boolean,
) => void | Promise<void>;

export interface ChatTabsWriteDelta {
  changedTabIds: readonly string[];
  removedTabIds: readonly string[];
  authoritative?: boolean;
}

let chatTabsWriteObserver: ChatTabsWriteObserver | null = null;
let chatTabsRequiredDurabilityObserver: ChatTabsWriteObserver | null = null;

export function setChatTabsWriteObserver(
  observer: ChatTabsWriteObserver | null,
): void {
  chatTabsWriteObserver = observer;
}

export function setChatTabsRequiredDurabilityObserver(
  observer: ChatTabsWriteObserver | null,
): void {
  chatTabsRequiredDurabilityObserver = observer;
}

export async function ensureChatTabsRequiredDurability(
  projectId: string,
  worktreeId: string,
  data: ChatTabsFile,
  delta: ChatTabsWriteDelta | undefined,
  revision: number,
): Promise<void> {
  await chatTabsRequiredDurabilityObserver?.(
    projectId,
    worktreeId,
    data,
    delta,
    revision,
  );
}

export async function notifyChatTabsMaterialized(
  projectId: string,
  worktreeId: string,
  data: ChatTabsFile,
  delta?: ChatTabsWriteDelta,
  revision = data.revision ?? 0,
  isCurrent?: () => boolean,
): Promise<void> {
  const observer = chatTabsWriteObserver;
  if (!observer) return;
  await observer(projectId, worktreeId, data, delta, revision, isCurrent);
}

export async function writeChatTabsFile(
  projectId: string,
  worktreeId: string,
  data: ChatTabsFile,
  delta?: ChatTabsWriteDelta,
): Promise<void> {
  const { getChatStateService } =
    await import('../services/chat-state-service');
  await getChatStateService().replaceCompatibilityTabs(
    { projectId, worktreeId },
    data,
    delta
      ? {
          changedTabIds: delta.changedTabIds,
          removedTabIds: delta.removedTabIds,
          ...(delta.authoritative ? { authoritative: true } : {}),
        }
      : undefined,
  );
}
