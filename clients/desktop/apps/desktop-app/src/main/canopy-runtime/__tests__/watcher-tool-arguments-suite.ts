import { mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { BOT_WATCH_FOLDER_CHANGED } from '../../app-advisor/bot-turn-watchers';
import { getAppAdvisorWatcherService } from '../../app-advisor/watchers';
import { daemonStatedOrigins } from '../../approvals/stated-daemon-turns';
import { resolveWorktreeCwd } from '../../lib/resolve-worktree';
import {
  executeDesktopWatcherAgentCreate,
  executeDesktopWatcherAgentDelete,
  executeDesktopWatcherAgentList,
} from '../core-watcher-adapter';

const recipient = {
  workspaceId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};

export function registerWatcherToolArgumentsSuite(): void {
  describe('CAN-9909 watcher requests with arguments their tool refuses', () => {
    const { signal } = new AbortController();
    const create = (
      kind: 'setup' | 'github',
      input: object,
    ): ReturnType<typeof executeDesktopWatcherAgentCreate> =>
      executeDesktopWatcherAgentCreate(
        {
          recipient,
          request: { kind, inputJson: JSON.stringify(input) },
          createdBy: 'toolu-1',
          chatTurn: false,
        },
        signal,
      );
    const refused = (text: string): object => ({
      status: 'ok',
      report: {
        accepted: false,
        report: expect.stringContaining(text) as unknown,
      },
    });

    it('answers each with the text of its tool', async () => {
      await expect(
        create('setup', { watchers: [{ target: {} }] }),
      ).resolves.toEqual(refused('Invalid arguments for SetupWatchers.'));
      await expect(create('github', { items: [] })).resolves.toEqual(
        refused(
          'For every completed job use {"notifyOn":{"jobs":{"conclusions":"any"}}}.',
        ),
      );
      await expect(
        executeDesktopWatcherAgentList(
          {
            recipient,
            searchJson: JSON.stringify({
              targetProjectId: 'a',
              targetBotId: 'b',
            }),
          },
          signal,
        ),
      ).resolves.toEqual(refused('Invalid arguments for SearchWatchers.'));
      await expect(
        executeDesktopWatcherAgentDelete(
          { recipient, watcherIds: ['a', 'a'] },
          signal,
        ),
      ).resolves.toEqual(refused('Invalid arguments for DeleteWatchers.'));
    });

    describe("a Bot's turn that core-daemon runs (CAN-9905)", () => {
      const bot = { ...recipient, workspaceId: 'app-advisor' };
      const chat = {
        projectId: bot.workspaceId,
        worktreeId: bot.worktreeId,
        chatId: bot.chatId,
      };
      const origins = {
        kind: 'set' as const,
        origins: [`bot_${'0'.repeat(26)}` as const],
      };
      const ask = (
        request: Parameters<
          typeof executeDesktopWatcherAgentCreate
        >[0]['request'],
        target?: { projectId: string; worktreeId: string; cwd?: string },
        to = bot,
      ): ReturnType<typeof executeDesktopWatcherAgentCreate> =>
        executeDesktopWatcherAgentCreate(
          {
            recipient: to,
            request,
            createdBy: 'toolu-1',
            chatTurn: false,
            botTurn: { origins, ...(target && { target }) },
          },
          signal,
        );
      const wakeup = { kind: 'wakeup' as const, delaySeconds: 60 };

      afterEach(() => jest.restoreAllMocks());

      it('knows who started the turn while the watcher is made, and not after', async () => {
        const seen: unknown[] = [];
        jest
          .spyOn(getAppAdvisorWatcherService(), 'createLocalWatcher')
          .mockImplementation((_target, destination) => {
            seen.push(daemonStatedOrigins(destination));
            return Promise.resolve({ id: 'watcher-1' } as never);
          });
        await expect(ask(wakeup)).resolves.toEqual({
          status: 'ok',
          report: {
            accepted: true,
            report: '{"ok":true,"watcher":{"id":"watcher-1"}}',
          },
        });
        expect(seen).toEqual([origins]);
        expect(daemonStatedOrigins(chat)).toBeUndefined();
      });

      it('watches a command only in the folder that was approved', async () => {
        const service = getAppAdvisorWatcherService();
        const made = jest
          .spyOn(service, 'createLocalWatcher')
          .mockResolvedValue({ id: 'watcher-1' } as never);
        jest
          .spyOn(service, 'captureLocalExecutionScope')
          .mockImplementation((scope) =>
            Promise.resolve({ ...scope, createdAt: 'then' }),
          );
        const command = {
          kind: 'command' as const,
          command: 'test -f done',
          intervalSeconds: 5,
          maxAttempts: 3,
        };
        const target = { projectId: 'project-1', worktreeId: 'worktree-1' };
        const cwd = resolveWorktreeCwd(target.projectId, target.worktreeId);
        await mkdir(cwd, { recursive: true });
        await expect(
          ask(command, { ...target, cwd: tmpdir() }),
        ).resolves.toEqual(refused(BOT_WATCH_FOLDER_CHANGED));
        for (const other of [target, { ...chat, cwd }])
          await expect(ask(command, other)).resolves.toMatchObject({
            status: 'error',
          });
        expect(made).not.toHaveBeenCalled();
        await expect(ask(command, { ...target, cwd })).resolves.toMatchObject({
          report: { accepted: true },
        });
        expect(made.mock.calls[0]?.[0]).toMatchObject({ cwd });
        expect(made.mock.calls[0]?.[5]).toEqual({
          ...target,
          createdAt: 'then',
        });
      });

      it("answers in the words of the Bot's own tools, and only for its own chat", async () => {
        await expect(
          ask({ kind: 'setup', inputJson: '{"watchers":[]}' }),
        ).resolves.toEqual(refused('or the equivalent cowork chat'));
      });

      it("CAN-9910: saves a project turn's Bots with its watcher, and makes none without them", async () => {
        const service = getAppAdvisorWatcherService();
        const made = jest
          .spyOn(service, 'createLocalWatcher')
          .mockResolvedValue({ id: 'watcher-1' } as never);
        const setup = jest
          .spyOn(service, 'setup')
          .mockRejectedValue(new Error('Stopped here.'));
        await expect(ask(wakeup, undefined, recipient)).resolves.toMatchObject({
          report: { accepted: true },
        });
        const named = { chatTurn: false, startedByBots: origins.origins };
        expect(made.mock.calls[0]?.[3]).toEqual(named);
        const inputJson = '{"watchers":[{"target":{"pipelineId":"build"}}]}';
        await ask({ kind: 'setup', inputJson }, undefined, recipient);
        expect(setup.mock.calls[0]?.[2]?.armedByAgentTurn).toEqual(named);
        for (const unread of [
          { kind: 'floor' as const },
          { kind: 'set' as const, origins: [] },
        ])
          await expect(
            executeDesktopWatcherAgentCreate(
              {
                recipient,
                request: wakeup,
                createdBy: 'toolu-1',
                chatTurn: false,
                botTurn: { origins: unread },
              },
              signal,
            ),
          ).resolves.toMatchObject({ status: 'error' });
        expect(made).toHaveBeenCalledTimes(1);
      });
    });
  });
}
