import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import type { PersistedChatTab } from '@canopy/desktop-shared/types';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { RETIRED_CODE_REVIEW_CHAT_MESSAGE } from '@canopy/protocol/retired-chat-scopes';
import type { DefaultClaudeTerminalSessionService } from '../../integration/claude-terminal-session-service';
import {
  coworkMigrationMapTestExports,
  writeCoworkMigrationMap,
} from '../../lib/cowork-migration-map';
import {
  ClaudeTerminalLaunchSeedRulesError,
  fromPortableLaunchSessionRules,
  prepareClaudeTerminalLaunchOnDaemon,
  settleClaudeTerminalLaunchOnDaemon,
  toClaudeTerminalLaunchSeedTab,
  type ClaudeTerminalLaunchRouteOptions,
} from '../daemon-claude-terminal-launch-route';
import { forgetDoMock } from './forget-do-mock';

type Rule = NonNullable<PersistedChatTab['sessionApprovalRules']>[number];

export function registerDaemonClaudeTerminalLaunchRouteGolden(): void {
  describe('Claude Code opened in a chat', () => {
    const instruction = jest.fn();
    let connection: AbortController;
    const options = (
      route: 'daemon' | 'in_process' = 'daemon',
    ): ClaudeTerminalLaunchRouteOptions => ({
      platform: () => 'linux',
      route: () => route,
      session: () =>
        Promise.resolve({ instruction, signal: connection.signal }),
    });
    const PARAMS = {
      scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
      chatId: 'chat-1',
      sessionKey: 'sess-1',
    };
    const both = (
      scope = PARAMS.scope,
      through = options(),
    ): (() => Promise<unknown>)[] => [
      () => prepareClaudeTerminalLaunchOnDaemon({ ...PARAMS, scope }, through),
      () =>
        settleClaudeTerminalLaunchOnDaemon(
          { ...PARAMS, scope, outcome: { kind: 'failed', lastError: 'x' } },
          through,
        ),
    ];
    beforeEach(() => {
      connection = new AbortController();
      instruction.mockReset().mockResolvedValue({ applied: true });
    });

    it('is started through the background service for the project its chat is kept in now', async () => {
      const review = {
        workspaceId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: 'review-key-1',
      };
      await writeCoworkMigrationMap({ 'legacy-chat-1': 'cowork-ws' });
      try {
        for (const [scope, kept] of [
          [
            {
              workspaceId: STANDALONE_CHAT_PROJECT_ID,
              worktreeId: 'legacy-chat-1',
            },
            { workspaceId: 'cowork-ws', worktreeId: 'home' },
          ],
          [review, review],
          [PARAMS.scope, PARAMS.scope],
        ]) {
          instruction.mockClear();
          for (const send of both(scope))
            await expect(send()).resolves.toEqual({ applied: true });
          for (const operation of ['launch', 'launch.settle'])
            expect(instruction).toHaveBeenCalledWith(
              `core.terminal.claude.${operation}`,
              expect.objectContaining({ ...PARAMS, scope: kept }),
              expect.anything(),
            );
        }
      } finally {
        coworkMigrationMapTestExports.resetCache();
      }
      instruction.mockClear();
      for (const send of both(PARAMS.scope, options('in_process')))
        await expect(send()).resolves.toBeNull();
      expect(instruction).not.toHaveBeenCalled();
    });

    it('says whether it was refused or may have started', async () => {
      const payload = {
        kind: 'failed_precondition' as const,
        code: 'core.terminal.refused' as const,
        message: 'refused',
        retry: { kind: 'never' as const },
      };
      for (const send of both()) {
        instruction.mockRejectedValueOnce(new CanopyClientError(payload));
        await expect(send()).rejects.toThrow('refused');
      }
      instruction.mockImplementation(() => {
        connection.abort();
        return Promise.reject(new Error('connection closed'));
      });
      for (const send of both()) {
        connection = new AbortController();
        await expect(send()).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
      }
    });

    it('keeps the approval rules of its chat, and does not start without one that denies', () => {
      const rule = (
        id: string,
        behavior: Rule['behavior'],
        pattern = id,
      ): Rule => ({
        id,
        behavior,
        target: { kind: 'command', pattern },
        createdAt: '2026-12-20T00:00:00.000Z',
        origin: 'prompt',
      });
      const seed = (
        sessionApprovalRules: Rule[],
      ): ReturnType<typeof toClaudeTerminalLaunchSeedTab> =>
        toClaudeTerminalLaunchSeedTab({
          id: 'chat-seed',
          title: 'Seeded chat',
          createdAt: '2026-12-20T00:00:00.000Z',
          sessionApprovalRules,
          messages: [
            {
              id: 'm1',
              role: 'user',
              timestamp: 1,
              remoteInput: true,
              blocks: [{ type: 'text', text: 'hello' }],
            },
          ],
        });
      const allow = Array.from({ length: 300 }, (_, index) =>
        rule(`allow-${index}`, 'allow'),
      );
      const deny = rule('deny', 'deny', 'rm -rf /');
      const { sessionApprovalRules = [], ...tab } = seed([...allow, deny]);
      expect(fromPortableLaunchSessionRules(sessionApprovalRules)).toEqual([
        deny,
        ...allow.slice(0, 255),
      ]);
      expect(tab).toMatchObject({ id: 'chat-seed', title: 'Seeded chat' });
      expect(tab.messages).toEqual([
        {
          id: 'm1',
          role: 'user',
          timestamp: 1,
          blocks: [{ type: 'text', text: 'hello' }],
        },
      ]);
      for (const rules of [
        [Object.assign({ ...deny }, { target: { kind: 'not-a-target' } })],
        Array.from({ length: 257 }, (_, index) => rule(`d-${index}`, 'deny')),
      ])
        expect(() => seed(rules)).toThrow(ClaudeTerminalLaunchSeedRulesError);
    });

    describe('and its terminal', () => {
      const SCOPE = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
      const KEY = 'p\0w\0c';
      const STATE = {
        sessionKey: 'session',
        terminalId: 'pty',
        turnState: 'running',
        lastHookAt: 7,
      };
      const mocked = [
        '../../canopy-runtime/daemon-claude-terminal-route',
        '../../integration/desktop-integration-server',
        '../../services/chat-state-service',
        '../daemon-claude-terminal-launch-route',
        '../worker-terminal',
        '../claude-terminal-turn-recovery',
        '../../services/terminal-service',
      ];
      const start = jest.fn();
      const owe = jest.fn();
      let launchRoute: 'daemon' | 'in_process';
      const kill = jest.fn();
      const unsubscribe = jest.fn();
      const settle = jest.fn();
      const removeArtifacts = jest.fn();
      const appSaves = jest.fn();
      let exit: (event: unknown) => void;
      let record: Record<string, unknown>;
      let records: Map<string, unknown>;
      let service: DefaultClaudeTerminalSessionService;
      const outcomes = (): unknown[] =>
        settle.mock.calls.map(([params]: { outcome: unknown }[]) => {
          expect(params).toMatchObject({
            scope: { workspaceId: 'p', worktreeId: 'w' },
            chatId: 'c',
            sessionKey: 'session',
          });
          return params?.outcome;
        });
      const close = (): Promise<void> =>
        service.cleanup({ ...SCOPE, reason: 'chat-closed' });

      beforeEach(async () => {
        jest.resetModules();
        kill.mockReset();
        unsubscribe.mockReset();
        settle
          .mockReset()
          .mockImplementation((params: { outcome: { kind: string } }) =>
            Promise.resolve({
              applied: true,
              superseded: false,
              ...(params.outcome.kind === 'plan' && { planMatched: true }),
            }),
          );
        removeArtifacts.mockReset().mockResolvedValue(undefined);
        appSaves.mockReset();
        start.mockReset();
        owe.mockReset();
        launchRoute = 'daemon';
        const [
          route = '',
          server = '',
          chats = '',
          launch = '',
          pty = '',
          recovery = '',
          terminals = '',
        ] = mocked;
        jest.doMock(recovery, () => ({
          ...jest.requireActual<object>(recovery),
          oweClaudeTerminalExit: owe,
        }));
        jest.doMock(terminals, () => ({
          ...jest.requireActual<object>(terminals),
          spawnDaemonOwnedClaudeTerminal: start,
        }));
        jest.doMock(route, () => ({
          admitClaudeTerminalCleanup: (
            _scope: unknown,
            _reason: unknown,
            hosted: () => unknown,
          ): Promise<string> => {
            hosted();
            return Promise.resolve('release');
          },
          transitionClaudeTerminal: (
            _scope: unknown,
            _key: string,
            _sequence: number,
            { kind }: { kind: string },
          ): Promise<{
            turnState: string;
            sessionKey: string;
            terminalId: string;
            lastHookAt: number;
          }> =>
            Promise.resolve({
              ...STATE,
              turnState: kind === 'exit' ? 'exited' : 'cleaning_up',
            }),
        }));
        jest.doMock(server, () => ({
          getDesktopIntegrationServer: (): object => ({
            unregisterCanopyWorktreeSessionRoute: jest.fn(),
            unregisterMcpProxyRoutesForSession: jest.fn(),
          }),
        }));
        jest.doMock(chats, () => ({
          ...jest.requireActual<object>(chats),
          getChatStateService: appSaves,
        }));
        jest.doMock(launch, () => ({
          ...jest.requireActual<object>(launch),
          resolveClaudeTerminalLaunchRoute: () => (): 'daemon' | 'in_process' =>
            launchRoute,
          prepareClaudeTerminalLaunchOnDaemon: start,
          settleClaudeTerminalLaunchOnDaemon: settle,
        }));
        jest.doMock(pty, () => ({
          workerTerminal: {
            kill,
            addEventListener: (listener: (event: unknown) => void): void => {
              exit = listener;
            },
          },
        }));
        const sessions =
          await import('../../integration/claude-terminal-session-service');
        service = new sessions.DefaultClaudeTerminalSessionService();
        record = {
          ...SCOPE,
          sequence: 2,
          state: STATE,
          resumeHandlerUnsubscribe: unsubscribe,
        };
        records = new Map([[KEY, record]]);
        Object.assign(service, {
          records,
          recordsByTerminalId: new Map([['pty', record]]),
          markHookStateOrdered: () => Promise.resolve(),
          endBotTerminalTurn: jest.fn(),
          removeRuntimeArtifacts: removeArtifacts,
        });
      });
      afterEach(() => {
        for (const path of mocked) forgetDoMock(path);
        jest.resetModules();
        expect(appSaves).not.toHaveBeenCalled();
      });

      it('starts nothing without the background service, or in a chat that no longer takes prompts', async () => {
        const launch = (
          target: object = {},
          options: object = {},
        ): Promise<unknown> =>
          service.launch(
            { ...SCOPE, chatId: 'new', cols: 80, rows: 24, ...target },
            { initialPromptOrigin: 'local', ...options },
          );
        await expect(
          launch({
            projectId: CODE_REVIEW_CHAT_PROJECT_ID,
            worktreeId: 'review-key-1',
            initialPrompt: 'Look again',
          }),
        ).rejects.toThrow(RETIRED_CODE_REVIEW_CHAT_MESSAGE);
        launchRoute = 'in_process';
        for (const hook of [{}, { hookPromptMessageId: 'u-hook' }])
          await expect(launch({}, hook)).rejects.toThrow(
            'requires the background service',
          );
        expect(service.isLaunching('p', 'w', 'new')).toBe(false);
        expect(start).not.toHaveBeenCalled();
      });

      it('is recorded as closed later when the background service cannot record it now', async () => {
        const failure = new Error('offline');
        settle.mockRejectedValue(failure);
        await expect(
          service.cleanup({ ...SCOPE, reason: 'manual' }),
        ).rejects.toBe(failure);
        expect(records.size).toBe(0);
        expect(owe).toHaveBeenCalledWith(
          expect.objectContaining({
            ...SCOPE,
            sessionKey: 'session',
            terminalId: 'pty',
          }),
          failure,
        );
      });

      it('is gone even when its files could not be removed', async () => {
        const failure = new Error('Artifact removal failed');
        removeArtifacts.mockRejectedValue(failure);
        await expect(close()).rejects.toBe(failure);
        expect(kill).toHaveBeenCalledWith('pty', expect.anything());
        expect(records.size).toBe(0);
      });

      it.each([true, false])(
        'records its plan as completed or cancelled (completed: %s)',
        async (completes) => {
          const planImplementationUserMessageId = 'u-plan';
          record.pendingPlanImplementationUserMessageId = 'u-plan';
          await service.markHookState({
            sessionKey: 'session',
            hookEventName: 'UserPromptSubmit',
            hookPayload: {
              prompt: terminalPresentationPrompt(
                'Implement the plan',
                'u-plan',
              ),
            },
          });
          if (completes)
            await service.markHookState({
              sessionKey: 'session',
              hookEventName: 'Stop',
              hookPayload: {},
            });
          await close();
          expect(outcomes()).toEqual([
            { kind: 'plan', phase: 'started', planImplementationUserMessageId },
            completes
              ? {
                  kind: 'plan',
                  phase: 'completed',
                  planImplementationUserMessageId,
                }
              : { kind: 'exited', planImplementationUserMessageId },
          ]);
        },
      );

      it('on its own, records its plan as failed and leaves the one opened after it alone', async () => {
        const mods =
          await import('@canopy/desktop-shared/node/lib/claude-mod-admission-session');
        mods.replaceClaudeModAdmissionSessionRecords('session', []);
        record.planImplementationUserMessageId = 'u-plan';
        expect(service.getChatForTerminal('pty')).toBeDefined();
        exit({
          type: 'exit',
          payload: {
            projectId: 'p',
            worktreeId: 'w',
            terminalId: 'pty',
            kind: 'claude-code',
            exitCode: 1,
          },
        });
        expect(service.getChatForTerminal('pty')).toBeUndefined();
        expect(mods.shouldReloadForClaudeModChange('session', 'skipped')).toBe(
          true,
        );
        for (let waits = 0; settle.mock.calls.length === 0; waits += 1) {
          if (waits === 1_000_000) throw new Error('Nothing was settled');
          await new Promise((resolve) => setImmediate(resolve));
        }
        await new Promise((resolve) => setImmediate(resolve));
        expect(outcomes()).toEqual([
          {
            kind: 'exited',
            exitState: { ...STATE, turnState: 'exited' },
            planImplementationUserMessageId: 'u-plan',
            planOutcome: 'failed',
          },
        ]);

        const replacement = {
          ...record,
          state: { ...STATE, sessionKey: 'replacement', terminalId: 'new' },
          resumeHandlerUnsubscribe: jest.fn(),
        };
        records.set(KEY, replacement);
        mods.replaceClaudeModAdmissionSessionRecords('replacement', []);
        await Reflect.apply(service['cleanupRecord'], service, [
          record,
          'chat-closed',
        ]);
        expect(records.get(KEY)).toBe(replacement);
        expect(replacement.resumeHandlerUnsubscribe).not.toHaveBeenCalled();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(
          mods.shouldReloadForClaudeModChange('replacement', 'skipped'),
        ).toBe(false);
      });
    });
  });
}
