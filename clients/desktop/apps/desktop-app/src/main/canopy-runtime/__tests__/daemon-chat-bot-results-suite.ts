import {
  QUIET_MS,
  SCOPE,
  eventually,
  pause,
} from './daemon-chat-after-commit-suite';
import { botRuns, withBots } from './daemon-chat-bot-turn-ends-suite';
import { ANSWER, ended } from './daemon-chat-turn-ended-suite';

export function registerDaemonChatBotResultsSuite(): void {
  describe("core-daemon posts a task's answer from its own chats (CAN-9905, CAN-9911)", () => {
    it('posts the answer once, only to the Bot that asked, and reads it only after main marked its chat', async () => {
      await withBots(async (harness) => {
        const { launch, launchForBot, finish, results, desktop, ledger } =
          harness;
        let mark = (): void => undefined;
        desktop.marking = new Promise<void>((resolve) => {
          mark = resolve;
        });
        const pages = jest.spyOn(harness.repository, 'readTranscriptTail');
        const wholes = jest.spyOn(harness.repository, 'consumeTranscript');
        const reads = (): number =>
          [...pages.mock.calls, ...wholes.mock.calls].filter(
            ([{ projectId }]) => projectId === SCOPE.projectId,
          ).length;
        const checks = ['before the read', 'to mark the chat'];
        try {
          await launchForBot('m-1');
          await finish('m-1', 'completed');
          await eventually(() => expect(desktop.checks).toEqual(checks));
          const before = reads();
          await pause(QUIET_MS);
          expect([reads(), await results()]).toEqual([before, []]);
          mark();
          await eventually(async () =>
            expect(await results()).toEqual([ANSWER]),
          );
          expect(reads()).toBeGreaterThan(before);
        } finally {
          mark();
          pages.mockRestore();
          wholes.mockRestore();
        }
        await launch('m-2');
        await finish('m-2', 'completed');
        await ended('m-2');
        await pause(QUIET_MS);
        expect(await results()).toEqual([ANSWER]);
        expect(desktop.checks).toEqual(checks);
        expect((await ledger()).pending).toEqual([]);
      });
    });

    it("still owes the answer while the Bot's chat runs a turn, and posts it once the chat is idle", async () => {
      await withBots(async (harness) => {
        const { launchForBot, finish, results } = harness;
        await botRuns(harness, 'streaming');
        await launchForBot('m-1');
        await finish('m-1', 'completed');
        await ended('m-1');
        await pause(2 * QUIET_MS);
        expect(await results()).toEqual([]);
        await botRuns(harness, 'completed');
        await eventually(async () => expect(await results()).toEqual([ANSWER]));
      });
    });
  });
}
