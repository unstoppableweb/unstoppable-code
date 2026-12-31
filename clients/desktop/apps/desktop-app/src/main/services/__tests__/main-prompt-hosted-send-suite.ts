import type { BrowserWindow } from 'electron';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import * as agentSessions from '@canopy/core-runtime/node/agent/session';
import {
  RemoteOperationService,
  type OperationLedgerTransport,
  type OwnerLiveness,
} from '@canopy/core-runtime/node/operations';
import {
  IPC_CHANNELS,
  initClaudeModels,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import * as backgroundService from '../../agent-runs/background-service-refusal';
import * as turnRuns from '../../agent-runs/turn-runs';
import * as botModesRollout from '../../bots/bot-modes-rollout';
import * as hostedSettings from '../../canopy-runtime/daemon-chat-hosted-turn-settings';
import * as lifecycleRoute from '../../canopy-runtime/daemon-chat-lifecycle-route';
import {
  installMainHostedTurnDaemonClient,
  type MainHostedTurnDaemonClient,
} from '../../canopy-runtime/daemon-chat-provider-event-route';
import * as runtimeAccess from '../../canopy-runtime/desktop-runtime-access';
import * as approvalModeResolution from '../../lib/approval-mode-resolution';
import {
  startHookChatOnDaemon,
  type DaemonHookChatEntry,
} from '../../lib/hook-chat-daemon-start';
import * as hookWork from '../../lib/hook-initiated-work';
import {
  admitMainPromptChat,
  mainPromptFeatureCaller,
} from '../../lib/main-prompt-chat';
import type * as ResolveWorktreeModule from '../../lib/resolve-worktree';
import { checkStoredChat } from '../../lib/stored-send-settings';
import { UNRUN_MESSAGE } from '../../lib/unrun-message-refusal';
import * as workspaceRegistry from '../../lib/workspace-registry';
import * as activeChatInput from '../active-chat-input';
import { stopMainHostedSend } from '../chat-service';
import * as sendChecks from '../main-hosted-send-checks';
import * as sessionReads from '../session-chat-scope-reads';

type Client = {
  readonly [K in 'open' | 'claim' | 'settle']: jest.Mock<
    ReturnType<MainHostedTurnDaemonClient[K]>,
    Parameters<MainHostedTurnDaemonClient[K]>
  >;
} & NonNullable<Parameters<typeof installMainHostedTurnDaemonClient>[0]>;

export interface MainPromptHostedSendHarness {
  readonly scope: { readonly projectId: string; readonly worktreeId: string };
  readonly calls: string[];
  readonly fakeClient: () => Client;
  readonly serveOffers: (served: boolean) => void;
  readonly resetOffers: () => void;
}

const MODEL = 'claude-sonnet-4-6';
const NOW = 1_700_000_000_000;

export function registerMainPromptHostedSendSuite(
  harness: MainPromptHostedSendHarness,
): void {
  describe("a chat main starts, on main's real hosted send (CAN-10760 row 284)", () => {
    const { calls, scope } = harness;
    const { checkMainHostedSend: realSendCheck } = sendChecks;
    let client: Client;
    let created: Record<string, unknown>[];
    let onCreate: ((earlier: number) => void) | undefined;
    let openChats: string[];
    let spies: jest.SpyInstance[];

    beforeEach(() => {
      created = [];
      onCreate = undefined;
      openChats = [];
      client = harness.fakeClient();
      installMainHostedTurnDaemonClient(client);
      harness.serveOffers(true);
      initClaudeModels([{ id: MODEL, label: 'Sonnet' }]);
      spies = [
        jest.spyOn(runtimeAccess, 'getDesktopCanopyRuntime').mockImplementation(
          jest.fn().mockReturnValue({
            instruction: (
              name: string,
              params: { action: Record<string, unknown> },
            ): Promise<unknown> => {
              calls.push(name);
              onCreate?.(created.length);
              created.push(params.action);
              return Promise.resolve({ outcome: 'applied', revision: 1 });
            },
            query: (): Promise<unknown> =>
              Promise.resolve({
                tabs: { items: openChats.map((chatId) => ({ chatId })) },
              }),
          }),
        ),
        jest
          .spyOn(turnRuns, 'findWorkerRoot')
          .mockResolvedValue({ id: 'root-1', path: '/repo' }),
        jest
          .spyOn(
            jest.requireMock<typeof ResolveWorktreeModule>(
              '../../lib/resolve-worktree',
            ),
            'resolveWorktreeCwd',
          )
          .mockReturnValue('/repo'),
        jest
          .spyOn(lifecycleRoute, 'chatLifecycleRoutesToDaemon')
          .mockReturnValue(() => true),
        jest
          .spyOn(approvalModeResolution, 'resolvePersistedApprovalMode')
          .mockResolvedValue('auto'),
        jest
          .spyOn(sendChecks, 'assertMainHostedSendAdmitted')
          .mockResolvedValue(undefined),
        jest
          .spyOn(sendChecks, 'checkMainHostedSend')
          .mockImplementation((request) => Promise.resolve(request)),
        jest
          .spyOn(agentSessions, 'suppressCodexAuthenticationRecovery')
          .mockResolvedValue(false),
      ];
    });

    afterEach(() => {
      for (const spy of spies) spy.mockRestore();
      harness.resetOffers();
      initClaudeModels([]);
    });

    const makeWindow = (
      send: (channel: string, event: { data?: unknown }) => void,
    ): BrowserWindow =>
      ({
        isDestroyed: (): boolean => false,
        webContents: {
          isDestroyed: (): boolean => false,
          isCrashed: (): boolean => false,
          mainFrame: { isDestroyed: (): boolean => false, detached: false },
          send,
        },
      }) as unknown as BrowserWindow;

    describe("a hook's prompt, its Stop and its second try", () => {
      const target = {
        ...scope,
        chatId: 'chat-hook-1',
        userMessageId: 'msg-hook-1',
      };
      let shown: { channel: string; data?: unknown }[];
      let onShown: (() => void) | undefined;
      const hookWindow = makeWindow((channel, event) => {
        shown.push({ channel, data: event.data });
        if (channel === IPC_CHANNELS.chatHookTabStarted) onShown?.();
      });
      beforeEach(() => {
        shown = [];
        onShown = undefined;
      });
      const tab: PersistedChatTab = {
        id: target.chatId,
        title: 'PR created',
        createdAt: new Date(NOW).toISOString(),
        messages: [
          {
            id: 'hook-info-1',
            role: 'system',
            blocks: [
              { type: 'hook_info', triggerName: 'pr:create', timestamp: NOW },
            ],
            timestamp: NOW,
          },
        ],
        model: MODEL,
        thinkingLevel: 'high',
        providerType: 'claude',
        executionHarness: 'claude',
        approvalMode: 'auto',
      };
      const start = async (replayed = false): Promise<string> => {
        const chat = {
          ...scope,
          tab,
          userMessageId: target.userMessageId,
          text: 'Review',
        };
        const admitted = await admitMainPromptChat(chat, {
          caller: mainPromptFeatureCaller('hook-chat'),
          getWindow: () => hookWindow,
          requiresWindow: false,
          activateTab: false,
          source: 'hook',
        });
        return admitted.start(replayed ? chat : undefined);
      };
      const pressStop = (): Promise<boolean> =>
        stopMainHostedSend(
          { ...scope, chatId: target.chatId },
          undefined,
          false,
          { localStopId: 'press-1' },
        );
      const chatEvents = (): unknown[] =>
        shown.flatMap(({ channel, data }) =>
          channel === IPC_CHANNELS.chatEvent ? [data] : [],
        );
      const CANCELLED = {
        type: 'result',
        is_error: false,
        result: 'Cancelled',
        canopy_turn_user_message_id: target.userMessageId,
      };
      const handedOver = (): string[] =>
        client.open.mock.calls.map(([, request]) => request.userMessageId);

      it('whose send got no answer is never sent again once the person pressed Stop, and may have started', async () => {
        const sent = Promise.withResolvers<void>();
        const reply =
          Promise.withResolvers<
            Awaited<ReturnType<MainHostedTurnDaemonClient['open']>>
          >();
        client.open.mockImplementationOnce(() => {
          sent.resolve();
          return reply.promise;
        });
        client.settle.mockResolvedValue({ disposition: 'not_found' });
        const ended = start().then(
          () => undefined,
          (error: unknown) => error,
        );
        await sent.promise;
        const stopped = pressStop().then(
          () => 'stopped',
          (error: unknown) => (error instanceof Error ? error.name : 'unknown'),
        );
        reply.reject(new CanopyOutcomeUnknownError());
        await expect(ended).resolves.toMatchObject({
          outcome: 'outcome_unknown',
        });
        await expect(stopped).resolves.toBe('MainHostedStopUnconfirmedError');
        expect(handedOver()).toEqual([target.userMessageId]);
        expect(client.claim).not.toHaveBeenCalled();
      });

      it('is never sent when the first Stop comes just after the chat appears, and ends quietly', async () => {
        let stopped: Promise<boolean> | undefined;
        onShown = (): void => {
          stopped = pressStop();
        };
        const outcome = await start();
        expect(handedOver()).toEqual([]);
        expect(client.claim).not.toHaveBeenCalled();
        await expect(stopped).resolves.toBe(true);
        expect(outcome).toBe('started');
        expect(chatEvents()).toEqual([CANCELLED]);
      });

      it('is not sent again when the first Stop comes between the two tries, and may have started', async () => {
        client.open.mockRejectedValueOnce(new CanopyOutcomeUnknownError());
        client.settle.mockResolvedValueOnce({ disposition: 'not_found' });
        let stopped: Promise<boolean> | undefined;
        onCreate = (earlier): void => {
          if (earlier === 1) stopped = pressStop();
        };
        const ended = await start().then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(handedOver()).toEqual([target.userMessageId]);
        expect(client.claim).not.toHaveBeenCalled();
        await expect(stopped).resolves.toBe(true);
        expect(ended).toMatchObject({ outcome: 'outcome_unknown' });
        expect(chatEvents()).toEqual([CANCELLED]);
      });

      it('replayed after a restart and stopped before its send fails, as the earlier try may have run', async () => {
        openChats = [target.chatId];
        let stopped: Promise<boolean> | undefined;
        onShown = (): void => {
          stopped = pressStop();
        };
        await expect(start(true)).rejects.toMatchObject({
          name: 'MainHostedSendStoppedError',
        });
        await expect(stopped).resolves.toBe(true);
        expect(handedOver()).toEqual([]);
        expect(client.claim).not.toHaveBeenCalled();
        expect(chatEvents()).toEqual([CANCELLED]);
      });

      it("is refused before anything is saved when a Bot's mode does not allow the agent", async () => {
        const message = 'The Bot may not run it now.';
        const gate = await import('../../app-advisor/bot-mode-gate');
        spies.push(
          jest
            .spyOn(botModesRollout, 'isBotModesEnabled')
            .mockReturnValue(true),
          jest.spyOn(gate, 'botModeHarnessRefusal').mockResolvedValue(message),
        );
        await expect(start()).rejects.toThrow(message);
        expect(calls).toEqual([]);
        expect(shown).toEqual([]);
        expect(handedOver()).toEqual([]);
        expect(client.claim).not.toHaveBeenCalled();
      });

      const unrun = {
        payload: {
          kind: 'capability_unavailable',
          message: UNRUN_MESSAGE,
          retry: { kind: 'never' },
        },
      };
      const expectWithdrawn = (): void => {
        expect(client.claim).not.toHaveBeenCalled();
        expect(client.settle.mock.calls.at(-1)?.[1]).toEqual({
          outcome: 'withdrawn',
        });
      };

      it('ignores a running-only Stop from another device and withdraws a prompt that cannot run locally', async () => {
        let stopped: Promise<boolean> | undefined;
        onShown = (): void => {
          stopped = stopMainHostedSend(
            { ...scope, chatId: target.chatId },
            undefined,
            true,
          );
        };
        await expect(start()).rejects.toMatchObject(unrun);
        await expect(stopped).resolves.toBe(false);
        expect(handedOver()).toEqual([target.userMessageId]);
        expectWithdrawn();
        expect(chatEvents()).toEqual([{ type: 'error', error: UNRUN_MESSAGE }]);
      });

      it('whose send got no answer retries once under the same ids and stays unknown when the retry is unclaimed', async () => {
        client.open
          .mockRejectedValueOnce(new CanopyOutcomeUnknownError())
          .mockResolvedValueOnce({
            alreadyAccepted: false,
            replayed: true,
            unclaimed: true,
          });
        client.settle.mockResolvedValueOnce({ disposition: 'not_found' });
        await expect(start()).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
        expect(handedOver()).toEqual([
          target.userMessageId,
          target.userMessageId,
        ]);
        expect(client.open.mock.calls[1]?.[2]).toMatchObject({
          hostFeature: 'hook-chat',
        });
        expect(client.open.mock.calls[1]?.[2].idempotencyKey).toBe(
          client.open.mock.calls[0]?.[2].idempotencyKey,
        );
        expectWithdrawn();
      });

      describe('and what its send asks before the save', () => {
        const fixture = <T>(value: unknown): T => value as T;
        const claims = {
          claim: jest.fn(),
          recordAccepted: jest.fn(),
          recordNotAccepted: jest.fn(),
          recordFailed: jest.fn(),
        };
        let hookSpies: jest.SpyInstance[];
        beforeEach(() => {
          claims.claim
            .mockReset()
            .mockResolvedValue({ status: 'claimed', claimOperationId: 'c-1' });
          for (const end of [
            claims.recordAccepted,
            claims.recordNotAccepted,
            claims.recordFailed,
          ])
            end.mockReset().mockResolvedValue(undefined);
          hookSpies = [
            jest
              .spyOn(hookWork, 'getHookChatClaims')
              .mockReturnValue(
                fixture<ReturnType<typeof hookWork.getHookChatClaims>>(claims),
              ),
            jest
              .spyOn(activeChatInput, 'notifyCanonicalChatStarted')
              .mockResolvedValue(false),
          ];
        });
        afterEach(() => {
          for (const spy of hookSpies) spy.mockRestore();
        });
        const hookEntry = (): DaemonHookChatEntry => ({
          queueId: 'queued-hook-1',
          prepared: fixture<DaemonHookChatEntry['prepared']>({
            ...scope,
            identity: { operationId: 'run-1', actionIndex: 0 },
            chatId: target.chatId,
            userMessageId: target.userMessageId,
            prompt: 'Review',
            getWindow: () => hookWindow,
          }),
          cancelled: false,
          startExposed: false,
          approvalModeChosen: true,
        });
        const startHook = (
          entry: DaemonHookChatEntry,
          recovered: boolean,
        ): Promise<string> =>
          startHookChatOnDaemon(
            entry,
            () => tab,
            () => Promise.resolve(),
            recovered ? (): Promise<void> => Promise.resolve() : undefined,
          );

        let ownEntries = 0;
        const ownEntry = (): DaemonHookChatEntry => ({
          ...hookEntry(),
          queueId: `queued-hook-away-${(ownEntries += 1)}`,
        });
        const failureOf = (start: Promise<unknown>): Promise<unknown> =>
          start.then(
            () => undefined,
            (error: unknown) => error,
          );
        const serviceNotRunning = async (): Promise<void> => {
          const { assertBackgroundServiceReachable } = jest.requireActual<
            typeof backgroundService
          >('../../agent-runs/background-service-refusal');
          const remote = new RemoteOperationService({
            transport: (): Promise<OperationLedgerTransport> =>
              new Promise<OperationLedgerTransport>(() => undefined),
            admitWithinMs: 1,
            liveness: {
              read: (): Promise<OwnerLiveness> =>
                Promise.resolve('not-running'),
            },
          });
          try {
            await assertBackgroundServiceReachable({
              admitting: () => remote.admitting(),
            });
          } finally {
            remote.close();
          }
        };
        const retryWithoutLocalExecution = async (
          entry: DaemonHookChatEntry,
          chatLeft: boolean,
        ): Promise<void> => {
          expect(client.open).not.toHaveBeenCalled();
          expect(claims.recordFailed).not.toHaveBeenCalled();
          onCreate = undefined;
          openChats = chatLeft ? [target.chatId] : [];
          claims.claim.mockResolvedValue({
            status: 'already_claimed',
            state: 'pending',
            claimOperationId: 'c-1',
          });
          await expect(startHook(entry, false)).rejects.toMatchObject(unrun);
          expect(handedOver()).toEqual([target.userMessageId]);
          expectWithdrawn();
          expect(entry).toMatchObject({ waits: false, unsettled: false });
          expect(claims.recordAccepted).not.toHaveBeenCalled();
          expect(claims.recordFailed).toHaveBeenCalledTimes(1);
          expect(claims.recordFailed).toHaveBeenCalledWith(
            'c-1',
            UNRUN_MESSAGE,
          );
        };

        it.each([
          ['before its chat is created', false],
          ['once its chat is created', true],
        ])(
          "CAN-9907 L0-HC9-1 real: a new hook's prompt waits when the background service is found not running %s, then retries once without a local launch",
          async (_when, chatLeft) => {
            const check = jest.mocked(
              backgroundService.assertBackgroundServiceReachable,
            );
            const entry = ownEntry();
            try {
              if (chatLeft)
                onCreate = (): void =>
                  void check.mockImplementation(serviceNotRunning);
              else check.mockImplementation(serviceNotRunning);
              const failure = await failureOf(startHook(entry, false));
              expect(
                backgroundService.isBackgroundServiceNotRunning(failure),
              ).toBe(true);
            } finally {
              check.mockResolvedValue(undefined);
            }
            expect(calls).toEqual(chatLeft ? ['core.chat.create'] : []);
            expect(entry).toMatchObject({ waits: true, unsettled: false });
            expect(chatEvents()).toEqual([]);
            await retryWithoutLocalExecution(entry, chatLeft);
          },
        );

        type SettingsOptions = NonNullable<
          Parameters<typeof hostedSettings.readHostedTurnSettings>[1]
        >;
        const readSettingsWith = (
          session: NonNullable<SettingsOptions['session']>,
        ): void => {
          const { readHostedTurnSettings } = jest.requireActual<
            typeof hostedSettings
          >('../../canopy-runtime/daemon-chat-hosted-turn-settings');
          jest
            .mocked(hostedSettings.readHostedTurnSettings)
            .mockImplementation((chat) =>
              readHostedTurnSettings(chat, { route: () => 'daemon', session }),
            );
        };
        const startWithSettings = async (
          entry: DaemonHookChatEntry,
          session: NonNullable<SettingsOptions['session']>,
        ): Promise<unknown> => {
          const tabsFile = (
            tabs: PersistedChatTab[],
          ): Awaited<ReturnType<typeof sessionReads.readSessionChatScope>> =>
            fixture({ tabsFile: { version: 1, tabs, activeTabId: null } });
          const read = jest.mocked(sessionReads.readSessionChatScope);
          onCreate = (): void => {
            read.mockResolvedValue(tabsFile([{ ...tab }]));
            readSettingsWith(session);
            jest
              .mocked(sendChecks.checkMainHostedSend)
              .mockImplementationOnce(realSendCheck);
          };
          try {
            return await failureOf(startHook(entry, false));
          } finally {
            read.mockResolvedValue(tabsFile([]));
            jest
              .mocked(hostedSettings.readHostedTurnSettings)
              .mockResolvedValue({ status: 'missing' });
          }
        };
        const serviceAway =
          (
            kind: 'unavailable' | 'deadline_exceeded',
          ): NonNullable<SettingsOptions['session']> =>
          () =>
            Promise.reject(
              new CanopyClientError({
                kind,
                message: 'No connection to the background service.',
                retry: { kind: 'never' },
              }),
            );
        type SettingsSession = NonNullable<SettingsOptions['session']>;
        const damagedSettings: SettingsSession = () =>
          Promise.resolve(
            fixture<Awaited<ReturnType<SettingsSession>>>({
              query: () =>
                Promise.resolve({
                  chat: { settings: {}, answered: [], unreadable: [] },
                }),
            }),
          );
        const detailsOf = (error: unknown): unknown =>
          fixture<{ payload?: { details?: unknown } } | undefined>(error)
            ?.payload?.details;

        it.each(['unavailable', 'deadline_exceeded'] as const)(
          "CAN-9907 L0-HC9-1 real: a new hook's prompt waits when its chat's settings cannot be read because the service is away (%s), then retries once without a local launch",
          async (kind) => {
            const entry = ownEntry();
            const failure = await startWithSettings(entry, serviceAway(kind));
            expect(detailsOf(failure)).toMatchObject({ reason: 'chat_unread' });
            expect(calls).toEqual(['core.chat.create']);
            expect(entry).toMatchObject({ waits: true, unsettled: false });
            expect(chatEvents()).toEqual([]);
            await retryWithoutLocalExecution(entry, true);
          },
        );

        it("CAN-9907 still ends a new hook's start when core-daemon answers that its chat's settings are damaged", async () => {
          const entry = ownEntry();
          const failure = await startWithSettings(entry, damagedSettings);
          expect(detailsOf(failure)).toEqual({ reason: 'chat_unread' });
          expect(entry).toMatchObject({
            waits: false,
            unsettled: false,
            problem: 'prompt_not_run',
          });
          expect(claims.recordFailed).toHaveBeenCalledTimes(1);
          expect(client.open).not.toHaveBeenCalled();
          expect(chatEvents()).toMatchObject([{ type: 'error' }]);
        });

        it('CAN-9907 L0-HC9-1 real: the last look at the settings before the save says when it failed because the service is away', async () => {
          const send = { ...target, text: 'Review', initiationSource: 'hook' };
          const look = async (
            session: NonNullable<SettingsOptions['session']>,
          ): Promise<unknown> => {
            readSettingsWith(session);
            jest
              .mocked(workspaceRegistry.getWorkspaceType)
              .mockReturnValueOnce('multi-repo');
            return detailsOf(await failureOf(checkStoredChat(fixture(send))));
          };
          try {
            await expect(look(damagedSettings)).resolves.toEqual({
              reason: 'chat_unread',
            });
            await expect(look(serviceAway('unavailable'))).resolves.toEqual({
              reason: 'chat_unread',
              unread: true,
            });
          } finally {
            jest
              .mocked(hostedSettings.readHostedTurnSettings)
              .mockResolvedValue({ status: 'missing' });
          }
        });
      });
    });
  });
}
