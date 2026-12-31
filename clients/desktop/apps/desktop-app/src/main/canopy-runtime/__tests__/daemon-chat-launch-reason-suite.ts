import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { BackgroundServiceRefusedBeforeSaveError } from '../../agent-runs/background-service-refusal';
import { typedChatDaemonError } from '../daemon-chat-session';
import { markUnreachable } from '../electron-daemon-connection';
import { routeChatSendToDaemon } from '../daemon-chat-send-launch';

const WHY =
  'An agent process from before the restart may still be working in this folder: claude (PID 4242).';
const FIXED = 'The turn did not start.';

async function refusalOf(
  readTranscript: () => Promise<unknown>,
): Promise<CanopyOperationError> {
  const launch = (
    _params: unknown,
    attempt: { markDispatched(): void },
  ): Promise<unknown> => {
    attempt.markDispatched();
    return Promise.resolve({
      disposition: 'rejected',
      reason: 'harness_unavailable',
      attemptRef: 'att-1',
      admissionGeneration: 1,
      turnRunId: 'run-1',
      durableRevision: 2,
    });
  };
  const sent = routeChatSendToDaemon(
    {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      userMessageId: 'm-1',
      text: 'hello',
      initiationSource: 'user',
      model: 'claude-sonnet',
      approvalMode: 'auto',
    } as never,
    {
      caller: () => ({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:7',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.chat.read', 'core.chat.write'],
      }),
      send: ({ messageId }: { messageId: string }) =>
        Promise.resolve({
          commandId: 'c',
          revision: 1,
          outcome: 'applied',
          messageId,
          launchReceipt: { attemptRef: 'att-1', admissionGeneration: 1 },
        }),
      findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
      resolveCwd: () => '/host/only/worktree',
      approvalRevision: () => 3,
      route: () => 'daemon',
      platform: () => 'win32',
      writes: { launch },
      readTranscript,
    } as never,
  );
  const error: unknown = await sent.then(
    () => null,
    (caught: unknown) => caught,
  );
  if (!(error instanceof CanopyOperationError))
    throw new Error('The send was not refused.');
  return error;
}

const timedOut = (): CanopyClientError =>
  new CanopyClientError({
    kind: 'deadline_exceeded',
    message: 'Setup timed out.',
    retry: { kind: 'never' },
  });

async function failedBeforeSave(
  step: 'billing' | 'root' | 'folder',
  failure: Error,
): Promise<{ error: unknown; send: jest.Mock }> {
  const send = jest.fn();
  const sent = routeChatSendToDaemon(
    {
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'chat-1',
      userMessageId: `m-${step}`,
      text: 'hello',
      initiationSource: 'user',
      model: 'claude-sonnet',
      approvalMode: 'auto',
      ...(step === 'billing' && {
        billing: {
          from: 'composer',
          displayed: 'subscription',
          choice: { kind: 'default' },
        },
      }),
    } as never,
    {
      caller: () => ({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:7',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: ['core.chat.read', 'core.chat.write'],
      }),
      send,
      servesBilling: () => Promise.reject(failure),
      findWorkerRoot: () =>
        step === 'root'
          ? Promise.reject(failure)
          : Promise.resolve({ id: 'root-a' }),
      resolveCwd: () => {
        if (step === 'folder') throw failure;
        return '/host/only/worktree';
      },
      approvalRevision: () => 3,
      route: () => 'daemon',
      platform: () => 'win32',
      localComposer: {
        disconnected: (cause: unknown) => {
          throw new BackgroundServiceRefusedBeforeSaveError(cause);
        },
      },
    } as never,
  );
  const error: unknown = await sent.then(
    () => null,
    (caught: unknown) => caught,
  );
  return { error, send };
}

const row = (id: string, text: string): object => ({
  id,
  role: 'system',
  timestamp: 1,
  blocks: [{ type: 'text', text }],
});

export function registerDaemonChatLaunchReasonSuite(): void {
  it('says why the daemon did not start a turn, from its own message only (CAN-10760)', async () => {
    const stored = (id: string) => (): Promise<unknown> =>
      Promise.resolve({ messages: [row(id, WHY)] });
    const error = await refusalOf(stored('m-1-send-error'));
    expect(error.message).toBe(WHY);
    expect(error.payload).toMatchObject({
      code: 'core.chat.turn.launch.refused',
      details: { reason: 'harness_unavailable' },
    });
    const other = await refusalOf(stored('m-0-send-error'));
    expect(other.message).toBe(FIXED);
  });

  it.each(['billing', 'root', 'folder'] as const)(
    'gives the message back when connecting to the daemon times out at the %s read, before anything is saved',
    async (step) => {
      const { error, send } = await failedBeforeSave(
        step,
        typedChatDaemonError(
          markUnreachable(timedOut(), 'connect_timeout'),
        ) as Error,
      );
      expect(error).toBeInstanceOf(BackgroundServiceRefusedBeforeSaveError);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('does not call a connected daemon that answers too late unreachable', async () => {
    const late = typedChatDaemonError(timedOut()) as Error;
    const { error, send } = await failedBeforeSave('root', late);
    expect(error).toBe(late);
    expect(send).not.toHaveBeenCalled();
  });
}
