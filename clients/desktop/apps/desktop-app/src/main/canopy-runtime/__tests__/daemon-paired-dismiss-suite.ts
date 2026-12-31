import { ChatSendAuthorizationRevokedError } from '../../services/chat-dispatch-authorization';
import { dispatchTrustedChatCommand } from '../core-chat-command-adapter';
import { routeChatLiveTurnInstructions } from '../daemon-chat-live-turns-route';
import { remoteBridgeCaller } from '../desktop-ipc-caller';

const ACTION = 'core.chat.inputDelivery.action';

export function registerDaemonPairedDismissSuite(): void {
  it("sends a paired device's Dismiss of a waiting message only while its pairing holds, and only for the chat and action it named (CAN-9909)", async () => {
    const press = (
      action: string,
      paired: boolean,
      forged: object = {},
    ): { readonly sent: jest.Mock; readonly answer: Promise<unknown> } => {
      const sent = jest.fn(() =>
        Promise.resolve({
          commandId: 'press-1',
          revision: 4,
          outcome: 'applied',
        }),
      );
      const handler = routeChatLiveTurnInstructions(
        { [ACTION]: () => Promise.reject(new Error('In process')) },
        (_scope, run) => run(),
        () => Promise.resolve(undefined),
        {
          route: () => 'daemon',
          platform: () => 'win32',
          session: () => Promise.resolve({ instruction: sent } as never),
        },
      )[ACTION];
      const answer = dispatchTrustedChatCommand(
        {
          schemaVersion: 1,
          commandId: 'press-1',
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          command: {
            type: 'chat.input_delivery_action',
            chatId: 'chat-1',
            rowId: 'row-1',
            rowRevision: 3,
            action,
          },
        } as never,
        {
          port: {} as never,
          caller: remoteBridgeCaller(
            { controllerDeviceId: 'phone-1', bridgeId: 7 },
            ['core.chat.write'],
          ),
          instruction: (_name: string, params: object, context: object) =>
            handler?.(
              { ...params, ...forged } as never,
              {
                ...context,
                requestId: 'request-1',
                signal: new AbortController().signal,
              } as never,
            ),
          executionOptions: {
            remoteController: true,
            oneWindowController: true,
            remoteInput: true,
            canCommitSend: (): boolean => paired,
          },
        } as never,
      );
      return { sent, answer };
    };
    const held = press('dismiss', true);
    await expect(held.answer).resolves.toMatchObject({ outcome: 'applied' });
    expect(held.sent.mock.calls).toEqual([
      [
        ACTION,
        expect.objectContaining({
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          chatId: 'chat-1',
          rowId: 'row-1',
          action: 'dismiss',
        }),
        expect.anything(),
      ],
    ]);
    const unpaired = press('dismiss', false);
    await expect(unpaired.answer).rejects.toBeInstanceOf(
      ChatSendAuthorizationRevokedError,
    );
    expect(unpaired.sent).not.toHaveBeenCalled();
    for (const { sent, answer } of [
      press('dismiss', true, { chatId: 'chat-2' }),
      press('resend', true),
      press('edit', true),
    ]) {
      await expect(answer).rejects.toMatchObject({
        payload: { details: { reason: 'remote_authorization_unbound' } },
      });
      expect(sent).not.toHaveBeenCalled();
    }
  });
}
