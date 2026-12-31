import { EventEmitter } from 'node:events';
import type { ChatCommandRequest } from '@canopy/desktop-shared/types';
import type { CoreChatInputDeliveryTerminalParams } from '@canopy/protocol/canopy-core';
import type { BrowserWindow } from 'electron';
import type * as PlanDeliveryModule from '../claude-terminal-plan-delivery';
import {
  daemonOutage,
  FakeTerminalChat,
  overriding,
  TARGET,
  withFlippedMain,
} from './daemon-claude-terminal-chat-route-suite';

const PLAN = 'plan-1';
const SWEEP = 'main-process-start';
const KEYS = ['clear-0', 'paste', 'submit'];
const CHANGED = 'The saved plan changed.';

type Outcome = 'applied' | 'not-applied';
interface PlanRow {
  state: 'sending' | 'claimed' | 'cancelled' | 'uncertain';
  claimedBy?: string;
  outcome?: string;
}

class PlanLedger {
  lease = 'lease-1';
  isPlanChanged = false;
  readonly asked: string[] = [];
  readonly rows = new Map<string, PlanRow>();
  readonly listeners = new Set<() => void>();
  beforeClaim: () => void = () => undefined;
  afterClaim: () => void = () => undefined;
  private readonly applied = new Set<string>();

  row(id = PLAN): PlanRow {
    const row = this.rows.get(id);
    if (!row) throw new Error(`No plan ${id}.`);
    return row;
  }

  reconnect(leaseId: string): void {
    this.endLease(leaseId);
    for (const listener of Array.from(this.listeners)) listener();
  }

  endLease(next: string): void {
    this.lease = next;
    for (const row of Array.from(this.rows.values()))
      if (row.state === 'sending')
        Object.assign(row, { state: 'cancelled', outcome: 'cancelled' });
  }

  async call(params: CoreChatInputDeliveryTerminalParams): Promise<unknown> {
    const { input, inputId, mutationId, mainProcessId = '' } = params;
    await Promise.resolve();
    this.asked.push(inputId === SWEEP ? 'sweep' : input.action);
    if (input.action === 'claim') this.beforeClaim();
    const key = `${mainProcessId}:${mutationId}`;
    const outcome =
      this.applied.has(key) && inputId !== SWEEP
        ? 'applied'
        : this.answer(input.action, inputId, mainProcessId);
    if (outcome === 'applied') this.applied.add(key);
    if (input.action === 'claim') this.afterClaim();
    return {
      outcome,
      ...(input.action === 'retain' &&
        this.isPlanChanged && {
          refusal: { code: 'plan_changed', message: CHANGED },
        }),
    };
  }

  readonly settle = ({
    phase,
    planImplementationUserMessageId,
  }: Record<string, unknown>): boolean => {
    const row = this.rows.get(String(planImplementationUserMessageId));
    if (!row || row.outcome !== undefined) return false;
    if (phase === 'started') return true;
    row.outcome = String(phase);
    row.state = row.state === 'sending' ? 'cancelled' : 'uncertain';
    return true;
  };

  private answer(action: string, id: string, process: string): Outcome {
    for (const row of Array.from(this.rows.values()))
      if (
        row.outcome === undefined &&
        row.claimedBy !== undefined &&
        row.claimedBy !== process
      )
        Object.assign(row, { state: 'uncertain', outcome: 'failed' });
    if (id === SWEEP) return 'not-applied';
    if (action === 'retain') {
      if (this.isPlanChanged) return 'not-applied';
      if (this.rows.has(id)) return 'applied';
      for (const { outcome } of Array.from(this.rows.values()))
        if (outcome === undefined) return 'not-applied';
      this.rows.set(id, { state: 'sending' });
      return 'applied';
    }
    const row = this.row(id);
    if (row.state !== 'sending') return 'not-applied';
    if (action === 'claim')
      Object.assign(row, { state: 'claimed', claimedBy: process });
    else Object.assign(row, { state: 'cancelled', outcome: 'cancelled' });
    return 'applied';
  }
}

interface Opened {
  readonly ledger: PlanLedger;
  readonly plans: typeof PlanDeliveryModule;
  readonly sent: unknown[];
  readonly page: EventEmitter;
  readonly approve: (userMessageId?: string) => Promise<unknown>;
  readonly write: (key: string, terminalId?: string) => Promise<void>;
  readonly type: (terminalId?: string) => Promise<string[]>;
  readonly terminal: (terminalId: string, turnState: string | null) => void;
  readonly beginTurn: () => void;
}

const approval = (userMessageId: string): ChatCommandRequest => ({
  schemaVersion: 1,
  commandId: `command-${userMessageId}`,
  projectId: TARGET.projectId,
  worktreeId: TARGET.worktreeId,
  command: {
    type: 'chat.send_message',
    chatId: TARGET.chatId,
    userMessageId,
    text: 'Implement the plan.',
    trackedPlanImplementation: {
      planId: 'tracked',
      revisionNumber: 1,
      startedAt: '2026-12-23T00:00:00.000Z',
      userMessageId,
    },
  },
});

async function withPlans(
  test: (opened: Opened) => Promise<void>,
  ledger = new PlanLedger(),
): Promise<void> {
  const chat = new FakeTerminalChat();
  chat.plan = ledger.settle;
  const sent: unknown[] = [];
  const page = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    isCrashed: () => false,
  });
  const window = {
    isDestroyed: () => false,
    webContents: page,
  } as unknown as BrowserWindow;
  const { signal } = new AbortController();
  const session = {
    signal,
    lease: {
      state: 'active',
      get lease(): { leaseId: string } {
        return { leaseId: ledger.lease };
      },
    },
    client: {
      signal,
      manifest: {
        schemaRevisions: new Map([['core.chat.inputDelivery.terminal', 3]]),
      },
      instruction: (
        name: string,
        params: CoreChatInputDeliveryTerminalParams,
      ): Promise<unknown> =>
        name === 'core.chat.inputDelivery.terminal'
          ? ledger.call(params)
          : chat.instruction(name, { ...params }),
    },
  };
  await withFlippedMain(
    chat,
    async () => {
      const { getClaudeTerminalSessionService } =
        await import('../../integration/claude-terminal-session-service');
      const { startTerminalPlans } =
        await import('../terminal-plan-connection');
      const { takeTerminalPlanCommand } =
        await import('../../services/plan-terminal-send');
      const service = getClaudeTerminalSessionService();
      const terminal = (terminalId: string, turnState: string | null): void => {
        const record = turnState && {
          ...TARGET,
          sequence: 2,
          runtimeDir: 'runtime',
          state: { sessionKey: `s-${terminalId}`, terminalId, turnState },
        };
        Object.assign(service, {
          records: new Map(record ? [['p\0w\0c', record]] : []),
          recordsByTerminalId: new Map(record ? [[terminalId, record]] : []),
          recordDiagnostic: (): void => undefined,
        });
      };
      terminal('pty', 'idle');
      const write = async (key: string, terminalId = 'pty'): Promise<void> => {
        await service.authorizeAgentInputTerminalWrite(
          terminalId,
          `${PLAN}-${key}`,
        );
      };
      const stop = startTerminalPlans(() => [window]);
      try {
        await test({
          ledger,
          plans: await import('../claude-terminal-plan-delivery'),
          sent,
          page,
          terminal,
          beginTurn: () => {
            const { projectId, worktreeId, chatId } = TARGET;
            const state = service.getState(projectId, worktreeId, chatId);
            if (!state) throw new Error('Expected the terminal.');
            state.turnState = 'running';
          },
          write,
          type: async (terminalId) => {
            const typed: string[] = [];
            for (const key of KEYS)
              await write(key, terminalId).then(
                () => typed.push(key),
                () => undefined,
              );
            return typed;
          },
          approve: async (userMessageId = PLAN) => {
            const answer = await takeTerminalPlanCommand(
              approval(userMessageId),
              {
                principalId: 'local-desktop-user',
                clientInstanceId: 'electron-web-contents:1',
                authorityId: 'local-desktop',
                interfaceKind: 'desktop',
                grants: ['core.chat.read', 'core.chat.write'],
              },
              undefined,
              () => undefined,
            );
            if (answer.kind !== 'answered') return answer.kind;
            return answer.result.reason ?? answer.result.outcome;
          },
        });
      } finally {
        stop();
      }
    },
    {
      '../../canopy-runtime/electron-daemon-access': () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'desktop' }),
        getElectronDaemonConnections: (): unknown => ({
          get: () => Promise.resolve(session),
        }),
        onElectronDaemonLeaseActive: (listener: () => void) => {
          ledger.listeners.add(listener);
          return (): void => void ledger.listeners.delete(listener);
        },
      }),
      '../../lib/chat-snapshot-reader': overriding(
        '../../lib/chat-snapshot-reader',
        {
          readChatSnapshot: () =>
            Promise.resolve({
              tabs: {
                items: [
                  {
                    chatId: TARGET.chatId,
                    kind: 'chat',
                    providerId: 'claude',
                    settings: { interfaceMode: 'claude-code' },
                  },
                ],
              },
            }),
        },
      ),
      '../claude-terminal-plan-sweep': overriding(
        '../claude-terminal-plan-sweep',
        { planLeaseStarted: () => Promise.resolve() },
      ),
      '../../lib/window-send': overriding('../../lib/window-send', {
        sendToWindowDetailed: (
          _window: unknown,
          _channel: string,
          event: unknown,
        ): unknown => {
          sent.push(event);
          return { delivered: true };
        },
      }),
    },
  );
}

async function until(check: () => boolean): Promise<void> {
  const end = performance.now() + 5_000;
  while (!check() && performance.now() < end)
    await new Promise((resolve) => setTimeout(resolve, 10));
  expect(check()).toBe(true);
}

export function registerClaudeTerminalPlanDeliveryGolden(): void {
  describe('CAN-9905: an approved plan on its way into a Claude Code terminal, with every chat row on core-daemon', () => {
    it('is claimed before its first key and typed once, also when it is approved again or core-daemon restarts', async () => {
      await withPlans(async ({ approve, write, type, sent, ledger }) => {
        await expect(approve()).resolves.toBe('applied');
        expect(sent).toMatchObject([{ userMessageId: PLAN }]);
        expect(ledger.row().state).toBe('sending');
        await write('clear-0');
        expect(ledger.row().state).toBe('claimed');
        expect(ledger.asked.indexOf('sweep')).toBeGreaterThanOrEqual(0);
        expect(ledger.asked.indexOf('sweep')).toBeLessThan(
          ledger.asked.indexOf('claim'),
        );
        await write('paste');
        await write('submit');
        await expect(approve()).resolves.toBe('already_applied');
        ledger.reconnect('lease-2');
        await expect(approve()).resolves.toBe('already_applied');
        await expect(type()).resolves.toEqual([]);
        expect(sent).toHaveLength(1);
        expect(ledger.asked.filter((action) => action === 'claim')).toEqual([
          'claim',
        ]);
      });
    }, 120_000);

    it.each([
      [
        'core-daemon restarted',
        ({ ledger }: Opened): void => ledger.reconnect('lease-2'),
      ],
      [
        'its window reloaded',
        ({ page }: Opened): void =>
          void page.emit('did-start-navigation', {
            isMainFrame: true,
            isSameDocument: false,
          }),
      ],
    ])(
      'types nothing more of a pasted plan once %s before its Enter, and says it may have been sent',
      async (_what, happen) => {
        await withPlans(async (opened) => {
          const { approve, write, type, ledger } = opened;
          await approve();
          await write('clear-0');
          await write('paste');
          happen(opened);
          await expect(write('submit')).rejects.toThrow();
          await until(() => ledger.row().state === 'uncertain');
          await approve();
          await expect(type()).resolves.toEqual([]);
        });
      },
      120_000,
    );

    it('types nothing of a plan another main process claimed', async () => {
      const ledger = new PlanLedger();
      await withPlans(async ({ approve, write }) => {
        await approve();
        await write('clear-0');
      }, ledger);
      expect(ledger.row().state).toBe('claimed');
      await withPlans(async ({ approve, type }) => {
        await approve();
        await expect(type()).resolves.toEqual([]);
        expect(ledger.row()).toMatchObject({
          state: 'uncertain',
          outcome: 'failed',
        });
      }, ledger);
    }, 120_000);

    it('types nothing when the answer to its claim was lost and the lease went with it', async () => {
      await withPlans(async ({ approve, type, ledger }) => {
        await approve();
        ledger.afterClaim = (): void => {
          ledger.endLease('lease-2');
          throw daemonOutage();
        };
        await expect(type()).resolves.toEqual([]);
        await until(() => ledger.row().outcome === 'failed');
      });
    }, 120_000);

    it('types only into the terminal that waits for it, never into one opened since', async () => {
      await withPlans(async ({ approve, type, terminal, ledger }) => {
        await approve();
        terminal('pty-2', 'idle');
        await expect(type('pty-2')).resolves.toEqual([]);
        expect(ledger.asked).not.toContain('claim');
      });
    }, 120_000);

    it('saves nothing for a terminal that runs a turn, and types nothing into one that began a turn after the plan was handed over', async () => {
      await withPlans(async ({ approve, terminal, sent, ledger }) => {
        terminal('pty', 'running');
        await expect(approve()).resolves.not.toMatch(/applied/);
        expect(ledger.rows.size).toBe(0);
        expect(sent).toEqual([]);
        terminal('pty', 'idle');
        await expect(approve()).resolves.toBe('applied');
      });
      await withPlans(async ({ approve, write, beginTurn, ledger }) => {
        await expect(approve()).resolves.toBe('applied');
        beginTurn();
        await expect(write('clear-0')).rejects.toThrow('the terminal is busy');
        await until(() => ledger.row().state === 'cancelled');
        expect(ledger.asked).not.toContain('claim');
      });
    }, 120_000);

    it('types nothing when someone typed in the terminal while core-daemon was asked', async () => {
      await withPlans(async ({ approve, type, ledger }) => {
        const { announceTerminalWrite, noteTerminalTyping } =
          await import('../../remote-control/host/terminal-typing');
        await approve();
        ledger.beforeClaim = (): void => {
          announceTerminalWrite(TARGET, false);
          noteTerminalTyping(TARGET, 'mine');
        };
        await expect(type()).resolves.toEqual([]);
        await until(() => ledger.row().outcome === 'failed');
      });
    }, 120_000);

    it('starts no plan that was changed, or cancelled after it was handed over', async () => {
      await withPlans(async ({ approve, type, sent, ledger }) => {
        ledger.isPlanChanged = true;
        await expect(approve('changed')).resolves.toBe(CHANGED);
        expect(sent).toEqual([]);
        ledger.isPlanChanged = false;
        await expect(approve()).resolves.toBe('applied');
        await expect(approve('second')).resolves.not.toMatch(/applied/);
        Object.assign(ledger.row(), {
          state: 'cancelled',
          outcome: 'cancelled',
        });
        await expect(type()).resolves.toEqual([]);
        expect(sent).toHaveLength(1);
      });
    }, 120_000);

    it('starts a closed terminal with a plan once, only after its claim and while that lease is held', async () => {
      for (const held of [true, false])
        await withPlans(async ({ approve, plans, terminal, ledger }) => {
          terminal('pty', null);
          await approve();
          await plans.claimPlanLaunch(TARGET, PLAN);
          expect(ledger.row().state).toBe('claimed');
          const start = async (): Promise<void> => {
            await plans.startPlanLaunch(PLAN);
          };
          if (!held) ledger.reconnect('lease-2');
          else await start();
          await expect(start()).rejects.toThrow();
        });
    }, 120_000);
  });
}
