import type { WorkerPipelineHostRequest } from '@canopy/protocol/canopy-core';
import { mayRemakeAppAdvisorWindow } from '../../app-advisor/window-remake';
import * as pipelineOwner from '../../pipelines/daemon-pipeline-owner';
import { desktopSweepConditions } from '../../services/chat-format4-sweep';
import { projectChatsWork } from '../chats-working';
import { createDesktopSummaryScheduleHost } from '../core-summary-schedule-host';
import {
  registerDaemonSummaryOwnerHandler,
  unregisterDaemonSummaryOwnerHandler,
} from '../daemon-summary-route';
import {
  daemonSplitChatBlocker,
  DaemonChatWorkUnavailableError,
  hasDaemonChatWork,
  readDaemonBusyChats,
  setDaemonChatWorkSourceForTests,
} from '../daemon-chat-work';

const SCOPE = { projectId: 'project-1', worktreeId: 'worktree-1' };
const CHAT = { ...SCOPE, chatId: 'chat-1' };

export function registerBusyChatChecksDaemonSuite(): void {
  it('never takes a worktree for idle while core-daemon cannot say (CAN-9905 row 38)', async () => {
    const away = (): Promise<never> =>
      Promise.reject(new Error('The daemon is not running.'));
    setDaemonChatWorkSourceForTests({
      hostsChats: () => true,
      routesToDaemon: () => true,
      runningWork: away,
      queuedChats: away,
      runnableQueuedChats: away,
      startingTurns: away,
      waitingRetries: away,
    });
    try {
      await expect(daemonSplitChatBlocker(SCOPE)).resolves.toBe('unknown');
      await expect(hasDaemonChatWork(SCOPE)).rejects.toBeInstanceOf(
        DaemonChatWorkUnavailableError,
      );
      expect((await readDaemonBusyChats([CHAT]))(CHAT)).toBe(true);
    } finally {
      setDaemonChatWorkSourceForTests();
    }
  });

  describe('CAN-9909: work that waits for chats asks core-daemon about its turns', () => {
    const idle = { runningChatIds: [], backgroundWorkChatIds: [] };
    const working = { ...idle, runningChatIds: [CHAT.chatId] };
    let answer: () => Promise<typeof working>;

    beforeEach(() => {
      answer = (): Promise<typeof working> => Promise.resolve(working);
      setDaemonChatWorkSourceForTests({
        hostsChats: () => true,
        routesToDaemon: () => true,
        listScopes: () =>
          Promise.resolve([
            { workspaceId: SCOPE.projectId, worktreeId: SCOPE.worktreeId },
          ]),
        committedAt: () => Promise.resolve(Date.now()),
        runningWork: () => answer(),
        runnableQueuedChats: () => Promise.resolve([]),
        startingTurns: async () => ({
          ...(await answer()),
          launchingChatIds: [],
          anyChatLaunching: false,
        }),
      });
    });
    afterEach(() => setDaemonChatWorkSourceForTests());

    const answersAsCoreDaemon = async (
      asks: () => boolean | Promise<boolean>,
    ): Promise<void> => {
      await expect(asks()).resolves.toBe(true);
      answer = (): Promise<typeof working> => Promise.resolve(idle);
      await expect(asks()).resolves.toBe(false);
      answer = (): Promise<typeof working> =>
        Promise.reject(new Error('The daemon is not running.'));
      setDaemonChatWorkSourceForTests({
        hostsChats: () => true,
        routesToDaemon: () => true,
        listScopes: () => answer().then(() => []),
        runnableQueuedChats: () => answer().then(() => []),
      });
      await expect(asks()).resolves.toBe(true);
    };

    it('a summary the app schedules', () =>
      answersAsCoreDaemon(() =>
        createDesktopSummaryScheduleHost().hasActiveTurns({
          workspaceId: SCOPE.projectId,
          worktreeId: SCOPE.worktreeId,
        }),
      ));

    it('a summary core-daemon schedules', async () => {
      const register = jest.spyOn(
        pipelineOwner,
        'setDaemonPipelineOwnerScopeHandler',
      );
      try {
        unregisterDaemonSummaryOwnerHandler();
        registerDaemonSummaryOwnerHandler();
        const handler = register.mock.lastCall?.[1];
        if (!handler) throw new Error('Nothing answers for summaries.');
        await answersAsCoreDaemon(async () => {
          const { result } = await handler(
            {
              deadlineAt: new Date(Date.now() + 5_000).toISOString(),
              request: {
                action: 'owner.summary.hasActiveTurns',
                workspaceId: SCOPE.projectId,
                worktreeId: SCOPE.worktreeId,
              },
            } as WorkerPipelineHostRequest,
            new AbortController().signal,
          );
          return (
            result.status === 'owner' &&
            result.value.kind === 'summary.hasActiveTurns' &&
            result.value.active
          );
        });
      } finally {
        unregisterDaemonSummaryOwnerHandler();
        register.mockRestore();
      }
    });

    it('the chat storage sweep, which does not take its own writes for a turn', () =>
      answersAsCoreDaemon(() => desktopSweepConditions.turnInFlight()));

    it('remaking the Bot window, which waits for no other project and keeps the window on a late answer', async () => {
      const remakes = (projectId: string): Promise<boolean> =>
        mayRemakeAppAdvisorWindow(
          () => true,
          () => projectChatsWork(projectId, 20),
        );
      await expect(remakes(SCOPE.projectId)).resolves.toBe(false);
      await expect(remakes('project-2')).resolves.toBe(true);
      answer = (): Promise<typeof working> => new Promise(() => undefined);
      await expect(remakes(SCOPE.projectId)).resolves.toBe(false);
      let shown = false;
      await expect(
        mayRemakeAppAdvisorWindow(
          () => !shown,
          () => {
            shown = true;
            return Promise.resolve(false);
          },
        ),
      ).resolves.toBe(false);
    });
  });
}
