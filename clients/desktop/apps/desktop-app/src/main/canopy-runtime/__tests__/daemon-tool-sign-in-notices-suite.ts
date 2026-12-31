import {
  toolSignInWaitId,
  type ToolSignInResume,
} from '@canopy/protocol/auth-recovery';
import { createDaemonToolSignInNoticesStep } from '../../services/daemon-tool-sign-in-notices';
import type { DaemonChatCommit } from '../daemon-chat-commits';

const TARGET = {
  projectId: 'project-1',
  worktreeId: 'worktree-1',
  chatId: 'chat-1',
};
const FAILURE = {
  dependencyClass: 'mcp' as const,
  dependencyId: 'linear:work',
  displayName: 'Linear',
  failureClass: 'expired' as const,
  recovery: {
    kind: 'mcp_oauth' as const,
    serverId: 'linear',
    configId: 'work',
  },
};

const commit = (failed: boolean): DaemonChatCommit =>
  ({
    workspaceId: TARGET.projectId,
    worktreeId: TARGET.worktreeId,
    chatIds: [TARGET.chatId],
    changeTypes: ['message.upserted'],
    event: {
      changes: [
        {
          type: 'message.upserted',
          chatId: TARGET.chatId,
          message: {
            id: 'reply-1',
            role: 'assistant',
            timestamp: 1,
            blocks: [
              {
                type: 'tool_result',
                toolUseId: 'call-1',
                output: 'Unauthorized',
                isError: true,
                ...(failed && {
                  authFailure: FAILURE,
                  authFailures: [FAILURE],
                }),
              },
            ],
          },
        },
      ],
    },
  }) as never;

export function registerDaemonToolSignInNoticesSuite(): void {
  describe('CAN-9909: a turn core-daemon stopped for a tool sign-in while nobody was there', () => {
    const noticesFor = async (
      resume: ToolSignInResume | undefined,
      stoppedAt = Date.now() + 1_000,
      failed = true,
    ): Promise<unknown[][]> => {
      const notify = jest.fn(() => Promise.resolve(true));
      const reads = [undefined, resume];
      const step = createDaemonToolSignInNoticesStep({
        getWindow: () => null,
        notify,
        readAgainMs: [0, 0, 0],
        readTurns: () => {
          const saved = reads.length > 1 ? reads.shift() : reads[0];
          return Promise.resolve({
            launchAttempts: [
              {
                attemptRef: 'attempt-1',
                chatId: TARGET.chatId,
                stopRequestId:
                  saved === undefined
                    ? 'tool-sign-in:stopping:attempt-1'
                    : toolSignInWaitId(
                        { resume: saved, stoppedAt },
                        'attempt-1',
                      ),
              },
            ],
          } as never);
        },
      });
      void step.onCommit(commit(failed));
      void step.onCommit(commit(failed));
      await step.idle();
      void step.onCommit(commit(failed));
      await step.idle();
      return notify.mock.calls;
    };

    it('is told once, with the connection that needs the sign-in', async () => {
      expect(await noticesFor('background')).toEqual([
        [TARGET, [FAILURE], expect.any(Function)],
      ]);
    });

    it.each<
      [string, ToolSignInResume | undefined, number | undefined, boolean]
    >([
      ['a person started the turn', 'person', undefined, true],
      ['core-daemon goes on by itself', 'automatic', undefined, true],
      ['it stopped before the app started', 'background', 1, true],
      ['no connection failed', 'background', undefined, false],
      ['the turn is not saved as stopped', undefined, undefined, true],
    ])('is not told when %s', async (_name, resume, stoppedAt, failed) => {
      expect(await noticesFor(resume, stoppedAt, failed)).toEqual([]);
    });
  });
}
