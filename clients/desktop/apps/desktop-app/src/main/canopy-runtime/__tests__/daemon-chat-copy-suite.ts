import { CanopyClientError } from '@canopy/core-client';
import { waitForPendingCodexFork } from '@canopy/core-runtime/node/agent/providers/codex';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  adhocMigrateTabsOnDaemon,
  undoAdhocMigrateTabsOnDaemon,
} from '../daemon-chat-adhoc-migrate-route';
import * as chatSession from '../daemon-chat-session';
import {
  DAEMON_CODEX_THREAD_FORK_PLATFORMS,
  forkCodexThreadForNewChat,
  forkCodexThreadIntoChat,
} from '../daemon-codex-thread-fork-route';

const CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main:worktree-combine',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};
const MOVE = {
  sourceWorkspaceId: 'ws-src',
  sourceWorktreeId: 'wt-src',
  destinationWorkspaceId: 'ws-dst',
  destinationWorktreeId: 'wt-dst',
  filePathRewrites: [],
  selectedRepoIdRewrites: {},
};

export function registerDaemonChatCopySuite(): void {
  it('undoes a chat move after its copy, by the tab ids the copy returned (CAN-9905)', async () => {
    const order: string[] = [];
    const instruction = jest.fn((_operation: string, params: object) => {
      const step =
        'undoTabIds' in params
          ? 'undo'
          : 'admitOnly' in params || 'releaseAdmission' in params
            ? 'admit'
            : 'copy';
      order.push(step);
      return Promise.resolve(
        step === 'admit'
          ? {
              migratedTabIds: [],
              sourceRevision: 1,
              destinationRevision: 0,
              hasSourceTabs: true,
              codexCandidates: [],
            }
          : { migratedTabIds: step === 'copy' ? ['chat-dest-1'] : [] },
      );
    });
    const options: Parameters<typeof adhocMigrateTabsOnDaemon>[1] = {
      route: () => 'daemon',
      platform: () => 'linux',
      caller: CALLER,
      forkCodexThread: jest.fn(),
      isPrimaryChat: () => false,
      session: () => Promise.resolve({ instruction }),
    };
    const copied = await adhocMigrateTabsOnDaemon(MOVE, options);
    await undoAdhocMigrateTabsOnDaemon(
      MOVE,
      copied?.migratedTabIds ?? [],
      options,
    );
    expect(order).toEqual(['admit', 'copy', 'undo']);
    expect(instruction).toHaveBeenLastCalledWith(
      'core.chat.tabs.adhocMigrate',
      expect.objectContaining({ undoTabIds: ['chat-dest-1'] }),
    );
  });

  describe('a Codex thread fork (CAN-9908)', () => {
    const REQUEST = {
      projectId: 'ws-1',
      worktreeId: 'wt-1',
      chatId: 'chat-1',
      sourceThreadId: 'source-thread',
    };
    let instruction: jest.Mock;
    let open: jest.SpyInstance;

    beforeEach(() => {
      instruction = jest.fn(() =>
        Promise.resolve({ threadId: 'forked-thread' }),
      );
      open = jest
        .spyOn(chatSession, 'openDaemonChatSession')
        .mockResolvedValue({ instruction } as never);
    });
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('is sent to core-daemon on every platform, with ids and no folder', async () => {
      expect(DAEMON_CODEX_THREAD_FORK_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      await expect(
        forkCodexThreadIntoChat({
          ...REQUEST,
          selectedRepoId: 'repo-b',
          modelConfig: { fastMode: true },
        }),
      ).resolves.toBe('forked-thread');
      await forkCodexThreadForNewChat(REQUEST);
      expect(open).toHaveBeenCalledWith(
        'electron-main:chat-codex-thread-fork',
        ['core.chat.codexThread.fork'],
      );
      expect(instruction.mock.calls).toEqual([
        [
          'core.chat.codexThread.fork',
          {
            ...REQUEST,
            selectedRepoId: 'repo-b',
            speed: 'fast',
            saveToChat: true,
          },
        ],
        ['core.chat.codexThread.fork', { ...REQUEST, saveToChat: false }],
      ]);
    });

    it('is not tried another way when core-daemon refuses it or is gone', async () => {
      const refusal = new CanopyClientError({
        kind: 'conflict',
        message: 'A different source thread is already being forked',
        retry: { kind: 'never' },
      });
      instruction.mockRejectedValueOnce(refusal);
      await expect(forkCodexThreadIntoChat(REQUEST)).rejects.toMatchObject({
        payload: { kind: 'conflict' },
      });
      open.mockRejectedValueOnce(new Error('host_unavailable'));
      await expect(forkCodexThreadIntoChat(REQUEST)).rejects.toThrow(
        'host_unavailable',
      );
      expect(instruction).toHaveBeenCalledTimes(1);
    });

    it('holds a first message that main runs until core-daemon has the thread', async () => {
      let finish!: (answer: { threadId: string }) => void;
      instruction.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const forking = forkCodexThreadIntoChat(REQUEST);
      const { signal } = new AbortController();
      const waiting = waitForPendingCodexFork(REQUEST, signal);
      await expect(
        forkCodexThreadIntoChat({ ...REQUEST, sourceThreadId: 'other' }),
      ).rejects.toThrow('A different source thread');
      finish({ threadId: 'forked-thread' });
      await expect(waiting).resolves.toBe('forked-thread');
      await expect(forking).resolves.toBe('forked-thread');
      await expect(
        waitForPendingCodexFork(REQUEST, signal),
      ).resolves.toBeUndefined();
    });
  });
}
