import { CORE_TERMINAL_CLAUDE_NO_SESSION_KEY } from '@canopy/protocol/canopy-core';
import type * as RecoveryModule from '../claude-terminal-turn-recovery';
import type {
  ClaudeTerminalTurnRecoveryDependencies,
  DaemonClaudeTerminal,
} from '../claude-terminal-turn-recovery';
import { forgetDoMock } from './forget-do-mock';

const CHAT = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
const APP_STARTED = Date.now() - 60_000;
const OLD_TURN = { userMessageId: 'old-turn', startedAt: APP_STARTED - 60_000 };

const terminal = (
  terminalId: string,
  worktreeId: string,
  ours: boolean,
): DaemonClaudeTerminal => ({
  terminalId,
  scope: { workspaceId: 'p', worktreeId },
  kind: 'managed',
  ours,
});

function dependencies(
  openTurn: typeof OLD_TURN,
  terminals: () => DaemonClaudeTerminal[],
  endTurn: ClaudeTerminalTurnRecoveryDependencies['endTurn'],
): ClaudeTerminalTurnRecoveryDependencies {
  return {
    now: () => Date.now(),
    hosts: () => Promise.resolve(true),
    drives: () => Promise.resolve(true),
    drivesTerminal: (id) => Promise.resolve(id === 'new-pty'),
    mayRunTurn: () => Promise.resolve(false),
    flushTerminal: () => Promise.resolve(),
    runsTurn: () => Promise.resolve(false),
    daemonTerminals: () =>
      Promise.resolve({ terminals: terminals(), epoch: 'epoch' }),
    releaseTerminal: () => Promise.resolve('untraced'),
    worktreeGone: () => Promise.resolve(false),
    listChats: () => Promise.resolve([CHAT]),
    readChat: () =>
      Promise.resolve({
        state: {
          turnState: 'idle',
          sessionKey: 'new-session',
          terminalId: 'new-pty',
          startedAt: APP_STARTED + 1_000,
        },
        openTurn,
      }),
    endTurn,
  };
}

const MOCKS: Readonly<Record<string, () => unknown>> = {
  '../daemon-claude-terminal-chat-record': () => ({
    usesDaemonClaudeTerminalChat: (): boolean => true,
    isDaemonOutage: (): boolean => false,
    endLostTerminalTurnOnDaemon: jest.fn(),
    recordClaudeTerminalOutcome: jest.fn(),
  }),
  '../../lib/resolve-worktree': () => ({
    resolveWorktreeTargetIds: (
      projectId: string,
      worktreeId: string,
    ): unknown => ({ projectId, worktreeId }),
  }),
};

async function withRecovery(
  test: (recovery: typeof RecoveryModule) => Promise<void>,
): Promise<void> {
  jest.resetModules();
  for (const [module, factory] of Object.entries(MOCKS))
    jest.doMock(module, factory);
  try {
    await jest.isolateModulesAsync(async () => {
      await test(await import('../claude-terminal-turn-recovery'));
    });
  } finally {
    for (const module of Object.keys(MOCKS)) forgetDoMock(module);
  }
}

const pause = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 5);
  });

export function registerReopenedTerminalRecoveryGolden(): void {
  describe('CAN-9913: a terminal opened again before the first recovery read', () => {
    it('leaves the old turn open while its terminal may still run, then ends it with the app start as cutoff', () =>
      withRecovery(async ({ recoverClaudeTerminalTurns }) => {
        const endTurn = jest.fn(() => Promise.resolve('ended' as const));
        const own = terminal('new-pty', 'w', true);
        let live = [own, terminal('old-pty', 'w', false)];
        let looks = 0;
        await recoverClaudeTerminalTurns(
          [CHAT],
          APP_STARTED,
          dependencies(
            OLD_TURN,
            () => {
              looks += 1;
              return live;
            },
            endTurn,
          ),
          5,
        );
        const until = Date.now() + 3_000;
        while (looks < 3 && Date.now() < until) await pause();
        expect(looks).toBeGreaterThanOrEqual(3);
        expect(endTurn).not.toHaveBeenCalled();
        live = [own, terminal('other-pty', 'other', false)];
        while (endTurn.mock.calls.length === 0 && Date.now() < until)
          await pause();
        expect(endTurn).toHaveBeenCalledTimes(1);
        expect(endTurn).toHaveBeenCalledWith(
          CHAT,
          CORE_TERMINAL_CLAUDE_NO_SESSION_KEY,
          {
            turnStartedBefore: APP_STARTED,
            reason: 'lost',
            userMessageId: 'old-turn',
          },
        );
      }));

    it('never reports a turn that started in this app run', () =>
      withRecovery(async ({ recoverClaudeTerminalTurns }) => {
        const endTurn = jest.fn(() => Promise.resolve('ended' as const));
        for (const startedAt of [APP_STARTED, APP_STARTED + 2_000])
          await recoverClaudeTerminalTurns(
            [CHAT],
            APP_STARTED,
            dependencies(
              { userMessageId: 'new-turn', startedAt },
              () => [],
              endTurn,
            ),
            600_000,
          );
        expect(endTurn).not.toHaveBeenCalled();
      }));
  });
}
