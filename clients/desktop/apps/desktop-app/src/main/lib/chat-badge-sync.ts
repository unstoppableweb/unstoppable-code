import type {
  ChatTabsFile,
  PersistedChatTab,
  SidebarItem,
  WorktreeChatBadgeChatRef,
  WorktreeChatBadgesSummary,
} from '@canopy/desktop-shared/types';
import { deriveWorktreeChatName } from '@canopy/desktop-shared/lib/worktree-chat-name';
import { isWorkEntryWorkspace } from './workspace-registry';
import { readChatTabsFile } from './chat-tabs-reader';
import { IdentifierValidationError } from './validation';
import {
  CHAT_BADGES_SUMMARY_VERSION,
  recordWorktreeChatBadges,
  recordWorktreeChatBadgesBackfill,
  WorktreeObserverRecordRefusedError,
  type WorktreeChatBadgesBackfillRequest,
  type WorktreeChatBadgesRecordOutcome,
} from './worktree-observer-records';
import { trackDetachedWork } from '@canopy/desktop-shared/node/lib/detached-work';

const BADGE_PREVIEW_LIMIT = 200;

function normalizePreview(text: string): string | undefined {
  const normalized = text.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  return normalized.length > BADGE_PREVIEW_LIMIT
    ? `${normalized.slice(0, BADGE_PREVIEW_LIMIT)}...`
    : normalized;
}

function deriveAgentResponsePreview(tab: PersistedChatTab): string | undefined {
  if (tab.transcript) return tab.transcript.lastAssistantPreview;
  for (let index = tab.messages.length - 1; index >= 0; index -= 1) {
    const message = tab.messages[index];
    if (!message || message.role !== 'assistant') continue;
    const text = message.blocks
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('\n');
    const preview = normalizePreview(text);
    if (preview) return preview;
  }
  return undefined;
}

function toBadgeChatRef(
  tab: PersistedChatTab,
  options?: { includePreview?: boolean },
): WorktreeChatBadgeChatRef {
  const preview =
    options?.includePreview === true
      ? deriveAgentResponsePreview(tab)
      : undefined;
  const title = tab.customTitle?.trim() || tab.title.trim();
  return {
    chatId: tab.id,
    ...(title ? { title } : {}),
    ...(tab.providerType ? { providerType: tab.providerType } : {}),
    ...(preview ? { preview } : {}),
    ...(tab.unread === true && tab.unreadMarkedManually === true
      ? { markedUnread: true }
      : {}),
  };
}

export function deriveWorktreeChatBadgesSummary(
  data: ChatTabsFile,
  now: () => string = () => new Date().toISOString(),
): WorktreeChatBadgesSummary {
  const chatTabs = data.tabs.filter((tab) => (tab.kind ?? 'chat') === 'chat');
  const unreadChats = chatTabs
    .filter((tab) => tab.unread === true)
    .map((tab) => toBadgeChatRef(tab, { includePreview: true }));
  const approvalChats = chatTabs
    .filter((tab) => tab.pendingPlanExit !== undefined)
    .map((tab) => toBadgeChatRef(tab));
  const needsHydration =
    approvalChats.length > 0 ||
    (data.pendingQuestions?.length ?? 0) > 0 ||
    (data.pendingApprovals?.length ?? 0) > 0 ||
    chatTabs.some(
      (tab) =>
        tab.scheduledSendDraft?.runAt !== undefined ||
        tab.trackedPlanReviewStatus === 'pending',
    );
  const chatName = deriveWorktreeChatName(chatTabs);
  return {
    version: CHAT_BADGES_SUMMARY_VERSION,
    ...(chatName ? { chatName } : {}),
    unreadChats,
    approvalChats,
    needsHydration,
    updatedAt: now(),
  };
}

const liveBadgeRecordCounts = new Map<string, number>();

function liveBadgeRecordKey(projectId: string, worktreeId: string): string {
  return `${projectId}\0${worktreeId}`;
}

function liveBadgeRecordCount(projectId: string, worktreeId: string): number {
  return (
    liveBadgeRecordCounts.get(liveBadgeRecordKey(projectId, worktreeId)) ?? 0
  );
}

export function syncWorktreeChatBadgesFromWrite(
  projectId: string,
  worktreeId: string,
  data: ChatTabsFile,
): Promise<void> {
  if (isWorkEntryWorkspace(projectId)) {
    return Promise.resolve();
  }
  liveBadgeRecordCounts.set(
    liveBadgeRecordKey(projectId, worktreeId),
    liveBadgeRecordCount(projectId, worktreeId) + 1,
  );
  return new Promise<{ error: unknown } | undefined>((settle) => {
    trackDetachedWork(() =>
      (async (): Promise<WorktreeChatBadgesRecordOutcome> =>
        recordWorktreeChatBadges({
          source: 'chat_commit',
          workspaceId: projectId,
          worktreeId,
          summary: deriveWorktreeChatBadgesSummary(data),
        }))().then(
        () => settle(undefined),
        (error: unknown) =>
          settle(
            error instanceof IdentifierValidationError ||
              error instanceof WorktreeObserverRecordRefusedError
              ? undefined
              : { error },
          ),
      ),
    );
  }).then((failure) => {
    if (failure) throw failure.error;
  });
}

export async function backfillMissingWorktreeChatBadges(
  items: SidebarItem[],
): Promise<void> {
  for (const item of items) {
    if (item.type === 'cowork' || isWorkEntryWorkspace(item.id)) {
      continue;
    }
    const reads: Array<
      WorktreeChatBadgesBackfillRequest['summaries'][number] & {
        liveRecordsAtRead: number;
      }
    > = [];
    for (const worktree of item.worktrees) {
      if (
        worktree.chatBadges !== undefined &&
        worktree.chatBadges.version >= CHAT_BADGES_SUMMARY_VERSION
      ) {
        continue;
      }
      const liveRecordsAtRead = liveBadgeRecordCount(item.id, worktree.uuid);
      try {
        const file = await readChatTabsFile(item.id, worktree.uuid);
        reads.push({
          worktreeId: worktree.uuid,
          summary: deriveWorktreeChatBadgesSummary(file),
          liveRecordsAtRead,
        });
      } catch {}
    }
    const summaries = reads
      .filter(
        (read) =>
          liveBadgeRecordCount(item.id, read.worktreeId) ===
          read.liveRecordsAtRead,
      )
      .map(({ worktreeId, summary }) => ({ worktreeId, summary }));
    if (summaries.length === 0) continue;
    try {
      await recordWorktreeChatBadgesBackfill({
        workspaceId: item.id,
        summaries,
      });
    } catch {}
  }
}
