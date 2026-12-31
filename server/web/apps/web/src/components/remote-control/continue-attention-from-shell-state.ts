import { sidebarActivityWorktreeChatKey } from '@canopy/app-state';
import { chatDisplayLabel } from '@canopy/protocol';
import {
  rankContinueAttention,
  type ContinueAttentionItem,
} from '@canopy/ui-app';
import type { RemoteControlSessionShellState } from './remote-control-types';
import {
  applyRemoteControlChatReadReceipts,
  type RemoteControlChatReadReceipts,
} from './remote-control-chats-read-receipts';
import { webWorktreeReadStateChats } from './use-web-sidebar-activity-host';

type ContinueShellState = Pick<
  RemoteControlSessionShellState,
  'workspaces' | 'worktrees' | 'chatSummaries'
>;

function parseTime(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function continueAttentionFromShellState(
  state: ContinueShellState,
  receipts: RemoteControlChatReadReceipts,
): ContinueAttentionItem[] {
  const workspaces = new Map(
    state.workspaces
      .filter(
        (workspace) =>
          workspace.hidden !== true &&
          workspace.type !== 'cowork' &&
          workspace.sharedFrom !== true,
      )
      .map((workspace) => [workspace.localId, workspace]),
  );
  const worktrees = new Map(
    state.worktrees
      .filter(
        (worktree) =>
          worktree.hidden !== true && workspaces.has(worktree.workspaceLocalId),
      )
      .map((worktree) => [
        `${worktree.workspaceLocalId}/${worktree.localId}`,
        worktree,
      ]),
  );
  const unreadKeys = new Set(
    applyRemoteControlChatReadReceipts(
      webWorktreeReadStateChats(state.chatSummaries),
      receipts,
    )
      .filter((chat) => chat.hasUnread === true)
      .map((chat) => chat.localId),
  );

  const items: ContinueAttentionItem[] = [];
  for (const summary of state.chatSummaries) {
    if (
      summary.scope !== 'worktree' ||
      summary.workspaceLocalId === undefined ||
      summary.worktreeLocalId === undefined
    ) {
      continue;
    }
    const workspace = workspaces.get(summary.workspaceLocalId);
    const worktree = worktrees.get(
      `${summary.workspaceLocalId}/${summary.worktreeLocalId}`,
    );
    if (!workspace || !worktree) continue;
    const waiting =
      summary.pendingQuestions?.some((question) => !question.answered) === true;
    const unread = unreadKeys.has(
      sidebarActivityWorktreeChatKey(
        summary.workspaceLocalId,
        summary.worktreeLocalId,
        summary.chatId,
      ),
    );
    if (!waiting && !unread) continue;
    const eventAt =
      parseTime(summary.lastTurnEnd?.endedAt) ??
      parseTime(summary.lastMessageAt);
    items.push({
      kind: waiting ? 'question' : 'unread',
      target: {
        kind: 'chat',
        workspaceId: summary.workspaceLocalId,
        worktreeId: summary.worktreeLocalId,
        chatId: summary.chatId,
      },
      workspaceName: workspace.name,
      worktreeName: worktree.label?.trim() || worktree.branch,
      chatTitle: chatDisplayLabel({
        customTitle: summary.customTitle,
        title: summary.title,
        description: summary.description,
        fallback: 'Untitled chat',
      }),
      ...(eventAt !== undefined ? { eventAt } : {}),
      ...(waiting
        ? {}
        : {
            completed:
              summary.turnActive !== true &&
              summary.lastTurnEnd?.outcome === 'completed',
          }),
    });
  }
  return rankContinueAttention(items);
}
