import { CanopyClientError } from '@canopy/core-client';
import { CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION } from '@canopy/protocol/canopy-core';
import {
  desktopPeer,
  type MainHostedPeer,
} from '../../canopy-runtime/daemon-chat-main-hosted-peer';
import {
  closeMainHostedTurn,
  MainHostedForwardAbortedError,
  openMainHostedTurn,
  resetMainHostedTurnsForTests,
  runningMainHostedTurn,
  type MainHostedTurn,
} from '../../canopy-runtime/daemon-chat-provider-event-route';
import { STOP_ASK_LIMIT } from '../../canopy-runtime/main-hosted-stop-answer';
import type * as ChatSessionModule from '../../canopy-runtime/daemon-chat-session';
import { openDaemonChatSession } from '../../canopy-runtime/daemon-chat-session';
import * as DaemonAccess from '../../canopy-runtime/electron-daemon-access';
import { createElectronDaemonConnectionService } from '../../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../../canopy-runtime/electron-daemon-host';

const AUTHORITY = 'connection-close-authority';
const LAUNCH = 'core.chat.turn.launch';
const END = 'core.chat.turn.endInProcess';
const CANCEL = 'core.chat.turn.cancel';
const receipt = { attemptRef: 'attempt', admissionGeneration: 1 };
const peer: MainHostedPeer = {
  connect: (signal) => desktopPeer.connect(signal),
  intent: () =>
    Promise.resolve({
      cwdRootId: 'root',
      model: {
        selectedModelId: 'claude-sonnet-4-6',
        thinkingLevel: null,
        speed: null,
        contextWindow: null,
      },
      approval: { mode: 'ask', policyRevision: 1 },
    }),
};

const ticks = async (count: number): Promise<void> => {
  for (let tick = 0; tick < count; tick += 1)
    await new Promise((resolve) => setImmediate(resolve));
};
async function until(done: () => boolean): Promise<void> {
  for (let tries = 0; tries < 1_000 && !done(); tries += 1)
    await new Promise((resolve) => setTimeout(resolve, 5));
  expect(done()).toBe(true);
}

interface FakeDaemon {
  readonly sockets: AbortController[];
  readonly calls: string[];
  readonly lease: () => string | undefined;
  onCall: (name: string) => void | Promise<void>;
  loseLease(): void;
  dispose(): Promise<void>;
}

function startDaemon(): FakeDaemon {
  let leases = 0;
  let lease: string | undefined;
  const runs = new Map<unknown, string | undefined>();
  const evicted = new Set<(event: { leaseId: string }) => void>();
  const refuse = (kind: 'unavailable' | 'failed_precondition'): never => {
    throw new CanopyClientError({
      kind,
      message: 'The daemon refused the call.',
      retry: { kind: 'never' },
    });
  };
  const answer = (name: string, params: Record<string, unknown>): unknown => {
    if (name === 'core.client.lease.release') return {};
    if (name.startsWith('core.client.lease.')) {
      lease ??= `lease-${(leases += 1)}`;
      return {
        leaseId: lease,
        revision: 1,
        renewAfterMs: 15_000,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      };
    }
    if (name === 'core.chat.message.send')
      return {
        commandId: params.commandId,
        messageId: params.messageId,
        revision: 1,
        outcome: 'applied',
        launchReceipt: receipt,
      };
    if (name === LAUNCH) {
      const turnRunId = `run-${String(params.chatId)}-${String(params.messageId)}`;
      runs.set(turnRunId, lease);
      return {
        ...receipt,
        disposition: 'main_hosted',
        turnRunId,
        durableRevision: 1,
      };
    }
    if (name === CANCEL) return { attemptStop: 'stopped' };
    if (lease === undefined || runs.get(params.turnRunId) !== lease)
      refuse('failed_precondition');
    return name === END ? { disposition: 'ended' } : { outcome: 'applied' };
  };
  const connect = (): ElectronDaemonClient => {
    const socket = new AbortController();
    daemon.sockets.push(socket);
    lease = undefined;
    return {
      identity: { authorityId: AUTHORITY, profile: 'interface' },
      signal: socket.signal,
      manifest: {
        has: () => true,
        schemaRevisions: new Map([
          [CANCEL, CORE_CHAT_TURN_CANCEL_SCHEMA_REVISION],
        ]),
      },
      instruction: async (name: string, params: Record<string, unknown>) => {
        if (socket.signal.aborted) refuse('unavailable');
        daemon.calls.push(name);
        const answered = answer(name, params);
        await daemon.onCall(name);
        return answered;
      },
      onLeaseEvicted: (listener: (event: { leaseId: string }) => void) => {
        evicted.add(listener);
        return (): void => void evicted.delete(listener);
      },
      close: () => {
        socket.abort();
        return Promise.resolve();
      },
    } as unknown as ElectronDaemonClient;
  };
  const service = createElectronDaemonConnectionService<ElectronDaemonClient>({
    enabled: true,
    authorityId: AUTHORITY,
    attach: () => Promise.resolve(connect()),
  });
  const daemon: FakeDaemon = {
    sockets: [],
    calls: [],
    lease: () => lease,
    onCall: () => undefined,
    loseLease: () => {
      const leaseId = lease;
      lease = undefined;
      if (leaseId !== undefined)
        for (const listener of Array.from(evicted)) listener({ leaseId });
    },
    dispose: () => service.dispose(),
  };
  jest
    .mocked(openDaemonChatSession)
    .mockReset()
    .mockImplementation(
      jest.requireActual<typeof ChatSessionModule>(
        '../../canopy-runtime/daemon-chat-session',
      ).openDaemonChatSession,
    );
  jest.spyOn(DaemonAccess, 'getElectronDaemonFilesContext').mockResolvedValue({
    authorityId: AUTHORITY,
    canonicalDataRoot: '/data',
  });
  jest
    .spyOn(DaemonAccess, 'getElectronDaemonConnections')
    .mockReturnValue(service);
  return daemon;
}

interface SilentTurn {
  readonly turn: MainHostedTurn;
  readonly stop: jest.Mock<Promise<void>, [Error]>;
  readonly stopped: PromiseWithResolvers<void>;
}

async function openedTurn(userMessageId = 'msg-1'): Promise<SilentTurn> {
  const target = {
    projectId: 'project',
    worktreeId: 'tree',
    chatId: 'chat',
    userMessageId,
  };
  const stopped = Promise.withResolvers<void>();
  const stop = jest.fn<Promise<void>, [Error]>(() => stopped.promise);
  const turn = openMainHostedTurn(target, peer);
  turn.bindAbort(stop);
  await turn.open({
    ...target,
    text: 'Run the long build',
    providerType: 'claude',
    model: 'claude-sonnet-4-6',
    initiationSource: 'user',
  });
  return { turn, stop, stopped };
}

async function silentTurn(userMessageId?: string): Promise<SilentTurn> {
  const silent = await openedTurn(userMessageId);
  await silent.turn.claim();
  silent.turn.notePromptSent();
  const { inputs } = silent.turn;
  inputs.bind(
    {} as Parameters<typeof inputs.bind>[0],
    {
      settle: jest.fn(),
      settlement: new Promise<never>(() => undefined),
    },
    () => Promise.resolve(),
  );
  await ticks(5);
  return silent;
}

const held = ({ turn }: SilentTurn): MainHostedTurn | undefined =>
  runningMainHostedTurn(turn.target, { includePending: true });

export function registerMainHostedConnectionCloseSuite(): void {
  describe('a main-hosted turn whose daemon connection closes (CAN-9908)', () => {
    let daemon: FakeDaemon;
    beforeEach(() => {
      resetMainHostedTurnsForTests();
      daemon = startDaemon();
    });
    afterEach(async () => {
      resetMainHostedTurnsForTests();
      await daemon.dispose();
      jest.restoreAllMocks();
    });

    const LOSSES: [string, () => void][] = [
      ['connection closes', (): void => daemon.sockets.at(-1)?.abort()],
      ['lease is lost', (): void => daemon.loseLease()],
    ];

    it.each(LOSSES)(
      'stops a silent agent once when its %s, also during a Stop, and the next message starts a new turn',
      async (_what, lose) => {
        const silent = await silentTurn();
        const before = daemon.lease();
        expect(silent.stop).not.toHaveBeenCalled();
        const interrupted = Promise.withResolvers<void>();
        const pressed = silent.turn.inputs
          .stopFromWindow(() => interrupted.promise)
          .catch(() => undefined);
        await ticks(5);
        lose();
        await until(() => silent.stop.mock.calls.length > 0);
        expect(silent.stop.mock.calls[0]?.[0]).toBeInstanceOf(
          MainHostedForwardAbortedError,
        );
        expect(held(silent)).toBe(silent.turn);
        silent.stopped.resolve();
        interrupted.resolve();
        await pressed;
        await until(() => held(silent) === undefined);
        await until(() => ![undefined, before].includes(daemon.lease()));

        const next = await silentTurn('msg-2');
        expect(daemon.calls.filter((name) => name === LAUNCH)).toHaveLength(2);
        await closeMainHostedTurn(next.turn, 'completed');
        expect(next.stop).not.toHaveBeenCalled();
        expect(silent.stop).toHaveBeenCalledTimes(1);
      },
    );

    it.each(LOSSES)(
      'lets no prompt leave when the %s while its claim is answered',
      async (_what, lose) => {
        const opened = await openedTurn();
        daemon.onCall = (name): void => {
          if (name === LAUNCH) lose();
        };
        await opened.turn.claim();
        expect(opened.stop).toHaveBeenCalledTimes(1);
        expect(opened.turn.isClaimed).toBe(false);
        expect(() => opened.turn.promptLeaves()).toThrow(
          MainHostedForwardAbortedError,
        );
        opened.stopped.resolve();
        await until(() => held(opened) === undefined);
      },
    );

    it.each(LOSSES)(
      'leaves a turn alone that is ending when its %s',
      async (_what, lose) => {
        const silent = await silentTurn();
        const answered = Promise.withResolvers<void>();
        daemon.onCall = (name): void | Promise<void> =>
          name === END ? answered.promise : undefined;
        const closing = closeMainHostedTurn(silent.turn, 'completed');
        await until(() => daemon.calls.includes(END));
        lose();
        await ticks(20);
        answered.resolve();
        await closing;
        expect(silent.stop).not.toHaveBeenCalled();
        expect(() => silent.turn.throwIfAborted()).not.toThrow();
      },
    );

    it.each([
      ['confirms', true],
      ['still reports a refused', false],
    ] as const)(
      '%s Stop from a paired device whose answer comes after the turn it ended (CAN-9907)',
      async (_what, stops) => {
        const connect = jest.spyOn(desktopPeer, 'connect');
        const silent = await silentTurn();
        const lifetime = connect.mock.calls[0]?.[0];
        const answered = Promise.withResolvers<void>();
        daemon.onCall = async (name): Promise<void> => {
          if (name !== CANCEL) return;
          await closeMainHostedTurn(silent.turn, 'cancelled');
          await answered.promise;
          if (!stops) throw new Error('refused');
        };
        const interrupt = jest.fn(() => Promise.resolve());
        const pressed = silent.turn.stopFromWindow(true, false, interrupt);
        const outcome = pressed.then(
          () => 'confirmed',
          (error: unknown) =>
            error instanceof Error ? error.message : String(error),
        );
        await until(() => held(silent) === undefined);
        await ticks(20);
        expect(lifetime?.aborted).toBe(false);
        answered.resolve();
        await expect(outcome).resolves.toBe(stops ? 'confirmed' : 'refused');
        await until(() => lifetime?.aborted === true);
        expect(daemon.calls.filter((name) => name === CANCEL)).toHaveLength(1);
        expect(daemon.calls.filter((name) => name === END)).toHaveLength(1);
        expect(interrupt).not.toHaveBeenCalled();
        expect(silent.stop).not.toHaveBeenCalled();
      },
    );

    describe('and a Stop core-daemon never answers (CAN-9907)', () => {
      const limitMs = STOP_ASK_LIMIT.ms;
      beforeEach(() => {
        STOP_ASK_LIMIT.ms = 50;
      });
      afterEach(() => {
        STOP_ASK_LIMIT.ms = limitMs;
      });
      const silence = new Promise<never>(() => undefined);
      const settledWithin = (
        work: Promise<unknown>,
        ms: number,
      ): Promise<string> =>
        Promise.race([
          work.then(
            () => 'confirmed',
            () => 'unconfirmed',
          ),
          new Promise<string>((resolve) => {
            setTimeout(() => resolve('still waiting'), ms);
          }),
        ]);
      const press = ({ turn }: SilentTurn): Promise<void> =>
        turn.stopFromWindow(true, false, () => Promise.resolve());

      it('lets go of the connection of the turn that ended', async () => {
        const connect = jest.spyOn(desktopPeer, 'connect');
        const silent = await silentTurn();
        const lifetime = connect.mock.calls[0]?.[0];
        daemon.onCall = async (name): Promise<void> => {
          if (name !== CANCEL) return;
          await closeMainHostedTurn(silent.turn, 'cancelled');
          await silence;
        };
        await expect(settledWithin(press(silent), 2_000)).resolves.toBe(
          'unconfirmed',
        );
        await until(() => held(silent) === undefined);
        await until(() => lifetime?.aborted === true);
      });

      it('asks again when Stop is pressed again on a turn that still runs', async () => {
        const silent = await silentTurn();
        daemon.onCall = (name): void | Promise<void> =>
          name === CANCEL ? silence : undefined;
        await expect(settledWithin(press(silent), 2_000)).resolves.toBe(
          'unconfirmed',
        );
        expect(held(silent)).toBe(silent.turn);
        daemon.onCall = (): void => undefined;
        await expect(settledWithin(press(silent), 2_000)).resolves.toBe(
          'confirmed',
        );
        expect(daemon.calls.filter((name) => name === CANCEL)).toHaveLength(2);
        await closeMainHostedTurn(silent.turn, 'cancelled');
      });
    });
  });
}
