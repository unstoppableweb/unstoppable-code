/**
 * A guest's cloud task chats, as the rail's Chats section (CAN-2989).
 *
 * The cloud projection files every task chat under its cloud workspace as a
 * worktree, which is how a signed-in account's Projects list reads. A guest
 * has no projects to show, so their task chats are republished here as
 * standalone chats of one synthetic flat catch-all workspace: the shape the
 * shared sidebar already hoists into Chats. No project or worktree row is
 * published, and a task's extra tab chats stay inside their task's row.
 */
import {
  DEFAULT_COWORK_WORKSPACE_ID,
  DEFAULT_COWORK_WORKSPACE_NAME,
} from '@canopy/protocol/ui-labels';
import {
  emptyRemoteControlShellState,
  type RemoteControlSessionShellState,
} from '@/components/remote-control/remote-control-types';
import {
  cloudExternalIdOf,
  cloudWorktreeLocalId,
  toCloudChatLocalId,
} from '@/lib/cloud-client/cloud-snapshot';

type CloudChatSummary = RemoteControlSessionShellState['chatSummaries'][number];

/**
 * The worktree a summary belongs to when it is that worktree's task chat (the
 * chat the worktree is named after), else `null`: a tab chat, or a chat of
 * another scope.
 */
function taskWorktreeLocalId(summary: CloudChatSummary): string | null {
  if (summary.scope !== 'worktree') return null;
  const own = cloudWorktreeLocalId(cloudExternalIdOf(summary.chatId));
  return summary.worktreeLocalId === own ? own : null;
}

/**
 * The guest rail's shell state for a cloud projection. Always a fresh object;
 * `cloud` is never mutated. `null` (nothing read yet, or cloud chats off)
 * yields the catch-all with no chats.
 */
export function projectGuestSidebarState(
  cloud: RemoteControlSessionShellState | null,
): RemoteControlSessionShellState {
  const worktrees = new Map(
    (cloud?.worktrees ?? []).map((worktree) => [worktree.localId, worktree]),
  );
  const standaloneChats: RemoteControlSessionShellState['standaloneChats'] = [];
  for (const summary of cloud?.chatSummaries ?? []) {
    const worktreeLocalId = taskWorktreeLocalId(summary);
    if (worktreeLocalId === null) continue;
    // A summary whose worktree is gone was archived or retained mid-read.
    const worktree = worktrees.get(worktreeLocalId);
    if (worktree === undefined) continue;
    standaloneChats.push({
      localId: summary.chatId,
      projectLocalId: DEFAULT_COWORK_WORKSPACE_ID,
      title: summary.title,
      ...(summary.createdAt === undefined
        ? {}
        : { createdAt: summary.createdAt }),
      // The task's activity, which already aggregates its tabs. Without one
      // the row falls back to its creation time.
      ...(worktree.lastActivityAt === undefined
        ? {}
        : { lastMessageAt: worktree.lastActivityAt }),
    });
  }
  return {
    ...emptyRemoteControlShellState('active'),
    workspaces: [
      {
        localId: DEFAULT_COWORK_WORKSPACE_ID,
        name: DEFAULT_COWORK_WORKSPACE_NAME,
        type: 'cowork',
        layout: 'flat',
        itemSortMode: 'last-updated',
        order: 0,
      },
    ],
    standaloneChats,
  };
}

/**
 * The Chats row a `/chat/<chatId>` URL belongs to: the task chat's own row for
 * a task URL, and its owning task's row for a tab URL. `null` when the chat,
 * its worktree, or the worktree's task chat is not in `cloud`.
 */
export function guestTaskChatLocalId(
  cloud: RemoteControlSessionShellState | null,
  routeChatId: string | null | undefined,
): string | null {
  if (cloud === null || !routeChatId) return null;
  const chatLocalId = toCloudChatLocalId(routeChatId);
  const summary = cloud.chatSummaries.find(
    (candidate) => candidate.chatId === chatLocalId,
  );
  if (summary === undefined || summary.scope !== 'worktree') return null;
  const { worktreeLocalId } = summary;
  if (
    worktreeLocalId === undefined ||
    !cloud.worktrees.some((worktree) => worktree.localId === worktreeLocalId)
  )
    return null;
  const owner = cloud.chatSummaries.find(
    (candidate) => taskWorktreeLocalId(candidate) === worktreeLocalId,
  );
  return owner?.chatId ?? null;
}
