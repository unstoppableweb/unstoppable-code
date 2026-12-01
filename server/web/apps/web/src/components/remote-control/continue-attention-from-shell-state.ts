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

/**
 * Portal New Task's Continue attention rows (CAN-4958), from the worktree chat
 * summaries the session already hydrates:
 *
 * - question: a chat with an unanswered projected AskUserQuestion; dismissed
 *   questions are dropped by the desktop projection itself;
 * - unread: a chat the desktop reports unread that no session-local read
 *   receipt still covers, so newer output after a read reappears. A completed
 *   `lastTurnEnd` with no running turn is the completion evidence; otherwise
 *   the row says the chat has unread updates.
 *
 * Tool approvals and plan reviews are omitted: the snapshot has no exact
 * chat target for them (worktree `awaitingApproval` is an aggregate). Last
 * viewed comes from `continueLastViewedFromShellState`. Hidden worktrees,
 * hidden, cowork, or shared-group (`sharedFrom`) workspaces, and summaries
 * whose parents are not in the snapshot are excluded. The snapshot carries no
 * worktree unread aggregate, so there are no worktree fallbacks: every row
 * names an exact chat.
 */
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
