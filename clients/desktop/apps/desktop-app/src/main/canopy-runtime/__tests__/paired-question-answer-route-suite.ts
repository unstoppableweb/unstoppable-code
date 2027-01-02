import * as electron from 'electron';
import { CanopyClientError } from '@canopy/core-client';
import { REMOTE_BRIDGE_CHANNELS } from '@canopy/desktop-shared/remote-control/bridge-channels';
import type {
  ChatCommand,
  ChatCommandExecutionOptions,
} from '@canopy/desktop-shared/types';
import type { DeviceKind } from '@canopy/protocol/device-relay';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
} from '@canopy/protocol/chat-targets';
import {
  markPersonOnlyChatQuestion,
  REMOTE_QUESTION_ANSWER_REFUSAL,
} from '../../chat-questions/remote-answers';
import {
  createBridgeWindow,
  remoteBridgeCommitGuard,
} from '../../remote-control/host/bridge-window';
import { setRemoteControllerNameResolver } from '../../remote-control/host/remote-sender-label';
import { CHAT_ANSWER_AUTHORIZATION_REVOKED_MESSAGE as REVOKED } from '../../services/chat-dispatch-authorization';
import { respondDaemonChatQuestion } from '../daemon-chat-live-turns-route';
import { settlePairedQuestionByRequestId } from '../daemon-paired-question-answer';
import { remoteBridgeCaller } from '../desktop-ipc-caller';
import {
  answer,
  askIn,
  BOTH,
  BOTH_OPEN,
  cardsIn,
  COWORK,
  dismiss,
  LAUNCH,
  lostReply,
  ORDINARY,
  question,
  RESPOND,
  SETTINGS,
  TOOLS_ON,
  unchanged,
  WINDOW_CALLER,
  withWindow,
  type Scope,
  type Setup,
  type Window,
} from './async-question-answer-route-suite';

export const DEVICE = 'phone-1';

export interface Device {
  readonly sender: { readonly id: number };
  readonly caller: ReturnType<typeof remoteBridgeCaller>;
  readonly unpair: () => void;
  readonly close: () => void;
  readonly options: () => ChatCommandExecutionOptions;
}

let nextId = 7_000;
let onReady: ((event: object) => void) | undefined;

export async function pair(
  controllerDeviceId = DEVICE,
  oneWindow = false,
  legacyEffort = false,
  controllerKind: DeviceKind = oneWindow ? 'desktop' : 'mobile',
): Promise<Device> {
  const id = (nextId += 1);
  jest.spyOn(electron.ipcMain, 'on').mockImplementation(((
    channel: string,
    listener: typeof onReady,
  ) => {
    if (channel === REMOTE_BRIDGE_CHANNELS.ready) onReady = listener;
    return electron.ipcMain;
  }) as never);
  const webContents = {
    id,
    on: (): void => undefined,
    send: (): void => undefined,
    isDestroyed: (): boolean => false,
  };
  jest.spyOn(electron, 'BrowserWindow').mockImplementation(
    () =>
      ({
        webContents,
        on: (): void => undefined,
        isDestroyed: (): boolean => false,
        destroy: (): void => undefined,
        loadURL: (): Promise<void> => {
          onReady?.({ sender: webContents });
          return Promise.resolve();
        },
      }) as never,
  );
  let authorized = true;
  const bridge = await createBridgeWindow({
    controllerDeviceId,
    controllerKind,
    exactWorktreeBaseBranch: true,
    supportsCodexPersistentEffort: !legacyEffort,
    preloadPath: 'remote-bridge.js',
    isAuthorized: () => authorized,
    oneWindow,
    readsSendRefusal: true,
    holdOwner: `session:${controllerDeviceId}`,
  });
  return {
    sender: webContents,
    caller: remoteBridgeCaller(
      { controllerDeviceId, bridgeId: id },
      WINDOW_CALLER.grants,
    ),
    unpair: () => {
      authorized = false;
    },
    close: () => bridge.destroy(),
    options: () => ({
      remoteController: true,
      remoteInput: true,
      canCommitSend: remoteBridgeCommitGuard(webContents),
    }),
  };
}

export async function withDevice(
  setup: Setup,
  run: (window: Window, device: Device) => Promise<void>,
  { scope = ORDINARY, oneWindow = false } = {},
): Promise<void> {
  setRemoteControllerNameResolver((id) => (id === DEVICE ? 'My phone' : null));
  await withWindow(scope, setup, async (window) => {
    const device = await pair(DEVICE, oneWindow);
    try {
      await run(window, device);
    } finally {
      device.close();
      setRemoteControllerNameResolver(() => null);
    }
  });
}

type Channel = 'chat:command' | 'by request id';

async function settleBy(
  channel: Channel,
  window: Window,
  device: Device,
  command: ChatCommand,
  chats: readonly Scope[] = [ORDINARY],
): Promise<string> {
  if (channel === 'chat:command')
    return window.press(command, undefined, { from: device.sender });
  if (
    command.type !== 'chat.answer_question' &&
    command.type !== 'chat.dismiss_question'
  )
    throw new Error('Expected a question command');
  const asked = {
    requestId: command.questionId,
    ...(command.type === 'chat.answer_question' && {
      answers: command.answers,
    }),
    chats: [...chats],
  };
  try {
    const settled = await respondDaemonChatQuestion({
      ...asked,
      remote: true,
      settlePaired: () =>
        settlePairedQuestionByRequestId(asked, device.caller, device.options()),
    });
    return settled === true ? 'applied' : 'not settled';
  } catch (error) {
    return `refused: ${(error as Error).message}`;
  }
}

const refusedBy = (reason: string): CanopyClientError =>
  new CanopyClientError(
    reason === 'not_saved'
      ? {
          kind: 'unavailable',
          message: reason,
          details: { reason },
          retry: { kind: 'same_request', delayMs: 1_000 },
        }
      : {
          kind: 'failed_precondition',
          message: reason,
          details: { reason },
          retry: { kind: 'never' },
        },
  );

export function registerPairedQuestionAnswerRouteSuite(): void {
  describe("a paired device's answer to an agent's question", () => {
    it.each([
      ['a phone', false],
      ["another computer's window", true],
    ])(
      '%s: the answer waits for main once as that device, and a Dismiss sends nothing',
      async (_who, oneWindow) => {
        await withDevice(
          TOOLS_ON,
          async (window, { sender }) => {
            window.on(RESPOND, lostReply);
            const press = (): Promise<string> =>
              window.press(answer(), 'cmd-1', { from: sender });
            const [pressed, joined] = await Promise.all([press(), press()]);
            expect(pressed).toMatch(/^(already_)?applied$/);
            expect(joined).toBe(pressed);
            expect(await press()).toBe('already_applied');
            expect(
              await window.press(dismiss(), undefined, { from: sender }),
            ).toBe('applied');
            expect(await window.openCards()).toEqual([]);
            expect(await window.messages()).toEqual({
              inChat: [],
              waiting: [
                expect.objectContaining({
                  text: expect.stringContaining('A: next') as string,
                  remoteInput: true,
                  remoteSenderLabel: 'My phone',
                }),
              ],
            });
            expect(await window.attempt('answer-cmd-1')).toMatchObject({
              pairedSender: {
                controllerDeviceId: DEVICE,
                bridgeId: sender.id,
              },
              intent: { approval: { mode: 'auto' } },
            });
            expect(window.sent).toEqual([]);
            expect(window.params(LAUNCH)).toEqual([]);
          },
          { oneWindow },
        );
      },
    );

    it('saves nothing once the pairing ended: before the press, while main reads the chat, at the last check, or when that check fails', async () => {
      await withDevice(TOOLS_ON, async (window, device) => {
        for (const end of ['unpair', 'close'] as const) {
          const gone = await pair();
          const executionOptions = gone.options();
          gone[end]();
          await unchanged(window, async () => {
            for (const command of BOTH)
              expect(
                await window.pressAs(command, {
                  caller: gone.caller,
                  executionOptions,
                }),
              ).toMatchObject({ outcome: 'rejected', reason: REVOKED });
          });
        }
        const reading = await pair();
        await unchanged(window, async () => {
          window.on(SETTINGS, async (params, real) => {
            const read = await real(params);
            reading.unpair();
            return read;
          });
          expect(
            await window.press(answer(), undefined, { from: reading.sender }),
          ).toBe(`rejected: ${REVOKED}`);
        });
        expect(window.params(RESPOND)).toEqual([]);
        for (const end of ['unpair', 'close', 'fail'] as const)
          for (const command of BOTH) {
            const last = await pair();
            window.daemon.beforePairingCheck = (): void => {
              if (end === 'fail') throw new Error('Main did not answer.');
              last[end]();
            };
            await unchanged(window, async () =>
              expect(
                await window.press(command, undefined, { from: last.sender }),
              ).toMatch(
                end === 'fail' ? /^rejected: .*could not check/ : REVOKED,
              ),
            );
            last.close();
          }
        expect(await settleBy('chat:command', window, device, answer())).toBe(
          'applied',
        );
      });
    });

    it('refuses a secret and a person-only question on both ways in, before core-daemon is asked', async () => {
      await withDevice(TOOLS_ON, async (window, device) => {
        await window.seed(
          question('q-secret', { secret: true }),
          question('q-person'),
          question('q-secret-wait', { secret: true }, null),
          question('q-person-wait', {}, null),
        );
        markPersonOnlyChatQuestion('q-person');
        markPersonOnlyChatQuestion('q-person-wait');
        await unchanged(window, async () => {
          for (const [channel, ids] of [
            ['chat:command', ['q-secret', 'q-person']],
            ['by request id', ['q-secret-wait', 'q-person-wait']],
          ] as const)
            for (const id of ids)
              for (const command of [answer(id), dismiss(id)])
                expect(
                  await settleBy(channel, window, device, command),
                ).toContain(REMOTE_QUESTION_ANSWER_REFUSAL);
        });
        expect(window.params(RESPOND)).toEqual([]);
        expect(await window.press(dismiss('q-person'))).toBe('applied');
      });
    });

    it('refuses a device main did not name itself, Portal, an agent, a chat a terminal drives and a Bot chat', async () => {
      await withDevice(TOOLS_ON, async (window, device) => {
        const other = await pair('phone-2');
        const { caller } = device;
        const executionOptions = device.options();
        const { remoteController, canCommitSend, remoteInput } =
          executionOptions;
        const agent = { ...WINDOW_CALLER, clientInstanceId: 'agent-chat-send' };
        await unchanged(window, async () => {
          for (const command of BOTH) {
            for (const as of [
              { caller },
              { caller, executionOptions: { remoteController, canCommitSend } },
              { caller, executionOptions: { remoteController, remoteInput } },
              { executionOptions },
              { caller: agent, executionOptions },
              { caller, executionOptions, origin: 'portal' as const },
            ])
              await expect(
                window.pressAs(command, as as never),
              ).rejects.toMatchObject({
                payload: { kind: 'capability_unavailable' },
              });
            for (const forged of [
              other.options().canCommitSend,
              (): boolean => true,
            ])
              expect(
                await window.pressAs(command, {
                  caller,
                  executionOptions: {
                    ...executionOptions,
                    canCommitSend: forged,
                  },
                }),
              ).toMatchObject({ outcome: 'rejected' });
          }
        });
        expect(window.params(RESPOND)).toEqual([]);
      });
      for (const [setup, scope] of [
        [{ ...TOOLS_ON, tab: { interfaceMode: 'claude-code' } }, ORDINARY],
        [
          TOOLS_ON,
          {
            projectId: APP_ADVISOR_PROJECT_ID,
            worktreeId: APP_ADVISOR_WORKTREE_ID,
          },
        ],
      ] as const)
        await withDevice(
          setup,
          async (window, { sender }) => {
            expect(
              await window.press(answer(), undefined, { from: sender }),
            ).not.toMatch(/applied|unknown/);
            expect(window.params(RESPOND)).toEqual([]);
            expect(await window.openCards()).toEqual(BOTH_OPEN);
          },
          { scope },
        );
    });

    it.each(['chat:command', 'by request id'] as const)(
      "settles a question the agent waits for once, as that device's, and only in the workspace it named (%s)",
      async (channel) => {
        await withDevice({}, async (window, device) => {
          await askIn(window, COWORK);
          const elsewhere = await cardsIn(window.repository, COWORK);
          await window.openWait('q-wait-answer');
          await window.openWait('q-wait-dismiss');
          await unchanged(window, async () => {
            for (const command of [
              answer('q-wait-answer'),
              dismiss('q-wait-dismiss'),
            ])
              expect(
                await window.pressAs(command, {
                  caller: device.caller,
                  executionOptions: device.options(),
                  named: COWORK,
                }),
              ).toMatchObject({ outcome: 'not_found' });
            if (channel === 'by request id')
              expect(
                await settleBy(channel, window, device, dismiss(), [
                  COWORK,
                  ORDINARY,
                ]),
              ).toMatch(/^refused: .*more than one workspace/);
          });
          expect(window.params(RESPOND)).toEqual([]);
          for (const command of [
            answer('q-wait-answer'),
            dismiss('q-wait-dismiss'),
          ])
            expect(await settleBy(channel, window, device, command)).toBe(
              'applied',
            );
          expect(window.notified).toEqual([
            'answer q-wait-answer',
            'dismiss q-wait-dismiss',
          ]);
          const cards = await cardsIn(window.repository, ORDINARY);
          expect(cards['q-wait-answer']).toMatchObject({
            answers: [{ selectedOptions: ['next'] }],
            answeredAt: expect.any(Number) as number,
          });
          expect(cards).not.toHaveProperty('q-wait-dismiss');
          expect((await window.messages()).waiting).toEqual([]);
          for (const params of window.params(RESPOND))
            expect(params).toMatchObject({
              pairedSender: {
                controllerDeviceId: DEVICE,
                bridgeId: device.sender.id,
              },
            });
          expect(await cardsIn(window.repository, COWORK)).toEqual(elsewhere);
        });
      },
    );

    it.each(['chat:command', 'by request id'] as const)(
      "settles a question a Bot's turn in core-daemon waits for, once and as that device's, and only dismisses one asked without waiting (%s)",
      async (channel) => {
        const scope = {
          projectId: APP_ADVISOR_PROJECT_ID,
          worktreeId: APP_ADVISOR_WORKTREE_ID,
        };
        await withDevice(
          TOOLS_ON,
          async (window, device) => {
            const settle = (command: ChatCommand): Promise<string> =>
              settleBy(channel, window, device, command, [scope]);
            expect(await settle(answer())).not.toMatch(/applied|unknown/);
            expect(window.params(RESPOND)).toEqual([]);
            expect(await settle(dismiss())).toBe('applied');
            const dismissal = expect.objectContaining({
              dismissed: true,
              pairedSender: expect.objectContaining({
                controllerDeviceId: DEVICE,
                bridgeId: device.sender.id,
              }) as object,
            }) as object;
            expect(window.params(RESPOND)).toEqual([dismissal]);
            expect(await window.openCards()).toEqual(['q-answer']);
            expect(await window.messages()).toEqual({
              inChat: [],
              waiting: [],
            });
            await window.openWait('q-wait-answer');
            await window.openWait('q-wait-lost');
            expect(await settle(answer('q-wait-answer'))).toBe('applied');
            expect(window.notified).toEqual(['answer q-wait-answer']);
            expect(window.params(RESPOND)).toEqual([
              dismissal,
              expect.objectContaining({
                pairedSender: expect.objectContaining({
                  controllerDeviceId: DEVICE,
                  bridgeId: device.sender.id,
                }) as object,
              }),
            ]);
            const cards = await cardsIn(window.repository, scope);
            expect(cards['q-wait-answer']).toMatchObject({
              answers: [{ selectedOptions: ['next'] }],
              remoteAnswerTurnId: expect.any(String) as string,
            });
            const { tabsFile } = await window.repository.getState(scope);
            expect(tabsFile.tabs[0]?.remoteTurnLatch).toBe(
              'answer:q-wait-answer',
            );
            device.unpair();
            expect(await settle(answer('q-wait-lost'))).not.toMatch(
              /applied|unknown/,
            );
            expect(window.notified).toEqual(['answer q-wait-answer']);
          },
          { scope },
        );
      },
    );

    describe("another computer's answer while a Bot's turn waits for it in core-daemon", () => {
      const scope = {
        projectId: APP_ADVISOR_PROJECT_ID,
        worktreeId: APP_ADVISOR_WORKTREE_ID,
      };
      const waiting = async (
        run: (window: Window, device: Device) => Promise<void>,
      ): Promise<void> =>
        withDevice(
          TOOLS_ON,
          async (window, device) => {
            await window.openWait('q-wait-answer');
            await run(window, device);
          },
          { scope, oneWindow: true },
        );
      const cardIn = async (window: Window): Promise<unknown> =>
        (await cardsIn(window.repository, scope))['q-wait-answer'];

      it("is saved, and makes the turn that computer's, before the agent gets it", async () => {
        await waiting(async (window, device) => {
          const steps: string[] = [];
          const { repository, notified } = window;
          const write = repository.transactWith.bind(repository);
          jest
            .spyOn(repository, 'transactWith')
            .mockImplementation(async (...args) => {
              const written = await write(...args);
              const { tabsFile } = await repository.getState(scope);
              if (tabsFile.tabs[0]?.remoteTurnLatch && steps.length === 0)
                steps.push('saved');
              return written;
            });
          const tell = notified.push.bind(notified);
          notified.push = (...told): number => {
            steps.push(...told);
            return tell(...told);
          };
          expect(
            await settleBy(
              'chat:command',
              window,
              device,
              answer('q-wait-answer'),
              [scope],
            ),
          ).toBe('applied');
          expect(steps).toEqual(['saved', 'answer q-wait-answer']);
          expect(await cardIn(window)).toMatchObject({
            answers: [{ selectedOptions: ['next'] }],
            remoteAnswerTurnId: expect.any(String) as string,
          });
        });
      });

      it("never reaches the agent when it can't be saved, and can be given again", async () => {
        await waiting(async (window, device) => {
          const settle = (): Promise<string> =>
            settleBy('chat:command', window, device, answer('q-wait-answer'), [
              scope,
            ]);
          const broken = jest
            .spyOn(window.repository, 'transactWith')
            .mockRejectedValue(new Error('The disk is full.'));
          expect(await settle()).not.toMatch(/applied/);
          expect(window.notified).toEqual([]);
          broken.mockRestore();
          expect(await cardIn(window)).not.toHaveProperty('answeredAt');
          expect(await settle()).toBe('applied');
          expect(window.notified).toEqual(['answer q-wait-answer']);
        });
      });
    });

    it('never reports a saved answer or Dismiss as refused, and an unproven one as neither, also when the pairing ends', async () => {
      for (const [command, retry] of [
        [answer(), 'send_refused'],
        [dismiss(), 'chat_read_only'],
        [dismiss(), 'unpaired'],
      ] as const)
        await withDevice(TOOLS_ON, async (window, { sender, unpair }) => {
          let calls = 0;
          window.on(
            RESPOND,
            async (params, real) => {
              if ((calls += 1) === 2) throw refusedBy(retry);
              await real(params);
              if (retry === 'unpaired') unpair();
              throw refusedBy('not_saved');
            },
            2,
          );
          expect(await window.press(command, 'cmd-1', { from: sender })).toBe(
            'already_applied',
          );
          expect(calls).toBe(retry === 'unpaired' ? 1 : 2);
          expect(await window.openCards()).toHaveLength(1);
        });
      await withDevice({}, async (window, { sender, unpair }) => {
        window.on(RESPOND, () => {
          unpair();
          throw new Error('The connection closed.');
        });
        expect(await window.press(dismiss(), 'cmd-1', { from: sender })).toBe(
          'unknown',
        );
        expect(window.params(RESPOND)).toHaveLength(1);
        expect(await window.openCards()).toEqual(BOTH_OPEN);
      });
    });
  });
}
