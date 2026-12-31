import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  resumeDaemonStoppedChatTurn,
  routeChatLiveTurnInstructions,
  routeChatTurnResumeInstruction,
} from '../daemon-chat-live-turns-route';
import {
  routeChatSendToDaemon,
  stopDaemonLaunchedTurn,
} from '../daemon-chat-send-launch';
import {
  AGENT_STILL_STOPPING,
  isAgentStopping,
  noteStoppingAgent,
} from '../main-hosted-stopping-agents';

const WINDOW = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
} as const;
const RECEIPT = { attemptRef: 'att-1', admissionGeneration: 1 };

const ticks = async (count = 20): Promise<void> => {
  for (let tick = 0; tick < count; tick += 1)
    await new Promise((resolve) => setImmediate(resolve));
};

let chats = 0;

interface StoppingChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly stop: PromiseWithResolvers<void>;
  readonly closed: PromiseWithResolvers<void>;
  readonly lose: () => void;
}

function stoppingChat(): StoppingChat {
  const chat = {
    projectId: 'project-1',
    worktreeId: 'worktree-1',
    chatId: `chat-stopping-${(chats += 1)}`,
  };
  const stop = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  return {
    ...chat,
    stop,
    closed,
    lose: () => noteStoppingAgent(chat, stop.promise, () => closed.promise),
  };
}

interface Sent {
  readonly result: Promise<unknown>;
  readonly saving: Promise<void>;
  readonly send: jest.Mock;
  readonly launch: jest.Mock;
  readonly withdraw: jest.Mock;
}

function sendTo(
  { projectId, worktreeId, chatId }: StoppingChat,
  options: {
    readonly caller?: object;
    readonly whileSaving?: () => void;
    readonly messageId?: string;
  } = {},
): Sent {
  const request: ChatSendMessageRequest = {
    projectId,
    worktreeId,
    chatId,
    userMessageId: options.messageId ?? 'm-1',
    text: 'hello',
    initiationSource: 'user',
    providerType: 'claude',
    model: 'claude-sonnet',
    approvalMode: 'auto',
  };
  const saving = Promise.withResolvers<void>();
  const send = jest.fn(({ messageId }: { messageId: string }) => {
    options.whileSaving?.();
    saving.resolve();
    return Promise.resolve({
      commandId: 'c',
      revision: 1,
      outcome: 'applied',
      messageId,
      launchReceipt: RECEIPT,
    });
  });
  const launch = jest.fn(
    (_params: unknown, attempt: { markDispatched(): void }) => {
      attempt.markDispatched();
      return Promise.resolve({
        ...RECEIPT,
        disposition: 'accepted',
        turnRunId: 'run-1',
        durableRevision: 2,
      });
    },
  );
  const withdraw = jest.fn(
    (_params: unknown, attempt: { markDispatched(): void }) => {
      attempt.markDispatched();
      return Promise.resolve({ attemptStop: 'stopped' });
    },
  );
  const result = routeChatSendToDaemon(request, {
    caller: () => options.caller ?? WINDOW,
    send,
    findWorkerRoot: () => Promise.resolve({ id: 'root-a' }),
    resolveCwd: () => '/host/only/worktree',
    approvalRevision: () => 3,
    route: () => 'daemon',
    platform: () => 'linux',
    writes: { launch },
    stop: withdraw,
  } as never);
  result.catch(() => undefined);
  return { result, saving: saving.promise, send, launch, withdraw };
}

export function registerMainHostedStoppingAgentsSuite(): void {
  describe('a chat whose last agent main still stops (CAN-9908 row 210)', () => {
    it('sends a message only once the agent stopped, and at once in every other chat', async () => {
      const chat = stoppingChat();
      chat.lose();
      const { result, send, launch } = sendTo(chat);
      await expect(sendTo(stoppingChat()).result).resolves.toEqual({
        disposition: 'dispatched',
      });
      await ticks();
      expect(send).not.toHaveBeenCalled();
      chat.stop.resolve();
      await expect(result).resolves.toEqual({ disposition: 'dispatched' });
      expect(send).toHaveBeenCalledTimes(1);
      expect(launch).toHaveBeenCalledTimes(1);
    });

    it('gives the message back, unsaved, while the agent may still work', async () => {
      const chat = stoppingChat();
      chat.lose();
      const first = sendTo(chat);
      chat.stop.reject(new Error('The harness did not stop in time.'));
      await expect(first.result).rejects.toMatchObject({
        name: 'WorkflowChatSendRefusedError',
        message: AGENT_STILL_STOPPING,
      });
      const fromHook = sendTo(chat, {
        caller: { ...WINDOW, clientInstanceId: 'desktop-main:hook' },
      });
      await expect(fromHook.result).rejects.toMatchObject({
        name: 'ChatTurnBusyError',
      });
      for (const { send, launch } of [first, fromHook]) {
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
      }

      chat.closed.resolve();
      await ticks();
      expect(isAgentStopping(chat)).toBe(false);
      await expect(sendTo(chat).result).resolves.toEqual({
        disposition: 'dispatched',
      });
    });

    it('hands no message back that core-daemon may have run', async () => {
      const chat = stoppingChat();
      await expect(sendTo(chat).result).resolves.toEqual({
        disposition: 'dispatched',
      });
      chat.lose();
      chat.stop.reject(new Error('The harness did not stop in time.'));
      const again = sendTo(chat);
      await expect(again.result).rejects.toMatchObject({
        name: 'MainHostedDeliveryUnknownError',
        message:
          "Couldn't confirm whether your message was sent. Check the chat before sending it again.",
      });
      const other = sendTo(chat, { messageId: 'm-2' });
      await expect(other.result).rejects.toMatchObject({
        name: 'WorkflowChatSendRefusedError',
        message: AGENT_STILL_STOPPING,
      });
      for (const { send, launch } of [again, other]) {
        expect(send).not.toHaveBeenCalled();
        expect(launch).not.toHaveBeenCalled();
      }
    });

    it('gives the message back when a Stop comes while it waits', async () => {
      const chat = stoppingChat();
      chat.lose();
      const { result, send } = sendTo(chat);
      await ticks();
      await stopDaemonLaunchedTurn(
        {
          projectId: chat.projectId,
          worktreeId: chat.worktreeId,
          chatId: chat.chatId,
          expectedUserMessageId: 'm-1',
        },
        {
          caller: () => WINDOW as never,
          oneWindow: false,
          route: () => 'daemon',
          platform: () => 'linux',
          stopRetry: () => Promise.resolve(false),
        },
      );
      await expect(result).rejects.toThrow(
        'The message was stopped before it was sent.',
      );
      expect(send).not.toHaveBeenCalled();
      chat.stop.resolve();
    });

    it('withdraws its turn when main hears of the loss while the message is saved', async () => {
      const chat = stoppingChat();
      const { result, saving, launch, withdraw } = sendTo(chat, {
        whileSaving: chat.lose,
      });
      await saving;
      chat.stop.reject(new Error('The harness did not stop in time.'));
      await expect(result).rejects.toMatchObject({
        payload: {
          code: 'core.chat.turn.launch.refused',
          message: AGENT_STILL_STOPPING,
          details: { reason: 'agent_stopping' },
        },
      });
      expect(launch).not.toHaveBeenCalled();
      expect(withdraw).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['Run now', 'core.chat.queue.entry.force', { entryId: 'q-1' }],
      [
        'Send again',
        'core.chat.inputDelivery.action',
        { rowId: 'row-1', rowRevision: 1, action: 'resend' },
      ],
      ['Resume', undefined, {}],
      ['A Resume another part of the app asks for', undefined, {}],
    ] as const)(
      '%s waits for the agent too, and starts nothing beside one that may work',
      async (what, name, fields) => {
        const instruction = jest.fn((sent: string) =>
          Promise.resolve(
            sent === 'core.chat.turn.resume'
              ? { disposition: 'stale' }
              : { commandId: 'force-1', revision: 1, outcome: 'applied' },
          ),
        );
        const options = {
          route: () => 'daemon' as const,
          platform: () => 'linux' as const,
          session: (): Promise<never> =>
            Promise.resolve({ instruction } as never),
        };
        const context = {
          caller: WINDOW,
          metadata: { idempotencyKey: 'force-1' },
          signal: new AbortController().signal,
        } as never;
        const press = ({
          projectId,
          worktreeId,
          chatId,
        }: StoppingChat): unknown => {
          if (what === 'Resume')
            return resumeDaemonStoppedChatTurn(
              { projectId, worktreeId, chatId, userMessageId: 'm-0' },
              options,
            );
          const scope = { workspaceId: projectId, worktreeId };
          if (name === undefined)
            return routeChatTurnResumeInstruction(options)(
              { scope, chatId, userMessageId: 'm-0' },
              context,
            );
          return routeChatLiveTurnInstructions(
            {
              'core.chat.queue.entry.force': jest.fn(),
              'core.chat.inputDelivery.action': jest.fn(),
            },
            (_scope, run) => run(),
            () => Promise.resolve(undefined),
            options,
          )[name]?.(
            {
              scope,
              commandId: 'force-1',
              chatId,
              ...fields,
              _meta: { idempotencyKey: 'force-1' },
            } as never,
            context,
          );
        };
        const chat = stoppingChat();
        chat.lose();
        const pressed = press(chat);
        await ticks();
        expect(instruction).not.toHaveBeenCalled();
        chat.stop.resolve();
        await pressed;
        expect(instruction).toHaveBeenCalledTimes(1);

        const stuck = stoppingChat();
        stuck.lose();
        stuck.stop.reject(new Error('The harness did not stop in time.'));
        await expect(press(stuck)).rejects.toMatchObject({
          payload: {
            message: AGENT_STILL_STOPPING,
            details: { reason: 'agent_stopping' },
          },
        });
        expect(instruction).toHaveBeenCalledTimes(1);
      },
    );
  });
}
