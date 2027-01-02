import { unsentPromptErrorId } from '@canopy/agent-transcript/lib/turn-boundary';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  ChatCommand,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  AGENT_START_REVOKED,
  AGENT_START_UNCONFIRMED,
} from '../../../../../core-daemon/src/chat-turn-remote-pairing';
import { REMOTE_PROMPT_NOT_STARTED } from '../../../../../core-daemon/src/chat-turn-launch-features';
import { createDaemonOutsideAgents } from '../../../../../core-daemon/src/outside-agent-turns';
import * as storedSends from '../../lib/stored-send-settings';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as globalPlugins from '../../plugins/global-plugin-overlay';
import * as voiceBridge from '../../voice/voice-bridge';
import { PICKED_ROUTE } from '../chat-send-route-facts';
import { respondDaemonChatQuestionAsAgent } from '../daemon-chat-live-turns-route';
import * as daemonOwner from '../electron-daemon-owner';
import { resetMainHostedPromptNotesForTests } from '../main-hosted-prompts';
import {
  answerOutsideAgentTurn,
  forgetOutsideAgentSendsForTests,
  holdOutsideAgentSend,
  runsOutsideAgentAsTyped,
} from '../outside-agent-sends';
import {
  REMOTE_SEND_BUSY_REASON,
  REMOTE_SEND_OLD_SERVICE_REASON,
  REMOTE_SEND_REVOKED_REASON,
  REMOTE_SEND_UNCONFIRMED_REASON,
  setRemoteChatSendDeps,
} from '../remote-chat-command-send';
import * as serviceVersion from '../settings-agent-variables';
import {
  cardsIn,
  CHAT_ID,
  COWORK_FOLDER,
  LAUNCH,
  ORDINARY,
  WINDOW_CALLER,
  first,
  lostReply,
  withWindow,
  type Scope,
  type Setup,
  type Window,
} from './async-question-answer-route-suite';
import { seedWorkspace } from './daemon-chat-after-commit-suite';

const SEND = 'core.chat.message.send';
const DEVICE = 'hosted-device-1';
const CANNOT_START =
  "Claude couldn't start, so your message wasn't sent. Make sure Claude starts on this computer, then send your message again.";
const OUTSIDE = {
  kind: 'external_agent',
  connectionId: '0b9f3c2e-7d41-4c55-9a7e-2f1e6d8b4a10',
  clientName: 'Portal agent',
  verified: false,
  userId: '5c1d2e3f-4a5b-4c6d-8e7f-9a0b1c2d3e4f',
} as const;
const CODEX: Partial<PersistedChatTab> = {
  providerType: 'codex',
  model: 'gpt-5.3-codex',
};
const HOSTED: CanopyCallerDescriptor = {
  principalId: `remote-device:${DEVICE}`,
  clientInstanceId: 'hosted-session:session-1',
  authorityId: WINDOW_CALLER.authorityId,
  interfaceKind: 'desktop',
  grants: ['core.chat.write'],
};

export function registerOutsideAgentSendRouteSuite(): void {
  describe("an outside agent's message to a project or Cowork chat", () => {
    let count = 0;
    let messageId = '';
    let mayStart: () => boolean;
    let projects: readonly string[] | undefined;
    let answers: boolean;
    let asksLeft: number;
    let pickedRoute: jest.SpyInstance;

    beforeEach(() => {
      messageId = `outside-${(count += 1)}`;
      mayStart = (): boolean => true;
      projects = undefined;
      answers = true;
      asksLeft = Infinity;
      setRemoteChatSendDeps({
        host: {
          prepareModel: (send) => Promise.resolve(send),
          onChatsAgent: (send) => Promise.resolve(send),
          terminalDriven: () => Promise.resolve(false),
          stopsBackgroundWork: () => Promise.resolve(false),
          folderAway: () => Promise.resolve(false),
        },
      });
      jest
        .spyOn(workspaceRegistry, 'isCoworkWorkspace')
        .mockImplementation((id) => id === COWORK_FOLDER.projectId);
      jest
        .spyOn(globalPlugins, 'resolveEffectiveChatPluginSelections')
        .mockResolvedValue({
          collectionIds: [],
          pluginRefs: [],
          skillRefs: [],
        });
      jest
        .spyOn(daemonOwner, 'unservedTurnBilling')
        .mockResolvedValue(undefined);
      pickedRoute = jest
        .spyOn(storedSends, 'withStoredSendSettings')
        .mockImplementation((send) =>
          Promise.resolve({
            ...send,
            deferredToolsAllowed: true,
            [PICKED_ROUTE]: 'daemon',
          }),
        );
    });
    afterEach(() => {
      setRemoteChatSendDeps(null);
      forgetOutsideAgentSendsForTests();
      jest.restoreAllMocks();
    });

    const outsideAgents: Setup['outsideAgents'] = (getRepository) =>
      createDaemonOutsideAgents({
        getRepository,
        botModes: () => 'off',
        deviceProjects: (deviceId) => {
          expect(deviceId).toBe(DEVICE);
          return Promise.resolve(projects);
        },
        owner: () =>
          ({
            ownerSubscribed: () => true,
            broker: {
              servesOwner: () => true,
              raiseOwner: ({
                request,
              }: {
                readonly request: Parameters<typeof answerOutsideAgentTurn>[0];
              }) => {
                asksLeft -= 1;
                if (!answers || asksLeft < 0)
                  return Promise.reject(new Error('No answer.'));
                return Promise.resolve({
                  result: {
                    status: 'owner',
                    value: {
                      kind: 'bots.outsideAgentTurn',
                      ...answerOutsideAgentTurn(request),
                    },
                  },
                });
              },
            },
          }) as never,
      });
    const inChat = (
      scope: Scope,
      run: (window: Window) => Promise<void>,
      tab: Partial<PersistedChatTab> = CODEX,
      setup: Partial<Setup> = {},
    ): Promise<void> =>
      withWindow(
        scope,
        {
          ...setup,
          tab,
          outsideAgents,
          prepare: (dataRoot) =>
            seedWorkspace(dataRoot, COWORK_FOLDER, 'cowork'),
        },
        run,
      );
    const press = async (
      window: Window,
      extra: object = {},
    ): Promise<string> => {
      const command = {
        type: 'chat.send_message',
        chatId: CHAT_ID,
        userMessageId: messageId,
        text: 'Fix the build.',
        agentSent: OUTSIDE,
        ...extra,
      } as unknown as ChatCommand;
      const { outcome, reason } = (await window.pressAs(command, {
        caller: HOSTED,
        origin: 'portal',
        executionOptions: {
          remoteInput: true,
          canCommitSend: () => mayStart(),
        },
      })) as { outcome: string; reason?: string };
      return reason ? `${outcome}: ${reason}` : outcome;
    };
    const shownError = async (
      { repository }: Window,
      scope: Scope,
    ): Promise<string> =>
      JSON.stringify(
        (await repository.page(scope, CHAT_ID)).messages.find(
          ({ id }) => id === unsentPromptErrorId(messageId),
        ) ?? null,
      );

    describe.each([
      ['project', ORDINARY],
      ['Cowork', COWORK_FOLDER],
    ] as const)('in a %s chat', (_kind, scope) => {
      it('runs once in core-daemon and stays marked as its own', async () => {
        await inChat(scope, async (window) => {
          expect(await press(window)).toBe('applied');
          expect(await press(window)).toBe('already_applied');
          expect(window.sent.map(({ messageId: id, by }) => [id, by])).toEqual([
            [messageId, 'daemon'],
          ]);
          expect(window.params(SEND)[0]).toMatchObject({
            agentSend: { version: 1, agentSent: OUTSIDE },
          });
          expect(window.params(SEND)[0]).not.toHaveProperty('remoteBridge');
          const { messages } = await window.repository.page(scope, CHAT_ID);
          expect(messages).toContainEqual(
            expect.objectContaining({ id: messageId, agentSent: OUTSIDE }),
          );
        });
      });

      it.each<[string, () => void, string]>([
        [
          'its access is removed',
          (): void => {
            mayStart = (): boolean => false;
          },
          REMOTE_SEND_REVOKED_REASON,
        ],
        [
          'its access cannot be read',
          (): void => {
            answers = false;
          },
          AGENT_START_UNCONFIRMED,
        ],
        [
          'it may use only another project',
          (): void => {
            projects = ['another-project'];
          },
          AGENT_START_REVOKED,
        ],
      ])('saves nothing when %s before the save', async (_when, lose, why) => {
        await inChat(scope, async (window) => {
          window.on(SEND, first(lose));
          expect(await press(window)).toBe(`rejected: ${why}`);
          expect(await window.messages()).toEqual({ inChat: [], waiting: [] });
          expect(window.params(LAUNCH)).toEqual([]);
          expect(window.sent).toEqual([]);
        });
      });

      it.each<[string, () => void, string, string]>([
        [
          'its access is removed',
          (): void => {
            mayStart = (): boolean => false;
          },
          AGENT_START_REVOKED,
          `rejected: ${REMOTE_SEND_REVOKED_REASON}`,
        ],
        [
          'its access cannot be read',
          (): void => {
            answers = false;
          },
          AGENT_START_UNCONFIRMED,
          'applied',
        ],
        [
          'its project is taken away',
          (): void => {
            projects = [];
          },
          AGENT_START_REVOKED,
          'applied',
        ],
      ])(
        'ends with an error in the chat when %s between the save and the start',
        async (_when, lose, why, answered) => {
          await inChat(scope, async (window) => {
            window.on(LAUNCH, first(lose));
            expect(await press(window)).toBe(answered);
            const { inChat: saved, waiting } = await window.messages();
            expect(saved).toEqual([messageId]);
            expect(waiting).toEqual([]);
            expect(await shownError(window, scope)).toContain(why);
            expect(await window.attempt(messageId)).toMatchObject({
              state: 'rejected',
            });
            expect(window.sent).toEqual([]);
          });
        },
      );

      it.each<[string, Error]>([
        ['is lost', new Error('The connection closed.')],
        [
          'is a refusal that names no save',
          new CanopyOperationError({
            kind: 'failed_precondition',
            code: 'core.chat.turn.launch.refused',
            message: AGENT_START_REVOKED,
            details: { reason: 'pairing_revoked' },
            retry: { kind: 'never' },
          }),
        ],
      ])(
        'may have reached the chat when it is saved and the answer %s',
        async (_how, lost) => {
          await inChat(scope, async (window) => {
            window.on(
              SEND,
              async (params, real) => {
                await real(params);
                throw lost;
              },
              Infinity,
            );
            expect(await press(window).catch(String)).toContain(
              REMOTE_SEND_UNCONFIRMED_REASON,
            );
            expect((await window.messages()).inChat).toEqual([messageId]);
            expect(window.sent).toEqual([]);
          });
        },
      );

      it('may have reached the chat when another request holds its key, and starts nothing', async () => {
        await inChat(scope, async (window) => {
          window.on(SEND, () =>
            Promise.reject(
              new CanopyOperationError({
                kind: 'conflict',
                message: 'This idempotency key was used with other parameters.',
                retry: { kind: 'never' },
              }),
            ),
          );
          expect(await press(window).catch(String)).toContain(
            REMOTE_SEND_UNCONFIRMED_REASON,
          );
          expect(window.sent).toEqual([]);
        });
      });

      it('ends with an error in the chat when core-daemon restarts between the save and the start', async () => {
        await inChat(scope, async (window) => {
          window.on(
            LAUNCH,
            () => Promise.reject(new Error('core-daemon quit.')),
            Infinity,
          );
          await press(window).catch(() => undefined);
          expect((await window.messages()).inChat).toEqual([messageId]);
          expect(await window.attempt(messageId)).toMatchObject({
            state: 'admitted',
          });
          expect(await shownError(window, scope)).toBe('null');

          await window.restartDaemon();
          expect(await shownError(window, scope)).toContain(
            REMOTE_PROMPT_NOT_STARTED,
          );
          expect(await window.attempt(messageId)).toMatchObject({
            state: 'rejected',
            reason: 'host_unavailable',
          });
          window.on(LAUNCH);
          expect(await press(window)).toBe('applied');
          expect((await window.messages()).waiting).toEqual([]);
          expect(window.sent).toEqual([]);
        });
      });

      it('is sent but failed when its agent cannot start, and never starts later under the same ID', async () => {
        await inChat(scope, async (window) => {
          window.daemon.startFailure = CANNOT_START;
          expect(await press(window)).toBe('applied');
          expect(await shownError(window, scope)).toContain(CANNOT_START);
          const { tabsFile } = await window.repository.getState(scope);
          expect(
            tabsFile.tabs.find(({ id }) => id === CHAT_ID)?.turnEnds,
          ).toMatchObject({ [messageId]: { outcome: 'failed' } });

          window.daemon.startFailure = undefined;
          expect(await press(window)).toBe('already_applied');
          resetMainHostedPromptNotesForTests();
          expect(await press(window)).toBe('applied');
          expect(await window.messages()).toEqual({
            inChat: [messageId],
            waiting: [],
          });
          expect(window.sent).toEqual([]);

          messageId = `outside-${(count += 1)}`;
          expect(await press(window)).toBe('applied');
          expect(window.sent.map(({ messageId: id }) => id)).toEqual([
            messageId,
          ]);
        });
      });
    });

    it.each<[string, Partial<PersistedChatTab>]>([
      [
        'the default model stamped on it',
        {
          providerType: 'claude',
          model: 'claude-sonnet-4-6',
          defaultStampModel: 'claude-sonnet-4-6',
        },
      ],
      ['no agent and no model', { providerType: undefined }],
    ])(
      'runs in a chat that a hosted session made with %s, on the settings the chat really has',
      async (_made, tab) => {
        pickedRoute.mockRestore();
        await withWindow(
          ORDINARY,
          {
            mainHosts: true,
            pickedForDaemon: true,
            defaultAgent: 'claude',
            outsideAgents,
            tab: { approvalMode: undefined, ...tab },
          },
          async (window) => {
            expect(await press(window)).toBe('applied');
            expect(
              window.sent.map(({ messageId: id, by }) => [id, by]),
            ).toEqual([[messageId, 'daemon']]);
            expect(await window.attempt(messageId)).toMatchObject({
              state: 'accepted',
              agentSent: OUTSIDE,
            });
          },
        );
      },
    );

    it('gets no rights in the app when its project is taken away and the app can be asked only once more', async () => {
      jest.spyOn(voiceBridge, 'agentPairingHolds').mockReturnValue(true);
      await inChat(ORDINARY, async (window) => {
        expect(await press(window)).toBe('applied');
        const chat = { ...ORDINARY, chatId: CHAT_ID };
        const scope = {
          workspaceId: ORDINARY.projectId,
          worktreeId: ORDINARY.worktreeId,
          chatId: CHAT_ID,
        };
        const agents = outsideAgents?.(() => window.repository);
        await expect(agents?.runsAsTyped(scope, messageId)).resolves.toBe(true);
        expect(runsOutsideAgentAsTyped(chat, messageId)).toBe(true);

        projects = ['another-project'];
        asksLeft = 1;
        await expect(agents?.runsAsTyped(scope, messageId)).resolves.toBe(
          false,
        );
        expect(runsOutsideAgentAsTyped(chat, messageId)).toBe(false);
      });
    });

    it('is refused before anything is saved by an older core-daemon, and while the chat works', async () => {
      await inChat(ORDINARY, async (window) => {
        window.daemon.older = true;
        expect(await press(window)).toBe(
          `rejected: ${REMOTE_SEND_OLD_SERVICE_REASON}`,
        );
        window.daemon.older = false;
        expect(window.params(SEND)).toEqual([]);
        expect(await press(window)).toBe('applied');
        await window.seed({
          type: 'runtime.patched',
          chatId: CHAT_ID,
          runtime: { status: 'streaming', queuedMessageIds: [] },
        } as never);
        messageId = `outside-${(count += 1)}`;
        expect(await press(window)).toBe(
          `rejected: ${REMOTE_SEND_BUSY_REASON}`,
        );
        expect((await window.messages()).waiting).toEqual([]);
      });
    });

    it('ends by itself, with an error in the chat, when the app is gone before the start', async () => {
      await withWindow(
        ORDINARY,
        { tab: CODEX, outsideAgents, deviceStartLimitMs: 200 },
        async (window) => {
          window.on(
            LAUNCH,
            () => Promise.reject(new Error('The app quit.')),
            Infinity,
          );
          await press(window).catch(() => undefined);
          const until = Date.now() + 10_000;
          while ((await shownError(window, ORDINARY)) === 'null') {
            if (Date.now() > until) throw new Error('The message still waits.');
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          expect((await window.messages()).waiting).toEqual([]);
          expect(window.sent).toEqual([]);
        },
      );
    });

    describe("an outside agent's answer to an open question", () => {
      const RESPOND = 'core.chat.question.respond';
      const respond = (window: Window, scope: Scope): Promise<unknown> =>
        respondDaemonChatQuestionAsAgent({
          scope,
          chatId: CHAT_ID,
          questionId: 'q-answer',
          answers: [
            {
              questionId: '0',
              question: 'Which branch?',
              selectedOptions: ['next'],
            },
          ],
          commandId: messageId,
          agentSent: OUTSIDE,
          canCommit: () => mayStart(),
          send: async ({ command }) =>
            (await window.pressAs(command, {
              caller: HOSTED,
              origin: 'portal',
              executionOptions: {
                remoteInput: true,
                canCommitSend: () => mayStart(),
              },
            })) as Awaited<
              ReturnType<
                NonNullable<
                  Parameters<typeof respondDaemonChatQuestionAsAgent>[0]['send']
                >
              >
            >,
        });
      const cards = async (window: Window, scope: Scope): Promise<string[]> =>
        Object.values(await cardsIn(window.repository, scope)).flatMap(
          ({ requestId, answeredAt }) =>
            answeredAt === undefined ? [requestId] : [],
        );

      it.each([
        ['project', ORDINARY],
        ['Cowork', COWORK_FOLDER],
      ] as const)(
        'runs once in core-daemon in a %s chat and closes the question',
        async (_kind, scope) => {
          await inChat(scope, async (window) => {
            expect(await respond(window, scope)).toMatchObject({
              status: 'applied',
            });
            expect(
              window.sent.map(({ messageId: id, by }) => [id, by]),
            ).toEqual([[`answer-${messageId}`, 'daemon']]);
            expect(await cards(window, scope)).toEqual(['q-dismiss']);
            expect(window.params(RESPOND)[0]).toMatchObject({
              agentStartsHere: true,
            });
            expect(window.params(SEND)).toEqual([]);
          });
        },
      );

      it.each<[string, string, string, string]>([
        [
          'before the save',
          RESPOND,
          'loses its access',
          REMOTE_SEND_REVOKED_REASON,
        ],
        [
          'between the save and the start',
          LAUNCH,
          'loses its access',
          REMOTE_SEND_REVOKED_REASON,
        ],
        [
          'before the save',
          RESPOND,
          'cannot be checked',
          AGENT_START_UNCONFIRMED,
        ],
        [
          'between the save and the start',
          LAUNCH,
          'cannot be checked',
          AGENT_START_UNCONFIRMED,
        ],
      ])(
        'leaves the question open and says why when the agent, %s (%s), %s',
        async (_when, operation, what, why) => {
          await inChat(ORDINARY, async (window) => {
            window.on(
              operation,
              first(() => {
                if (what === 'cannot be checked') answers = false;
                else mayStart = (): boolean => false;
              }),
            );
            const outcome = await respond(window, ORDINARY);
            expect(outcome).toEqual({ status: 'invalid', message: why });
            expect(window.params(operation)).toHaveLength(1);
            expect(await cards(window, ORDINARY)).toEqual([
              'q-answer',
              'q-dismiss',
            ]);
            expect((await window.messages()).inChat).toEqual([]);
            expect(window.sent).toEqual([]);
          });
        },
      );

      it.each<
        [string, Parameters<Window['on']>[1], number, string, Partial<Setup>]
      >([
        [
          'the reply to it is lost',
          lostReply,
          1,
          '-again',
          { deviceStartLimitMs: 3_000 },
        ],
        [
          'it never reaches core-daemon',
          (): Promise<never> =>
            Promise.reject(new Error('The connection closed.')),
          Infinity,
          '',
          {},
        ],
      ])(
        'is never called refused when %s, and the question opens again for an answer that runs once',
        async (_what, reply, times, suffix, setup) => {
          const both = ['q-answer', 'q-dismiss'];
          await inChat(
            ORDINARY,
            async (window) => {
              window.on(RESPOND, reply, times);
              expect(await respond(window, ORDINARY)).toEqual({
                status: 'unavailable',
              });
              window.on(RESPOND);
              const until = Date.now() + 10_000;
              while ((await cards(window, ORDINARY)).length < both.length) {
                if (Date.now() > until) throw new Error('It never reopened.');
                await new Promise((resolve) => setTimeout(resolve, 20));
              }
              expect(window.sent).toEqual([]);
              messageId += suffix;
              expect(await respond(window, ORDINARY)).toMatchObject({
                status: 'applied',
              });
              expect(window.sent.map(({ messageId: id }) => id)).toEqual([
                `answer-${messageId}`,
              ]);
              expect(await cards(window, ORDINARY)).toEqual(['q-dismiss']);
            },
            CODEX,
            setup,
          );
        },
      );

      it('is refused before anything is saved by a core-daemon that cannot start it', async () => {
        jest
          .spyOn(serviceVersion, 'daemonAnswersOlderThan')
          .mockResolvedValue(true);
        await inChat(ORDINARY, async (window) => {
          expect(await respond(window, ORDINARY)).toEqual({
            status: 'invalid',
            message: REMOTE_SEND_OLD_SERVICE_REASON,
          });
          expect(window.params(RESPOND)).toEqual([]);
          expect(await cards(window, ORDINARY)).toEqual([
            'q-answer',
            'q-dismiss',
          ]);
        });
      });
    });

    describe('what the app answers', () => {
      const chat = { ...ORDINARY, chatId: CHAT_ID };
      const ask = (
        over: Partial<Parameters<typeof answerOutsideAgentTurn>[0]> = {},
      ): ReturnType<typeof answerOutsideAgentTurn> =>
        answerOutsideAgentTurn({
          chat,
          messageId,
          connectionId: OUTSIDE.connectionId,
          ...over,
        });
      const OTHERS = [
        { messageId: 'another-message' },
        { chat: { ...chat, chatId: 'another-chat' } },
        { chat: { ...chat, projectId: 'another-project' } },
        { chat: { ...chat, worktreeId: 'another-worktree' } },
        { connectionId: '00000000-0000-4000-8000-000000000009' },
      ];
      let paired: boolean;
      beforeEach(() => {
        paired = true;
        jest
          .spyOn(voiceBridge, 'agentPairingHolds')
          .mockImplementation(() => paired);
        holdOutsideAgentSend(chat, messageId, OUTSIDE, {
          deviceId: DEVICE,
          mayStart: () => mayStart(),
        });
      });

      it('allows exactly the message that this session sent to this chat', () => {
        expect(ask()).toEqual({ access: 'allowed', deviceId: DEVICE });
        for (const other of OTHERS)
          expect(ask(other)).toEqual({ access: 'removed' });
        paired = false;
        for (const other of OTHERS)
          expect(ask(other)).toEqual({ access: 'unknown' });
        mayStart = (): boolean => false;
        expect(ask()).toMatchObject({ access: 'removed' });
        mayStart = (): never => {
          throw new Error('unread');
        };
        expect(ask()).toMatchObject({ access: 'unknown' });
      });

      it('asks during a turn whether the agent is still paired, not whether its session is still open', () => {
        const asTyped = (): boolean => runsOutsideAgentAsTyped(chat, messageId);
        mayStart = (): boolean => false;
        expect(ask()).toMatchObject({ access: 'removed' });
        expect(ask({ limits: 'none' })).toEqual({
          access: 'allowed',
          deviceId: DEVICE,
        });
        expect(asTyped()).toBe(true);
        paired = false;
        expect(ask({ limits: 'none' })).toEqual({
          access: 'removed',
          deviceId: DEVICE,
        });
        expect(asTyped()).toBe(false);
        mayStart = (): boolean => true;
        expect(ask({ limits: 'none' })).toMatchObject({ access: 'removed' });
        expect(asTyped()).toBe(false);
      });

      it('lets its tools open links only while core-daemon last said that this message has no limits', () => {
        const asTyped = (): boolean => runsOutsideAgentAsTyped(chat, messageId);
        expect(asTyped()).toBe(false);
        for (const other of OTHERS) ask({ ...other, limits: 'none' });
        expect(asTyped()).toBe(false);
        ask({ limits: 'none' });
        expect(asTyped()).toBe(true);
        ask();
        expect(asTyped()).toBe(true);
        ask({ limits: 'held' });
        expect(asTyped()).toBe(false);
        for (const { messageId: id = messageId, chat: where = chat } of OTHERS)
          if (id !== messageId || where !== chat)
            expect(runsOutsideAgentAsTyped(where, id)).toBe(false);
      });
    });
  });
}
