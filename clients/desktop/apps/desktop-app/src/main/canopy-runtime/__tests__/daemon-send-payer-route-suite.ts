import type * as SendLaunchModule from '../daemon-chat-send-launch';
import { CanopyOperationError } from '@canopy/core-runtime';

jest.mock('../../services/files-service', () => ({
  listFileTreeRoots: jest.fn(),
}));

export function registerDaemonSendPayerRouteSuite(): void {
  describe('a send core-daemon may refuse for who pays', () => {
    describe('main chat send under the daemon route launches through core.chat.turn.launch (CAN-9199 CQ-2b-1a)', () => {
      const windowCaller = {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-web-contents:7',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop' as const,
        grants: ['core.chat.read' as const, 'core.chat.write' as const],
      };
      const receipt = { attemptRef: 'att-1', admissionGeneration: 1 };
      const binding = {
        attemptRef: 'att-1',
        admissionGeneration: 1,
        turnRunId: 'run-1',
        durableRevision: 2,
      };
      const composer = (userMessageId: string, extra: object = {}): never =>
        ({
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
          userMessageId,
          text: 'hello',
          initiationSource: 'user',
          model: 'claude-sonnet',
          thinkingLevel: 'high',
          approvalMode: 'auto',
          ...extra,
        }) as never;

      function harness(
        options: {
          caller?: unknown;
          root?: { id: string } | null;
          sent?: (params: { messageId: string }) => unknown;
          launched?: () => Promise<unknown>;
          route?: 'daemon' | 'in_process';
          platform?: 'win32' | null;
        } = {},
      ): {
        deps: never;
        send: jest.Mock<Promise<unknown>, [{ messageId: string }]>;
        launch: jest.Mock<
          Promise<unknown>,
          [unknown, { markDispatched(): void }]
        >;
        findWorkerRoot: jest.Mock;
      } {
        const send = jest.fn((params: { messageId: string }) =>
          Promise.resolve(
            options.sent?.(params) ?? {
              commandId: 'c',
              revision: 1,
              outcome: 'applied',
              messageId: params.messageId,
              launchReceipt: receipt,
            },
          ),
        );
        const launch = jest.fn(
          (_params: unknown, attempt: { markDispatched(): void }) => {
            attempt.markDispatched();
            return (
              options.launched?.() ??
              Promise.resolve({ disposition: 'accepted', ...binding })
            );
          },
        );
        const findWorkerRoot = jest.fn(() =>
          Promise.resolve(
            options.root === undefined ? { id: 'root-a' } : options.root,
          ),
        );
        return {
          send,
          launch,
          findWorkerRoot,
          deps: {
            caller: () => ('caller' in options ? options.caller : windowCaller),
            send,
            findWorkerRoot,
            resolveCwd: () => '/host/only/worktree',
            approvalRevision: () => 3,
            route: () => options.route ?? 'daemon',
            platform: () =>
              'platform' in options ? options.platform : 'win32',
            writes: { launch },
          } as never,
        };
      }

      async function route(): Promise<
        typeof SendLaunchModule.routeChatSendToDaemon
      > {
        return (await import('../daemon-chat-send-launch'))
          .routeChatSendToDaemon;
      }

      async function refusal(promise: Promise<unknown>): Promise<{
        kind: string;
        code?: string;
        details?: Record<string, unknown>;
      }> {
        const error = await promise.then(
          () => null,
          (caught: unknown) => caught,
        );
        expect(error).toBeInstanceOf(CanopyOperationError);
        return (error as CanopyOperationError).payload as never;
      }

      it.each([
        [
          'auto',
          { modelSelectionMode: 'auto' },
          { modelSelectionMode: 'auto' },
        ],
        ['quick', { quickTurn: true }, { quickTurn: true }],
        [
          'persistent',
          {
            providerType: 'codex',
            model: 'gpt-6-sol',
            thinkingLevel: 'persistent',
          },
          {
            harness: { providerType: 'codex', executionHarness: 'codex' },
            model: {
              selectedModelId: 'gpt-6-sol',
              thinkingLevel: 'persistent',
              persistent: {
                model: 'gpt-6-sol',
                harness: 'codex',
                route: 'codex-native',
              },
            },
          },
        ],
      ] as const)(
        'CAN-9909: routing direct sends carries %s through admission and launch',
        async (name, choice, intent) => {
          const h = harness();
          const send = await route();
          await send(composer('choice-' + name, choice), h.deps);
          expect(h.send.mock.calls[0]?.[0]).toMatchObject({
            launchIntent: intent,
          });
          expect(h.launch.mock.calls[0]?.[0]).toMatchObject({ intent });
        },
      );

      it('uses the saved plugins only when a local tools-on message names the same ones', async () => {
        const settings = await import('../daemon-chat-hosted-turn-settings');
        const pluginSelections = {
          collectionIds: ['docs'],
          skillRefs: [],
          pluginRefs: [],
        };
        const read = jest
          .spyOn(settings, 'readHostedTurnSettings')
          .mockResolvedValue({
            status: 'read',
            stored: { pluginSelections },
            answered: ['pluginSelections'],
            unreadable: [],
          });
        try {
          const send = await route();
          const h = harness();
          const selected = { pluginSelections, deferredToolsAllowed: true };
          await send(composer('same-plugins', selected), h.deps);
          expect(h.send.mock.calls[0]?.[0]).not.toHaveProperty(
            'pluginSelections',
          );
          expect(h.launch).toHaveBeenCalledTimes(1);
          await expect(
            send(
              composer('different-plugins', {
                ...selected,
                pluginSelections: {
                  ...pluginSelections,
                  collectionIds: ['other'],
                },
              }),
              h.deps,
            ),
          ).rejects.toThrow(/plugins differ/);
          await expect(
            send(
              composer('tools-off', {
                ...selected,
                deferredToolsAllowed: false,
              }),
              h.deps,
            ),
          ).rejects.toThrow();
          expect(h.send).toHaveBeenCalledTimes(1);
        } finally {
          read.mockRestore();
        }
      });

      it('CAN-9909: routing direct sends queues a quick follow-up without steering the active turn', async () => {
        const h = harness();
        const send = await route();
        await send(
          composer('quick-queue', {
            quickTurn: true,
            sendWhileRunning: 'steer',
            steerTurnId: 'running',
          }),
          h.deps,
        );
        const saved = h.send.mock.calls[0]?.[0];
        expect(saved).toMatchObject({
          sendWhileRunning: 'queue',
          launchIntent: { quickTurn: true },
        });
        expect(saved).not.toHaveProperty('steerTurnId');
      });

      it('CAN-9909: routing direct sends never drops the payer to get Auto through an older daemon', async () => {
        const h = harness();
        const send = await route();
        await expect(
          send(
            composer('old-auto', {
              modelSelectionMode: 'auto',
              billing: {
                from: 'composer',
                displayed: 'subscription',
                choice: { kind: 'default' },
              },
            }),
            h.deps,
          ),
        ).rejects.toThrow();
        expect(h.send).not.toHaveBeenCalled();
        expect(h.launch).not.toHaveBeenCalled();
      });

      it('CAN-6997: a send whose daemon cannot say whether it reads the payer comes back to the composer, unless an earlier try may have arrived', async () => {
        const send = await route();
        const billing = {
          from: 'composer',
          displayed: 'subscription',
          choice: { kind: 'default' },
        };
        const unread = (h: { deps: never }): never =>
          ({
            ...(h.deps as object),
            servesBilling: () => Promise.reject(new Error('No answer.')),
          }) as never;
        const fresh = harness();
        await expect(
          send(composer('payer-unread-1', { billing }), unread(fresh)),
        ).rejects.toMatchObject({
          name: 'WorkflowChatSendRefusedError',
          message: 'No answer.',
        });
        expect(fresh.send).not.toHaveBeenCalled();

        await expect(
          send(composer('payer-unread-2'), harness().deps),
        ).resolves.toEqual({ disposition: 'dispatched' });
        const again = harness();
        await expect(
          send(composer('payer-unread-2', { billing }), unread(again)),
        ).rejects.toMatchObject({ name: 'MainHostedDeliveryUnknownError' });
        expect(again.send).not.toHaveBeenCalled();
      });

      it.each([
        ['approval settings', 'stopped', true],
        ['approval settings', 'already_settled', false],
        ['approval settings', 'refused', false],
        ['payer', 'stopped', true],
        ['payer', 'already_settled', false],
      ] as const)(
        'CAN-9909: a queued message withdrawn because the %s changed goes back to the composer only when it was taken back (%s)',
        async (changed, answer, handedBack) => {
          const send = await route();
          const h = harness({
            sent: ({ messageId }) => ({
              commandId: 'c',
              revision: 1,
              outcome: 'applied',
              messageId,
              launchReceipt: receipt,
              queued: true,
            }),
            launched: () =>
              Promise.reject(
                new CanopyOperationError({
                  kind: 'failed_precondition',
                  code: 'core.chat.turn.launch.refused',
                  message: 'What pays changed.',
                  details: { reason: 'billing_choice_changed' },
                  retry: { kind: 'never' },
                }),
              ),
          });
          const stop = jest.fn(() =>
            answer === 'refused'
              ? Promise.reject(
                  new CanopyOperationError({
                    kind: 'permission_denied',
                    message: 'Not allowed.',
                    retry: { kind: 'never' },
                  }),
                )
              : Promise.resolve({ attemptStop: answer }),
          );
          const policyTierRevision = jest.fn(() => 2);
          if (changed === 'approval settings')
            policyTierRevision.mockReturnValueOnce(1);
          const sending = send(
            composer(`queued-${changed.replace(' ', '-')}-${answer}`),
            {
              ...(h.deps as object),
              stop,
              policyTierRevision,
            } as never,
          );
          if (handedBack)
            await expect(sending).rejects.toMatchObject({
              name: 'WorkflowChatSendRefusedError',
              message:
                changed === 'payer'
                  ? 'What pays changed.'
                  : 'The approval settings changed while it was being queued. Send it again to use the current ones.',
            });
          else
            await expect(refusal(sending)).resolves.toMatchObject({
              details: {
                reason:
                  changed === 'payer'
                    ? 'billing_choice_changed'
                    : 'approval_stale',
              },
            });
          expect(stop).toHaveBeenCalledTimes(1);
          expect(h.launch).toHaveBeenCalledTimes(changed === 'payer' ? 1 : 0);
        },
      );
    });
  });
}
