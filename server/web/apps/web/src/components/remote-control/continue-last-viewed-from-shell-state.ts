import { sidebarActivityStandaloneChatKey } from '@canopy/app-state';
import { chatDisplayLabel } from '@canopy/protocol';
import type { ContinueLastViewed } from '@canopy/ui-app';
import type { RemoteControlSessionShellState } from './remote-control-types';
import {
  applyRemoteControlChatReadReceipts,
  type RemoteControlChatReadReceipts,
} from './remote-control-chats-read-receipts';
import { resolveStandaloneProjectLocalId } from './remote-control-standalone-chat-panel';
import { webWorktreeReadStateChats } from './use-web-sidebar-activity-host';

export type ContinueLastViewedShellState = Pick<
  RemoteControlSessionShellState,
  'workspaces' | 'worktrees' | 'chatSummaries' | 'standaloneChats'
>;

/**
 * The destination this browser had selected when the paired session opened,
 * captured once (CAN-1783). A worktree carries the chat tab persisted for it,
 * or null when none was.
 */
export type RemoteControlLastViewedCandidate =
  | {
      readonly kind: 'worktree';
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly chatId: string | null;
    }
  | { readonly kind: 'standalone-chat'; readonly standaloneChatId: string };

/** Where opening Last viewed lands: the same chat the row names. */
export type RemoteControlLastViewedOpenTarget =
  | {
      readonly kind: 'worktree-chat';
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
      readonly chatId: string;
    }
  | {
      readonly kind: 'worktree';
      readonly workspaceLocalId: string;
      readonly worktreeLocalId: string;
    }
  | { readonly kind: 'standalone-chat'; readonly standaloneChatId: string };

export interface ResolvedRemoteControlLastViewed {
  readonly lastViewed: ContinueLastViewed;
  readonly open: RemoteControlLastViewedOpenTarget;
}

/** Session-local read receipts, as the sidebar and attention rows apply them. */
export interface ContinueLastViewedReceipts {
  readonly worktreeChats: RemoteControlChatReadReceipts;
  readonly standaloneChats: RemoteControlChatReadReceipts;
}

const AGENT_WORKING = 'Agent working';
const NEW_ACTIVITY = 'New activity';

function chatLabel(chat: {
  readonly customTitle?: string;
  readonly title: string;
  readonly description?: string;
}): string {
  return chatDisplayLabel({
    customTitle: chat.customTitle,
    title: chat.title,
    description: chat.description,
    fallback: 'Untitled chat',
  });
}

/**
 * Portal New Task's Last viewed row (CAN-1783), resolved from the frozen
 * candidate against the current snapshot on every render. Pure: no storage
 * reads and no navigation.
 *
 * `state.workspaces` must already be narrowed to the selected navigation
 * context. A worktree needs a visible, owned workspace (flat cowork excluded)
 * and a visible worktree of that workspace; a standalone chat needs to be
 * unarchived and owned by a visible, owned workspace (cowork included).
 * Anything missing returns null, so a delayed snapshot can still resolve it.
 */
export function continueLastViewedFromShellState(
  candidate: RemoteControlLastViewedCandidate | null,
  state: ContinueLastViewedShellState,
  receipts: ContinueLastViewedReceipts,
): ResolvedRemoteControlLastViewed | null {
  if (candidate === null) return null;
  const eligibleWorkspace = (localId: string | undefined) =>
    localId === undefined
      ? undefined
      : state.workspaces.find(
          (workspace) =>
            workspace.localId === localId &&
            workspace.hidden !== true &&
            workspace.sharedFrom !== true,
        );

  if (candidate.kind === 'standalone-chat') {
    const chat = state.standaloneChats.find(
      (entry) => entry.localId === candidate.standaloneChatId,
    );
    if (!chat || chat.archived === true) return null;
    const workspace = eligibleWorkspace(
      resolveStandaloneProjectLocalId(state, chat.localId),
    );
    if (!workspace) return null;
    const [readChat] = applyRemoteControlChatReadReceipts(
      [chat],
      receipts.standaloneChats,
      (entry) =>
        sidebarActivityStandaloneChatKey(
          entry.projectLocalId ?? '',
          entry.localId,
        ),
    );
    return {
      lastViewed: {
        workspaceId: workspace.localId,
        destinationName: chatLabel(chat),
        workspaceName: workspace.name,
        activity:
          chat.hasActiveChat === true
            ? AGENT_WORKING
            : readChat?.hasUnread === true
              ? NEW_ACTIVITY
              : null,
      },
      open: { kind: 'standalone-chat', standaloneChatId: chat.localId },
    };
  }

  const workspace = eligibleWorkspace(candidate.workspaceLocalId);
  if (
    !workspace ||
    (workspace.type === 'cowork' && workspace.layout !== 'tree')
  )
    return null;
  const worktree = state.worktrees.find(
    (entry) =>
      entry.localId === candidate.worktreeLocalId &&
      entry.workspaceLocalId === workspace.localId &&
      entry.hidden !== true,
  );
  if (!worktree) return null;

  const summaries = state.chatSummaries.filter(
    (summary) =>
      summary.scope === 'worktree' &&
      summary.workspaceLocalId === workspace.localId &&
      summary.worktreeLocalId === worktree.localId,
  );
  const chat =
    (candidate.chatId === null
      ? undefined
      : summaries.find((summary) => summary.chatId === candidate.chatId)) ??
    summaries.find((summary) => summary.active === true);
  const destinationName = worktree.label?.trim() || worktree.branch;
  const chatTitle = chat ? chatLabel(chat) : undefined;
  const unread = applyRemoteControlChatReadReceipts(
    webWorktreeReadStateChats(summaries),
    receipts.worktreeChats,
  ).some((entry) => entry.hasUnread === true);

  return {
    lastViewed: {
      workspaceId: workspace.localId,
      worktreeId: worktree.localId,
      destinationName,
      workspaceName: workspace.name,
      ...(chatTitle !== undefined && chatTitle !== destinationName
        ? { chatTitle }
        : {}),
      activity:
        worktree.busy === true ||
        summaries.some((summary) => summary.turnActive === true)
          ? AGENT_WORKING
          : unread
            ? NEW_ACTIVITY
            : null,
    },
    open: chat
      ? {
          kind: 'worktree-chat',
          workspaceLocalId: workspace.localId,
          worktreeLocalId: worktree.localId,
          chatId: chat.chatId,
        }
      : {
          kind: 'worktree',
          workspaceLocalId: workspace.localId,
          worktreeLocalId: worktree.localId,
        },
  };
}
