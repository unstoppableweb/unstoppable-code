import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { TurnEventSink } from '@canopy/core-runtime/node/agent/turns';
import type {
  WorkerAgentTurnEvent,
  WorkerAgentTurnRunParams,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_AGENT_TURN_PLATFORMS,
  daemonAgentTurnInstructions,
  type DaemonAgentTurnOwnerClient,
} from '../daemon-agent-turn-route';
import { createWorkerAgentAdapter } from '../worker-agent-adapter';

/*
 * CAN-9909: Electron main's forwarder for the turns core-daemon owns, and the
 * production-shaped worker adapter (no `loadRuns`) that decides, before any
 * send, which turns go to the daemon and which stay on main's worker.
 */

type Frame =
  | { kind: 'item'; item: WorkerAgentTurnEvent }
  | {
      kind: 'end';
      outcome: 'completed' | 'cancelled' | 'error';
      error: CanopyClientError['payload'] | null;
    };

const SCOPE = { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' };

function params(
  turnRunId: string,
  extra: Partial<WorkerAgentTurnRunParams> = {},
): WorkerAgentTurnRunParams {
  return {
    turnRunId,
    scope: SCOPE,
    turnId: 'message',
    eventNamespace: 'initial',
    providerId: 'claude',
    model: null,
    materializationId: null,
    // The forwarder never reads the launch; the daemon parses it.
    launch: {} as never,
    admission: { attemptRef: 'attempt', admissionGeneration: 1 },
    ...extra,
  };
}

function context(key = 'key'): never {
  return {
    signal: new AbortController().signal,
    metadata: { idempotencyKey: key },
    caller: { principalId: 'core' },
    markDispatched: (): void => undefined,
  } as never;
}

function clientError(code: string, kind = 'not_found'): CanopyClientError {
  return new CanopyClientError({
    kind,
    code,
    message: 'refused',
    retry: { kind: 'never' },
  } as never);
}

const accepted = (turnRunId: string, sequence = 0): Frame => ({
  kind: 'item',
  item: { turnRunId, sequence, kind: 'accepted' },
});
const terminal = (turnRunId: string, sequence: number): Frame => ({
  kind: 'item',
  item: { turnRunId, sequence, kind: 'terminal', outcome: 'completed' },
});
const completed: Frame = { kind: 'end', outcome: 'completed', error: null };

interface FakeOwner {
  readonly client: DaemonAgentTurnOwnerClient;
  readonly instructions: { name: string; params: unknown; options: unknown }[];
  readonly opens: number[];
  readonly streamClosed: Promise<void>;
  /** Resolves or rejects the pending turn run instruction. */
  settleRun(result: unknown, failed?: boolean): void;
  /** Rejects once the instruction's signal aborts. */
  runAborted(): Promise<void>;
}

/**
 * Each stream open takes the next script: an error to throw at open, or the
 * frames to yield. The run instruction answers when the test settles it.
 */
function fakeOwner(
  streams: (Frame[] | CanopyClientError)[],
  controls: Record<string, unknown> = {},
): FakeOwner {
  const instructions: FakeOwner['instructions'] = [];
  const opens: number[] = [];
  let closed: () => void = () => undefined;
  const streamClosed = new Promise<void>((resolve) => {
    closed = resolve;
  });
  let settle: ((value: unknown) => void) | undefined;
  let fail: ((error: unknown) => void) | undefined;
  let aborted: () => void = () => undefined;
  const abortedPromise = new Promise<void>((resolve) => {
    aborted = resolve;
  });
  const client = {
    instruction: (
      name: string,
      body: unknown,
      options: { signal?: AbortSignal },
    ): Promise<unknown> => {
      instructions.push({ name, params: body, options });
      if (name !== 'worker.agent.turn.run')
        return Promise.resolve(controls[name]);
      return new Promise((resolve, reject) => {
        settle = resolve;
        fail = reject;
        options.signal?.addEventListener('abort', () => {
          aborted();
          reject(new Error('aborted'));
        });
      });
    },
    openStream: (
      _name: string,
      _body: unknown,
      options: { signal?: AbortSignal },
    ): Promise<unknown> => {
      opens.push(opens.length);
      const script = streams.shift() ?? [];
      if (script instanceof CanopyClientError) return Promise.reject(script);
      const signal = options.signal;
      return Promise.resolve({
        frames: (async function* (): AsyncGenerator<Frame> {
          for (const frame of script) {
            signal?.throwIfAborted();
            yield frame;
          }
          // An open stream with nothing more to say waits for its close.
          await new Promise((resolve) =>
            signal?.addEventListener('abort', resolve),
          );
        })(),
        // Let receive reject and enter the grace period before the test
        // answers the instruction, without yielding to a timer.
        close: (): void => queueMicrotask(closed),
      });
    },
  } as unknown as DaemonAgentTurnOwnerClient;
  return {
    client,
    instructions,
    opens,
    streamClosed,
    settleRun: (value, failed = false): void =>
      failed ? fail?.(value) : settle?.(value),
    runAborted: () => abortedPromise,
  };
}

function route(
  owner: FakeOwner,
  sinks: Map<string, TurnEventSink>,
  mainOwns: (id: string) => boolean = () => false,
): ReturnType<typeof daemonAgentTurnInstructions> {
  return daemonAgentTurnInstructions((id) => sinks.get(id) ?? null, {
    mainOwnsRun: (id) => Promise.resolve(mainOwns(id)),
    owner: () => Promise.resolve(owner.client),
    platform: () => 'darwin',
    retryDelayMs: 1,
    lostAnswerGraceMs: 20,
  });
}

function recordingSink(): {
  sink: TurnEventSink;
  events: WorkerAgentTurnEvent[];
} {
  const events: WorkerAgentTurnEvent[] = [];
  return {
    events,
    sink: (event): Promise<void> => {
      events.push(event);
      return Promise.resolve();
    },
  };
}

async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 400 && !check(); i++)
    await new Promise((resolve) => setTimeout(resolve, 2));
}

export function registerDaemonAgentTurnRouteSuite(): void {
  describe('desktop turns core-daemon owns (CAN-9909)', () => {
    it('selects the daemon route on macOS, Linux and Windows', () => {
      expect(DAEMON_AGENT_TURN_PLATFORMS).toEqual({
        darwin: true,
        linux: true,
        win32: true,
      });
    });

    it('owns only a run with a launch and a daemon receipt that main neither staged nor serves', async () => {
      const owner = fakeOwner([]);
      const forward = route(owner, new Map(), (id) => id === 'staged');
      await expect(forward.ownsRun(params('free'))).resolves.toBe(true);
      await expect(forward.ownsRun(params('staged'))).resolves.toBe(false);
      await expect(
        forward.ownsRun(params('no-receipt', { admission: undefined })),
      ).resolves.toBe(false);
      await expect(
        forward.ownsRun(params('no-launch', { launch: undefined })),
      ).resolves.toBe(false);
      expect(forward.ownsLiveRun('free')).toBe(false);
      expect(owner.instructions).toEqual([]);
    });

    it('reads the ordered events to the terminal one and answers the daemon result', async () => {
      const owner = fakeOwner([
        [accepted('run'), terminal('run', 1), completed],
      ]);
      const { sink, events } = recordingSink();
      const forward = route(owner, new Map([['run', sink]]));
      const running = forward.run(params('run'), context());
      await until(() => events.length === 2);
      expect(forward.ownsLiveRun('run')).toBe(true);
      owner.settleRun({ turnRunId: 'run', status: 'completed', eventCount: 2 });
      await expect(running).resolves.toEqual({
        turnRunId: 'run',
        status: 'completed',
        eventCount: 2,
      });
      expect(events.map((event) => event.kind)).toEqual([
        'accepted',
        'terminal',
      ]);
      expect(forward.ownsLiveRun('run')).toBe(false);
    });

    it.each([
      ['a sequence gap', [accepted('run', 1)]],
      ['a foreign run id', [accepted('other')]],
      ['an end with no terminal frame', [accepted('run'), completed]],
    ])('fails closed on %s and cancels the run', async (_name, frames) => {
      const owner = fakeOwner([frames]);
      const forward = route(owner, new Map([['run', recordingSink().sink]]));
      const running = forward.run(params('run'), context());
      await expect(running).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
      await owner.runAborted();
    });

    it('fails closed when the result counts other events than the stream', async () => {
      const owner = fakeOwner([
        [accepted('run'), terminal('run', 1), completed],
      ]);
      const { sink, events } = recordingSink();
      const forward = route(owner, new Map([['run', sink]]));
      const running = forward.run(params('run'), context());
      await until(() => events.length === 2);
      owner.settleRun({ turnRunId: 'run', status: 'completed', eventCount: 3 });
      await expect(running).rejects.toMatchObject({
        payload: { kind: 'capability_unavailable' },
      });
    });

    it('retries an open that raced the run registration, but never after a frame', async () => {
      const notFound = clientError('worker.agent.runNotFound');
      const owner = fakeOwner([
        notFound,
        [accepted('run'), terminal('run', 1), completed],
      ]);
      const { sink, events } = recordingSink();
      const forward = route(owner, new Map([['run', sink]]));
      const running = forward.run(params('run'), context());
      await until(() => events.length === 2);
      owner.settleRun({ turnRunId: 'run', status: 'completed', eventCount: 2 });
      await expect(running).resolves.toMatchObject({ eventCount: 2 });
      expect(owner.opens).toHaveLength(2);

      const late = fakeOwner([
        [
          accepted('late'),
          { kind: 'end', outcome: 'error', error: notFound.payload },
        ],
        [terminal('late', 1), completed],
      ]);
      const lateForward = route(
        late,
        new Map([['late', recordingSink().sink]]),
      );
      await expect(
        lateForward.run(params('late'), context()),
      ).rejects.toMatchObject({
        payload: { code: 'worker.agent.runNotFound' },
      });
      expect(late.opens).toHaveLength(1);
    });

    it('keeps the daemon refusal code and stops retrying once the instruction settled', async () => {
      const notFound = clientError('worker.agent.runNotFound');
      const owner = fakeOwner(Array.from({ length: 60 }, () => notFound));
      const forward = route(owner, new Map([['run', recordingSink().sink]]));
      const running = forward.run(params('run'), context());
      await until(() => owner.instructions.length === 1);
      owner.settleRun(
        clientError('worker.agent.runLaunchUnavailable', 'failed_precondition'),
        true,
      );
      await expect(running).rejects.toBeInstanceOf(CanopyOperationError);
      await expect(running).rejects.toMatchObject({
        payload: { code: 'worker.agent.runLaunchUnavailable' },
      });
      expect(owner.opens.length).toBeLessThan(60);
    });

    it('keeps an unconfirmed outcome as the daemon answered it', async () => {
      const owner = fakeOwner([[accepted('run')]]);
      const { sink, events } = recordingSink();
      const forward = route(owner, new Map([['run', sink]]));
      const running = forward.run(params('run'), context());
      await until(() => events.length === 1);
      owner.settleRun(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'The turn outcome could not be confirmed.',
          retry: { kind: 'never' },
        }),
        true,
      );
      await expect(running).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          message: 'The turn outcome could not be confirmed.',
        },
      });
    });

    it("answers a host-lost run with the daemon's failed result, not the stream's runNotFound", async () => {
      const notFound = clientError('worker.agent.runNotFound');
      const lostAnswer = {
        turnRunId: 'run',
        eventCount: 1,
        status: 'failed',
        error: {
          code: 'worker.agent.turnFailed',
          message: 'The agent host ended.',
        },
      };
      // The daemon closes the stream before the instruction answers.
      const owner = fakeOwner([
        [
          accepted('run'),
          { kind: 'end', outcome: 'error', error: notFound.payload },
        ],
      ]);
      const { sink, events } = recordingSink();
      const forward = route(owner, new Map([['run', sink]]));
      const running = forward.run(params('run'), context());
      await owner.streamClosed;
      expect(events).toHaveLength(1);
      owner.settleRun(lostAnswer);
      await expect(running).resolves.toEqual(lostAnswer);

      // Near miss: a lost answer counting other events stays fail-closed.
      const miscounted = fakeOwner([
        [
          accepted('miscounted'),
          { kind: 'end', outcome: 'error', error: notFound.payload },
        ],
      ]);
      const counted = recordingSink();
      const next = route(miscounted, new Map([['miscounted', counted.sink]]));
      const failing = next.run(params('miscounted'), context());
      await miscounted.streamClosed;
      expect(counted.events).toHaveLength(1);
      miscounted.settleRun({
        ...lostAnswer,
        turnRunId: 'miscounted',
        eventCount: 2,
      });
      await expect(failing).rejects.toMatchObject({
        payload: { code: 'worker.agent.runNotFound' },
      });
    });

    it('refuses a duplicate dispatch of a live run and keeps its routing entry', async () => {
      const owner = fakeOwner([[accepted('run')]]);
      const { sink, events } = recordingSink();
      const forward = route(owner, new Map([['run', sink]]));
      const running = forward.run(params('run'), context());
      await until(() => events.length === 1);
      await expect(
        forward.run(params('run'), context('again')),
      ).rejects.toMatchObject({
        payload: { code: 'worker.agent.runLaunchUnavailable' },
      });
      expect(forward.ownsLiveRun('run')).toBe(true);
      expect(
        owner.instructions.filter(
          ({ name }) => name === 'worker.agent.turn.run',
        ),
      ).toHaveLength(1);
      owner.settleRun(
        clientError('worker.agent.turnCancelled', 'cancelled'),
        true,
      );
      await expect(running).rejects.toMatchObject({
        payload: { code: 'worker.agent.turnCancelled' },
      });
    });

    it('maps a transport failure to an unavailable route', async () => {
      const owner = fakeOwner([]);
      const forward = daemonAgentTurnInstructions(() => null, {
        mainOwnsRun: () => Promise.resolve(false),
        owner: () => Promise.reject(new Error('socket closed')),
        platform: () => 'linux',
      });
      await expect(
        forward.control(
          { turnRunId: 'run', control: { kind: 'interrupt' } },
          context(),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      const unsupported = daemonAgentTurnInstructions(() => null, {
        mainOwnsRun: () => Promise.resolve(false),
        owner: () => Promise.resolve(owner.client),
        platform: () => null,
      });
      await expect(
        unsupported.steer(
          {
            turnRunId: 'run',
            attemptId: 'attempt',
            messageId: 'message',
            text: 'more',
          } as never,
          context(),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });
      expect(owner.instructions).toEqual([]);
    });

    it('keys a steer by its delivery attempt', async () => {
      const owner = fakeOwner([], {
        'worker.agent.turn.steer': { kind: 'accepted' },
      });
      const forward = route(owner, new Map());
      await forward.steer(
        { turnRunId: 'run', attemptId: 'attempt-7' } as never,
        context('other'),
      );
      expect(owner.instructions[0]).toMatchObject({
        name: 'worker.agent.turn.steer',
        options: { metadata: { idempotencyKey: 'attempt-7' } },
      });
    });

    describe('the production worker adapter (no loadRuns)', () => {
      it('forwards a daemon-admitted turn, and its Stop and steer while it runs, then stops forwarding', async () => {
        const owner = fakeOwner(
          [[accepted('admitted'), terminal('admitted', 1), completed]],
          {
            'worker.agent.turn.control': {
              kind: 'stop',
              outcome: 'stop_requested',
            },
          },
        );
        const { sink, events } = recordingSink();
        const adapter = createWorkerAgentAdapter({
          sinkFor: (id) => (id === 'admitted' ? sink : null),
          daemonTurns: {
            owner: () => Promise.resolve(owner.client),
            platform: () => 'win32',
            retryDelayMs: 1,
          },
        });
        const running = adapter.instructions['worker.agent.turn.run'](
          params('admitted'),
          context('turn'),
        );
        await until(() => events.length === 2);
        await expect(
          adapter.instructions['worker.agent.turn.control'](
            {
              turnRunId: 'admitted',
              control: { kind: 'stop', userMessageId: 'message' },
            },
            context('stop'),
          ),
        ).resolves.toEqual({ kind: 'stop', outcome: 'stop_requested' });
        owner.settleRun({
          turnRunId: 'admitted',
          status: 'completed',
          eventCount: 2,
        });
        await expect(running).resolves.toMatchObject({ status: 'completed' });
        expect(owner.instructions.map(({ name }) => name)).toEqual([
          'worker.agent.turn.run',
          'worker.agent.turn.control',
        ]);
        // Settled: the run is no longer the daemon's to control from here.
        await expect(
          adapter.instructions['worker.agent.turn.control'](
            {
              turnRunId: 'admitted',
              control: { kind: 'stop', userMessageId: 'message' },
            },
            context('stop-again'),
          ),
        ).rejects.toMatchObject({
          payload: { code: 'worker.agent.runNotFound' },
        });
        expect(owner.instructions).toHaveLength(2);
      });

      it('keeps a turn without a daemon receipt on main and never reaches the daemon', async () => {
        const owner = fakeOwner([]);
        const adapter = createWorkerAgentAdapter({
          sinkFor: () => recordingSink().sink,
          daemonTurns: {
            owner: () => Promise.resolve(owner.client),
            platform: () => 'darwin',
          },
        });
        // Nothing staged under this id: main's own worker refuses it, typed.
        await expect(
          adapter.instructions['worker.agent.turn.run'](
            params('local', { admission: undefined }),
            context('local'),
          ),
        ).rejects.toMatchObject({
          payload: { code: 'worker.agent.runLaunchUnavailable' },
        });
        await expect(
          adapter.instructions['worker.agent.turn.control'](
            {
              turnRunId: 'local',
              control: { kind: 'stop', userMessageId: 'message' },
            },
            context('local-stop'),
          ),
        ).rejects.toMatchObject({
          payload: { code: 'worker.agent.runNotFound' },
        });
        expect(owner.instructions).toEqual([]);
        expect(owner.opens).toEqual([]);
      });
    });
  });
}
