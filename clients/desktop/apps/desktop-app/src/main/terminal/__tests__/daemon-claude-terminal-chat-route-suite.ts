import type * as CoreClientModule from '@canopy/core-client';
import type * as HostingModule from '@canopy/core-runtime/node/agent/hosting';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type { StorageOwnershipRow } from '@canopy/core-runtime/storage';
import { CoreTerminalClaudeLaunchSettleOutcomeSchema } from '@canopy/protocol/canopy-core';
import type * as SenderContextModule from '../../agent-messaging/sender-context';
import type * as OriginModule from '../../remote-control/host/terminal-input-origin';
import type * as TypingModule from '../../remote-control/host/terminal-typing';
import type * as ChatRouteModule from '../daemon-claude-terminal-chat-route';
import { forgetDoMock } from './forget-do-mock';

export const TARGET = { projectId: 'p', worktreeId: 'w', chatId: 'c' };

const SENDER = {
  kind: 'project',
  projectType: 'code',
  projectId: 'sender-project',
  taskId: 'sender-task',
  chatId: 'sender-chat',
};

function flipAgentHostRows(): void {
  jest.doMock('@canopy/core-runtime/storage', () => {
    const actual = jest.requireActual<typeof StorageModule>(
      '@canopy/core-runtime/storage',
    );
    let rows: readonly StorageOwnershipRow[] | undefined;
    return {
      __esModule: true,
      ...actual,
      get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
        if (!rows) {
          const { AGENT_HOST_NAMESPACES } = jest.requireActual<
            typeof HostingModule
          >('@canopy/core-runtime/node/agent/hosting');
          const flipped = new Set<string>(AGENT_HOST_NAMESPACES);
          rows = [
            ...actual.STORAGE_OWNERSHIP.filter((row) => !flipped.has(row.id)),
            ...AGENT_HOST_NAMESPACES.map((id): StorageOwnershipRow => ({
              id,
              transitionOwner: 'daemon',
              currentWriters: ['daemon'],
              schemaVersion: 1,
              backupPolicy: 'required_before_flip',
            })),
          ];
        }
        return rows;
      },
    };
  });
}

interface StoredInput {
  revision: number;
  withdrawn?: boolean;
  pickedUp?: boolean;
  attemptId?: string;
  nativeAutomation?: boolean;
  scheduleId?: string;
  remoteInput?: boolean;
  agent?: true | Record<string, unknown>;
  watcherDeliveryId?: string;
}

function projectAgentSend(inputId: string): Record<string, unknown> {
  return {
    version: 1,
    agentSent: { sender: SENDER, chatTitle: 'Sender', projectLabel: 'Project' },
    provenance: {
      version: 1,
      capturedAt: '2026-12-21T00:00:00.000Z',
      acceptedInputId: inputId,
      sender: SENDER,
      owner: { kind: 'personal' },
    },
    hiddenContext: { kind: 'agent-sender-context', text: 'From an agent.' },
  };
}

export function daemonOutage(): Error {
  const { CanopyClientError } = jest.requireActual<typeof CoreClientModule>(
    '@canopy/core-client',
  );
  return new CanopyClientError({
    kind: 'unavailable',
    message: 'Not reachable now.',
    retry: { kind: 'same_request', delayMs: 1 },
  });
}

export function daemonInvalidArgument(): Error {
  const { CanopyClientError } = jest.requireActual<typeof CoreClientModule>(
    '@canopy/core-client',
  );
  return new CanopyClientError({
    kind: 'invalid_argument',
    message: 'The request is invalid.',
    retry: { kind: 'never' },
  });
}

function stubbedRecheck(
  failures: ('outage' | 'refused')[],
  onOutage?: () => void,
): Record<string, () => unknown> {
  return {
    '../../agent-messaging/sender-context': () => {
      const actual = jest.requireActual<typeof SenderContextModule>(
        '../../agent-messaging/sender-context',
      );
      return {
        ...actual,
        withAgentSenderAuthority: (
          _request: unknown,
          handoff: () => unknown,
        ): Promise<unknown> => {
          const failure = failures.shift();
          if (!failure) return Promise.resolve(handoff());
          if (failure === 'outage') onOutage?.();
          const refusal = new actual.AgentSenderContextError(
            failure === 'outage' ? 'owner_context_unavailable' : 'not_found',
            'Refused.',
          );
          return Promise.reject(
            failure === 'outage'
              ? Object.assign(refusal, { cause: daemonOutage() })
              : refusal,
          );
        },
      };
    },
  };
}

export class FakeTerminalChat {
  readonly inputs = new Map<string, StoredInput>();
  readonly outcomes: Record<string, unknown>[] = [];
  isOlderBuild = false;
  before?: (outcome: Record<string, unknown>) => void | Promise<void>;
  state?: Record<string, unknown>;
  facts?: () => Record<string, unknown>;
  plan?: (outcome: Record<string, unknown>) => boolean;
  lost?: (sessionKey: unknown, outcome: Record<string, unknown>) => string;

  readonly instruction = async (
    operation: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (operation === 'core.agent.claudeTerminal.transition')
      return {
        state: { sessionKey: params.sessionKey, turnState: 'running' },
      };
    if (operation !== 'core.terminal.claude.launch.settle')
      throw new Error(`Unexpected operation ${operation}`);
    const outcome = params.outcome as Record<string, unknown>;
    this.outcomes.push(outcome);
    if (!CoreTerminalClaudeLaunchSettleOutcomeSchema.safeParse(outcome).success)
      throw new Error('The request is invalid.');
    await this.before?.(outcome);
    const base = { applied: true, superseded: false };
    if (outcome.kind === 'lost')
      return { ...base, lost: this.lost?.(params.sessionKey, outcome) };
    if (outcome.kind === 'plan' && this.plan)
      return { ...base, planMatched: this.plan(outcome) };
    const inputId = String(outcome.inputId);
    const stored = this.inputs.get(inputId);
    if (outcome.kind === 'chat')
      return {
        ...base,
        ...(this.state && { state: this.state }),
        chat: {
          chatStartedPending: false,
          chatStartedFired: false,
          ...this.facts?.(),
          input: {
            sourceInputId: inputId,
            status: stored?.withdrawn
              ? 'withdrawn'
              : stored?.nativeAutomation || stored?.agent
                ? 'retained'
                : 'unretained',
            ...(stored?.watcherDeliveryId && {
              watcherDeliveryId: stored.watcherDeliveryId,
            }),
            ...((stored?.nativeAutomation || stored?.agent) && {
              retained: {
                revision: stored.revision,
                attempt: {
                  id: stored.attemptId ?? inputId,
                  provider: 'claude',
                },
                nativeAutomation: stored.nativeAutomation === true,
                ...(stored.scheduleId && { scheduleId: stored.scheduleId }),
                pickedUp: stored.pickedUp === true,
                remoteInput: stored.remoteInput === true,
                turnSource: 'agent',
                ...(stored.agent && {
                  agentSend:
                    stored.agent === true
                      ? projectAgentSend(inputId)
                      : stored.agent,
                }),
              },
            }),
          },
        },
      };
    if (outcome.kind !== 'input') return base;
    const step = outcome.step as {
      kind: string;
      revision?: number;
      attemptId?: string;
    };
    if (this.isOlderBuild && step.attemptId !== undefined)
      throw daemonInvalidArgument();
    const retained =
      stored?.nativeAutomation || stored?.agent ? stored.revision : undefined;
    if (stored?.withdrawn) return { ...base, input: 'withdrawn' };
    if (step.kind === 'pickedUp') {
      if (
        !stored?.nativeAutomation ||
        (step.attemptId ?? stored.attemptId ?? inputId) !==
          (stored.attemptId ?? inputId)
      )
        return { ...base, input: 'changed' };
      if (!stored.pickedUp) stored.revision += 1;
      stored.pickedUp = true;
      return { ...base, input: 'allowed' };
    }
    if (retained !== step.revision) return { ...base, input: 'changed' };
    if (step.kind === 'withdraw' && stored) {
      stored.withdrawn = true;
      return { ...base, input: 'withdrawn' };
    }
    return { ...base, input: 'allowed' };
  };
}

export function overriding(
  path: string,
  overrides: Readonly<Record<string, unknown>>,
): () => unknown {
  return () =>
    new Proxy(jest.requireActual<object>(path), {
      get: (module, name): unknown =>
        Reflect.get(Object.hasOwn(overrides, name) ? overrides : module, name),
    });
}

export async function withFlippedMain(
  chat: FakeTerminalChat,
  test: () => Promise<void>,
  mocks: Readonly<Record<string, () => unknown>> = {},
): Promise<void> {
  jest.resetModules();
  flipAgentHostRows();
  jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
    getElectronDaemonFilesContext: (): Promise<unknown> =>
      Promise.resolve({ authorityId: 'desktop', canonicalDataRoot: 'root' }),
    getElectronDaemonConnections: (): unknown => ({
      get: () =>
        Promise.resolve({
          client: {
            instruction: chat.instruction,
            manifest: { has: (): boolean => false },
          },
        }),
    }),
  }));
  jest.doMock(
    '../../lib/paths',
    overriding('../../lib/paths', {
      isSameDataRoot: () => Promise.resolve(true),
    }),
  );
  for (const [module, factory] of Object.entries(mocks))
    jest.doMock(module, factory);
  try {
    await jest.isolateModulesAsync(test);
  } finally {
    forgetDoMock('@canopy/core-runtime/storage');
    forgetDoMock('../../canopy-runtime/electron-daemon-access');
    forgetDoMock('../../lib/paths');
    for (const module of Object.keys(mocks)) forgetDoMock(module);
  }
}

export async function withMovableClock(
  test: (pass: (ms: number) => void) => Promise<void>,
): Promise<void> {
  let skew = 0;
  const realNow = Date.now.bind(Date);
  const now = jest
    .spyOn(Date, 'now')
    .mockImplementation(() => realNow() + skew);
  try {
    await test((ms) => {
      skew += ms;
    });
  } finally {
    now.mockRestore();
  }
}

export function registerDaemonClaudeTerminalChatRouteGolden(): void {
  describe('CAN-9905: live Claude terminal chats with every chat row on core-daemon', () => {
    const authorize = async (
      inputId: string,
      write: 'paste' | 'submit',
    ): Promise<string | undefined> => {
      const route = await import('../daemon-claude-terminal-chat-route');
      return route.authorizeTerminalInputOnDaemon(TARGET, inputId, write);
    };
    const steps = (chat: FakeTerminalChat): unknown[] =>
      chat.outcomes.map(({ kind, step }) =>
        kind === 'input' ? (step as { kind: string }).kind : kind,
      );

    it('confirms an automation prompt last, and refuses its Enter once a cancel landed after the paste', async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('auto', { revision: 4, nativeAutomation: true });
      await withFlippedMain(chat, async () => {
        await expect(authorize('auto', 'paste')).resolves.toBeUndefined();
        expect(steps(chat)).toEqual(['chat', 'confirm']);
        chat.inputs.set('auto', {
          revision: 5,
          nativeAutomation: true,
          withdrawn: true,
        });
        await expect(authorize('auto', 'submit')).rejects.toThrow();
      });
    });

    it('refuses when the cancel lands between the read and the confirm', async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('auto', { revision: 4, nativeAutomation: true });
      chat.before = ({ kind }): void => {
        const input = chat.inputs.get('auto');
        if (kind === 'input' && input) input.withdrawn = true;
      };
      await withFlippedMain(chat, async () => {
        await expect(authorize('auto', 'submit')).rejects.toThrow();
      });
    });

    it('checks again when access or the stored row changes meanwhile, and gives up while it keeps changing', async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('auto', { revision: 1, nativeAutomation: true });
      await withFlippedMain(chat, async () => {
        const authority =
          await import('../../services/watcher-delivery-authority');
        let changes = 1;
        chat.before = ({ kind }): void => {
          if (kind === 'input' && changes-- > 0)
            authority.noteWatcherDeliveryAuthorityChange();
        };
        await expect(authorize('auto', 'paste')).resolves.toBeUndefined();
        expect(steps(chat)).toEqual(['chat', 'confirm', 'chat', 'confirm']);
        chat.outcomes.length = 0;
        chat.before = ({ kind }): void => {
          const input = chat.inputs.get('auto');
          if (kind === 'input' && input) input.revision += 1;
        };
        await expect(authorize('auto', 'paste')).rejects.toThrow(
          'Chat access changed',
        );
        expect(steps(chat)).toHaveLength(6);
      });
    });

    it('refuses and withdraws a scheduled prompt whose schedule was held after the prompt was handed over', async () => {
      const chat = new FakeTerminalChat();
      for (const id of ['before', 'during'])
        chat.inputs.set(id, {
          revision: 1,
          nativeAutomation: true,
          scheduleId: 'schedule-1',
        });
      await withFlippedMain(chat, async () => {
        const holds =
          await import('../../automations/schedule-fail-closed-hold');
        await expect(authorize('before', 'paste')).resolves.toBeUndefined();
        const release = holds.holdScheduleFailClosed('schedule-1');
        await expect(authorize('before', 'paste')).rejects.toThrow(
          holds.SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
        );
        expect(chat.inputs.get('before')?.withdrawn).toBe(true);
        release();
        chat.before = ({ step }): void => {
          if ((step as { kind: string } | undefined)?.kind === 'confirm')
            holds.holdScheduleFailClosed('schedule-1');
        };
        await expect(authorize('during', 'paste')).rejects.toThrow(
          holds.SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
        );
        expect(chat.inputs.get('during')?.withdrawn).toBe(true);
      });
    });

    it('[sender recheck STUBBED] asks again after an outage during the recheck, and never withdraws the prompt for one', async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('agent', { revision: 1, agent: true });
      await withFlippedMain(
        chat,
        async () => {
          await expect(authorize('agent', 'paste')).resolves.toBeUndefined();
          expect(steps(chat)).toEqual(['chat', 'chat', 'confirm']);
        },
        stubbedRecheck(['outage']),
      );
      await withMovableClock((pass) =>
        withFlippedMain(
          chat,
          async () => {
            await expect(authorize('agent', 'paste')).rejects.toThrow(
              "The background service didn't answer",
            );
            expect(chat.inputs.get('agent')?.withdrawn).toBeUndefined();
            await expect(authorize('agent', 'paste')).resolves.toBeUndefined();
          },
          stubbedRecheck(['outage'], () => pass(60_000)),
        ),
      );
    });

    it('[sender recheck STUBBED] withdraws a refused prompt at the revision it moved to', async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('agent', { revision: 1, agent: true });
      let moves = 1;
      chat.before = ({ step }): void => {
        const input = chat.inputs.get('agent');
        if (
          (step as { kind: string } | undefined)?.kind === 'withdraw' &&
          input &&
          moves-- > 0
        )
          input.revision += 1;
      };
      await withFlippedMain(
        chat,
        async () => {
          await expect(authorize('agent', 'paste')).rejects.toThrow(
            'can no longer reach this chat',
          );
          expect(chat.inputs.get('agent')?.withdrawn).toBe(true);
          expect(steps(chat)).toEqual([
            'chat',
            'chat',
            'withdraw',
            'chat',
            'withdraw',
          ]);
        },
        stubbedRecheck(['refused', 'refused']),
      );
    });

    it('keeps a stored prompt whose Enter an outage refused, and allows no Enter until its cleared text is pasted again', async () => {
      const chat = new FakeTerminalChat();
      chat.inputs.set('auto', { revision: 1, nativeAutomation: true });
      await withMovableClock((pass) =>
        withFlippedMain(chat, async () => {
          await expect(authorize('auto', 'paste')).resolves.toBeUndefined();
          chat.before = (): void => {
            pass(60_000);
            throw daemonOutage();
          };
          await expect(authorize('auto', 'submit')).rejects.toThrow(
            "The background service didn't answer",
          );
          expect(chat.inputs.get('auto')?.withdrawn).toBeUndefined();
          chat.before = undefined;
          await expect(authorize('auto', 'submit')).rejects.toThrow(
            'cleared from the terminal',
          );
          await expect(authorize('auto', 'paste')).resolves.toBeUndefined();
          await expect(authorize('auto', 'submit')).resolves.toBeUndefined();
        }),
      );
    });

    describe('while a person uses the terminal', () => {
      const graph = async (): Promise<{
        readonly route: typeof ChatRouteModule;
        readonly origin: typeof OriginModule;
        readonly typing: typeof TypingModule;
      }> => ({
        route: await import('../daemon-claude-terminal-chat-route'),
        origin: await import('../../remote-control/host/terminal-input-origin'),
        typing: await import('../../remote-control/host/terminal-typing'),
      });
      const storedAuto = (): FakeTerminalChat => {
        const chat = new FakeTerminalChat();
        chat.inputs.set('auto', { revision: 1, nativeAutomation: true });
        return chat;
      };
      const during = (chat: FakeTerminalChat, act: () => void): void => {
        chat.before = ({ kind }): void => {
          if (kind !== 'chat') return;
          chat.before = undefined;
          act();
        };
      };
      const kept = (kind: string): unknown =>
        expect.objectContaining({
          payload: expect.objectContaining({
            kind,
            retry: { kind: 'same_request' },
          }) as unknown,
        });

      it.each(['paste', 'submit'] as const)(
        'refuses a %s once this or another computer typed during its wait, and keeps the prompt',
        async (write) => {
          for (const remote of [false, true]) {
            const chat = storedAuto();
            await withFlippedMain(chat, async () => {
              const { origin } = await graph();
              if (write === 'submit') await authorize('auto', 'paste');
              during(chat, () => origin.recordTerminalInput(TARGET, remote));
              await expect(authorize('auto', write)).rejects.toEqual(
                kept('conflict'),
              );
              expect(chat.inputs.get('auto')?.withdrawn).toBeUndefined();
            });
          }
        },
      );

      it("never clears text typed since the last attempt, and tries again once the person's own prompt was submitted", async () => {
        const chat = storedAuto();
        await withFlippedMain(chat, async () => {
          const { origin, route, typing } = await graph();
          const clear = (): void =>
            route.authorizeTerminalClearOnDaemon(TARGET, 'auto', 'clear');
          during(chat, () => origin.recordTerminalInput(TARGET, false));
          await expect(authorize('auto', 'paste')).rejects.toEqual(
            kept('conflict'),
          );
          expect(clear).toThrow();
          await expect(authorize('auto', 'paste')).rejects.toEqual(
            kept('conflict'),
          );
          typing.noteTerminalPrompt(TARGET, 'their own prompt', true);
          expect(clear).not.toThrow();
          await expect(authorize('auto', 'paste')).resolves.toBeUndefined();
          await expect(authorize('auto', 'submit')).resolves.toBeUndefined();
        });
      });

      it('never runs a prompt twice: not when the person pressed its Enter during the wait, nor once core-daemon recorded its pickup', async () => {
        const ran = expect.objectContaining({
          payload: expect.objectContaining({
            kind: 'already_exists',
          }) as unknown,
        }) as unknown;
        const chat = storedAuto();
        await withFlippedMain(chat, async () => {
          const { origin, route, typing } = await graph();
          const { terminalPresentationPrompt } =
            await import('@canopy/desktop-shared/lib/terminal-presentation');
          await authorize('auto', 'paste');
          during(chat, () => {
            origin.recordTerminalInput(TARGET, false);
            typing.noteTerminalPrompt(
              TARGET,
              `First: ${terminalPresentationPrompt('Go', 'auto')}`,
              false,
            );
            typing.noteTerminalTurnKnown(TARGET);
          });
          await expect(authorize('auto', 'submit')).rejects.toEqual(ran);
          expect(() =>
            route.authorizeTerminalClearOnDaemon(TARGET, 'auto', 'clear'),
          ).toThrow('already ran');
          await expect(authorize('auto', 'paste')).rejects.toEqual(ran);
          expect(chat.inputs.get('auto')?.withdrawn).toBeUndefined();
        });
        chat.before = undefined;
        const stored = chat.inputs.get('auto');
        if (stored) stored.pickedUp = true;
        await withFlippedMain(chat, async () => {
          await expect(authorize('auto', 'paste')).rejects.toEqual(ran);
        });
      });

      it('writes one stored prompt at a time: a second neither clears the first nor goes out under its Enter', async () => {
        const chat = storedAuto();
        chat.inputs.set('second', { revision: 1, nativeAutomation: true });
        await withFlippedMain(chat, async () => {
          const { route } = await graph();
          const clear = (inputId: string): void =>
            route.authorizeTerminalClearOnDaemon(TARGET, inputId, 'clear');
          await authorize('auto', 'paste');
          expect(() => clear('second')).toThrow();
          await expect(authorize('second', 'paste')).rejects.toEqual(
            kept('resource_exhausted'),
          );
          await expect(authorize('auto', 'submit')).resolves.toBeUndefined();
          expect(() => clear('second')).not.toThrow();
          await expect(authorize('second', 'paste')).resolves.toBeUndefined();
          await expect(authorize('second', 'submit')).resolves.toBeUndefined();
        });
      });
    });
  });
}
