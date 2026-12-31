import {
  agentSessionRuntime,
  type AgentSession,
} from '@canopy/core-runtime/node/agent/session';
import type { AgentActionCall } from '@canopy/agent-actions';
import { authorizeInstalledItemUninstall } from '@canopy/desktop-shared/node/agent/providers/codex/host-bridge';
import { createDesktopInstalledItemsPort } from '../../agent-actions/desktop-installed-items-port';
import { createDesktopSharedRunCommentsPort } from '../../agent-actions/desktop-shared-run-comments-port';
import { desktopAgentActionCall } from '../../agent-actions/desktop-surface';
import { windowAgentInterfacePort } from '../../agent-host-adapters/window-agent-interface-port';
import { createAppAdvisorToolRuntime } from '../../app-advisor/runtime';
import * as approvalService from '../../approvals/approval-service';
import { registerApprovalSession } from '../../approvals/approval-session-registry';
import { stopChatTurnExactly } from '../../canopy-runtime/chat-turn-stop';
import {
  createCoreChatTurnAdapter,
  routeChatTurnCancel,
} from '../../canopy-runtime/core-chat-turn-adapter';
import { setDesktopCanopyRuntime } from '../../canopy-runtime/desktop-runtime-access';
import type { CanopyInjectedToolRuntime } from '../../canopy-tools/core';
import * as claudeTerminals from '../../integration/claude-terminal-session-service';
import * as installedItemAdmission from '../../installed-items/installed-item-admission';
import * as mainProcessLogging from '../../lib/main-process-logging';
import * as projectOwner from '../../lib/project-owner';
import * as chatQueue from '../chat-queue-service';
import { isChatStateConstructionAdmitted } from '../chat-state-construction-gate';
import { getChatStateService } from '../chat-state-service';
import {
  beginSettlingSecretRequest,
  endSettlingSecretRequest,
  registerWaitingSecretRequest,
} from '../../agent-secrets/waiting-secret-requests';
import * as stopFence from '../../agent-runs/turn-stop-fence';
import {
  installMainHostedTurnDaemonClient,
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
  runningMainHostedTurn,
  type MainHostedTurn,
  type MainHostedTurnDaemonClient,
} from '../../canopy-runtime/daemon-chat-provider-event-route';
import {
  takePendingAuthResumesForMcpServer,
  clearPendingAuthResume,
  stopTurnForAuthFailure,
  type StopTurnForAuthFailureResult,
} from '../../lib/auth-failure-turn-stop';
import { stopMainHostedTurn } from '../../lib/chat-turn-cancel';
import { signedInModelAccount } from '../../lib/signed-in-model-account';
import * as providerAuthState from '../../auth/provider-auth-state';
import {
  beginSessionTurnPreparation,
  invalidateProviderAuthSessions,
  isSessionNativeLogin,
  recordSessionAccountProxyRoute,
  recordSessionNativeLogin,
  registerSession,
  unregisterSession,
} from '@canopy/desktop-shared/node/agent/session/session-manager';
import {
  STOP_ANSWER_MS,
  STOP_END_READ_MS,
} from '../../canopy-runtime/main-hosted-stop-answer';
import { createDesktopDeferredToolReloadHost } from '../../deferred-tools/reload-host';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { stopMainHostedSend } from '../chat-service';

const chat = {
  projectId: 'project',
  worktreeId: 'worktree',
  chatId: 'stop-session-chat',
};
const userMessageId = 'stopped-message';
const REBUILD = [chat.projectId, chat.worktreeId, chat.chatId, 'stop'];
const fence = {
  processOwner: Symbol('process'),
  turnId: 'native-turn',
  userMessageId: undefined,
  turnEpoch: 1,
};

function makeSession(cancel: () => Promise<void>): AgentSession {
  return {
    sendMessage: jest.fn(),
    cancel,
    destroy: jest.fn().mockResolvedValue(undefined),
    setPlanMode: jest.fn().mockResolvedValue(undefined),
    setApprovalMode: jest.fn().mockResolvedValue(undefined),
    setCodexFastMode: jest.fn().mockResolvedValue(undefined),
    setCodexAppServerIdleTimeoutMinutes: jest.fn().mockResolvedValue(undefined),
    setRtkEnabled: jest.fn().mockResolvedValue(undefined),
    setThinkingLevel: jest.fn().mockResolvedValue(undefined),
    setModel: jest.fn().mockResolvedValue(undefined),
  };
}

type AgentCall = AgentActionCall<CanopyInjectedToolRuntime>;

function agentCall(turnId: string): AgentCall {
  return {
    host: {
      requestUserAnswers: () => Promise.resolve([]),
      loadScriptOutput: () => Promise.reject(new Error('no script')),
      worktreeActionRuntime: {
        ...chat,
        cwd: '/',
        getWindow: () => null,
        interfacePort: windowAgentInterfacePort(() => null),
      },
    },
    scope: {
      workspaceId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    },
    turnKey: `${chat.chatId}:${turnId}`,
    toolUseId: 'tool-1',
    signal: new AbortController().signal,
  };
}

async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 400 && !done(); tries += 1)
    await new Promise((resolve) => setImmediate(resolve));
  expect(done()).toBe(true);
}

interface RunningTurn {
  readonly steps: string[];
  readonly turn: MainHostedTurn;
  readonly rebuild: jest.SpiedFunction<
    ReturnType<typeof agentSessionRuntime>['markSessionForNextTurnRecreation']
  >;
  readonly interrupt: jest.SpiedFunction<
    typeof stopFence.interruptClaudeSessionForStop
  >;
  press(): Promise<boolean>;
  signInFailed(turnId?: string): Promise<StopTurnForAuthFailureResult>;
}

async function running(
  daemon: Partial<MainHostedTurnDaemonClient> = {},
): Promise<RunningTurn> {
  const steps: string[] = [];
  installMainHostedTurnDaemonClient({
    open: () => Promise.resolve({ alreadyAccepted: false }),
    claim: () => Promise.resolve({ turnRunId: 'run-1' }),
    ingest: () => Promise.resolve({ outcome: 'applied' as const }),
    settle: (_target, { outcome }) => {
      steps.push(`end:${outcome}`);
      return Promise.resolve({ disposition: 'ended' as const });
    },
    deliverInput: () => Promise.resolve({ outcome: 'rejected' as const }),
    terminalInput: () => Promise.resolve({ outcome: 'applied' as const }),
    ...daemon,
  });
  const session = makeSession(() => {
    steps.push('cancel');
    return Promise.resolve();
  });
  const sessions = agentSessionRuntime();
  jest.spyOn(sessions, 'getSession').mockReturnValue(session);
  jest.spyOn(sessions, 'getLiveRoutedSession').mockReturnValue(session);
  jest.spyOn(sessions, 'getSessionProviderType').mockReturnValue('claude');
  jest.spyOn(sessions, 'drainChatSessionEvents').mockResolvedValue(undefined);
  jest
    .spyOn(sessions, 'suppressCodexAuthenticationRecovery')
    .mockResolvedValue(false);
  const rebuild = jest
    .spyOn(sessions, 'markSessionForNextTurnRecreation')
    .mockImplementation(() => {
      steps.push('rebuild');
    });
  jest.spyOn(stopFence, 'captureClaudeStopFence').mockReturnValue(fence);
  const interrupt = jest
    .spyOn(stopFence, 'interruptClaudeSessionForStop')
    .mockResolvedValue({ outcome: 'interrupted', fence });

  const turn = openMainHostedTurn({ ...chat, userMessageId });
  await turn.open({ ...chat, userMessageId, text: 'Run the checks' });
  await turn.claim();
  turn.notePromptSent();
  turn.inputs.bind(
    session,
    { settle: jest.fn(), settlement: new Promise<never>(() => undefined) },
    () => Promise.resolve(),
  );
  turn.inputs.bindStop((stopped) => stopMainHostedTurn(turn, stopped));
  turn.bindAbort(() => session.cancel());
  return {
    steps,
    turn,
    rebuild,
    interrupt,
    press: (): Promise<boolean> => stopMainHostedSend(chat),
    signInFailed: (
      turnId = userMessageId,
    ): Promise<StopTurnForAuthFailureResult> =>
      stopTurnForAuthFailure({
        target: chat,
        event: {
          type: 'canopy_auth_failure',
          failure: {
            dependencyClass: 'mcp',
            dependencyId: 'server',
            displayName: 'Server',
            failureClass: 'expired',
            recovery: {
              kind: 'mcp_oauth',
              serverId: 'server',
              configId: 'config',
            },
          },
        },
        toolName: 'mcp__server__list_issues',
        batchHasUnresolvedToolCalls: false,
        stopMainHosted: () => stopMainHostedSend(chat, turnId),
        getWindow: () => null,
      }),
  };
}

export function registerMainHostedStopSessionSuite(): void {
  describe('CAN-9909: the login a turn stopped for a tool sign-in is held to', () => {
    const key = `${chat.projectId}/${chat.worktreeId}/${chat.chatId}`;
    const session = makeSession(() => Promise.resolve());

    beforeEach(() => {
      jest
        .spyOn(providerAuthState, 'peekProviderAccountIdentity')
        .mockReturnValue({
          providerAccountKey: 'claude:me@example.com',
          accountEmail: 'me@example.com',
          planType: null,
        });
      registerSession(key, session, new AbortController(), 'claude');
    });
    afterEach(() => {
      unregisterSession(key, session);
      jest.restoreAllMocks();
    });

    const nativeSession = (): boolean =>
      isSessionNativeLogin(chat.projectId, chat.worktreeId, chat.chatId);

    it.each<[string, () => void, { modelAccount?: string }]>([
      [
        'its own login',
        (): void => {
          recordSessionAccountProxyRoute(key, false);
          recordSessionNativeLogin(key, true);
        },
        { modelAccount: 'me@example.com' },
      ],
      [
        'the account proxy',
        (): void => recordSessionAccountProxyRoute(key, true),
        {},
      ],
      [
        'AI Credits, a gateway model or an API key',
        (): void => {
          recordSessionAccountProxyRoute(key, false);
          recordSessionNativeLogin(key, false);
        },
        {},
      ],
      [
        'the account proxy after its own login',
        (): void => {
          recordSessionNativeLogin(key, true);
          recordSessionAccountProxyRoute(key, true);
        },
        {},
      ],
      ['a payer that is not settled yet', (): void => undefined, {}],
    ])(
      'is named only when the session ran on it: %s',
      (_payer, settle, login) => {
        settle();
        expect(nativeSession()).toBe(login.modelAccount !== undefined);
        if (nativeSession())
          expect(signedInModelAccount('claude')).toBe(login.modelAccount);
      },
    );

    it('is not named once the session is gone', () => {
      recordSessionNativeLogin(key, true);
      unregisterSession(key, session);
      expect(nativeSession()).toBe(false);
    });

    it('stays the one it started on after the app saw another sign in', async () => {
      recordSessionNativeLogin(key, true);
      const startedOn = signedInModelAccount('claude');
      const turnEnds = beginSessionTurnPreparation(key);
      try {
        await invalidateProviderAuthSessions('claude', 'test', {
          activeTurnPolicy: 'preserve',
          preservePreparingTurns: true,
        });
        expect(nativeSession()).toBe(true);
        expect(startedOn).toBe('me@example.com');
      } finally {
        turnEnds();
      }
    });
  });

  describe('a Stop of a main-hosted turn and the next message (CAN-9909)', () => {
    afterEach(() => {
      jest.useRealTimers();
      clearPendingAuthResume(chat);
      resetMainHostedTurnsForTests();
      jest.restoreAllMocks();
    });

    it('a failed sign-in ends the session at once and has it built again', async () => {
      const run = await running();
      await expect(run.signInFailed()).resolves.toMatchObject({
        stopped: true,
      });
      expect(run.interrupt).not.toHaveBeenCalled();
      expect(run.rebuild).toHaveBeenCalledWith(...REBUILD);
      expect(run.steps.slice(0, 3)).toEqual([
        'rebuild',
        'cancel',
        'end:cancelled',
      ]);
    });

    it('a failed sign-in of a turn that is over leaves the chat alone', async () => {
      const run = await running();
      await run.signInFailed('an-earlier-message');
      expect(run.steps).toEqual([]);
      await run.press();
      expect(run.interrupt).toHaveBeenCalledTimes(1);
      expect(run.steps).toEqual(['end:cancelled']);
    });

    it.each(['aborts it itself', 'fails', 'never answers'] as const)(
      'has the session built again when the interrupt %s',
      async (interrupt) => {
        const run = await running();
        if (interrupt === 'aborts it itself')
          run.interrupt.mockResolvedValue({
            outcome: 'fallback-aborted',
            fence,
          });
        else if (interrupt === 'fails')
          run.interrupt.mockRejectedValue(new Error('no process'));
        else run.interrupt.mockReturnValue(new Promise(() => undefined));
        jest.useFakeTimers({
          doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
        });
        const pressed = run.press();
        await until(() => run.interrupt.mock.calls.length > 0);
        await jest.advanceTimersByTimeAsync(10_000);
        await expect(pressed).resolves.toBe(true);
        expect(run.rebuild).toHaveBeenCalledWith(...REBUILD);
        expect(run.steps).toEqual([
          'rebuild',
          ...(interrupt === 'aborts it itself' ? [] : ['cancel']),
          'end:cancelled',
        ]);
      },
    );

    it('never marks a session that took the place of the stopped one', async () => {
      const run = await running();
      run.interrupt.mockImplementation(() => {
        const sessions = agentSessionRuntime();
        const next = makeSession(() => Promise.resolve());
        jest.spyOn(sessions, 'getSession').mockReturnValue(next);
        jest.spyOn(sessions, 'getLiveRoutedSession').mockReturnValue(next);
        return Promise.resolve({ outcome: 'fallback-aborted', fence });
      });
      await run.press();
      expect(run.interrupt).toHaveBeenCalledTimes(1);
      expect(run.rebuild).not.toHaveBeenCalled();
    });

    it('refuses an answer to an open secret request from the press on', async () => {
      const run = await running();
      const wait = new AbortController();
      const request = registerWaitingSecretRequest(chat, wait);
      request.identify('secret-1');
      const answered = Promise.withResolvers<void>();
      run.interrupt.mockImplementation(async () => {
        await answered.promise;
        return { outcome: 'interrupted', fence };
      });
      try {
        const pressed = run.press();
        await until(() => run.interrupt.mock.calls.length > 0);
        expect(beginSettlingSecretRequest('secret-1', 'submit')).toBe(
          'stopping',
        );
        answered.resolve();
        await pressed;
        expect(wait.signal.aborted).toBe(true);
      } finally {
        answered.resolve();
        endSettlingSecretRequest('secret-1');
        request.dispose();
      }
    });

    const heldBackEnd = (
      run: RunningTurn,
      suppressed: object,
    ): Promise<void> => {
      const host = createDesktopDeferredToolReloadHost();
      type Settle = Parameters<typeof host.settleInterruptedTurn>;
      return host.settleInterruptedTurn(
        {
          requestId: 'reload-1',
          toolCallId: 'load-1',
          scope: {
            workspaceId: chat.projectId,
            worktreeId: chat.worktreeId,
            chatId: chat.chatId,
          },
          payload: { providerType: 'claude', hostedTurn: run.turn },
        } as unknown as Settle[0],
        {
          outcome: 'cancelled',
          interrupted: false,
          userMessageId,
          suppressed,
        } as unknown as Settle[1],
      );
    };

    it('CAN-9907: saves the turn end a tool reload held back, and then ends the turn once', async () => {
      const data = {
        type: 'result',
        subtype: 'error_during_execution',
        is_error: false,
        result: 'Cancelled',
        canopy_turn_user_message_id: userMessageId,
      };
      const ingest = jest.fn(() =>
        Promise.resolve({ outcome: 'applied' as const }),
      );
      const run = await running({ ingest });
      await heldBackEnd(run, {
        current: () => true,
        deliver: async (): Promise<void> => {
          const { outcome } = await run.turn.forward({
            data,
            mutationId: 'held-back-end',
          });
          run.steps.push(`held-back end ${outcome}`);
        },
      });
      expect(run.steps).toEqual([
        'held-back end applied',
        'rebuild',
        'cancel',
        'end:cancelled',
      ]);
      expect(ingest).toHaveBeenCalledTimes(1);
      expect(ingest).toHaveBeenCalledWith(
        expect.objectContaining({ userMessageId }),
        expect.objectContaining({ data, turnRunId: 'run-1' }),
        expect.anything(),
      );
      expect(
        runningMainHostedTurn(chat, { includePending: true }),
      ).toBeUndefined();
    });

    it.each(['cannot be delivered', 'is from a replaced session'] as const)(
      'CAN-9907: still ends the turn when the end a tool reload held back %s',
      async (why) => {
        const run = await running();
        const deliver = jest.fn(() =>
          Promise.reject(new Error('not delivered')),
        );
        await heldBackEnd(run, {
          current: () => why === 'cannot be delivered',
          deliver,
        });
        expect(deliver).toHaveBeenCalledTimes(
          why === 'cannot be delivered' ? 1 : 0,
        );
        expect(run.steps).toEqual(['rebuild', 'cancel', 'end:cancelled']);
        expect(
          runningMainHostedTurn(chat, { includePending: true }),
        ).toBeUndefined();
      },
    );

    it("a person's Stop drops the chat's waiting continue after a login, and a failed login keeps its own", async () => {
      const signIn = await running();
      await signIn.signInFailed();
      const waiting = (): unknown =>
        takePendingAuthResumesForMcpServer('server', 'config');
      expect(waiting()).toHaveLength(1);
      await signIn.signInFailed();
      resetMainHostedTurnsForTests();
      const next = await running();
      await next.press();
      expect(waiting()).toHaveLength(0);
    });

    describe.each([
      {
        action: 'removes an installed item',
        failure:
          'Installed item removal: Deny and stop could not stop the turn.',
        send: (call: AgentCall): Promise<unknown> | undefined =>
          createDesktopInstalledItemsPort().forceMcpRemoval?.(
            {
              serverId: 'server',
              mode: 'preserve-evidence',
              inspectedState: '11111111-1111-4111-8111-111111111111',
            },
            call,
          ),
      },
      {
        action: 'writes a shared run comment',
        failure: 'Shared run comment: Deny and stop could not stop the turn.',
        send: (call: AgentCall): Promise<unknown> | undefined =>
          createDesktopSharedRunCommentsPort().write(
            chat,
            {
              type: 'shared_run.comment.create',
              body: 'Looks right',
              anchor: { kind: 'run' },
            },
            'comment-1',
            call,
          ),
      },
    ])(
      'CAN-9908: Deny and stop when an agent $action and main keeps no chats',
      ({ failure, send }) => {
        let unregister: (() => void) | undefined;

        beforeEach(() => {
          expect(isChatStateConstructionAdmitted()).toBe(false);
          expect(() => getChatStateService()).toThrow();
          const cancel = routeChatTurnCancel(
            createCoreChatTurnAdapter({
              scopesForChat: () => Promise.resolve([chat]),
              getState: () => getChatStateService().getState(chat),
              stop: stopChatTurnExactly,
            })['core.chat.turn.cancel'],
          );
          setDesktopCanopyRuntime({
            instruction: (
              _name: string,
              ...request: Parameters<typeof cancel>
            ) => cancel(...request),
          } as unknown as Parameters<typeof setDesktopCanopyRuntime>[0]);
          jest
            .spyOn(claudeTerminals, 'getClaudeTerminalSessionService')
            .mockReturnValue({
              runningTurnUserMessageId: () => undefined,
            } as unknown as ReturnType<
              typeof claudeTerminals.getClaudeTerminalSessionService
            >);
          unregister = registerApprovalSession(
            chat.projectId,
            chat.worktreeId,
            chat.chatId,
            {
              check: () =>
                Promise.resolve({ decision: 'deny', stopTurn: true }),
              evaluate: () => Promise.resolve('prompt'),
              reevaluatePendingApprovals: () => Promise.resolve(),
            },
          );
        });

        afterEach(() => {
          unregister?.();
          setDesktopCanopyRuntime(null);
        });

        const warnings = (): jest.SpiedFunction<
          typeof mainProcessLogging.logMainProcessWarn
        > =>
          jest
            .spyOn(mainProcessLogging, 'logMainProcessWarn')
            .mockImplementation(() => undefined);
        const refused = async (turnId: string): Promise<void> => {
          await expect(send(agentCall(turnId))).rejects.toMatchObject({
            code: 'authorization_conflict',
          });
        };

        it('refuses the action and stops the turn that asked', async () => {
          const run = await running();
          const warned = warnings();
          await refused(userMessageId);
          expect(run.interrupt).toHaveBeenCalledTimes(1);
          expect(run.steps).toEqual(['end:cancelled']);
          expect(runningMainHostedTurn(chat)).toBeUndefined();
          expect(warned).not.toHaveBeenCalledWith(failure, expect.anything());
        });

        it('leaves a newer turn alone and logs that nothing stopped', async () => {
          const run = await running();
          const warned = warnings();
          await refused('an-earlier-message');
          expect(run.interrupt).not.toHaveBeenCalled();
          expect(run.steps).toEqual([]);
          expect(runningMainHostedTurn(chat)).toBe(run.turn);
          expect(warned).toHaveBeenCalledWith(
            failure,
            expect.objectContaining({
              message: 'The calling turn was not running, so nothing stopped.',
            }),
          );
        });

        it('still refuses the action when the Stop fails', async () => {
          const run = await running();
          const warned = warnings();
          const failed = new Error('The agent did not stop.');
          jest.spyOn(run.turn, 'stopFromWindow').mockRejectedValue(failed);
          await refused(userMessageId);
          expect(run.steps).toEqual([]);
          expect(warned).toHaveBeenCalledWith(failure, failed);
        });
      },
    );

    type RemovalAnswer = Awaited<
      ReturnType<approvalService.ApprovalSessionHandle['check']>
    >;
    const uninstall = (call: AgentCall): Promise<unknown> =>
      createDesktopInstalledItemsPort().uninstall(
        { target: { kind: 'mcp-server', serverId: 'server' } },
        call,
      );
    const assistantHost = (): CanopyInjectedToolRuntime => {
      const window = { isDestroyed: () => false } as unknown as ReturnType<
        Parameters<typeof createAppAdvisorToolRuntime>[0]['getMainWindow']
      >;
      return createAppAdvisorToolRuntime(
        {
          getMainWindow: () => window,
          getAppAdvisorWindow: () => null,
          openAppAdvisorWindow: jest.fn(),
          ensureAppAdvisorWindow: jest.fn(),
        },
        chat,
      );
    };

    describe.each([
      {
        place: 'a Codex chat asks to uninstall an item',
        action: 'installed_items.uninstall',
        codex: true,
        host: (answer: RemovalAnswer): CanopyInjectedToolRuntime => ({
          ...agentCall(userMessageId).host,
          authorizeInstalledItemUninstall: (request, context) =>
            authorizeInstalledItemUninstall(
              { check: () => Promise.resolve(answer) },
              request,
              context,
            ),
        }),
        send: uninstall,
      },
      {
        place: 'the assistant asks to uninstall an item',
        action: 'installed_items.uninstall',
        codex: false,
        host: assistantHost,
        send: uninstall,
      },
      {
        place: 'the assistant asks to force a device server out',
        action: 'installed_items.force_mcp_removal',
        codex: false,
        host: assistantHost,
        send: (call: AgentCall): Promise<unknown> | undefined =>
          createDesktopInstalledItemsPort().forceMcpRemoval?.(
            {
              serverId: 'server',
              mode: 'preserve-evidence',
              inspectedState: '11111111-1111-4111-8111-111111111111',
            },
            call,
          ),
      },
    ])('CAN-9908: the answer when $place', ({ action, codex, host, send }) => {
      const failure =
        'Installed item removal: Deny and stop could not stop the turn.';
      const ask = async (
        answer: RemovalAnswer,
        askingTurn = userMessageId,
      ): Promise<{
        run: RunningTurn;
        warned: jest.SpiedFunction<
          typeof mainProcessLogging.logMainProcessWarn
        >;
        refused: () => Promise<void>;
      }> => {
        const run = await running();
        if (codex) {
          jest
            .spyOn(stopFence, 'captureClaudeStopFence')
            .mockReturnValue(undefined);
          jest
            .spyOn(agentSessionRuntime(), 'getSessionProviderType')
            .mockReturnValue('codex');
        }
        const warned = jest
          .spyOn(mainProcessLogging, 'logMainProcessWarn')
          .mockImplementation(() => undefined);
        jest.spyOn(approvalService, 'createApprovalSession').mockReturnValue({
          check: () => Promise.resolve(answer),
          setMode: () => undefined,
          reevaluatePendingApprovals: () => Promise.resolve(),
          botModeToolRefusal: () => null,
          dispose: () => undefined,
        });
        setDesktopCanopyRuntime({
          query: () =>
            Promise.resolve({
              runningTurns: [
                { chatId: chat.chatId, userMessageId: askingTurn },
              ],
            }),
        } as unknown as Parameters<typeof setDesktopCanopyRuntime>[0]);
        const call = await desktopAgentActionCall(
          'dispatch_action',
          { action: { type: action } },
          host(answer),
          { toolUseId: 'tool-1', signal: new AbortController().signal },
        );
        return {
          run,
          warned,
          refused: () =>
            expect(send(call)).rejects.toMatchObject({
              code: 'authorization_conflict',
            }),
        };
      };
      const stillRuns = (run: RunningTurn): boolean =>
        runningMainHostedTurn(chat) === run.turn;

      beforeEach(() => {
        expect(isChatStateConstructionAdmitted()).toBe(false);
        jest.spyOn(chatQueue, 'isMainChatQueueAdmitted').mockReturnValue(false);
        jest
          .spyOn(claudeTerminals, 'getClaudeTerminalSessionService')
          .mockReturnValue({
            runningTurnUserMessageId: () => undefined,
          } as unknown as ReturnType<
            typeof claudeTerminals.getClaudeTerminalSessionService
          >);
        jest
          .spyOn(projectOwner, 'resolveProjectSavedOwner')
          .mockResolvedValue({ kind: 'personal' });
        jest
          .spyOn(projectOwner, 'resolveProjectOwnerManifestId')
          .mockResolvedValue(undefined);
        jest
          .spyOn(installedItemAdmission, 'installedItemMutationAdmission')
          .mockImplementation((requestedScope) =>
            Promise.resolve({
              requestedScope,
              validateCurrent: () => Promise.resolve(),
            }),
          );
      });

      afterEach(() => setDesktopCanopyRuntime(null));

      it('Deny and stop refuses it and stops the turn that asked', async () => {
        const { run, warned, refused } = await ask({
          decision: 'deny',
          stopTurn: true,
        });
        await refused();
        expect(stillRuns(run)).toBe(false);
        expect(run.steps.at(-1)).toBe('end:cancelled');
        expect(run.steps.includes('cancel')).toBe(codex);
        expect(run.interrupt).toHaveBeenCalledTimes(codex ? 0 : 1);
        expect(warned).not.toHaveBeenCalledWith(failure, expect.anything());
      });

      it('a plain Deny refuses it and lets the turn go on', async () => {
        const { run, warned, refused } = await ask({ decision: 'deny' });
        await refused();
        expect(stillRuns(run)).toBe(true);
        expect(run.steps).toEqual([]);
        expect(run.interrupt).not.toHaveBeenCalled();
        expect(warned).not.toHaveBeenCalledWith(failure, expect.anything());
      });

      it('Deny and stop leaves a newer turn alone and logs that nothing stopped', async () => {
        const { run, warned, refused } = await ask(
          { decision: 'deny', stopTurn: true },
          'an-earlier-message',
        );
        await refused();
        expect(stillRuns(run)).toBe(true);
        expect(run.steps).toEqual([]);
        expect(warned).toHaveBeenCalledWith(
          failure,
          expect.objectContaining({
            message: 'The calling turn was not running, so nothing stopped.',
          }),
        );
      });

      it('Deny and stop still refuses it when the Stop fails', async () => {
        const { run, warned, refused } = await ask({
          decision: 'deny',
          stopTurn: true,
        });
        const failed = new Error('The agent did not stop.');
        jest.spyOn(run.turn, 'stopFromWindow').mockRejectedValue(failed);
        await refused();
        expect(run.steps).toEqual([]);
        expect(warned).toHaveBeenCalledWith(failure, failed);
      });
    });

    describe('while the daemon is connected but silent', () => {
      const holdClock = (): void => {
        jest.useFakeTimers({
          doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'],
        });
      };
      type Answer = { readonly value: unknown } | { readonly error: unknown };
      const track = (
        stop: Promise<unknown>,
      ): { readonly answer: () => Answer | undefined } => {
        let answer: Answer | undefined;
        void stop.then(
          (value) => {
            answer = { value };
          },
          (error: unknown) => {
            answer = { error };
          },
        );
        return { answer: () => answer };
      };
      const expectUnconfirmed = (answer: Answer | undefined): void => {
        if (!answer || !('error' in answer))
          throw new Error('The Stop did not answer with an error.');
        expect(answer.error).toMatchObject({
          name: 'MainHostedStopUnconfirmedError',
        });
        expect(readErrorClassification(answer.error)?.code).toBe(
          'external.service_unavailable',
        );
      };
      const heldTurn = (): MainHostedTurn | undefined =>
        runningMainHostedTurn(chat, { includePending: true });

      const waitingOn = async (
        silent: (typeof WAITS)[number],
        answered: Promise<void>,
      ): Promise<{ run: RunningTurn; ends: string[] }> => {
        const ends: string[] = [];
        const run = await running({
          ...(silent === 'a frame on its way' && {
            ingest: (): Promise<{ outcome: 'applied' }> =>
              answered.then(() => ({ outcome: 'applied' as const })),
          }),
          settle: async (_target, { outcome }) => {
            ends.push(outcome);
            if (silent === 'the end') await answered;
            return { disposition: 'ended' as const };
          },
        });
        if (silent === 'a frame on its way')
          void run.turn.forward({
            data: { type: 'assistant' },
            mutationId: 'frame-1',
          });
        return { run, ends };
      };
      const WAITS = ['a frame on its way', 'the end'] as const;

      it.each(WAITS)(
        'a Stop that waits for %s answers after 14 s, keeps the chat, and the next Stop waits for the same end',
        async (silent) => {
          const answered = Promise.withResolvers<void>();
          const { run, ends } = await waitingOn(silent, answered.promise);
          holdClock();
          const first = track(run.press());
          await until(() => run.interrupt.mock.calls.length > 0);
          await jest.advanceTimersByTimeAsync(13_999);
          expect(first.answer()).toBeUndefined();
          await jest.advanceTimersByTimeAsync(1);
          expectUnconfirmed(first.answer());
          expect(heldTurn()).toBe(run.turn);

          const second = track(run.press());
          await jest.advanceTimersByTimeAsync(13_999);
          expect(second.answer()).toBeUndefined();
          await jest.advanceTimersByTimeAsync(1);
          expectUnconfirmed(second.answer());
          expect(heldTurn()).toBe(run.turn);
          expect(ends).toEqual(silent === 'the end' ? ['cancelled'] : []);

          const third = track(run.press());
          await jest.advanceTimersByTimeAsync(0);
          answered.resolve();
          await until(() => third.answer() !== undefined);
          expect(third.answer()).toEqual({ value: true });
          expect(heldTurn()).toBeUndefined();
          expect(ends).toEqual(['cancelled']);
          expect(run.interrupt).toHaveBeenCalledTimes(1);
          expect(run.steps).toEqual([]);
        },
      );

      it('CAN-9912: a Stop has the daemon read the worktree for 10 s from its press at most, and then answers', async () => {
        expect(STOP_END_READ_MS + 3_000).toBeLessThan(STOP_ANSWER_MS);
        const ends: string[] = [];
        const read = Promise.withResolvers<void>();
        const confirmStop = jest.fn<Promise<boolean>, [boolean, boolean]>(
          () => {
            if (ends.length > 0) read.resolve();
            return Promise.resolve(false);
          },
        );
        const run = await running({
          settle: async (_target, { outcome }) => {
            ends.push(outcome);
            await read.promise;
            return { disposition: 'ended' as const };
          },
          confirmStop,
        } as Partial<MainHostedTurnDaemonClient>);
        holdClock();
        const stop = track(run.press());
        await until(() => ends.length > 0);
        await jest.advanceTimersByTimeAsync(STOP_END_READ_MS - 1);
        expect(confirmStop).not.toHaveBeenCalled();
        expect(stop.answer()).toBeUndefined();
        await jest.advanceTimersByTimeAsync(1);
        expect(confirmStop.mock.calls).toEqual([[true, false]]);
        await until(() => stop.answer() !== undefined);
        expect(stop.answer()).toEqual({ value: true });
        expect(ends).toEqual(['cancelled']);
      });
    });
  });
}
