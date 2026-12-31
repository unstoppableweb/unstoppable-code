import type { CanopyFramedConnection } from '@canopy/core-transport/types';
import {
  CANOPY_ERROR_KINDS,
  CORE_TRANSPORT_INSTRUCTION_DEFINITIONS,
  type CanopyErrorPayload,
  type CoreRuntimeInitializeResult,
} from '@canopy/protocol/canopy-core';

import { CanopyClientError, createCanopyClient } from '../index';
import type { CanopyClient, CanopyClientStreamFrame } from '../types';
import {
  CANONICAL_DEFINITIONS,
  CanonicalCoreError,
  canonicalInitializeResult,
  serveCanonicalCore,
  subscriptionIdFor,
  type CanonicalCoreServer,
  type CanonicalHandlers,
} from './fixtures/canonical-core';

type Client = CanopyClient<
  typeof CANONICAL_DEFINITIONS.queries,
  typeof CANONICAL_DEFINITIONS.instructions,
  typeof CANONICAL_DEFINITIONS.streams
>;
type Frame = CanopyClientStreamFrame<{ tick: number }, unknown>;

export interface CanopyClientConformancePair {
  readonly client: CanopyFramedConnection;
  readonly server: CanopyFramedConnection;
  close(): Promise<void>;
}

const MiB = 1024 * 1024;
const HOLD = { count: 0, hold: true };
const base = canonicalInitializeResult();
const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));
const soon = (ms: number): string => new Date(Date.now() + ms).toISOString();

function within<T>(promise: Promise<T>): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => {
    timer = setTimeout(resolve, 1_000, 'timeout');
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export async function rejection(
  promise: Promise<unknown>,
): Promise<CanopyErrorPayload> {
  const error = await promise.then(
    () => null,
    (reason: unknown) => reason,
  );
  if (!(error instanceof CanopyClientError))
    throw new Error(`Expected a CanopyClientError, got ${String(error)}`);
  return error.payload;
}

async function drain<T>(frames: AsyncIterable<T>): Promise<T[]> {
  const collected: T[] = [];
  const done = await within(
    (async (): Promise<void> => {
      for await (const frame of frames) collected.push(frame);
    })(),
  );
  if (done === 'timeout') throw new Error('The stream did not end.');
  return collected;
}

const refusal = (
  kind: CanopyErrorPayload['kind'],
  message: string,
): CanopyErrorPayload => ({ kind, message, retry: { kind: 'never' } });
const cursor = (
  sequence: number,
  daemonEpoch = 'epoch-1',
): Frame['cursor'] => ({ daemonEpoch, sequence });
const item = (sequence: number, tick: number, epoch?: string): Frame => ({
  kind: 'item',
  cursor: cursor(sequence, epoch),
  item: { tick },
});
const completed = (sequence: number, epoch?: string): Frame => ({
  kind: 'end',
  cursor: cursor(sequence, epoch),
  outcome: 'completed',
  error: null,
});
const ticksOf = (frames: readonly Frame[]): (number | string)[] =>
  frames.map((frame) =>
    frame.kind === 'item' ? frame.item.tick : frame.outcome,
  );
const overflow = {
  kind: 'end',
  outcome: 'error',
  error: {
    kind: 'resource_exhausted',
    retry: { kind: 'after_refresh', resource: 'stream' },
  },
};

const echo: CanonicalHandlers = {
  'core.test.echo': ({ text }) => ({ text, length: String(text).length }),
  'core.test.record': ({ value, label }) => ({
    recorded: value,
    label: label ?? 'none',
  }),
};

export function describeCanopyClientConformance(
  name: string,
  createPair: () => Promise<CanopyClientConformancePair>,
): void {
  describe(`${name}: canonical client conformance`, () => {
    const pairs: CanopyClientConformancePair[] = [];
    const cores: CanonicalCoreServer[] = [];
    const holds: (() => void)[] = [];
    const release = (): void => holds.splice(0).forEach((resume) => resume());
    const held = (): Promise<void> =>
      new Promise((resolve) => holds.push(resolve));
    const silent: CanonicalHandlers = {
      'core.test.echo': () => held().then(() => ({ text: '', length: 0 })),
      'core.test.record': () => held().then(() => ({ recorded: 0, label: '' })),
    };
    afterEach(async () => {
      const closed = await within(
        Promise.all(pairs.splice(0).map((pair) => pair.close())),
      );
      release();
      const done = await within(
        Promise.all(cores.splice(0).map((core) => core.done)),
      );
      expect([closed, done]).not.toContain('timeout');
    });

    async function serve(
      handlers: CanonicalHandlers = {},
      initialize?: CoreRuntimeInitializeResult,
    ): Promise<{
      core: CanonicalCoreServer;
      connection: CanopyFramedConnection;
      server: CanopyFramedConnection;
    }> {
      const pair = await createPair();
      pairs.push(pair);
      const core = serveCanonicalCore(
        pair.server,
        { ...echo, ...handlers },
        { initialize },
      );
      cores.push(core);
      return { core, connection: pair.client, server: pair.server };
    }
    const identify = {
      clientName: 'conformance',
      clientVersion: '1.0.0',
      definitions: CANONICAL_DEFINITIONS,
    };
    const connect = (
      connection: CanopyFramedConnection,
      signal?: AbortSignal,
    ): Promise<Client> =>
      createCanopyClient({ connection, signal, ...identify });
    async function open(
      handlers?: CanonicalHandlers,
      initialize?: CoreRuntimeInitializeResult,
      signal?: AbortSignal,
    ): Promise<Awaited<ReturnType<typeof serve>> & { client: Client }> {
      const served = await serve(handlers, initialize);
      return { ...served, client: await connect(served.connection, signal) };
    }
    async function received(
      core: CanonicalCoreServer,
      count: number,
    ): Promise<void> {
      for (let i = 0; i < 100 && core.requests.length < count; i += 1)
        await sleep(10);
      expect(core.requests.length).toBeGreaterThanOrEqual(count);
    }
    const ask = (
      client: Pick<Client, 'query'>,
      text = 'flush',
      options?: Parameters<Client['query']>[2],
    ): Promise<unknown> => client.query('core.test.echo', { text }, options);
    const record = (client: Client, idempotencyKey: string): Promise<unknown> =>
      client.instruction(
        'core.test.record',
        { value: 1 },
        { metadata: { idempotencyKey } },
      );
    const ticks = (
      client: Pick<Client, 'openStream'>,
      options?: Parameters<Client['openStream']>[2],
      params = HOLD,
    ): ReturnType<Client['openStream']> =>
      client.openStream('core.test.ticks', params, options);

    it('says which daemon it reached, and asks only for what that daemon offers', async () => {
      const { client, core, connection } = await open(
        {},
        {
          ...base,
          capabilities: { ...base.capabilities, streams: [] },
        },
      );
      expect(core.requests[0]?.params).toMatchObject({
        client: { name: 'conformance', protocolVersions: [1] },
      });
      expect(client.identity).toEqual({
        connectionId: connection.connectionId,
        authorityId: 'authority-1',
        runtimeId: 'runtime-1',
        hostId: 'host-1',
        daemonEpoch: 'epoch-1',
        profile: 'core+worker',
        buildVersion: '0.0.0-canonical',
        protocolVersion: 1,
      });
      if (client.manifest.operations instanceof Set)
        client.manifest.operations.add('core.test.hidden');
      const missing = { kind: 'capability_unavailable' };
      expect(
        await rejection(client.query('core.test.hidden', {})),
      ).toMatchObject(missing);
      expect(await rejection(ticks(client))).toMatchObject(missing);
      expect(core.requests).toHaveLength(1);

      const overstated = await open(
        {},
        {
          ...base,
          capabilities: {
            ...base.capabilities,
            operations: ['core.test.hidden'],
          },
        },
      );
      expect(
        await rejection(overstated.client.query('core.test.hidden', {})),
      ).toMatchObject(missing);
      expect(overstated.client.signal.aborted).toBe(false);
    });

    const revoked = refusal('unauthenticated', 'Token revoked.');
    const update: unknown = expect.stringMatching(
      /restart the daemon or update/i,
    );
    const buildVersion: unknown = expect.stringMatching(
      /runtime\.buildVersion/,
    );
    it.each<[string, () => unknown, object]>([
      [
        'refuses the sign-in',
        (): never => {
          throw new CanonicalCoreError(revoked);
        },
        revoked,
      ],
      [
        'is a newer major version',
        (): object => ({
          ...base,
          selectedProtocolVersion: 2,
          runtime: { ...base.runtime, protocolVersions: [2] },
        }),
        {
          kind: 'failed_precondition',
          code: 'core.runtime.invalidState',
          message: update,
        },
      ],
      [
        'does not say its version',
        (): object => ({
          ...base,
          runtime: { ...base.runtime, buildVersion: undefined },
        }),
        { kind: 'internal', message: buildVersion },
      ],
    ])(
      'closes the connection when the daemon %s',
      async (_case, answer, expected) => {
        const { connection } = await serve({
          'core.runtime.initialize': answer,
        });
        expect(await rejection(connect(connection))).toMatchObject(expected);
        expect(connection.signal.aborted).toBe(true);
      },
    );

    it('gives each caller its own answer, in whatever order they arrive', async () => {
      const replies = new Map<string, () => void>();
      const { client, core } = await open({
        'core.test.echo': async ({ text }) => {
          await new Promise<void>((resolve) => {
            holds.push(resolve);
            replies.set(String(text), resolve);
          });
          return { text, length: 1 };
        },
      });
      const order: unknown[] = [];
      const calls = ['slow', 'fast', 'x'.repeat(MiB)].map((text) =>
        ask(client, text).then((answer) => {
          order.push(text);
          expect(answer).toEqual({ text, length: 1 });
        }),
      );
      await received(core, 4);
      replies.get('fast')?.();
      expect(await within(calls[1] ?? held())).toBeUndefined();
      release();
      expect(await within(Promise.all(calls))).not.toBe('timeout');
      expect(order[0]).toBe('fast');
    });

    it('sends nothing for a bad, cancelled or expired request, and passes on what a good one says', async () => {
      const { client, core } = await open();
      const never = AbortSignal.abort();
      const bad: [() => Promise<unknown>, string][] = [
        [() => client.instruction('core.test.record', { value: 1 }), 'invalid'],
        [() => record(client, ''), 'invalid'],
        ...[ask, ticks].flatMap((call): [() => Promise<unknown>, string][] => {
          const send = (
            options: Parameters<Client['query']>[2],
          ): Promise<unknown> =>
            call === ask ? ask(client, 'a', options) : ticks(client, options);
          return [
            [() => send({ metadata: { deadlineAt: 'tomorrow' } }), 'invalid'],
            [() => send({ signal: never }), 'cancelled'],
            [
              (): Promise<unknown> =>
                send({ metadata: { deadlineAt: soon(-1_000) } }),
              'deadline',
            ],
          ];
        }),
        [() => ticks(client, {}, { ...HOLD, count: -1 }), 'invalid'],
      ];
      for (const [call, kind] of bad)
        expect((await rejection(call())).kind).toContain(kind);
      expect(core.requests).toHaveLength(1);

      expect(await record(client, 'key-1')).toEqual({
        recorded: 1,
        label: 'none',
      });
      const metadata = { deadlineAt: soon(60_000), traceparent: 'trace-1' };
      await ask(client, 'a', { metadata });
      expect(core.requests.slice(1).map(({ params }) => params)).toEqual([
        { value: 1, _meta: { idempotencyKey: 'key-1' } },
        { text: 'a', _meta: metadata },
      ]);
    });

    it('reports the error the daemon declared, and never trusts an undeclared one or a malformed answer', async () => {
      const declared: CanopyErrorPayload = {
        ...refusal('not_found', 'declared'),
        code: 'core.test.notFound',
      };
      const fail = (text: unknown): unknown => {
        const kind = CANOPY_ERROR_KINDS.find((known) => known === text);
        if (kind) throw new CanonicalCoreError(refusal(kind, 'from core'));
        if (text === 'declared') throw new CanonicalCoreError(declared);
        if (text === 'undeclared')
          throw new CanonicalCoreError({
            ...declared,
            code: 'core.other.missing',
          });
        return { subscriptionId: '' };
      };
      const { client, core } = await open({
        'core.test.echo': ({ text }) => fail(text),
        'core.test.ticks': ({ count }) =>
          count === 0
            ? undefined
            : fail(['declared', 'undeclared', ''][Number(count) - 1]),
      });
      for (const kind of CANOPY_ERROR_KINDS)
        expect(await rejection(ask(client, kind))).toEqual(
          refusal(kind, 'from core'),
        );
      const internal = { kind: 'internal', retry: { kind: 'never' } };
      for (const [index, text] of [
        'declared',
        'undeclared',
        'malformed',
      ].entries())
        for (const call of [
          (): Promise<unknown> => ask(client, text),
          (): Promise<unknown> =>
            ticks(client, {}, { ...HOLD, count: index + 1 }),
        ])
          expect(await rejection(call())).toMatchObject(
            text === 'declared' ? declared : internal,
          );
      const stream = await ticks(client);
      await core.emit(stream.openResult.subscriptionId, { tick: 'x' });
      expect(await drain(stream.frames)).toMatchObject([
        { kind: 'end', outcome: 'error', error: { kind: 'internal' } },
      ]);
      expect(client.signal.aborted).toBe(false);
    });

    it('gives up a cancelled or late call at once, and ignores its answer', async () => {
      const { client, core } = await open({
        'core.test.echo': async ({ text }) => {
          if (text !== 'flush') await held();
          return { text, length: 5 };
        },
        'core.test.ticks': () => held(),
      });
      const controller = new AbortController();
      const { signal } = controller;
      const metadata = { deadlineAt: soon(200) };
      const cancelled = [
        rejection(ask(client, 'a', { signal })),
        rejection(ticks(client, { signal })),
      ];
      const late = [
        rejection(ask(client, 'b', { metadata })),
        rejection(ticks(client, { metadata })),
      ];
      await received(core, 5);
      controller.abort();
      for (const call of cancelled)
        expect(await within(call)).toMatchObject({ kind: 'cancelled' });
      for (const call of late)
        expect(await within(call)).toMatchObject({
          kind: 'deadline_exceeded',
          retry: { kind: 'same_request' },
        });
      release();
      expect(await ask(client)).toEqual({ text: 'flush', length: 5 });
      for (const { id, method } of core.requests)
        if (method === 'core.test.ticks')
          await core.emit(subscriptionIdFor(id), { tick: 1 });
      expect(await ask(client)).toEqual({ text: 'flush', length: 5 });
      expect(client.signal.aborted).toBe(false);
    });

    it('stops connecting when the caller gives up', async () => {
      const controller = new AbortController();
      const { core, connection } = await serve({
        'core.runtime.initialize': () => held(),
      });
      const connecting = rejection(connect(connection, controller.signal));
      await received(core, 1);
      controller.abort();
      expect(await within(connecting)).toMatchObject({ kind: 'cancelled' });
      expect(connection.signal.aborted).toBe(true);
    });

    const expired = refusal('unauthenticated', 'Session token expired.');
    const updated: CanopyErrorPayload = {
      ...refusal('failed_precondition', 'The daemon was updated; reconnect.'),
      code: 'core.runtime.invalidState',
    };
    type Session = Awaited<ReturnType<typeof open>> & {
      controller: AbortController;
    };
    const dropped = { kind: 'unavailable' };
    const same = { ...dropped, retry: { kind: 'same_request' } };
    const keyed = { ...dropped, retry: { kind: 'same_idempotency_key' } };
    it.each<
      [
        string,
        (session: Session) => unknown,
        object,
        object,
        'error' | 'cancelled',
      ]
    >([
      [
        'the daemon goes away',
        ({ server }): unknown => server.close(),
        same,
        keyed,
        'error',
      ],
      [
        'the sign-in expires',
        ({ server }): unknown => server.close(expired),
        expired,
        expired,
        'error',
      ],
      [
        'the daemon is updated',
        ({ server }): unknown => server.close(updated),
        updated,
        updated,
        'error',
      ],
      [
        'the client closes',
        ({ client }): unknown => client.close(),
        refusal('cancelled', 'The client was closed.'),
        refusal('cancelled', 'The client was closed.'),
        'cancelled',
      ],
      [
        'the caller aborts',
        ({ controller }): unknown => controller.abort(),
        { kind: 'cancelled' },
        { kind: 'cancelled' },
        'cancelled',
      ],
    ])(
      'settles everything with the reason when %s, saying what is safe to repeat',
      async (_case, end, reason, keyedReason, outcome) => {
        const controller = new AbortController();
        const served = await open(silent, undefined, controller.signal);
        const { client, core, connection } = served;
        const stream = await ticks(client);
        await core.emit(stream.openResult.subscriptionId, { tick: 1 });
        const query = rejection(ask(client));
        const instruction = rejection(record(client, 'key-1'));
        await received(core, 4);
        await sleep(20);
        await end({ ...served, controller });
        expect(await within(query)).toMatchObject(reason);
        expect(await within(instruction)).toMatchObject(keyedReason);
        expect(await drain(stream.frames)).toMatchObject([
          item(1, 1),
          {
            kind: 'end',
            cursor: cursor(1),
            outcome,
            error: { kind: 'kind' in reason ? reason.kind : '' },
          },
        ]);
        expect(client.signal.aborted).toBe(true);
        expect(connection.signal.aborted).toBe(true);
        for (const later of [
          (): Promise<unknown> => ask(client),
          (): Promise<unknown> => record(client, 'key-2'),
          (): Promise<unknown> => ticks(client),
        ])
          expect(await rejection(later())).toMatchObject({
            kind: 'kind' in reason ? reason.kind : '',
          });
        expect(core.requests).toHaveLength(4);
      },
    );

    it('streams every item in order, also those sent before the stream was confirmed', async () => {
      const { client, core } = await open();
      const early = { early: 2, count: 1 };
      const stream = await client.openStream('core.test.ticks', early);
      expect(stream.requestId).toBe(String(core.requests[1]?.id));
      expect(stream.openResult).toEqual({
        subscriptionId: subscriptionIdFor(stream.requestId),
        acceptedCursor: null,
      });
      const all = [item(1, 0), item(2, 1), item(3, 2), completed(3)];
      expect(await drain(stream.frames)).toEqual(all);

      const pushed: Frame[] = [];
      const ended = new Promise<void>((resolve) => {
        void client.openStream('core.test.ticks', early, {
          onFrame: (frame) => {
            pushed.push(frame);
            if (frame.kind === 'end') resolve();
          },
        });
      });
      expect(await within(ended)).toBeUndefined();
      expect(ticksOf(pushed)).toEqual([0, 1, 2, 'completed']);
    });

    it('keeps what arrives while nobody listens, and survives a listener that throws', async () => {
      const { client, core } = await open();
      const stream = await ticks(client);
      const { subscriptionId } = stream.openResult;
      const first: Frame[] = [];
      const detach = stream.onFrame((frame) => first.push(frame));
      expect(await rejection(drain(stream.frames))).toMatchObject({
        kind: 'failed_precondition',
      });
      await core.emit(subscriptionId, { tick: 1 });
      await ask(client);
      detach();
      for (const tick of [2, 3]) await core.emit(subscriptionId, { tick });
      await ask(client);
      const second: Frame[] = [];
      stream.onFrame((frame) => {
        second.push(frame);
        throw new Error('listener failed');
      });
      await core.emit(subscriptionId, { tick: 4 });
      await core.end(subscriptionId);
      await ask(client);
      expect(ticksOf(first)).toEqual([1]);
      expect(ticksOf(second)).toEqual([2, 3, 4, 'completed']);
    });

    it('goes on after a reader stops early, until the stream is closed', async () => {
      const { client, core } = await open();
      const stream = await ticks(client);
      const { subscriptionId } = stream.openResult;
      for (const tick of [0, 1]) await core.emit(subscriptionId, { tick });
      for await (const frame of stream.frames) {
        expect(ticksOf([frame])).toEqual([0]);
        break;
      }
      await core.emit(subscriptionId, { tick: 2 });
      await ask(client);
      expect(
        await rejection(Promise.resolve().then(() => stream.onFrame(() => {}))),
      ).toMatchObject({ kind: 'failed_precondition' });
      const rest = stream.frames[Symbol.asyncIterator]();
      expect(await within(rest.next())).toMatchObject({ value: item(2, 1) });
      expect(await within(rest.next())).toMatchObject({ value: item(3, 2) });
      stream.close();
      await core.emit(subscriptionId, { tick: 3 });
      await ask(client);
      expect(await within(rest.next())).toMatchObject({
        value: {
          kind: 'end',
          cursor: cursor(3),
          outcome: 'cancelled',
          error: { kind: 'cancelled' },
        },
      });
      expect(await within(rest.next())).toMatchObject({ done: true });

      const resumed = await client.openStream('core.test.ticks', {
        ...HOLD,
        cursor: cursor(7),
      });
      expect(resumed.openResult.acceptedCursor).toEqual(cursor(7));
      resumed.close();
      expect(await drain(resumed.frames)).toMatchObject([
        { kind: 'end', cursor: cursor(7), outcome: 'cancelled' },
      ]);
      await sleep(50);
      await ask(client);
      expect(core.requests.map(({ method }) => method)).not.toContain(
        'core.events.unsubscribe',
      );
    });

    it('ends one stream when its caller cancels or its deadline passes', async () => {
      const { client } = await open();
      const controller = new AbortController();
      const cancelled = await ticks(client, { signal: controller.signal });
      const late = await ticks(client, {
        metadata: { deadlineAt: soon(500) },
      });
      controller.abort();
      expect(await drain(cancelled.frames)).toMatchObject([
        { outcome: 'cancelled', error: { kind: 'cancelled' } },
      ]);
      expect(await drain(late.frames)).toMatchObject([
        { outcome: 'error', error: { kind: 'deadline_exceeded' } },
      ]);
      expect(client.signal.aborted).toBe(false);
    });

    it.each([
      ['1024 items', 1_030, 0, 1_024],
      ['16 MiB', 3, 6 * MiB, 2],
    ])(
      'holds at most %s for a reader that stopped, without delaying anyone else',
      async (_case, count, bytes, kept) => {
        const { client, core } = await open();
        const stopped = await ticks(client);
        const seen: Frame[] = [];
        const other = await ticks(client, {
          onFrame: (frame) => seen.push(frame),
        });
        const pad = bytes ? 'x'.repeat(bytes) : undefined;
        for (let tick = 1; tick <= count; tick += 1)
          await core.emit(stopped.openResult.subscriptionId, { tick, pad });
        await core.emit(other.openResult.subscriptionId, { tick: 7 });
        await core.end(other.openResult.subscriptionId);
        expect(await ask(client)).toMatchObject({ text: 'flush' });
        expect(ticksOf(seen)).toEqual([7, 'completed']);
        const frames = await drain(stopped.frames);
        expect(ticksOf(frames)).toEqual([
          ...Array.from({ length: kept }, (_, index) => index + 1),
          'error',
        ]);
        expect(frames.at(-1)).toMatchObject({
          ...overflow,
          cursor: frames.at(-2)?.cursor,
        });
        expect(client.signal.aborted).toBe(false);
      },
    );

    it('tells the daemon once to forget each stream that ended, that it had no room for or that it never knew', async () => {
      const forgotten: unknown[] = [];
      const { core, connection, server } = await serve({
        'core.events.unsubscribe': ({ subscriptionId }) => {
          forgotten.push(subscriptionId);
          return { unsubscribed: false };
        },
      });
      const client = await createCanopyClient({
        connection,
        ...identify,
        definitions: {
          ...CANONICAL_DEFINITIONS,
          instructions: {
            ...CANONICAL_DEFINITIONS.instructions,
            'core.events.unsubscribe':
              CORE_TRANSPORT_INSTRUCTION_DEFINITIONS['core.events.unsubscribe'],
          },
        },
      });
      const settle = async (): Promise<void> => {
        await ask(client);
        await sleep(50);
        await ask(client);
      };
      const ended = await client.openStream('core.test.ticks', { count: 1 });
      await drain(ended.frames);
      await settle();
      expect(forgotten).toEqual([ended.openResult.subscriptionId]);

      const half = 'x'.repeat(8 * MiB - 2_500);
      for (let stream = 0; stream < 4; stream += 1) {
        const { subscriptionId } = (await ticks(client)).openResult;
        for (const tick of [1, 2])
          await core.emit(subscriptionId, { tick, pad: half });
      }
      await ask(client);
      const room = await rejection(
        Promise.all(Array.from({ length: 4 }, () => ticks(client))),
      );
      expect(room).toMatchObject({ kind: 'resource_exhausted' });
      await settle();
      const refused = subscriptionIdFor(
        core.requests
          .filter(({ method }) => method === 'core.test.ticks')
          .at(-1)?.id ?? '',
      );
      await core.end(refused);
      await settle();
      for (const [subscriptionId, outcome] of [
        ['sub-malformed', 'unknown'],
        [refused, 'completed'],
        ['sub-unknown', 'completed'],
        ['sub-unknown', 'completed'],
      ])
        await server.send({
          jsonrpc: '2.0',
          method: 'core.test.ticks.end',
          params: { subscriptionId, cursor: cursor(0), outcome, error: null },
        });
      await settle();
      expect(forgotten.filter((id) => id === refused)).toEqual([refused]);
      expect(forgotten.slice(-1)).toEqual(['sub-unknown']);
      expect(new Set(forgotten).size).toBe(forgotten.length);
      expect(forgotten).not.toContain('sub-malformed');
      expect(client.signal.aborted).toBe(false);
    }, 60_000);

    it('keeps two daemons apart, even when their streams share a name', async () => {
      const first = await open();
      const second = await open(
        {},
        {
          ...base,
          runtime: {
            ...base.runtime,
            runtimeId: 'runtime-2',
            daemonEpoch: 'epoch-2',
          },
        },
      );
      expect(
        [first, second].map(({ client }) => client.identity.runtimeId),
      ).toEqual(['runtime-1', 'runtime-2']);
      const lost = await ticks(first.client);
      const kept = await ticks(second.client);
      const { subscriptionId } = kept.openResult;
      expect(lost.openResult.subscriptionId).toBe(subscriptionId);
      await first.core.emit(subscriptionId, { tick: 1 });
      await second.core.emit(subscriptionId, { tick: 2 });
      await ask(first.client);
      first.server.close();
      expect(ticksOf(await drain(lost.frames))).toEqual([1, 'error']);
      await second.core.end(subscriptionId);
      expect(await drain(kept.frames)).toEqual([
        item(1, 2, 'epoch-2'),
        completed(1, 'epoch-2'),
      ]);
      expect(second.client.signal.aborted).toBe(false);
    });
  });
}
