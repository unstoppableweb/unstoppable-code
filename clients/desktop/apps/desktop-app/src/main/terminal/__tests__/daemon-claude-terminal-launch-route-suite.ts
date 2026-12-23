import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import {
  IPC_CHANNELS,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  coworkMigrationMapTestExports,
  writeCoworkMigrationMap,
} from '../../lib/cowork-migration-map';
import {
  ClaudeTerminalLaunchSeedRulesError,
  DAEMON_CLAUDE_TERMINAL_LAUNCH_PLATFORMS,
  fromPortableLaunchSessionRules,
  prepareClaudeTerminalLaunchOnDaemon,
  resolveClaudeTerminalLaunchRoute,
  settleClaudeTerminalLaunchOnDaemon,
  toClaudeTerminalLaunchSeedTab,
  toPortableLaunchSessionRules,
  type ClaudeTerminalLaunchRouteOptions,
} from '../daemon-claude-terminal-launch-route';

type FakeSessionClient = Awaited<
  ReturnType<NonNullable<ClaudeTerminalLaunchRouteOptions['session']>>
>;

/** A daemon session whose instruction answers from `answer` (or throws). */
function fakeSession(
  answer: (op: string, params: unknown) => unknown,
  signal?: AbortSignal,
): () => Promise<FakeSessionClient> {
  const instruction = (op: string, params: unknown): Promise<unknown> => {
    try {
      return Promise.resolve(answer(op, params));
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error('failed'),
      );
    }
  };
  const client = {
    ...(signal !== undefined ? { signal } : {}),
    instruction: instruction as never,
  };
  return (): Promise<FakeSessionClient> => Promise.resolve(client);
}

function admitHostedCleanup(
  _scope: unknown,
  _reason: unknown,
  hosted: () => unknown,
): Promise<'release'> {
  expect(hosted()).toMatchObject({ sessionKey: 'session' });
  return Promise.resolve('release');
}

/**
 * Golden route contract for `claude-terminal:launch` on core-daemon
 * (`core.terminal.claude.launch` & `core.terminal.claude.launch.settle`,
 * CAN-9905).
 */
export function registerDaemonClaudeTerminalLaunchRouteGolden(): void {
  describe('CAN-9905: claude-terminal:launch daemon route contract (darwin/linux/win32)', () => {
    it('binds IPC_CHANNELS.claudeTerminalLaunch to claude-terminal:launch and enables darwin/linux/win32', () => {
      expect(IPC_CHANNELS.claudeTerminalLaunch).toBe('claude-terminal:launch');
      expect(DAEMON_CLAUDE_TERMINAL_LAUNCH_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        expect(
          resolveClaudeTerminalLaunchRoute({
            platform: () => platform,
            route: () => 'daemon',
          })(),
        ).toBe('daemon');
        expect(
          resolveClaudeTerminalLaunchRoute({
            platform: () => platform,
            route: () => 'in_process',
          })(),
        ).toBe('in_process');
      }
      expect(
        resolveClaudeTerminalLaunchRoute({
          platform: () => null,
          route: () => 'daemon',
        })(),
      ).toBe('in_process');
    });

    it('returns null under in_process without contacting the daemon', async () => {
      const session = jest.fn();
      const prepared = await prepareClaudeTerminalLaunchOnDaemon(
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          chatId: 'chat-1',
          sessionKey: 'sess-1',
        },
        {
          platform: () => 'win32',
          route: () => 'in_process',
          session,
        },
      );
      const settled = await settleClaudeTerminalLaunchOnDaemon(
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          chatId: 'chat-1',
          sessionKey: 'sess-1',
          outcome: {
            kind: 'spawned',
            terminalId: 'term-1',
            lastHookAt: 1000,
            persistForkHandoff: false,
            sdkSessionId: 'sdk-1',
          },
        },
        {
          platform: () => 'win32',
          route: () => 'in_process',
          session,
        },
      );
      expect(prepared).toBeNull();
      expect(settled).toBeNull();
      expect(session).not.toHaveBeenCalled();
    });

    it('sends core.terminal.claude.launch and settle on darwin, linux, and win32', async () => {
      for (const platform of ['darwin', 'linux', 'win32'] as const) {
        const calls: Array<{ op: string; params: unknown }> = [];
        const session = fakeSession((op, params) => {
          calls.push({ op, params });
          if (op === 'core.terminal.claude.launch') {
            return {
              status: 'prepared',
              sessionKey: 'sess-1',
              sdkSessionId: 'sdk-1',
              persistForkHandoffAfterSpawn: false,
              interfaceMode: 'claude-code',
              state: {
                turnState: 'starting',
                sessionKey: 'sess-1',
                sdkSessionId: 'sdk-1',
                startedAt: 1000,
              },
              tab: {
                planMode: false,
                sessionApprovalRules: [],
                deferredToolsAllowed: true,
              },
              isNativeAutomationInput: false,
              hasRetainedManagedTerminalPaste: false,
            };
          }
          return {
            applied: true,
            superseded: false,
            state: {
              turnState: 'idle',
              terminalId: 'term-1',
              sessionKey: 'sess-1',
              sdkSessionId: 'sdk-1',
              startedAt: 1000,
              lastHookAt: 1200,
            },
          };
        });

        const prepared = await prepareClaudeTerminalLaunchOnDaemon(
          {
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
            chatId: 'chat-1',
            sessionKey: 'sess-1',
            interfaceMode: 'claude-code',
          },
          { platform: () => platform, route: () => 'daemon', session },
        );
        expect(prepared?.status).toBe('prepared');

        const settled = await settleClaudeTerminalLaunchOnDaemon(
          {
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
            chatId: 'chat-1',
            sessionKey: 'sess-1',
            outcome: {
              kind: 'spawned',
              terminalId: 'term-1',
              lastHookAt: 1200,
              persistForkHandoff: false,
              sdkSessionId: 'sdk-1',
            },
          },
          { platform: () => platform, route: () => 'daemon', session },
        );
        expect(settled?.applied).toBe(true);
        expect(calls.map((c) => c.op)).toEqual([
          'core.terminal.claude.launch',
          'core.terminal.claude.launch.settle',
        ]);
      }
    });

    it("reads and settles a standalone chat's tab as its cowork workspace's home entry, and every other scope as stored", async () => {
      const scopes: unknown[] = [];
      const options: ClaudeTerminalLaunchRouteOptions = {
        platform: () => 'linux',
        route: () => 'daemon',
        session: fakeSession((_op, params) => {
          scopes.push((params as { scope: unknown }).scope);
          return { applied: true, superseded: false };
        }),
      };
      const review = {
        workspaceId: CODE_REVIEW_CHAT_PROJECT_ID,
        worktreeId: 'review-key-1',
      };
      const direct = { workspaceId: 'ws-1', worktreeId: 'wt-1' };
      await writeCoworkMigrationMap({ 'legacy-chat-1': 'cowork-ws' });
      try {
        for (const scope of [
          {
            workspaceId: STANDALONE_CHAT_PROJECT_ID,
            worktreeId: 'legacy-chat-1',
          },
          review,
          direct,
        ]) {
          const params = { scope, chatId: 'chat-1', sessionKey: 'sess-1' };
          await prepareClaudeTerminalLaunchOnDaemon(params, options);
          await settleClaudeTerminalLaunchOnDaemon(
            { ...params, outcome: { kind: 'failed', lastError: 'x' } },
            options,
          );
        }
      } finally {
        coworkMigrationMapTestExports.resetCache();
      }
      const home = { workspaceId: 'cowork-ws', worktreeId: 'home' };
      expect(scopes).toEqual([home, home, review, review, direct, direct]);
    });

    it('fails closed on daemon error and reports CanopyOutcomeUnknownError when aborted mid-flight', async () => {
      const controller = new AbortController();
      await expect(
        prepareClaudeTerminalLaunchOnDaemon(
          {
            scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
            chatId: 'chat-1',
            sessionKey: 'sess-1',
          },
          {
            platform: () => 'linux',
            route: () => 'daemon',
            session: fakeSession(() => {
              controller.abort();
              throw new Error('connection closed');
            }, controller.signal),
          },
        ),
      ).rejects.toBeInstanceOf(CanopyOutcomeUnknownError);
    });

    it('projects fallback seed tabs without forbidden remoteInput and round-trips portable approval rules', () => {
      const snapshot: PersistedChatTab = {
        id: 'chat-seed',
        title: 'Seeded chat',
        createdAt: '2026-12-20T00:00:00.000Z',
        model: 'claude-sonnet-4-6',
        providerType: 'claude',
        sessionApprovalRules: [
          {
            id: 'rule-1',
            behavior: 'allow',
            target: { kind: 'command', pattern: 'pnpm test' },
            createdAt: '2026-12-20T00:00:00.000Z',
            origin: 'prompt',
          },
        ],
        messages: [
          {
            id: 'm1',
            role: 'user',
            timestamp: 1_766_200_000_000,
            remoteInput: true,
            blocks: [{ type: 'text', text: 'hello' }],
          },
        ],
      };
      const seed = toClaudeTerminalLaunchSeedTab(snapshot);
      expect(seed.id).toBe('chat-seed');
      expect('remoteInput' in seed.messages[0]).toBe(false);
      expect(seed.sessionApprovalRules).toHaveLength(1);
      const restored = fromPortableLaunchSessionRules(
        seed.sessionApprovalRules ?? [],
      );
      expect(restored[0]).toEqual(snapshot.sessionApprovalRules?.[0]);
    });

    it('keeps every session deny rule in a fallback seed and refuses one it cannot carry', () => {
      const allow = Array.from({ length: 300 }, (_, index) => ({
        id: `allow-${index}`,
        behavior: 'allow' as const,
        target: { kind: 'command' as const, pattern: `echo ${index}` },
        createdAt: '2026-12-20T00:00:00.000Z',
        origin: 'prompt' as const,
      }));
      const deny = {
        id: 'deny-1',
        behavior: 'deny' as const,
        target: { kind: 'command' as const, pattern: 'rm -rf /' },
        createdAt: '2026-12-20T00:00:00.000Z',
        origin: 'prompt' as const,
      };
      const carried = toPortableLaunchSessionRules([...allow, deny]);
      expect(carried).toHaveLength(256);
      expect(carried[0]).toMatchObject({ id: 'deny-1', behavior: 'deny' });

      const unportableDeny = {
        ...deny,
        id: 'deny-unportable',
        target: { kind: 'not-a-target' },
      };
      expect(() =>
        toPortableLaunchSessionRules([
          // An unportable deny rule must refuse, never be skipped.
          unportableDeny as never,
        ]),
      ).toThrow(ClaudeTerminalLaunchSeedRulesError);
      expect(() =>
        toPortableLaunchSessionRules(
          Array.from({ length: 257 }, (_, index) => ({
            ...deny,
            id: `deny-${index}`,
          })),
        ),
      ).toThrow(ClaudeTerminalLaunchSeedRulesError);
    });

    it('sends cleanup as an exited settle carrying the plan cancellation and exit state', async () => {
      const calls: unknown[] = [];
      const session = fakeSession((_op, params) => {
        calls.push(params);
        return { applied: true, superseded: false };
      });
      await settleClaudeTerminalLaunchOnDaemon(
        {
          scope: { workspaceId: 'ws-1', worktreeId: 'wt-1' },
          chatId: 'chat-1',
          sessionKey: 'sess-1',
          outcome: {
            kind: 'exited',
            planImplementationUserMessageId: 'u-plan',
            exitState: { turnState: 'exited', sessionKey: 'sess-1' },
          },
        },
        { platform: () => 'win32', route: () => 'daemon', session },
      );
      expect(calls).toEqual([
        expect.objectContaining({
          outcome: {
            kind: 'exited',
            planImplementationUserMessageId: 'u-plan',
            exitState: { turnState: 'exited', sessionKey: 'sess-1' },
          },
        }),
      ]);
    });

    it('releases the daemon session when artifact removal fails after PTY shutdown', async () => {
      const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
      const state = {
        sessionKey: 'session',
        terminalId: 'pty',
        turnState: 'idle',
      };
      const record = { ...scope, sequence: 2, state };
      const records = new Map([['p\0w\0c', record]]);
      const failure = new Error('Artifact removal failed');
      const kill = jest.fn();
      const transition = jest
        .fn()
        .mockResolvedValueOnce({ ...state, turnState: 'cleaning_up' })
        .mockImplementationOnce(() => {
          expect(records.get('p\0w\0c')).toBe(record);
          return Promise.resolve({ ...state, turnState: 'exited' });
        });
      jest.doMock('../../canopy-runtime/daemon-claude-terminal-route', () => ({
        admitClaudeTerminalCleanup: admitHostedCleanup,
        transitionClaudeTerminal: transition,
      }));
      jest.doMock('../worker-terminal', () => ({ workerTerminal: { kill } }));
      jest.doMock('../../integration/desktop-integration-server', () => ({
        getDesktopIntegrationServer: (): {
          unregisterCanopyWorktreeSessionRoute: jest.Mock;
          unregisterMcpProxyRoutesForSession: jest.Mock;
        } => ({
          unregisterCanopyWorktreeSessionRoute: jest.fn(),
          unregisterMcpProxyRoutesForSession: jest.fn(),
        }),
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const service = new DefaultClaudeTerminalSessionService();
          Object.assign(service, {
            records,
            removeRuntimeArtifacts: jest.fn().mockRejectedValue(failure),
          });
          await expect(
            service.cleanup({ ...scope, reason: 'chat-closed' }),
          ).rejects.toBe(failure);
          expect(kill).toHaveBeenCalledWith('pty', expect.anything());
          expect(transition).toHaveBeenNthCalledWith(1, record, 'session', 3, {
            kind: 'cleanup',
          });
          expect(transition).toHaveBeenNthCalledWith(2, record, 'session', 4, {
            kind: 'exit',
          });
          expect(records.size).toBe(0);
        });
      } finally {
        jest.dontMock('../../integration/desktop-integration-server');
        jest.dontMock('../worker-terminal');
        jest.dontMock('../../canopy-runtime/daemon-claude-terminal-route');
      }
    });

    it('settles a daemon-route plan as started then completed, so cleanup never records it cancelled', async () => {
      const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
      const state = {
        sessionKey: 'session',
        terminalId: 'pty',
        turnState: 'idle',
      };
      const record: Record<string, unknown> = {
        ...scope,
        sequence: 2,
        state,
        pendingPlanImplementationUserMessageId: 'u-plan',
      };
      const records = new Map([['p\0w\0c', record]]);
      const outcomes: unknown[] = [];
      const settle = jest.fn((params: { outcome: { kind: string } }) => {
        outcomes.push(params.outcome);
        return Promise.resolve({
          applied: true,
          superseded: false,
          ...(params.outcome.kind === 'plan' ? { planMatched: true } : {}),
        });
      });
      const inProcessChatState = jest.fn(() => {
        throw new Error('daemon_owned');
      });
      jest.doMock(
        '../daemon-claude-terminal-launch-route',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../daemon-claude-terminal-launch-route',
          ),
          resolveClaudeTerminalLaunchRoute: (): (() => string) => () =>
            'daemon',
          settleClaudeTerminalLaunchOnDaemon: settle,
        }),
      );
      jest.doMock(
        '../../services/chat-state-service',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../../services/chat-state-service',
          ),
          getChatStateService: inProcessChatState,
        }),
      );
      jest.doMock('../../canopy-runtime/daemon-claude-terminal-route', () => ({
        admitClaudeTerminalCleanup: admitHostedCleanup,
        transitionClaudeTerminal: jest
          .fn()
          .mockResolvedValueOnce({ ...state, turnState: 'cleaning_up' })
          .mockResolvedValueOnce({ ...state, turnState: 'exited' }),
      }));
      jest.doMock('../worker-terminal', () => ({
        workerTerminal: { kill: jest.fn() },
      }));
      jest.doMock('../../integration/desktop-integration-server', () => ({
        getDesktopIntegrationServer: (): {
          unregisterCanopyWorktreeSessionRoute: jest.Mock;
          unregisterMcpProxyRoutesForSession: jest.Mock;
        } => ({
          unregisterCanopyWorktreeSessionRoute: jest.fn(),
          unregisterMcpProxyRoutesForSession: jest.fn(),
        }),
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const service = new DefaultClaudeTerminalSessionService();
          Object.assign(service, {
            records,
            markHookStateOrdered: jest.fn().mockResolvedValue(undefined),
            endBotTerminalTurn: jest.fn(),
            removeRuntimeArtifacts: jest.fn().mockResolvedValue(undefined),
          });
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
          expect(record.planImplementationUserMessageId).toBe('u-plan');
          expect(record.pendingPlanImplementationUserMessageId).toBeUndefined();
          await service.markHookState({
            sessionKey: 'session',
            hookEventName: 'Stop',
            hookPayload: {},
          });
          expect(record.planImplementationUserMessageId).toBeUndefined();
          await service.cleanup({ ...scope, reason: 'chat-closed' });
          expect(outcomes).toEqual([
            {
              kind: 'plan',
              phase: 'started',
              planImplementationUserMessageId: 'u-plan',
            },
            {
              kind: 'plan',
              phase: 'completed',
              planImplementationUserMessageId: 'u-plan',
            },
          ]);
          expect(settle).toHaveBeenCalledWith(
            expect.objectContaining({
              scope: { workspaceId: 'p', worktreeId: 'w' },
              chatId: 'c',
              sessionKey: 'session',
            }),
          );
          expect(inProcessChatState).not.toHaveBeenCalled();
        });
      } finally {
        jest.dontMock('../../integration/desktop-integration-server');
        jest.dontMock('../worker-terminal');
        jest.dontMock('../../canopy-runtime/daemon-claude-terminal-route');
        jest.dontMock('../../services/chat-state-service');
        jest.dontMock('../daemon-claude-terminal-launch-route');
      }
    });

    it('settles an unexpected daemon-route terminal exit on core-daemon with the exited state and a failed plan', async () => {
      const state = {
        sessionKey: 'session',
        terminalId: 'pty',
        turnState: 'running',
        lastHookAt: 7,
      };
      const record: Record<string, unknown> = {
        projectId: 'p',
        worktreeId: 'w',
        chatId: 'c',
        sequence: 2,
        state,
        planImplementationUserMessageId: 'u-plan',
      };
      let emit: ((event: unknown) => void) | undefined;
      let resolveExited: ((params: unknown) => void) | undefined;
      const exited = new Promise<unknown>((resolve) => {
        resolveExited = resolve;
      });
      const settle = jest.fn((params: unknown) => {
        resolveExited?.(params);
        return Promise.resolve({ applied: true, superseded: false });
      });
      const inProcessChatState = jest.fn(() => {
        throw new Error('daemon_owned');
      });
      jest.doMock(
        '../daemon-claude-terminal-launch-route',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../daemon-claude-terminal-launch-route',
          ),
          resolveClaudeTerminalLaunchRoute: (): (() => string) => () =>
            'daemon',
          settleClaudeTerminalLaunchOnDaemon: settle,
        }),
      );
      jest.doMock(
        '../../services/chat-state-service',
        (): Record<string, unknown> => ({
          ...jest.requireActual<Record<string, unknown>>(
            '../../services/chat-state-service',
          ),
          getChatStateService: inProcessChatState,
        }),
      );
      jest.doMock('../worker-terminal', () => ({
        workerTerminal: {
          kill: jest.fn(),
          addEventListener: (listener: (event: unknown) => void): void => {
            emit = listener;
          },
        },
      }));
      jest.doMock('../../integration/desktop-integration-server', () => ({
        getDesktopIntegrationServer: (): {
          unregisterCanopyWorktreeSessionRoute: jest.Mock;
          unregisterMcpProxyRoutesForSession: jest.Mock;
        } => ({
          unregisterCanopyWorktreeSessionRoute: jest.fn(),
          unregisterMcpProxyRoutesForSession: jest.fn(),
        }),
      }));
      try {
        await jest.isolateModulesAsync(async () => {
          const { DefaultClaudeTerminalSessionService } =
            await import('../../integration/claude-terminal-session-service');
          const service = new DefaultClaudeTerminalSessionService();
          Object.assign(service, {
            records: new Map([['p\0w\0c', record]]),
            recordsByTerminalId: new Map([['pty', record]]),
            advance: jest.fn().mockResolvedValue(true),
            endBotTerminalTurn: jest.fn(),
            removeRuntimeArtifacts: jest.fn().mockResolvedValue(undefined),
          });
          if (!emit) throw new Error('Expected a terminal event listener');
          emit({
            type: 'exit',
            payload: {
              projectId: 'p',
              worktreeId: 'w',
              terminalId: 'pty',
              kind: 'claude-code',
              exitCode: 1,
            },
          });
          await expect(exited).resolves.toEqual({
            scope: { workspaceId: 'p', worktreeId: 'w' },
            chatId: 'c',
            sessionKey: 'session',
            outcome: {
              kind: 'exited',
              exitState: {
                turnState: 'exited',
                sessionKey: 'session',
                terminalId: 'pty',
                lastHookAt: 7,
              },
              planImplementationUserMessageId: 'u-plan',
              planOutcome: 'failed',
            },
          });
          await new Promise((resolve) => setImmediate(resolve));
          expect(settle).toHaveBeenCalledTimes(1);
          expect(record.planImplementationUserMessageId).toBeUndefined();
          expect(inProcessChatState).not.toHaveBeenCalled();
        });
      } finally {
        jest.dontMock('../../integration/desktop-integration-server');
        jest.dontMock('../worker-terminal');
        jest.dontMock('../../services/chat-state-service');
        jest.dontMock('../daemon-claude-terminal-launch-route');
      }
    });

    it('wires claude-terminal:launch in ClaudeTerminalSessionService through core-daemon, including cleanup writes', () => {
      const source = readFileSync(
        join(
          __dirname,
          '..',
          '..',
          'integration',
          'claude-terminal-session-service.ts',
        ),
        'utf8',
      );
      expect(source).toContain('prepareClaudeTerminalLaunchOnDaemon');
      expect(source).toContain('settleClaudeTerminalLaunchOnDaemon');
      expect(source).toContain('preflightAuthReady: authRefusal === null');
      expect(source).toContain('!settled?.applied || settled.superseded');
      // Daemon-route cleanup sends the plan cancellation and the exited
      // state through the daemon instead of dropping them.
      expect(source).toContain(
        "const isDaemonRoute = resolveClaudeTerminalLaunchRoute()() === 'daemon'",
      );
      expect(source).toContain(
        'await this.settleDaemonPlanImplementationCancelled(record);',
      );
      expect(source).toContain('await this.settleDaemonExitState(record);');
      // A launch failure after the daemon may have committed `starting`
      // (unknown outcome, failed cleanup of the old record) settles that
      // session key to error instead of leaving the tab starting.
      expect(source).toMatch(
        /settledFailure\.sessionKey = sessionKey;\s*let prepared = await prepareClaudeTerminalLaunchOnDaemon\(baseParams\);/,
      );
      expect(source).toMatch(
        /finally\s*\{\s*if \(released && this\.records\.get\(key\) === record\)\s*this\.records\.delete\(key\);/,
      );
    });
  });
}
