// Golden (CAN-8353): a chat write that turns a task's unread or approval
// badge on or off stales the desktop session snapshot, which a paired main
// window rereads for its sidebar row. The worktrees.json badge mirror can't be
// relied on for it: it skips work entries and is refused while records are
// read-only.
import type { ChatTabsFile, WorktreeData } from '@canopy/desktop-shared/types';
import {
  cancelDesktopSessionSnapshotInvalidation,
  subscribeDesktopSessionSnapshotInvalidation,
} from '../desktop-session-snapshot-invalidation';
import {
  getWorktreeRuntimeStatuses,
  handleChatTabsWritten,
  resetWorktreeRuntimeStatusServiceForTests,
} from '../worktree-runtime-status-service';

const WORKSPACE_ID = 'project-1';
const WORKTREE: WorktreeData = {
  uuid: 'worktree-1',
  displayName: 'worktree-1',
  branchName: 'feature/worktree-1',
  createdAt: '2026-11-26T00:00:00.000Z',
};

function chatTabs(unread: boolean): ChatTabsFile {
  return {
    version: 1,
    activeTabId: 'chat-1',
    tabs: [
      {
        id: 'chat-1',
        title: 'Chat',
        messages: [],
        createdAt: '2026-11-26T00:00:00.000Z',
        unread,
      },
    ],
  };
}

async function snapshotHasUnread(): Promise<boolean | undefined> {
  const statuses = await getWorktreeRuntimeStatuses(
    [{ workspaceId: WORKSPACE_ID, worktree: WORKTREE }],
    undefined,
    { includeSettledPausedPipelines: false },
  );
  return statuses.get(`${WORKSPACE_ID}\0${WORKTREE.uuid}`)?.hasUnread;
}

describe('chat badge changes stale the session snapshot (CAN-8353)', () => {
  afterEach(() => {
    cancelDesktopSessionSnapshotInvalidation();
    resetWorktreeRuntimeStatusServiceForTests();
    jest.useRealTimers();
  });

  it('broadcasts when unread turns on and off, and not for an unchanged write', async () => {
    jest.useFakeTimers();
    const stale = jest.fn();
    subscribeDesktopSessionSnapshotInvalidation(stale);
    const write = (unread: boolean): void => {
      handleChatTabsWritten(WORKSPACE_ID, WORKTREE.uuid, chatTabs(unread));
      jest.advanceTimersByTime(100);
    };

    write(true);
    expect(stale).toHaveBeenCalledTimes(1);
    expect(await snapshotHasUnread()).toBe(true);

    write(true);
    expect(stale).toHaveBeenCalledTimes(1);

    write(false);
    expect(stale).toHaveBeenCalledTimes(2);
    expect(await snapshotHasUnread()).toBeUndefined();
  });
});
