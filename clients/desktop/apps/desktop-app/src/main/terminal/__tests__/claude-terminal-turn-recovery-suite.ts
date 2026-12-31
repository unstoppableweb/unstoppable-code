import { EventEmitter } from 'node:events';
import type * as CoreClientModule from '@canopy/core-client';
import type * as RecoveryModule from '../claude-terminal-turn-recovery';
import {
  daemonOutage,
  FakeTerminalChat,
  TARGET,
  withFlippedMain,
  withMovableClock,
} from './daemon-claude-terminal-chat-route-suite';

const BEFORE_CRASH = 1_000;
const APP_STARTED = Date.now() - 60_000;
const SCOPE = { projectId: TARGET.projectId, worktreeId: TARGET.worktreeId };

class StoredTurn extends FakeTerminalChat {
  turn?: { id: string; startedAt: number };
  override state: Record<string, unknown>;
  override facts = (): Record<string, unknown> =>
    this.turn
      ? {
          openTurn: {
            userMessageId: this.turn.id,
            startedAt: this.turn.startedAt,
          },
        }
      : {};
  readonly ended: string[] = [];
  readonly settled = new Map<unknown, 'interrupted' | 'cancelled'>();
  readonly sessions: unknown[] = [];

  constructor(state: Record<string, unknown> = {}) {
    super();
    this.state = {
      turnState: 'running',
      sessionKey: 'old-session',
      terminalId: 'old-pty',
      startedAt: BEFORE_CRASH,
      ...state,
    };
  }

  override lost = (
    sessionKey: unknown,
    outcome: Record<string, unknown>,
  ): string => {
    this.sessions.push(sessionKey);
    const { turnStartedBefore, reason, userMessageId } = outcome;
    if (userMessageId !== undefined && this.turn?.id !== userMessageId)
      return this.settled.has(userMessageId) ? 'ended' : 'newer';
    const how = reason === 'stopped' ? 'cancelled' : 'interrupted';
    const before = Number(turnStartedBefore);
    let answer = this.settled.has(sessionKey) ? 'ended' : 'none';
    if (['running', 'starting'].includes(String(this.state.turnState))) {
      if (
        this.state.sessionKey === sessionKey &&
        Number(this.state.startedAt) < before
      ) {
        this.state = { ...this.state, turnState: 'exited' };
        this.settled.set(sessionKey, how);
        this.ended.push('terminal');
        answer = 'ended';
      } else answer = 'newer';
    }
    if (!this.turn) return answer;
    if (this.turn.startedAt >= before)
      return answer === 'none' ? 'newer' : answer;
    this.settled.set(this.turn.id, how);
    this.turn = undefined;
    this.ended.push('turn');
    return 'ended';
  };

  readonly reports = (): Record<string, unknown>[] =>
    this.outcomes.filter(({ kind }) => kind === 'lost');
}

function daemonRefusal(kind: 'internal' | 'conflict'): Error {
  const { CanopyClientError } = jest.requireActual<typeof CoreClientModule>(
    '@canopy/core-client',
  );
  return new CanopyClientError({
    kind,
    message: 'Refused.',
    retry: { kind: 'never' },
  });
}

interface Terminals {
  live: string[];
  scopes: Record<string, { workspaceId: string; worktreeId: string }>;
  kinds: Record<string, string>;
  inMain?: string;
  duringList?: () => void;
  duringRelease?: () => void;
  readonly killed: string[];
}

async function withLeftChat(
  chat: StoredTurn,
  test: (context: {
    readonly recovery: typeof RecoveryModule;
    readonly terminals: Terminals;
    readonly hostTerminal: (turnState: 'idle' | 'running') => void;
    readonly flushes: number[];
  }) => Promise<void>,
): Promise<void> {
  const terminals: Terminals = { live: [], scopes: {}, kinds: {}, killed: [] };
  let hosted: 'idle' | 'running' | null = null;
  const flushes: number[] = [];
  const session = {
    identity: { daemonEpoch: 'epoch-1' },
    query: async (
      _operation: string,
      { cursor }: { cursor?: string },
    ): Promise<unknown> => {
      const index = Number(cursor ?? 0);
      await Promise.resolve();
      terminals.duringList?.();
      const terminalId = terminals.live.at(index);
      return {
        items: terminalId
          ? [
              {
                terminalId,
                kind: terminals.kinds[terminalId] ?? 'managed',
                scope: terminals.scopes[terminalId] ?? {
                  workspaceId: 'p',
                  worktreeId: 'w',
                },
              },
            ]
          : [],
        nextCursor: index + 1 < terminals.live.length ? `${index + 1}` : null,
        revision: 1,
      };
    },
    instruction: (
      operation: string,
      { terminalId }: { terminalId: string },
    ): Promise<unknown> =>
      Promise.resolve().then(() => {
        if (operation !== 'worker.terminal.release')
          throw new Error(`Unexpected operation ${operation}`);
        terminals.duringRelease?.();
        const released = terminals.live.includes(terminalId);
        if (released) {
          terminals.killed.push(terminalId);
          terminals.live = terminals.live.filter((id) => id !== terminalId);
        }
        return { released };
      }),
  };
  await withFlippedMain(
    chat,
    async () => {
      const recovery = await import('../claude-terminal-turn-recovery');
      await test({
        recovery,
        terminals,
        hostTerminal: (turnState) => {
          hosted = turnState;
        },
        flushes,
      });
    },
    {
      '../../lib/chat-turn-stop': () => ({
        hasChatTurnToStop: (): boolean => false,
      }),
      '../daemon-terminal-route': (): unknown => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../daemon-terminal-route',
        ),
        daemonTerminalSession: (): Promise<unknown> => Promise.resolve(session),
      }),
      '../../integration/claude-terminal-session-service': (): unknown => ({
        getClaudeTerminalSessionService: (): unknown => ({
          isLaunching: (): boolean => false,
          mayRunTerminalTurn: (): boolean => hosted === 'running',
          getState: (): unknown =>
            hosted === null
              ? undefined
              : { turnState: hosted, terminalId: terminals.inMain },
          getChatForTerminal: (id: string): unknown =>
            id === terminals.inMain ? TARGET : undefined,
        }),
      }),
      '../worker-terminal': (): unknown => ({
        workerTerminal: { daemonTerminals: { has: (): boolean => false } },
      }),
      '../../lib/resolve-worktree': (): unknown => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../../lib/resolve-worktree',
        ),
        resolveWorktreeTargetIds: (
          projectId: string,
          worktreeId: string,
        ): unknown => ({ projectId, worktreeId }),
      }),
      '../../canopy-runtime/daemon-claude-terminal-route': (): unknown => ({
        ...jest.requireActual<Record<string, unknown>>(
          '../../canopy-runtime/daemon-claude-terminal-route',
        ),
        readClaudeTerminalState: (): Promise<undefined> => {
          flushes.push(chat.reports().length);
          return Promise.resolve(undefined);
        },
      }),
      '../../services/session-chat-scope-reads': (): unknown => ({
        readSessionChatScope: (): Promise<unknown> =>
          Promise.resolve({
            tabsFile: { tabs: [{ id: TARGET.chatId, providerType: 'claude' }] },
          }),
      }),
    },
  );
}

const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function waitFor(check: () => boolean, limitMs = 10_000): Promise<void> {
  const until = Date.now() + limitMs;
  while (!check()) {
    if (Date.now() > until) throw new Error('The condition never held.');
    await pause(5);
  }
}

const NO_RETRY_MS = 600_000;

export function registerClaudeTerminalTurnRecoveryGolden(): void {
  describe('CAN-9905: terminal turns an earlier app run left, with every chat row on core-daemon', () => {
    it("ends a crashed app's terminal turn, and the chat's own open turn with it", async () => {
      for (const turn of [
        undefined,
        { id: 'turn-1', startedAt: BEFORE_CRASH },
      ]) {
        const chat = new StoredTurn();
        chat.turn = turn;
        await withLeftChat(chat, async ({ recovery, terminals }) => {
          terminals.live = ['another-pty', 'third-pty'];
          await recovery.recoverClaudeTerminalTurns([SCOPE], APP_STARTED);
          expect(chat.state.turnState).toBe('exited');
          expect(chat.turn).toBeUndefined();
          expect(terminals.killed).toEqual([]);
          expect(chat.reports()).toEqual([
            { kind: 'lost', turnStartedBefore: APP_STARTED, reason: 'lost' },
          ]);
          expect([...new Set(chat.settled.values())]).toEqual(['interrupted']);
        });
      }
    });

    it('leaves a terminal that outlived the app alone, and ends its turn once it is gone', async () => {
      const chat = new StoredTurn();
      await withLeftChat(chat, async ({ recovery, terminals }) => {
        terminals.live = ['another-pty', 'old-pty'];
        await recovery.recoverClaudeTerminalTurns(
          [SCOPE],
          APP_STARTED,
          undefined,
          5,
        );
        expect(chat.reports()).toEqual([]);
        terminals.live = ['another-pty'];
        await pause(200);
        expect(chat.ended).toEqual(['terminal']);
      });
    });

    it('never takes a lookup that failed for a terminal that is gone', async () => {
      const chat = new StoredTurn();
      await withLeftChat(chat, async ({ recovery, terminals }) => {
        terminals.duringList = (): void => {
          throw daemonOutage();
        };
        await expect(
          recovery.claudeTerminalFate(TARGET, chat.state, APP_STARTED),
        ).resolves.toBe('unknown');
        await recovery.recoverClaudeTerminalTurns(
          [SCOPE],
          APP_STARTED,
          undefined,
          5,
        );
        expect(chat.reports()).toEqual([]);
        expect(chat.state.turnState).toBe('running');
        chat.before = (): void => {
          throw daemonOutage();
        };
        await pause(50);
        expect(chat.state.turnState).toBe('running');
        terminals.duringList = undefined;
        chat.before = undefined;
        await pause(500);
        expect(chat.ended).toEqual(['terminal']);
      });
    });

    it("hands the check the app's own start whatever the clock does later", async () => {
      const recover = jest.fn(() => Promise.resolve());
      const child = Object.assign(new EventEmitter(), {
        kill: (): void => undefined,
        postMessage: (): void => {
          setImmediate(() =>
            child.emit('message', {
              result: {
                chatScopes: [SCOPE],
                pipelineIds: [],
                daemonCommitHookIds: [],
                errors: [],
              },
            }),
          );
        },
      });
      const mocks: Record<string, () => unknown> = {
        '../claude-terminal-turn-recovery': () => ({
          recoverClaudeTerminalTurns: recover,
        }),
        '../../lib/helper-process': () => ({
          forkHelperProcess: (): unknown => child,
        }),
        '../../lib/interrupted-work-scan-message': () => ({
          interruptedWorkScanStartMessage: (): unknown => ({}),
        }),
        '../../pipelines/execution-runtime': () => ({
          createElectronExecutionRuntime: (): unknown => ({
            executionsDir: 'unused',
          }),
        }),
        '../../pipelines/pipeline-install-intents': () => ({
          whenPipelineInstallsRecovered: (): Promise<void> => Promise.resolve(),
        }),
        '../../pipelines/pipeline-owner-fence': () => ({
          configureDesktopPipelineOwnerFence: (): Promise<void> =>
            Promise.resolve(),
        }),
        '../../pipelines/pipeline-worker-dispatch': () => ({
          sweepOrphanedPipelinesThroughLocalWorker: jest.fn(),
        }),
        '../../pipelines/daemon-pipeline-route-context': () => ({
          resolvePipelineDaemonRoute: jest.fn(),
        }),
        '@canopy/execution-engine/pipelines/store': () => ({
          reconcileStoredPipelineIndex: jest.fn(),
        }),
      };
      const definitionOwner = jest
        .spyOn(
          jest.requireMock<{
            isDaemonPipelineDefinitionOwner: () => boolean;
          }>('@canopy/core-runtime/node/pipeline'),
          'isDaemonPipelineDefinitionOwner',
        )
        .mockReturnValue(true);
      for (const [module, factory] of Object.entries(mocks))
        jest.doMock(module, factory);
      try {
        await jest.isolateModulesAsync(() =>
          withMovableClock(async (pass) => {
            const started = Date.now() - process.uptime() * 1_000;
            const startup = await import('../../lib/interrupted-work-recovery');
            pass(3_600_000);
            await startup.recoverInterruptedWorkAtStartup();
            expect(startup.sweepInterruptedPipelinesAtStartup()).toBeNull();
            await waitFor(() => recover.mock.calls.length > 0);
            await pause(50);
            expect(recover).toHaveBeenCalledTimes(1);
            for (const [scopes, startedAt] of recover.mock.calls as unknown as [
              unknown,
              number,
            ][]) {
              expect(scopes).toEqual([SCOPE]);
              expect(Math.abs(startedAt - started)).toBeLessThan(60_000);
            }
          }),
        );
      } finally {
        definitionOwner.mockRestore();
        for (const module of Object.keys(mocks)) jest.dontMock(module);
      }
    });

    it('never ends a second turn that starts while main still looks, and ends the old one under it once nothing may run it', async () => {
      const chat = new StoredTurn();
      chat.turn = { id: 'turn-1', startedAt: BEFORE_CRASH };
      await withLeftChat(
        chat,
        async ({ recovery, terminals, hostTerminal }) => {
          const next = {
            turnState: 'running',
            sessionKey: 'new-session',
            terminalId: 'new-pty',
            startedAt: Date.now(),
          };
          terminals.duringList = (): void => {
            terminals.duringList = undefined;
            chat.state = next;
            terminals.inMain = 'new-pty';
            hostTerminal('running');
          };
          await recovery.recoverClaudeTerminalTurns(
            [SCOPE],
            APP_STARTED,
            undefined,
            5,
          );
          expect(chat.reports()).toEqual([]);
          hostTerminal('idle');
          await waitFor(() => chat.ended.length > 0);
          expect(chat.state).toEqual(next);
          expect(chat.ended).toEqual(['turn']);
          expect(chat.reports()).toMatchObject([{ userMessageId: 'turn-1' }]);
          expect(chat.sessions).toEqual(['unfenced']);
        },
      );
    });

    it("ends the turn as cancelled on the person's Stop, and kills a terminal the last app run left", async () => {
      const left = new StoredTurn();
      left.turn = { id: 'turn-1', startedAt: BEFORE_CRASH };
      await withLeftChat(left, async ({ recovery, terminals }) => {
        terminals.live = ['another-pty', 'old-pty'];
        await expect(
          recovery.stopLostClaudeTerminalTurn({
            ...TARGET,
            expectedUserMessageId: 'turn-1',
          }),
        ).resolves.toBe(true);
        expect(terminals.killed).toEqual(['old-pty']);
        expect(left.reports()).toMatchObject([
          { reason: 'stopped', userMessageId: 'turn-1' },
        ]);
        expect([...left.settled.values()]).toEqual(['cancelled', 'cancelled']);
      });
      const own = new StoredTurn({ startedAt: Date.now() - 1_000 });
      own.turn = { id: 'turn-2', startedAt: Date.now() - 500 };
      await withLeftChat(own, async ({ recovery }) => {
        await expect(
          recovery.stopLostClaudeTerminalTurn({
            ...TARGET,
            expectedUserMessageId: 'turn-1',
          }),
        ).resolves.toBe(false);
        expect(own.ended).toEqual([]);
        await expect(recovery.stopLostClaudeTerminalTurn(TARGET)).resolves.toBe(
          true,
        );
        expect(own.ended).toEqual(['terminal', 'turn']);
      });
    });

    it('fails a Stop while the terminal may still run, and ends the turn on the next one', async () => {
      const chat = new StoredTurn();
      await withLeftChat(chat, async ({ recovery, terminals }) => {
        const stop = (): Promise<boolean> =>
          recovery.stopLostClaudeTerminalTurn(TARGET);
        const unavailable = { payload: { kind: 'unavailable' } };
        terminals.live = ['old-pty'];
        terminals.duringList = (): void => {
          throw daemonOutage();
        };
        await expect(stop()).rejects.toMatchObject(unavailable);
        terminals.duringList = undefined;
        terminals.duringRelease = (): void => {
          throw daemonRefusal('internal');
        };
        await expect(stop()).rejects.toMatchObject(unavailable);
        chat.state = { ...chat.state, terminalId: undefined };
        terminals.duringRelease = undefined;
        await expect(stop()).rejects.toMatchObject(unavailable);
        expect(terminals.killed).toEqual([]);
        expect(chat.reports()).toEqual([]);
        expect(chat.state.turnState).toBe('running');
        chat.state = { ...chat.state, terminalId: 'old-pty' };
        terminals.duringRelease = (): void => {
          terminals.live = [];
        };
        await expect(stop()).rejects.toMatchObject(unavailable);
        expect(chat.reports()).toEqual([]);
        terminals.duringRelease = undefined;
        await expect(stop()).resolves.toBe(true);
        expect(chat.state.turnState).toBe('exited');
      });
    });

    it('ends the turn of a terminal whose exit core-daemon missed, once it answers again', async () => {
      const chat = new StoredTurn({ startedAt: Date.now() - 1_000 });
      chat.turn = { id: 'turn-1', startedAt: Date.now() - 500 };
      await withLeftChat(chat, async ({ recovery, terminals, flushes }) => {
        const exitedAt = Date.now();
        const outage = daemonOutage();
        let away = true;
        chat.before = (): void => {
          if (away) throw daemonOutage();
        };
        terminals.live = ['old-pty'];
        recovery.oweClaudeTerminalExit(
          {
            ...TARGET,
            sessionKey: 'old-session',
            terminalId: 'old-pty',
            exitedAt,
          },
          outage,
          undefined,
          5,
        );
        recovery.oweClaudeTerminalExit(
          { ...TARGET, sessionKey: 'other', terminalId: 'x-pty', exitedAt },
          daemonRefusal('conflict'),
          undefined,
          5,
        );
        await pause(50);
        expect(chat.reports()).toEqual([]);
        away = false;
        terminals.live = [];
        await waitFor(() => chat.ended.length > 0);
        expect(chat.reports()).toMatchObject([
          { turnStartedBefore: exitedAt, reason: 'lost' },
        ]);
        expect(chat.sessions).toEqual(['old-session']);
        expect(chat.ended).toEqual(['terminal', 'turn']);
        expect(flushes).toEqual([0]);
      });
    });

    it("releases nothing a stored id names unless it is a Claude terminal of the chat's worktree", async () => {
      const listings: Partial<Terminals>[] = [
        { kinds: { 'old-pty': 'interactive' } },
        { scopes: { 'old-pty': { workspaceId: 'p', worktreeId: 'other' } } },
      ];
      for (const listing of listings) {
        const chat = new StoredTurn();
        await withLeftChat(chat, async ({ recovery, terminals }) => {
          terminals.live = ['old-pty'];
          Object.assign(terminals, listing);
          const stop = (): Promise<boolean> =>
            recovery.stopLostClaudeTerminalTurn(TARGET);
          await expect(stop()).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
          await expect(
            recovery.claudeTerminalFate(TARGET, chat.state, APP_STARTED),
          ).resolves.toBe('unknown');
          await recovery.recoverClaudeTerminalTurns(
            [SCOPE],
            APP_STARTED,
            undefined,
            NO_RETRY_MS,
          );
          expect(terminals.killed).toEqual([]);
          expect(chat.reports()).toEqual([]);
        });
      }
    });
  });
}
