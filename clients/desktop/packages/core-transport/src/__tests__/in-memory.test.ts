import { Buffer } from 'node:buffer';

import type {
  CanopyErrorPayload,
  CanopyJsonRpcMessage,
} from '@canopy/protocol/canopy-core';
import {
  CanopyErrorPayloadSchema,
  VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH,
} from '@canopy/protocol/canopy-core';
import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
} from 'node:crypto';
import { once } from 'node:events';
import { duplexPair } from 'node:stream';

import {
  CANOPY_DAEMON_SERVER_PROOF_LABEL,
  CANOPY_DESKTOP_PEER_PROOF_LABEL,
  CANOPY_OWNER_PROOF_LABEL,
  CanopyFrameDecoder,
  CanopyTransportError,
  createCanopyAuthProof,
  createCanopyDaemonServerProof,
  createCanopyFramedConnection,
  deriveVaultSeedKey,
  openVaultFamilySeed,
  sealVaultFamilySeed,
  VAULT_SEED_SEAL_LABEL,
  createInMemoryFramedPair,
  encodeCanopyChannelDataFrame,
  encodeCanopyJsonFrame,
  encodeCanopyJsonMessage,
  type CanopyByteChannel,
  type CanopyFramedConnection,
  type CanopyFramedPair,
} from '@canopy/core-transport';
import {
  migrationChannelDuplex,
  type MigrationByteChannel,
} from '@canopy/core-transport/node/migration-channel';
import {
  MIGRATION_RECORD_LABELS,
  MIGRATION_RECORD_MAX_BYTES,
  migrationChannelVersion,
  openMigrationChannel,
} from '@canopy/core-transport/node/migration-records';

const pairs: CanopyFramedPair[] = [];

async function pair(
  options?: Parameters<typeof createInMemoryFramedPair>[0],
): Promise<CanopyFramedPair> {
  const created = await createInMemoryFramedPair(options);
  pairs.push(created);
  return created;
}

afterEach(() => {
  for (const { client, server } of pairs.splice(0)) {
    client.close();
    server.close();
  }
});

function request(id: number): CanopyJsonRpcMessage {
  return {
    jsonrpc: '2.0',
    id,
    method: 'core.runtime.health.get',
    params: {},
  };
}

async function errorKind(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CanopyTransportError) return error.payload.kind;
    throw error;
  }
  throw new Error('Expected a rejection.');
}

async function errorPayload(
  promise: Promise<unknown>,
): Promise<CanopyErrorPayload> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof CanopyTransportError) return error.payload;
    throw error;
  }
  throw new Error('Expected a rejection.');
}

describe('in-memory framed pair', () => {
  it('authenticates both ends onto one connection id', async () => {
    const { client, server } = await pair();
    expect(client.connectionId).toBe(server.connectionId);
    expect(client.connectionId).not.toBe('');
  });

  it('delivers frames in order in both directions', async () => {
    const { client, server } = await pair();
    await Promise.all([1, 2, 3].map((id) => client.send(request(id))));
    await Promise.all([3, 2, 1].map((id) => server.send(request(id))));
    for (const id of [1, 2, 3])
      expect(await server.receive()).toMatchObject({ id });
    for (const id of [3, 2, 1])
      expect(await client.receive()).toMatchObject({ id });
  });

  describe('request deadline at write', () => {
    const deadlineAt = '2026-12-17T12:00:00.000Z';
    const deadline = Date.parse(deadlineAt);
    const withDeadline = (id: number, reply = ''): CanopyJsonRpcMessage => ({
      jsonrpc: '2.0',
      id,
      method: 'core.runtime.health.get',
      params: { reply, _meta: { deadlineAt } },
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('never writes a large request whose deadline passed while it was encoded', async () => {
      const { client, server } = await pair({
        maxFrameBytes: 1_024,
        maxMessageBytes: 128 * 1_024,
      });
      const message = withDeadline(1, 'r'.repeat(100_000));
      // A check before serialization would still see an on-time request.
      const stringify = jest.spyOn(JSON, 'stringify');
      jest
        .spyOn(Date, 'now')
        .mockImplementation(() =>
          stringify.mock.calls.some(([value]) => value === message)
            ? deadline + 5
            : deadline - 1,
        );
      expect(await errorPayload(client.send(message))).toEqual({
        kind: 'deadline_exceeded',
        message: 'The request deadline passed.',
        retry: { kind: 'same_request' },
      });
      // Nothing reached the peer and the connection stays open: the next
      // envelope the server reads is the one sent after the refusal.
      expect(client.signal.aborted).toBe(false);
      await client.send(request(2));
      expect(await server.receive()).toMatchObject({ id: 2 });
    });

    it('samples the clock after parsing the deadline', async () => {
      const { client } = await pair();
      const now = jest.spyOn(Date, 'now').mockReturnValue(deadline - 1);
      const parse = Date.parse;
      jest.spyOn(Date, 'parse').mockImplementation((value) => {
        const parsed = parse(value);
        if (value === deadlineAt) now.mockReturnValue(deadline);
        return parsed;
      });
      expect(await errorKind(client.send(withDeadline(1)))).toBe(
        'deadline_exceeded',
      );
    });

    it('writes an on-time request unchanged', async () => {
      const { client, server } = await pair();
      jest.spyOn(Date, 'now').mockReturnValue(deadline - 1);
      const message = withDeadline(1, 'on time');
      await client.send(message);
      expect(await server.receive()).toEqual(message);
    });

    it('treats the deadline instant itself as expired', async () => {
      const { client, server } = await pair();
      jest.spyOn(Date, 'now').mockReturnValue(deadline);
      expect(await errorKind(client.send(withDeadline(1)))).toBe(
        'deadline_exceeded',
      );
      // Server to client too: the check is not role-specific.
      expect(await errorKind(server.send(withDeadline(2)))).toBe(
        'deadline_exceeded',
      );
      await client.send(request(3));
      expect(await server.receive()).toMatchObject({ id: 3 });
    });

    it('leaves responses, notifications and undated requests alone', async () => {
      const { client, server } = await pair();
      jest.spyOn(Date, 'now').mockReturnValue(deadline + 60_000);
      const notification: CanopyJsonRpcMessage = {
        jsonrpc: '2.0',
        method: 'core.runtime.health.get',
        params: { _meta: { deadlineAt } },
      };
      await client.send(notification);
      await client.send(request(1));
      await server.send({ jsonrpc: '2.0', id: 1, result: {} });
      expect(await server.receive()).toEqual(notification);
      expect(await server.receive()).toMatchObject({ id: 1 });
      expect(await client.receive()).toEqual({
        jsonrpc: '2.0',
        id: 1,
        result: {},
      });
    });
  });

  it('propagates close and drains already-delivered frames first', async () => {
    const { client, server } = await pair();
    await client.send(request(1));
    client.close({
      kind: 'unavailable',
      message: 'Client shutting down.',
      retry: { kind: 'same_request' },
    });
    expect(await server.receive()).toMatchObject({ id: 1 });
    await expect(server.receive()).rejects.toMatchObject({
      payload: { message: 'Client shutting down.' },
    });
    expect(server.signal.aborted).toBe(true);
    expect(await errorKind(client.send(request(2)))).toBe('unavailable');
  });

  it('ends a pending receive when its abort signal fires', async () => {
    const { client } = await pair();
    const controller = new AbortController();
    const pending = client.receive({ signal: controller.signal });
    controller.abort();
    expect(await errorKind(pending)).toBe('cancelled');
    expect(client.signal.aborted).toBe(false);
  });

  it('answers a well-framed invalid envelope and keeps the connection', async () => {
    const { client, server, clientWire } = await pair();
    clientWire.write(encodeCanopyJsonFrame({ jsonrpc: '2.0', id: 9 }));
    expect(await client.receive()).toMatchObject({
      id: 9,
      error: { code: -32600, data: { kind: 'invalid_argument' } },
    });
    await client.send(request(10));
    expect(await server.receive()).toMatchObject({ id: 10 });
  });

  it('answers an envelope without jsonrpc or a binding type and stays open', async () => {
    const { client, server, clientWire } = await pair();
    for (const [id, frame] of [
      [9, { id: 9, method: 'core.runtime.health.get', params: {} }],
      [10, { type: 'nope', id: 10 }],
    ] as const) {
      clientWire.write(encodeCanopyJsonFrame(frame));
      expect(await client.receive()).toMatchObject({
        id,
        error: { code: -32600, data: { kind: 'invalid_argument' } },
      });
    }
    await client.send(request(11));
    expect(await server.receive()).toMatchObject({ id: 11 });
  });

  it('closes the connection on a frame over the cap', async () => {
    const { client, server, clientWire } = await pair({ maxFrameBytes: 1_024 });
    const big: CanopyJsonRpcMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: 'x'.repeat(2_048),
    };
    expect(await errorKind(server.send(big))).toBe('resource_exhausted');
    clientWire.write(Buffer.from([0, 0, 0x10, 0]));
    expect(await errorKind(server.receive())).toBe('resource_exhausted');
    expect(await errorKind(client.receive())).toBe('resource_exhausted');
  });

  it('carries a message over the frame cap in parts once the peer reassembles it', async () => {
    const { client, server } = await pair({
      maxFrameBytes: 1_024,
      maxMessageBytes: 64 * 1_024,
    });
    expect(server.maxMessageBytes).toBe(64 * 1_024);
    const big: CanopyJsonRpcMessage = {
      jsonrpc: '2.0',
      id: 1,
      result: 'ü'.repeat(20_000),
    };
    await server.send(big);
    await client.send(request(2));
    expect(await client.receive()).toEqual(big);
    expect(await server.receive()).toMatchObject({ id: 2 });
    // Over the peer's cap the send is refused and the connection stays open.
    expect(
      await errorKind(
        server.send({ jsonrpc: '2.0', id: 3, result: 'x'.repeat(70_000) }),
      ),
    ).toBe('resource_exhausted');
    await server.send(request(4));
    expect(await client.receive()).toMatchObject({ id: 4 });
  });

  it('joins no more than one frame of parts before the peer authenticates', async () => {
    const [clientWire, serverWire] = duplexPair();
    const accepting = createCanopyFramedConnection(serverWire, {
      role: 'server',
      auth: { secret: 'secret', dataRootHash: '0'.repeat(64) },
      maxFrameBytes: 1_024,
      maxMessageBytes: 64 * 1_024,
    });
    // Parts of an envelope larger than one frame, with no auth.response.
    clientWire.write(
      encodeCanopyJsonMessage(
        { jsonrpc: '2.0', id: 1, result: 'x'.repeat(4_096) },
        1_024,
        64 * 1_024,
      ),
    );
    expect(await errorKind(accepting)).toBe('resource_exhausted');
    clientWire.destroy();
  });

  it('splits only after the peer says how large a message it reassembles', async () => {
    const [clientWire, serverWire] = duplexPair();
    const auth = { secret: 'secret', dataRootHash: '0'.repeat(64) };
    const options = { maxFrameBytes: 1_024, maxMessageBytes: 64 * 1_024 };
    const [client, server] = await Promise.all([
      createCanopyFramedConnection(clientWire, {
        ...options,
        role: 'client',
        auth,
      }),
      createCanopyFramedConnection(serverWire, {
        ...options,
        role: 'server',
        auth,
      }),
    ]);
    try {
      const big: CanopyJsonRpcMessage = {
        jsonrpc: '2.0',
        id: 1,
        result: 'x'.repeat(4_096),
      };
      expect(await errorKind(server.send(big))).toBe('resource_exhausted');
      server.allowPeerMessageBytes?.(client.maxMessageBytes ?? 0);
      await server.send(big);
      expect(await client.receive()).toEqual(big);
    } finally {
      client.close();
      server.close();
    }
  });

  it('ignores bytes a peer keeps writing after a fatal frame', async () => {
    const { server, clientWire } = await pair({ maxFrameBytes: 1_024 });
    clientWire.write(Buffer.from([0, 0, 0x10, 0]));
    expect(await errorKind(server.receive())).toBe('resource_exhausted');
    for (let id = 0; id < 100; id += 1)
      clientWire.write(encodeCanopyJsonFrame(request(id)));
    expect(await errorKind(server.receive())).toBe('resource_exhausted');
  });

  it('holds frames from one large chunk until the bounded queue drains', async () => {
    const { server, clientWire } = await pair({ maxBufferedMessages: 2 });
    clientWire.write(
      Buffer.concat(
        Array.from({ length: 50 }, (_, id) =>
          encodeCanopyJsonFrame(request(id)),
        ),
      ),
    );
    for (let id = 0; id < 50; id += 1)
      expect(await server.receive()).toMatchObject({ id });
  });

  it('runs channel admission before notification and preserves the refusal payload', async () => {
    const { client, server } = await pair();
    const refusal: CanopyErrorPayload = {
      kind: 'permission_denied',
      message: 'The lease does not allow this channel.',
      details: { leaseId: 'lease-1' },
      retry: { kind: 'never' },
    };
    let notified = 0;
    server.onChannel(
      () => {
        notified += 1;
      },
      { admit: () => refusal },
    );
    server.onChannel(
      () => {
        notified += 1;
      },
      {
        admit: () => {
          throw new Error('admission hook failed');
        },
      },
    );
    expect(
      await errorPayload(
        client.openChannel({
          kind: 'pipeline.output',
          leaseId: 'lease-1',
          caps: { maxChunkBytes: 16, maxBufferedChunks: 2 },
        }),
      ),
    ).toEqual(refusal);
    expect(notified).toBe(0);

    const throwingPair = await pair();
    throwingPair.server.onChannel(
      () => {
        notified += 1;
      },
      {
        admit: () => {
          throw new Error('admission hook failed');
        },
      },
    );
    expect(
      await errorPayload(
        throwingPair.client.openChannel({
          kind: 'pipeline.output',
          leaseId: 'lease-1',
          caps: { maxChunkBytes: 16, maxBufferedChunks: 2 },
        }),
      ),
    ).toEqual({
      kind: 'internal',
      message: 'Channel admission failed.',
      retry: { kind: 'never' },
    });
    expect(notified).toBe(0);
  });

  it('unsubscribes the listener and its admission hook together', async () => {
    const { client, server } = await pair();
    let staleListenerCalls = 0;
    let liveListenerCalls = 0;
    const unsubscribe = server.onChannel(
      () => {
        staleListenerCalls += 1;
      },
      {
        admit: () => ({
          kind: 'permission_denied',
          message: 'Removed admission hook ran.',
          retry: { kind: 'never' },
        }),
      },
    );
    unsubscribe();
    server.onChannel(() => {
      liveListenerCalls += 1;
    });
    const channel = await client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'lease-1',
      caps: { maxChunkBytes: 16, maxBufferedChunks: 2 },
    });
    expect(channel.caps).toEqual({ maxChunkBytes: 16, maxBufferedChunks: 2 });
    expect(staleListenerCalls).toBe(0);
    expect(liveListenerCalls).toBe(1);
  });

  it('clamps channel caps to the negotiated bytes-in-flight budget', async () => {
    const cases: Array<{
      options: NonNullable<Parameters<typeof scriptedClient>[0]>;
      requested: { maxChunkBytes: number; maxBufferedChunks: number };
      expected: { maxChunkBytes: number; maxBufferedChunks: number };
    }> = [
      {
        options: {
          maxChannelChunkBytes: 8,
          maxChannelBufferedChunks: 8,
          maxChannelBufferedBytes: 40,
        },
        requested: { maxChunkBytes: 8, maxBufferedChunks: 8 },
        // floor(40 / 8) = 5 chunks fit the byte budget.
        expected: { maxChunkBytes: 8, maxBufferedChunks: 5 },
      },
      {
        options: {
          maxChannelChunkBytes: 100,
          maxChannelBufferedChunks: 10,
          maxChannelBufferedBytes: 40,
        },
        requested: { maxChunkBytes: 100, maxBufferedChunks: 10 },
        // The chunk cap clamps to the 40-byte budget, leaving one chunk.
        expected: { maxChunkBytes: 40, maxBufferedChunks: 1 },
      },
      {
        options: {
          maxChannelChunkBytes: 16,
          maxChannelBufferedChunks: 4,
          maxChannelBufferedBytes: 50,
        },
        requested: { maxChunkBytes: 16, maxBufferedChunks: 4 },
        // floor(50 / 16) = 3 chunks fit the byte budget.
        expected: { maxChunkBytes: 16, maxBufferedChunks: 3 },
      },
      {
        options: { maxFrameBytes: 256, maxChannelBufferedBytes: 4_096 },
        requested: { maxChunkBytes: 4_096, maxBufferedChunks: 4 },
        // A 256-byte frame carries 256 - 66 bytes of channel data.
        expected: { maxChunkBytes: 190, maxBufferedChunks: 4 },
      },
    ];
    let index = 0;
    for (const { options, requested, expected } of cases) {
      const { server, clientWire, next } = await scriptedClient(options);
      let accept: (channel: CanopyByteChannel) => void = () => {};
      const accepted = new Promise<CanopyByteChannel>((resolve) => {
        accept = resolve;
      });
      server.onChannel(accept);
      const channelId = `budget${index}`;
      clientWire.write(
        encodeCanopyJsonFrame({
          type: 'channel.open',
          channelId,
          kind: 'pipeline.output',
          leaseId: 'lease-1',
          caps: requested,
        }),
      );
      const channel = await accepted;
      expect(channel.caps).toEqual(expected);
      expect(await next()).toMatchObject({
        type: 'channel.opened',
        channelId,
        caps: expected,
      });
      server.close();
      index += 1;
    }
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects maxBufferedMessages %p',
    async (maxBufferedMessages) => {
      expect(
        await errorKind(createInMemoryFramedPair({ maxBufferedMessages })),
      ).toBe('invalid_argument');
    },
  );

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects maxChannelBufferedBytes %p',
    async (maxChannelBufferedBytes) => {
      const [wire] = duplexPair();
      expect(
        await errorKind(
          createCanopyFramedConnection(wire, {
            role: 'server',
            auth: { secret: 'scripted', dataRootHash: DATA_ROOT },
            maxChannelBufferedBytes,
          }),
        ),
      ).toBe('invalid_argument');
      wire.destroy();
    },
  );

  it('rejects envelopes that are not JSON-safe and stays open', async () => {
    const { client, server } = await pair();
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    for (const result of [1n, cyclic, new Date(0), Number.NaN, new Map()])
      expect(
        await errorKind(client.send({ jsonrpc: '2.0', id: 1, result })),
      ).toBe('invalid_argument');
    await client.send(request(2));
    expect(await server.receive()).toMatchObject({ id: 2 });
  });

  it('clamps accepted channel caps and the channel count to local limits', async () => {
    const { client, server } = await pair();
    server.onChannel(() => {});
    const request = {
      kind: 'pipeline.output',
      leaseId: 'lease-1',
      caps: { maxChunkBytes: 4 * 1024 * 1024, maxBufferedChunks: 1_000 },
    };
    const first = await client.openChannel(request);
    expect(first.caps).toEqual({
      maxChunkBytes: 256 * 1024,
      maxBufferedChunks: 16,
    });
    for (let index = 1; index < 16; index += 1)
      await client.openChannel(request);
    expect(await errorKind(client.openChannel(request))).toBe(
      'resource_exhausted',
    );
  });

  it('drops a peer that floods malformed envelopes without reading replies', async () => {
    const { server, clientWire } = await pair({ maxBufferedMessages: 1 });
    const invalid = encodeCanopyJsonFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'x',
    });
    clientWire.write(
      Buffer.concat(Array.from({ length: 5_000 }, () => invalid)),
    );
    expect(await errorKind(server.receive())).toBe('resource_exhausted');
  });

  it('keeps a reading peer connected through a burst of error replies', async () => {
    const { client, clientWire } = await pair();
    clientWire.write(
      Buffer.concat(
        Array.from({ length: 40 }, (_, id) =>
          encodeCanopyJsonFrame({ jsonrpc: '2.0', id, method: 'x' }),
        ),
      ),
    );
    for (let id = 0; id < 40; id += 1)
      expect(await client.receive()).toMatchObject({
        id,
        error: { code: -32600 },
      });
    expect(client.signal.aborted).toBe(false);
  });

  it('stops reading once queued envelopes exceed the byte budget', async () => {
    const { client, server } = await pair({ maxBufferedBytes: 64 * 1024 });
    const payload = 'b'.repeat(32 * 1024);
    let sent = 0;
    const sending = (async (): Promise<void> => {
      for (let id = 1; id <= 20; id += 1) {
        await client.send({ jsonrpc: '2.0', id, result: payload });
        sent = id;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toBeLessThan(20);
    for (let id = 1; id <= 20; id += 1)
      expect(await server.receive()).toMatchObject({ id });
    await sending;
  });

  it('fails closed on a wrong secret or a foreign data root', async () => {
    expect(
      await errorKind(createInMemoryFramedPair({ clientSecret: 'x' })),
    ).toBe('unauthenticated');
    expect(
      await errorKind(
        createInMemoryFramedPair({ clientDataRootHash: 'f'.repeat(64) }),
      ),
    ).toBe('failed_precondition');
  });

  it.each([
    ['an empty string', ''],
    ['an empty byte array', new Uint8Array(0)],
  ])('rejects %s as the secret before any I/O', async (_label, secret) => {
    const [wire] = duplexPair();
    const written: unknown[] = [];
    wire.on('data', (chunk) => written.push(chunk));
    expect(
      await errorKind(
        createCanopyFramedConnection(wire, {
          role: 'server',
          auth: { secret, dataRootHash: '0'.repeat(64) },
          handshakeTimeoutMs: 50,
        }),
      ),
    ).toBe('invalid_argument');
    expect(written).toEqual([]);
    expect(await errorKind(createInMemoryFramedPair({ secret: '' }))).toBe(
      'invalid_argument',
    );
  });

  it('fails pair setup promptly when one side rejects its options', async () => {
    const started = Date.now();
    expect(
      await errorKind(createInMemoryFramedPair({ clientDataRootHash: 'x' })),
    ).toBe('invalid_argument');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('stops reading at the buffer bound and resumes as frames drain', async () => {
    const { client, server } = await pair({ maxBufferedMessages: 2 });
    const payload = 'y'.repeat(32 * 1024);
    let sent = 0;
    const sending = (async (): Promise<void> => {
      for (let id = 1; id <= 20; id += 1) {
        await client.send({ jsonrpc: '2.0', id, result: payload });
        sent = id;
      }
    })();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(sent).toBeLessThan(20);
    for (let id = 1; id <= 20; id += 1)
      expect(await server.receive()).toMatchObject({ id });
    await sending;
    expect(sent).toBe(20);
  });

  it('negotiates byte channels and enforces their caps', async () => {
    const { client, server } = await pair();
    await expect(
      client.openChannel({
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps: { maxChunkBytes: 16, maxBufferedChunks: 4 },
      }),
    ).rejects.toMatchObject({ payload: { kind: 'capability_unavailable' } });

    const accepted = new Promise<Uint8Array | null>((resolve) =>
      server.onChannel((channel) => {
        expect(channel).toMatchObject({
          kind: 'pipeline.output',
          leaseId: 'lease-1',
        });
        void channel.read().then(resolve);
      }),
    );
    const channel = await client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'lease-1',
      caps: { maxChunkBytes: 16, maxBufferedChunks: 4 },
    });
    await channel.write(Uint8Array.of(1, 2, 3));
    expect(await accepted).toEqual(Uint8Array.of(1, 2, 3));
    const oversizeError = await errorPayload(channel.write(new Uint8Array(17)));
    expect(CanopyErrorPayloadSchema.parse(oversizeError)).toEqual(
      oversizeError,
    );
    expect(oversizeError).toMatchObject({
      kind: 'resource_exhausted',
      message:
        'Chunk exceeds the channel cap of 16 bytes; split writes to at most 16 bytes.',
      details: { maxChunkBytes: 16 },
      retry: { kind: 'never' },
    });
    expect(channel.signal.aborted).toBe(false);
    channel.close();
    expect(await channel.read()).toBeNull();
  });

  it('returns credit at half-window consumption, including waiting readers', async () => {
    const { server, clientWire, next } = await scriptedClient();
    let accept: (channel: CanopyByteChannel) => void = () => {};
    const accepted = new Promise<CanopyByteChannel>((resolve) => {
      accept = resolve;
    });
    server.onChannel(accept);
    const channelId = 'creditCoalescing';
    const caps = { maxChunkBytes: 32, maxBufferedChunks: 4 };
    clientWire.write(
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId,
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps,
      }),
    );
    const channel = await accepted;
    expect(await next()).toMatchObject({
      type: 'channel.opened',
      channelId,
      caps,
    });
    clientWire.write(
      Buffer.concat(
        [1, 2, 3, 4].map((value) =>
          encodeCanopyChannelDataFrame(channelId, Uint8Array.of(value)),
        ),
      ),
    );
    expect(await channel.read()).toEqual(Uint8Array.of(1));
    expect(await channel.read()).toEqual(Uint8Array.of(2));
    expect(await next()).toEqual({
      type: 'channel.credit',
      channelId,
      chunks: 2,
    });
    expect(await channel.read()).toEqual(Uint8Array.of(3));
    expect(await channel.read()).toEqual(Uint8Array.of(4));
    expect(await next()).toEqual({
      type: 'channel.credit',
      channelId,
      chunks: 2,
    });
    server.close();
  });

  it('refuses a chunk past the credit the peer holds while credit is batched', async () => {
    const { server, clientWire, next } = await scriptedClient();
    let accept: (channel: CanopyByteChannel) => void = () => {};
    const accepted = new Promise<CanopyByteChannel>((resolve) => {
      accept = resolve;
    });
    server.onChannel(accept);
    const channelId = 'batchedCredit';
    const caps = { maxChunkBytes: 32, maxBufferedChunks: 4 };
    clientWire.write(
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId,
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps,
      }),
    );
    const channel = await accepted;
    await next();
    clientWire.write(
      Buffer.concat(
        [1, 2, 3, 4].map((value) =>
          encodeCanopyChannelDataFrame(channelId, Uint8Array.of(value)),
        ),
      ),
    );
    // One read is below the half-window batch, so no credit goes back.
    expect(await channel.read()).toEqual(Uint8Array.of(1));
    clientWire.write(encodeCanopyChannelDataFrame(channelId, Uint8Array.of(5)));
    expect(await next()).toMatchObject({
      type: 'channel.close',
      channelId,
      error: {
        kind: 'resource_exhausted',
        message: 'The peer exceeded the channel credit window of 4 chunks.',
        details: { maxBufferedChunks: 4 },
      },
    });
    for (const value of [2, 3, 4])
      expect(await channel.read()).toEqual(Uint8Array.of(value));
    expect(await channel.read()).toBeNull();
    expect(server.signal.aborted).toBe(false);
    server.close();
  });

  it('credits chunks delivered directly to waiting readers', async () => {
    const { server, clientWire, next } = await scriptedClient();
    let accept: (channel: CanopyByteChannel) => void = () => {};
    const accepted = new Promise<CanopyByteChannel>((resolve) => {
      accept = resolve;
    });
    server.onChannel(accept);
    const channelId = 'directReader';
    const caps = { maxChunkBytes: 32, maxBufferedChunks: 4 };
    clientWire.write(
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId,
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps,
      }),
    );
    const channel = await accepted;
    await next();
    const firstRead = channel.read();
    const secondRead = channel.read();
    clientWire.write(
      Buffer.concat(
        [1, 2].map((value) =>
          encodeCanopyChannelDataFrame(channelId, Uint8Array.of(value)),
        ),
      ),
    );
    expect(await firstRead).toEqual(Uint8Array.of(1));
    expect(await secondRead).toEqual(Uint8Array.of(2));
    expect(await next()).toEqual({
      type: 'channel.credit',
      channelId,
      chunks: 2,
    });
    server.close();
  });

  it('reserves concurrent writes within the credit window', async () => {
    const { client, next, write, channelDataCount } = await scriptedServer();
    const caps = { maxChunkBytes: 32, maxBufferedChunks: 3 };
    const opening = client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'l',
      caps,
    });
    const channelId = channelIdOf(await next());
    write(encodeCanopyJsonFrame({ type: 'channel.opened', channelId, caps }));
    const channel = await opening;
    let settled = 0;
    const writes = [1, 2, 3, 4, 5].map((value) =>
      channel.write(Uint8Array.of(value)).then(() => {
        settled += 1;
      }),
    );
    for (const value of [1, 2, 3]) {
      const frame = await next();
      expect(frame).toMatchObject({ type: 'channel.data', channelId });
      if ('bytes' in frame) expect(frame.bytes).toEqual(Uint8Array.of(value));
    }
    for (let turn = 0; turn < 20; turn += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(channelDataCount()).toBe(3);
    expect(settled).toBe(3);
    write(
      encodeCanopyJsonFrame({ type: 'channel.credit', channelId, chunks: 2 }),
    );
    await Promise.all(writes);
    for (const value of [4, 5]) {
      const frame = await next();
      expect(frame).toMatchObject({ type: 'channel.data', channelId });
      if ('bytes' in frame) expect(frame.bytes).toEqual(Uint8Array.of(value));
    }
    client.close();
  });

  it('allows a one-chunk window to advance after one read', async () => {
    const { client, server } = await pair();
    let accept: (channel: CanopyByteChannel) => void = () => {};
    const accepted = new Promise<CanopyByteChannel>((resolve) => {
      accept = resolve;
    });
    server.onChannel(accept);
    const channel = await client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'lease-1',
      caps: { maxChunkBytes: 16, maxBufferedChunks: 1 },
    });
    const reader = await accepted;
    await channel.write(Uint8Array.of(1));
    let secondSettled = false;
    const secondWrite = channel.write(Uint8Array.of(2));
    void secondWrite.then(
      () => {
        secondSettled = true;
      },
      () => {
        secondSettled = true;
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(secondSettled).toBe(false);
    expect(await reader.read()).toEqual(Uint8Array.of(1));
    await secondWrite;
    expect(await reader.read()).toEqual(Uint8Array.of(2));
  });

  it('ignores unknown channel credit and interleaves credit with JSON-RPC traffic', async () => {
    const { client, next, write } = await scriptedServer();
    const caps = { maxChunkBytes: 32, maxBufferedChunks: 1 };
    const opening = client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'l',
      caps,
    });
    const channelId = channelIdOf(await next());
    write(encodeCanopyJsonFrame({ type: 'channel.opened', channelId, caps }));
    const channel = await opening;
    await channel.write(Uint8Array.of(1));
    expect(await next()).toMatchObject({ type: 'channel.data' });
    const waitingWrite = channel.write(Uint8Array.of(2));
    write(
      encodeCanopyJsonFrame({
        type: 'channel.credit',
        channelId: 'unknownChannel',
        chunks: 1,
      }),
      encodeCanopyJsonFrame({
        jsonrpc: '2.0',
        method: 'core.runtime.events.item',
        params: { n: 1 },
      }),
      encodeCanopyJsonFrame({ type: 'channel.credit', channelId, chunks: 1 }),
    );
    expect(await client.receive()).toMatchObject({ params: { n: 1 } });
    await waitingWrite;
    expect(await next()).toMatchObject({ type: 'channel.data' });
    expect(client.signal.aborted).toBe(false);
    client.close();
  });

  it('closes a channel when credit exceeds the negotiated window', async () => {
    const { client, next, write } = await scriptedServer();
    const caps = { maxChunkBytes: 32, maxBufferedChunks: 2 };
    const opening = client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'l',
      caps,
    });
    const channelId = channelIdOf(await next());
    write(encodeCanopyJsonFrame({ type: 'channel.opened', channelId, caps }));
    const channel = await opening;
    write(
      encodeCanopyJsonFrame({ type: 'channel.credit', channelId, chunks: 1 }),
    );
    const error = {
      kind: 'invalid_argument',
      message: 'Channel credit exceeds the negotiated window.',
      retry: { kind: 'never' },
    };
    expect(await next()).toMatchObject({
      type: 'channel.close',
      channelId,
      error,
    });
    expect(await errorPayload(channel.write(Uint8Array.of(1)))).toEqual(error);
    expect(client.signal.aborted).toBe(false);
    client.close();
  });

  it('refuses credit for chunks not yet sent, even back to back', async () => {
    const { client, next, write, channelDataCount } = await scriptedServer();
    const caps = { maxChunkBytes: 32, maxBufferedChunks: 2 };
    const opening = client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'l',
      caps,
    });
    const channelId = channelIdOf(await next());
    write(encodeCanopyJsonFrame({ type: 'channel.opened', channelId, caps }));
    const channel = await opening;
    const writes = [1, 2, 3, 4, 5, 6].map((value) =>
      channel.write(Uint8Array.of(value)).catch(() => undefined),
    );
    await next();
    await next();
    const credit = encodeCanopyJsonFrame({
      type: 'channel.credit',
      channelId,
      chunks: 2,
    });
    // The second grant arrives before the writes the first one released.
    write(credit, credit);
    await Promise.all(writes);
    expect(channel.signal.aborted).toBe(true);
    expect(channelDataCount()).toBeLessThanOrEqual(4);
    client.close();
  });

  it('closes only the channel when its pending writer loses the lease', async () => {
    const { client, server } = await pair();
    const accepted: CanopyByteChannel[] = [];
    server.onChannel((channel) => accepted.push(channel));
    const caps = { maxChunkBytes: 16, maxBufferedChunks: 1 };
    const channel = await client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'lease-1',
      caps,
    });
    const reader = accepted.shift();
    expect(reader).toBeDefined();
    await channel.write(Uint8Array.of(1));
    const waitingWrite = channel.write(Uint8Array.of(2));
    const other = await client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'lease-2',
      caps,
    });
    const otherReader = accepted.shift();
    expect(otherReader).toBeDefined();
    const closeReason: CanopyErrorPayload = {
      kind: 'failed_precondition',
      message: 'Lease expired.',
      details: { leaseId: 'lease-1' },
      retry: { kind: 'never' },
    };
    reader?.close(closeReason);
    expect(await errorPayload(waitingWrite)).toEqual(closeReason);
    expect(await errorPayload(channel.write(Uint8Array.of(3)))).toEqual(
      closeReason,
    );
    await other.write(Uint8Array.of(4));
    expect(await otherReader?.read()).toEqual(Uint8Array.of(4));
    expect(client.signal.aborted).toBe(false);
    expect(server.signal.aborted).toBe(false);
  });

  it('rejects a channel write waiting for drain with the channel close payload', async () => {
    const { server, clientWire, next } = await scriptedClient({
      maxChannelChunkBytes: 1_000_000,
      maxChannelBufferedBytes: 1_000_000,
      maxChannelBufferedChunks: 1,
    });
    let accept: (channel: CanopyByteChannel) => void = () => {};
    const accepted = new Promise<CanopyByteChannel>((resolve) => {
      accept = resolve;
    });
    server.onChannel(accept);
    const channelId = 'drainClose';
    clientWire.write(
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId,
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps: { maxChunkBytes: 1_000_000, maxBufferedChunks: 1 },
      }),
    );
    const channel = await accepted;
    await next();
    clientWire.pause();
    const waitingWrite = channel.write(new Uint8Array(1_000_000));
    const closeReason: CanopyErrorPayload = {
      kind: 'failed_precondition',
      message: 'Writer revoked.',
      retry: { kind: 'never' },
    };
    channel.close(closeReason);
    expect(await errorPayload(waitingWrite)).toEqual(closeReason);
    expect(server.signal.aborted).toBe(false);
    clientWire.resume();
    server.close();
  });

  it('reports actionable details for inbound chunk caps and window overruns', async () => {
    const oversized = await scriptedClient();
    let acceptOversized: (channel: CanopyByteChannel) => void = () => {};
    const oversizedChannel = new Promise<CanopyByteChannel>((resolve) => {
      acceptOversized = resolve;
    });
    oversized.server.onChannel(acceptOversized);
    oversized.clientWire.write(
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId: 'overChunk',
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps: { maxChunkBytes: 4, maxBufferedChunks: 2 },
      }),
    );
    const oversizedReceiver = await oversizedChannel;
    await oversized.next();
    oversized.clientWire.write(
      encodeCanopyChannelDataFrame('overChunk', new Uint8Array(5)),
    );
    const chunkError = {
      kind: 'resource_exhausted',
      message: 'A chunk exceeded the negotiated maxChunkBytes of 4 bytes.',
      details: { maxChunkBytes: 4 },
      retry: { kind: 'never' },
    };
    expect(await oversized.next()).toMatchObject({
      type: 'channel.close',
      channelId: 'overChunk',
      error: chunkError,
    });
    expect(await oversizedReceiver.read()).toBeNull();
    expect(oversized.server.signal.aborted).toBe(false);
    oversized.server.close();

    const overrun = await scriptedClient();
    let acceptOverrun: (channel: CanopyByteChannel) => void = () => {};
    const overrunChannel = new Promise<CanopyByteChannel>((resolve) => {
      acceptOverrun = resolve;
    });
    overrun.server.onChannel(acceptOverrun);
    overrun.clientWire.write(
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId: 'overWindow',
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps: { maxChunkBytes: 4, maxBufferedChunks: 2 },
      }),
    );
    const overrunReceiver = await overrunChannel;
    await overrun.next();
    overrun.clientWire.write(
      Buffer.concat(
        [1, 2, 3].map((value) =>
          encodeCanopyChannelDataFrame('overWindow', Uint8Array.of(value)),
        ),
      ),
    );
    const windowError = {
      kind: 'resource_exhausted',
      message: 'The peer exceeded the channel credit window of 2 chunks.',
      details: { maxBufferedChunks: 2 },
      retry: { kind: 'never' },
    };
    expect(await overrun.next()).toMatchObject({
      type: 'channel.close',
      channelId: 'overWindow',
      error: windowError,
    });
    expect(await overrunReceiver.read()).toEqual(Uint8Array.of(1));
    expect(await overrunReceiver.read()).toEqual(Uint8Array.of(2));
    expect(await overrunReceiver.read()).toBeNull();
    expect(overrun.server.signal.aborted).toBe(false);
    overrun.server.close();
  });
});

const DATA_ROOT = '0'.repeat(64);

/**
 * A client connected to a scripted raw server, so a test controls exactly
 * which frames share one chunk.
 */
async function scriptedServer(
  maxFrameBytes?: number,
  afterAuthOk: Buffer[] = [],
): Promise<{
  client: CanopyFramedConnection;
  next: () => Promise<object>;
  write: (...frames: Buffer[]) => void;
  channelDataCount: () => number;
}> {
  const [clientWire, serverWire] = duplexPair();
  const decoder = new CanopyFrameDecoder();
  const frames: object[] = [];
  const waiters: ((frame: object) => void)[] = [];
  let channelDataCount = 0;
  serverWire.on('data', (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      if (frame.type === 'channel.data') channelDataCount += 1;
      const value = frame.type === 'json' ? frame.value : frame;
      const waiter = waiters.shift();
      if (waiter) waiter(value);
      else frames.push(value);
    }
  });
  const next = (): Promise<object> => {
    const frame = frames.shift();
    return frame
      ? Promise.resolve(frame)
      : new Promise((resolve) => waiters.push(resolve));
  };
  const write = (...chunks: Buffer[]): void => {
    serverWire.write(Buffer.concat(chunks));
  };
  const connecting = createCanopyFramedConnection(clientWire, {
    role: 'client',
    auth: { secret: 'scripted', dataRootHash: DATA_ROOT },
    maxFrameBytes,
  });
  write(
    encodeCanopyJsonFrame({
      type: 'auth.challenge',
      nonce: 'bm9uY2U',
      dataRootHash: DATA_ROOT,
    }),
  );
  await next();
  write(
    encodeCanopyJsonFrame({ type: 'auth.ok', connectionId: 'scripted' }),
    ...afterAuthOk,
  );
  const client = await connecting;
  return { client, next, write, channelDataCount: () => channelDataCount };
}

function channelIdOf(frame: object): string {
  if (!('channelId' in frame) || typeof frame.channelId !== 'string')
    throw new Error('Expected a channel frame.');
  return frame.channelId;
}

describe('framed connection over a scripted peer', () => {
  const caps = { maxChunkBytes: 512, maxBufferedChunks: 4 };

  it('delivers data and close that share a chunk with channel.opened', async () => {
    const { client, next, write } = await scriptedServer();
    const opening = client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'l',
      caps,
    });
    const channelId = channelIdOf(await next());
    write(
      encodeCanopyJsonFrame({ type: 'channel.opened', channelId, caps }),
      encodeCanopyChannelDataFrame(channelId, Uint8Array.of(4, 2)),
      encodeCanopyJsonFrame({ type: 'channel.close', channelId, error: null }),
    );
    const channel = await opening;
    expect(await channel.read()).toEqual(Uint8Array.of(4, 2));
    expect(await channel.read()).toBeNull();
    client.close();
  });

  it('finishes a channel whose connection closes in the same chunk', async () => {
    const { client, next, write } = await scriptedServer();
    const opening = client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'l',
      caps,
    });
    const channelId = channelIdOf(await next());
    write(
      encodeCanopyJsonFrame({ type: 'channel.opened', channelId, caps }),
      encodeCanopyJsonFrame({ type: 'connection.close', error: null }),
    );
    const channel = await opening;
    expect(await channel.read()).toBeNull();
    expect(channel.signal.aborted).toBe(true);
  });

  it.each([
    ['maxChunkBytes', { ...caps, maxChunkBytes: caps.maxChunkBytes + 1 }],
    [
      'maxBufferedChunks',
      { ...caps, maxBufferedChunks: caps.maxBufferedChunks + 1 },
    ],
  ])(
    'rejects the open and closes when channel.opened raises %s',
    async (_field, grantedCaps) => {
      const { client, next, write } = await scriptedServer();
      const opening = client.openChannel({
        kind: 'pipeline.output',
        leaseId: 'l',
        caps,
      });
      const channelId = channelIdOf(await next());
      write(
        encodeCanopyJsonFrame({
          type: 'channel.opened',
          channelId,
          caps: grantedCaps,
        }),
      );
      expect(await errorKind(opening)).toBe('invalid_argument');
      expect(client.signal.aborted).toBe(true);
    },
  );

  it('refuses an inbound open that reuses a pending outbound channel id', async () => {
    const { client, next, write } = await scriptedServer();
    const accepted: unknown[] = [];
    client.onChannel((channel) => accepted.push(channel));
    const opening = client.openChannel({
      kind: 'pipeline.output',
      leaseId: 'l',
      caps,
    });
    const channelId = channelIdOf(await next());
    write(
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId,
        kind: 'pipeline.output',
        leaseId: 'l',
        caps,
      }),
    );
    expect(await next()).toMatchObject({
      type: 'channel.close',
      channelId,
      error: { kind: 'already_exists' },
    });
    write(
      encodeCanopyJsonFrame({ type: 'channel.opened', channelId, caps }),
      encodeCanopyChannelDataFrame(channelId, Uint8Array.of(7)),
    );
    const channel = await opening;
    expect(await channel.read()).toEqual(Uint8Array.of(7));
    expect(accepted).toEqual([]);
    client.close();
  });

  it('keeps a frame that shares a chunk with auth.ok', async () => {
    const notification = {
      jsonrpc: '2.0',
      method: 'core.runtime.events.item',
      params: { n: 1 },
    };
    const { client } = await scriptedServer(undefined, [
      encodeCanopyJsonFrame(notification),
    ]);
    expect(client.signal.aborted).toBe(false);
    expect(client.connectionId).toBe('scripted');
    expect(await client.receive()).toEqual(notification);
    client.close();
  });

  it('requests no larger a chunk than its own frame cap can carry', async () => {
    const { client, next } = await scriptedServer(1_024);
    void client
      .openChannel({
        kind: 'pipeline.output',
        leaseId: 'l',
        caps: { maxChunkBytes: 1_500, maxBufferedChunks: 4 },
      })
      .catch(() => {});
    expect(await next()).toMatchObject({
      type: 'channel.open',
      caps: { maxChunkBytes: 1_024 - 66 },
    });
    client.close();
  });
});

/** A server connection driven by a scripted raw client that can stop reading. */
async function scriptedClient(
  options: {
    maxFrameBytes?: number;
    closeTimeoutMs?: number;
    maxChannels?: number;
    maxChannelChunkBytes?: number;
    maxChannelBufferedChunks?: number;
    maxChannelBufferedBytes?: number;
  } = {},
): Promise<{
  server: CanopyFramedConnection;
  clientWire: ReturnType<typeof duplexPair>[0];
  serverWire: ReturnType<typeof duplexPair>[1];
  bodySizes: number[];
  next: () => Promise<object>;
}> {
  const [clientWire, serverWire] = duplexPair();
  const decoder = new CanopyFrameDecoder(16 * 1024 * 1024);
  const bodySizes: number[] = [];
  const frames: object[] = [];
  const waiters: ((frame: object) => void)[] = [];
  let onChallenge: (nonce: string) => void = () => {};
  const challenge = new Promise<string>((resolve) => {
    onChallenge = resolve;
  });
  clientWire.on('data', (chunk: Buffer) => {
    for (const frame of decoder.push(chunk)) {
      if (frame.type !== 'json') continue;
      bodySizes.push(Buffer.byteLength(JSON.stringify(frame.value)));
      if ('nonce' in frame.value && typeof frame.value.nonce === 'string')
        onChallenge(frame.value.nonce);
      else if (
        !('type' in frame.value) ||
        typeof frame.value.type !== 'string' ||
        !frame.value.type.startsWith('auth.')
      ) {
        const waiter = waiters.shift();
        if (waiter) waiter(frame.value);
        else frames.push(frame.value);
      }
    }
  });
  const connecting = createCanopyFramedConnection(serverWire, {
    role: 'server',
    auth: { secret: 'scripted', dataRootHash: DATA_ROOT },
    ...options,
  });
  clientWire.write(
    encodeCanopyJsonFrame({
      type: 'auth.response',
      proof: createCanopyAuthProof('scripted', await challenge),
      dataRootHash: DATA_ROOT,
    }),
  );
  const server = await connecting;
  const next = (): Promise<object> => {
    const frame = frames.shift();
    return frame
      ? Promise.resolve(frame)
      : new Promise((resolve) => waiters.push(resolve));
  };
  return { server, clientWire, serverWire, bodySizes, next };
}

describe('framed connection over a scripted client', () => {
  it('never writes a reply larger than its own frame cap', async () => {
    const { server, clientWire, bodySizes } = await scriptedClient({
      maxFrameBytes: 180,
    });
    clientWire.write(encodeCanopyJsonFrame({ jsonrpc: '2.0', id: 1 }));
    expect(await errorKind(server.receive())).toBe('resource_exhausted');
    expect(Math.max(...bodySizes)).toBeLessThanOrEqual(180);
  });

  it('drops a peer that floods refused channel opens and releases its wire', async () => {
    const { server, clientWire, serverWire } = await scriptedClient({
      closeTimeoutMs: 50,
    });
    clientWire.pause();
    clientWire.removeAllListeners('data');
    const opens = Array.from({ length: 2_000 }, (_, index) =>
      encodeCanopyJsonFrame({
        type: 'channel.open',
        channelId: `c${index}`,
        kind: 'pipeline.output',
        leaseId: 'lease-1',
        caps: { maxChunkBytes: 1_024, maxBufferedChunks: 4 },
      }),
    );
    clientWire.write(Buffer.concat(opens));
    expect(await errorKind(server.receive())).toBe('resource_exhausted');
    // The peer never reads, so only the close deadline can free the wire.
    expect(await settlesWithin(destroyed(serverWire), 1_000)).toBe(true);
  });
});

/** Both connections over one `duplexPair`, so a test can observe each wire. */
async function wiredPair(
  side: 'client' | 'server',
  options: { maxBufferedMessages?: number } = {},
): Promise<{
  closing: CanopyFramedConnection;
  sender: CanopyFramedConnection;
  wires: ReturnType<typeof duplexPair>;
}> {
  const wires = duplexPair();
  const auth = { secret: 'wired', dataRootHash: DATA_ROOT };
  const [client, server] = await Promise.all(
    (['client', 'server'] as const).map((role, index) =>
      createCanopyFramedConnection(wires[index], {
        role,
        auth,
        ...(role === side ? options : {}),
      }),
    ),
  );
  return side === 'client'
    ? { closing: client, sender: server, wires }
    : { closing: server, sender: client, wires };
}

function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  return Promise.race([
    promise.then(
      () => true,
      () => true,
    ),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
}

function destroyed(wire: ReturnType<typeof duplexPair>[0]): Promise<void> {
  return wire.destroyed
    ? Promise.resolve()
    : once(wire, 'close').then(() => {});
}

describe.each(['server', 'client'] as const)(
  'closing a backpressured %s',
  (side) => {
    it('releases both wires and settles the peer', async () => {
      const { closing, sender, wires } = await wiredPair(side, {
        maxBufferedMessages: 1,
      });
      const payload = 'z'.repeat(32 * 1024);
      // Settled markers, so sends rejected by the close are not unhandled.
      const sends = Array.from({ length: 8 }, (_, index) =>
        sender
          .send({ jsonrpc: '2.0', id: index + 1, result: payload })
          .catch(() => {}),
      );
      const pausedWire = wires[side === 'client' ? 0 : 1];
      while (!pausedWire.isPaused())
        await new Promise((resolve) => setImmediate(resolve));
      const receiving = errorKind(sender.receive());

      closing.close();

      expect(
        await settlesWithin(Promise.all(wires.map(destroyed)), 1_000),
      ).toBe(true);
      expect(await settlesWithin(Promise.all(sends), 1_000)).toBe(true);
      expect(await receiving).toBe('unavailable');
      expect(sender.signal.aborted).toBe(true);
    });
  },
);

it('tears down both ends when one wire ends without a close frame', async () => {
  const { closing: client, sender: server, wires } = await wiredPair('client');
  const receiving = Promise.all(
    [client, server].map((end) => errorKind(end.receive())),
  );

  wires[0].end();

  expect(await settlesWithin(receiving, 1_000)).toBe(true);
  expect(await receiving).toEqual(['unavailable', 'unavailable']);
  expect(await settlesWithin(Promise.all(wires.map(destroyed)), 1_000)).toBe(
    true,
  );
});

it.each([0, 1.5, Number.NaN])(
  'rejects closeTimeoutMs %p',
  async (closeTimeoutMs) => {
    const [, serverWire] = duplexPair();
    expect(
      await errorKind(
        createCanopyFramedConnection(serverWire, {
          role: 'server',
          auth: { secret: 's', dataRootHash: DATA_ROOT },
          closeTimeoutMs,
        }),
      ),
    ).toBe('invalid_argument');
  },
);

it('rejects a data-root value that is not a SHA-256 digest before any I/O', async () => {
  const [clientWire, serverWire] = duplexPair();
  const written: Buffer[] = [];
  clientWire.on('data', (chunk: Buffer) => written.push(chunk));
  expect(
    await errorKind(
      createCanopyFramedConnection(serverWire, {
        role: 'server',
        auth: { secret: 's', dataRootHash: '/Users/alice/Library/Canopy' },
      }),
    ),
  ).toBe('invalid_argument');
  await new Promise((resolve) => setImmediate(resolve));
  expect(written).toEqual([]);
});

/**
 * CAN-5865 Unit B: the v2 migration channel's records, platform-neutral. The
 * Windows attack rows over the real launcher channel are in
 * windows-launcher-channel.test.ts.
 */
describe('migration channel records (CAN-5865 Unit B)', () => {
  type Side = 'daemon' | 'launcher';
  const RECORD_AUTH = { secret: 'a'.repeat(64), dataRootHash: 'b'.repeat(64) };
  const V1 = Buffer.from('canopy-migration-channel-v1\n');
  const V2 = Buffer.from('canopy-migration-channel-v2\n');
  const other = (side: Side): Side =>
    side === 'daemon' ? 'launcher' : 'daemon';

  /**
   * A stream socket pair whose writes pass `tap` (from the sender's side)
   * once set; either close ends both directions, as a socket's does.
   */
  function migrationWire(): {
    readonly daemon: MigrationByteChannel;
    readonly launcher: MigrationByteChannel;
    /** Every write each side made, in order. */
    readonly wire: Record<Side, Buffer[]>;
    /** Every chunk each side's reads returned, in order. */
    readonly reads: Record<Side, Buffer[]>;
    readonly closes: Record<Side, number>;
    deliver(to: Side, bytes: Buffer): void;
    tap: ((from: Side, bytes: Buffer) => Buffer[]) | undefined;
  } {
    const queues: Record<Side, Buffer[]> = { daemon: [], launcher: [] };
    const wake: Record<Side, () => void> = {
      daemon: (): void => undefined,
      launcher: (): void => undefined,
    };
    let ended = false;
    const state = {
      wire: { daemon: [], launcher: [] },
      reads: { daemon: [], launcher: [] },
      closes: { daemon: 0, launcher: 0 },
      deliver(to: Side, bytes: Buffer): void {
        queues[to].push(bytes);
        wake[to]();
      },
      tap: undefined,
    } satisfies Omit<ReturnType<typeof migrationWire>, Side>;
    const end = (side: Side): MigrationByteChannel => ({
      read: (signal): Promise<Uint8Array | null> =>
        new Promise((resolve, reject) => {
          signal?.throwIfAborted();
          const cleanup = (): void => {
            wake[side] = (): void => undefined;
            signal?.removeEventListener('abort', abort);
          };
          const abort = (): void => {
            cleanup();
            reject(new Error('cancelled'));
          };
          const settle = (): void => {
            if (queues[side].length) {
              cleanup();
              const chunk = Buffer.concat(queues[side].splice(0));
              result.reads[side].push(chunk);
              resolve(chunk);
            } else if (ended) {
              cleanup();
              resolve(null);
            }
          };
          signal?.addEventListener('abort', abort, { once: true });
          wake[side] = settle;
          settle();
        }),
      write: async (bytes, signal): Promise<void> => {
        await Promise.resolve();
        signal?.throwIfAborted();
        if (ended) throw new Error('closed');
        const copy = Buffer.from(bytes);
        result.wire[side].push(copy);
        for (const each of result.tap?.(side, copy) ?? [copy])
          result.deliver(other(side), each);
      },
      close: (): void => {
        result.closes[side] += 1;
        if (ended) return;
        ended = true;
        wake.daemon();
        wake.launcher();
      },
    });
    const result: ReturnType<typeof migrationWire> = {
      ...state,
      daemon: end('daemon'),
      launcher: end('launcher'),
    };
    return result;
  }

  function open(
    channel: MigrationByteChannel,
    role: Side,
    version: 'v1' | 'v2' = 'v2',
    auth: {
      readonly secret: string;
      readonly dataRootHash: string;
    } = RECORD_AUTH,
  ): Promise<MigrationByteChannel> {
    return openMigrationChannel(
      channel,
      role,
      () => true,
      AbortSignal.timeout(2000),
      { version, auth },
    );
  }

  async function opened(launcherAuth = RECORD_AUTH): Promise<
    ReturnType<typeof migrationWire> & {
      readonly ends: Record<Side, MigrationByteChannel>;
    }
  > {
    const wire = migrationWire();
    const [daemon, launcher] = await Promise.all([
      open(wire.daemon, 'daemon'),
      open(wire.launcher, 'launcher', 'v2', launcherAuth),
    ]);
    return Object.assign(wire, { ends: { daemon, launcher } });
  }

  /** A record's type, sequence and plaintext length, from its clear header. */
  const header = (
    record: Buffer,
  ): { type: number; sequence: bigint; length: number } => ({
    type: record.readUInt8(0),
    sequence: record.readBigUInt64BE(1),
    length: record.readUInt32BE(9),
  });

  async function readAll(
    channel: MigrationByteChannel,
    length: number,
  ): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    while (total < length) {
      const bytes = await channel.read();
      if (bytes === null) throw new Error('Ended early.');
      chunks.push(Buffer.from(bytes));
      total += bytes.length;
    }
    return Buffer.concat(chunks);
  }

  /** The end is closed for good: reads and writes refuse, and its wire closed. */
  async function expectRetired(
    wire: ReturnType<typeof migrationWire>,
    side: Side,
    end: MigrationByteChannel,
  ): Promise<void> {
    await expect(end.read()).rejects.toThrow('Migration channel closed.');
    await expect(end.write(Buffer.from('x'))).rejects.toThrow(
      'Migration channel closed.',
    );
    expect(wire.closes[side]).toBeGreaterThan(0);
  }

  it('selects v2 records only on Windows', () => {
    expect(migrationChannelVersion('win32')).toBe('v2');
    expect(migrationChannelVersion('darwin')).toBe('v1');
    expect(migrationChannelVersion('linux')).toBe('v1');
  });

  it('keeps v1 byte for byte: the v1 prelude, then the caller’s bytes in the clear', async () => {
    const wire = migrationWire();
    const [daemon, launcher] = await Promise.all([
      open(wire.daemon, 'daemon', 'v1'),
      open(wire.launcher, 'launcher', 'v1'),
    ]);
    expect(wire.wire.daemon).toEqual([V1]);
    expect(wire.wire.launcher).toEqual([V1]);
    await daemon.write(Buffer.from('plain'));
    expect(Buffer.from((await launcher.read()) ?? [])).toEqual(
      Buffer.from('plain'),
    );
    expect(wire.wire.daemon[1]).toEqual(Buffer.from('plain'));
  });

  it('carries bytes both ways in sealed records under strict sequence, after the v2 prelude', async () => {
    const wire = await opened();
    expect(wire.wire.daemon[0]).toEqual(V2);
    expect(wire.wire.launcher[0]).toEqual(V2);
    const payload = randomBytes(2 * MIGRATION_RECORD_MAX_BYTES + 100);
    const [received] = await Promise.all([
      readAll(wire.ends.launcher, payload.length),
      wire.ends.daemon.write(payload),
    ]);
    expect(received).toEqual(payload);
    const records = wire.wire.daemon.slice(1);
    expect(records.map(header)).toEqual([
      { type: 1, sequence: 0n, length: MIGRATION_RECORD_MAX_BYTES },
      { type: 1, sequence: 1n, length: MIGRATION_RECORD_MAX_BYTES },
      { type: 1, sequence: 2n, length: 100 },
    ]);
    // The wire never carries the plaintext.
    const sent = Buffer.concat(records);
    expect(sent.indexOf(payload.subarray(0, 32))).toBe(-1);
    expect(sent.indexOf(payload.subarray(-32))).toBe(-1);
    await wire.ends.launcher.write(Buffer.from('reply'));
    expect(Buffer.from((await wire.ends.daemon.read()) ?? [])).toEqual(
      Buffer.from('reply'),
    );
    // Each direction counts its own sequence.
    expect(header(wire.wire.launcher[1])).toMatchObject({ sequence: 0n });
  });

  it('carries a D3 framed connection over its records', async () => {
    const wire = await opened();
    const [client, server] = await Promise.all([
      createCanopyFramedConnection(migrationChannelDuplex(wire.ends.launcher), {
        role: 'client',
        auth: RECORD_AUTH,
      }),
      createCanopyFramedConnection(migrationChannelDuplex(wire.ends.daemon), {
        role: 'server',
        auth: RECORD_AUTH,
      }),
    ]);
    try {
      await client.send(request(7));
      expect(await server.receive()).toMatchObject({ id: 7 });
      await server.send(request(8));
      expect(await client.receive()).toMatchObject({ id: 8 });
    } finally {
      client.close();
      server.close();
    }
  });

  it('ends a read only on the peer’s authenticated close', async () => {
    const wire = await opened();
    wire.ends.daemon.close();
    expect(await wire.ends.launcher.read()).toBeNull();
    expect(await wire.ends.launcher.read()).toBeNull();
    expect(header(wire.wire.daemon[wire.wire.daemon.length - 1])).toEqual({
      type: 2,
      sequence: 0n,
      length: 0,
    });
  });

  it('refuses an end without an authenticated close as a truncation, and closes for good', async () => {
    const wire = await opened();
    wire.daemon.close();
    await expect(wire.ends.launcher.read()).rejects.toThrow(
      'Migration channel truncated.',
    );
    await expectRetired(wire, 'launcher', wire.ends.launcher);
  });

  const flip = (bytes: Buffer, at: number): Buffer => {
    const copy = Buffer.from(bytes);
    const index = at < 0 ? copy.length + at : at;
    copy[index] ^= 0x01;
    return copy;
  };
  const crafted = (type: number, sequence: bigint, length: number): Buffer => {
    const bytes = Buffer.alloc(13 + 16);
    bytes.writeUInt8(type, 0);
    bytes.writeBigUInt64BE(sequence, 1);
    bytes.writeUInt32BE(length, 9);
    return bytes;
  };
  it.each<[string, (record: Buffer) => Buffer[]]>([
    ['a flipped ciphertext byte', (record): Buffer[] => [flip(record, 13)]],
    ['a flipped tag byte', (record): Buffer[] => [flip(record, -1)]],
    ['a flipped type byte', (record): Buffer[] => [flip(record, 0)]],
    ['a skipped sequence', (record): Buffer[] => [flip(record, 8)]],
    ['a length grown past the cap', (): Buffer[] => [crafted(1, 0n, 65537)]],
    ['an empty data record', (): Buffer[] => [crafted(1, 0n, 0)]],
    ['an unknown record type', (): Buffer[] => [crafted(3, 0n, 0)]],
    ['a close record with a body', (): Buffer[] => [crafted(2, 0n, 1)]],
  ])('refuses %s and closes for good', async (_label, attack) => {
    const wire = await opened();
    wire.tap = (from, bytes): Buffer[] =>
      from === 'daemon' ? attack(bytes) : [bytes];
    await wire.ends.daemon.write(Buffer.from('payload'));
    const writes = wire.wire.launcher.length;
    await expect(wire.ends.launcher.read()).rejects.toThrow(
      'Migration records refused.',
    );
    await expectRetired(wire, 'launcher', wire.ends.launcher);
    // A refusal sends no authenticated close.
    expect(wire.wire.launcher).toHaveLength(writes);
  });

  it.each<[string, (records: Buffer[]) => Buffer[]]>([
    ['replayed', ([first]): Buffer[] => [first, first]],
    ['reordered', ([first, second]): Buffer[] => [second, first]],
    ['dropped', ([, second]): Buffer[] => [second]],
  ])('refuses a %s record', async (_label, attack) => {
    const wire = await opened();
    const held: Buffer[] = [];
    wire.tap = (from, bytes): Buffer[] => {
      if (from !== 'daemon') return [bytes];
      held.push(bytes);
      return held.length === 2 ? attack(held) : [];
    };
    await wire.ends.daemon.write(Buffer.from('one'));
    await wire.ends.daemon.write(Buffer.from('two'));
    const reads: (Buffer | null)[] = [];
    await expect(
      (async (): Promise<void> => {
        for (;;) {
          const bytes = await wire.ends.launcher.read();
          reads.push(bytes && Buffer.from(bytes));
        }
      })(),
    ).rejects.toThrow('Migration records refused.');
    // Only the first record, in order, is ever released.
    expect(reads.length <= 1).toBe(true);
    if (reads.length === 1) expect(reads[0]).toEqual(Buffer.from('one'));
    await expectRetired(wire, 'launcher', wire.ends.launcher);
  });

  it('refuses its own records reflected back, so neither direction stands in for the other', async () => {
    const wire = await opened();
    wire.tap = (from, bytes): Buffer[] => {
      if (from === 'daemon') wire.deliver('daemon', bytes);
      return [];
    };
    await wire.ends.daemon.write(Buffer.from('reflected'));
    await expect(wire.ends.daemon.read()).rejects.toThrow(
      'Migration records refused.',
    );
    await expectRetired(wire, 'daemon', wire.ends.daemon);
  });

  it.each<[string, (close: Buffer) => Buffer[]]>([
    [
      'in the same read',
      (close): Buffer[] => [Buffer.concat([close, Buffer.from('x')])],
    ],
    ['in a later read', (close): Buffer[] => [close, Buffer.from('x')]],
  ])(
    'refuses bytes after the peer’s authenticated close %s',
    async (_label, attack) => {
      const wire = await opened();
      let chunks: Buffer[] = [];
      wire.tap = (from, bytes): Buffer[] => {
        if (from !== 'daemon' || header(bytes).type !== 2) return [bytes];
        chunks = attack(bytes);
        return chunks;
      };
      // Pending first, so each delivered chunk is its own underlying read.
      const reading = wire.ends.launcher.read();
      wire.ends.daemon.close();
      await expect(reading).rejects.toThrow('Migration records refused.');
      expect(chunks.length).toBeGreaterThan(0);
      expect(wire.reads.launcher.slice(-chunks.length)).toEqual(chunks);
      await expectRetired(wire, 'launcher', wire.ends.launcher);
    },
  );

  it.each([
    ['another secret', { ...RECORD_AUTH, secret: 'c'.repeat(64) }],
    ['another data root', { ...RECORD_AUTH, dataRootHash: 'd'.repeat(64) }],
  ])('refuses records sealed under %s', async (_label, launcherAuth) => {
    const wire = await opened(launcherAuth);
    await wire.ends.daemon.write(Buffer.from('payload'));
    await expect(wire.ends.launcher.read()).rejects.toThrow(
      'Migration records refused.',
    );
  });

  it.each([
    ['an empty secret', { ...RECORD_AUTH, secret: '' }],
    ['a data root path', { ...RECORD_AUTH, dataRootHash: '/Users/alice' }],
    [
      'an uppercase data root',
      { ...RECORD_AUTH, dataRootHash: 'B'.repeat(64) },
    ],
  ])('refuses %s before any I/O, writing no prelude', async (_label, auth) => {
    const wire = migrationWire();
    await expect(open(wire.daemon, 'daemon', 'v2', auth)).rejects.toThrow(
      'Migration records refused.',
    );
    expect(wire.wire.daemon).toEqual([]);
    expect(wire.closes.daemon).toBe(1);
  });

  it('keeps B3’s rule: a channel that ends before any v2 prelude byte declines', async () => {
    const wire = migrationWire();
    wire.daemon.close();
    await expect(open(wire.launcher, 'launcher')).rejects.toMatchObject({
      declined: true,
    });
  });

  it.each([
    ['v2', 'v1'],
    ['v1', 'v2'],
  ] as const)(
    'refuses a %s launcher against a %s daemon without declining',
    async (launcherVersion, daemonVersion) => {
      const wire = migrationWire();
      const daemon = open(wire.daemon, 'daemon', daemonVersion).catch(
        (error: unknown) => error,
      );
      const refusal: unknown = await open(
        wire.launcher,
        'launcher',
        launcherVersion,
      ).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(Error);
      expect(Reflect.get(Object(refusal), 'declined')).toBeUndefined();
      wire.daemon.close();
      await daemon;
    },
  );

  // A cancelled read leaves the send direction intact, so its close is sealed:
  // the framed transport's duplex and the daemon's stream both abort their
  // pending read just before they close.
  it.each([
    ['mid-read', false],
    ['before it starts', true],
  ])(
    'closes for good on a read cancelled %s, and still seals its close',
    async (_label, early) => {
      const wire = await opened();
      const stop = new AbortController();
      if (early) stop.abort();
      const reading = wire.ends.launcher.read(stop.signal);
      stop.abort();
      await expect(reading).rejects.toThrow();
      if (early)
        await expect(reading).rejects.toMatchObject({ name: 'AbortError' });
      await expectRetired(wire, 'launcher', wire.ends.launcher);
      expect(await wire.ends.daemon.read()).toBeNull();
    },
  );

  it('closes for good on a write cancelled before it starts, so the peer reads a truncation', async () => {
    const wire = await opened();
    const writes = wire.wire.launcher.length;
    const stop = new AbortController();
    stop.abort();
    await expect(
      wire.ends.launcher.write(Buffer.from('never'), stop.signal),
    ).rejects.toMatchObject({ name: 'AbortError' });
    await expectRetired(wire, 'launcher', wire.ends.launcher);
    expect(wire.wire.launcher).toHaveLength(writes);
    await expect(wire.ends.daemon.read()).rejects.toThrow(
      'Migration channel truncated.',
    );
  });

  it('seals the close when the framed duplex over it ends with a read pending', async () => {
    const wire = await opened();
    const records = wire.ends.launcher;
    let pending: Promise<Uint8Array | null> | undefined;
    let settled = false;
    const duplex = migrationChannelDuplex({
      read: (signal): Promise<Uint8Array | null> => {
        pending = records.read(signal);
        void pending.finally(() => (settled = true)).catch(() => undefined);
        return pending;
      },
      write: (bytes, signal): Promise<void> => records.write(bytes, signal),
      close: (): void => records.close(),
    });
    duplex.read(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(pending).toBeDefined();
    expect(settled).toBe(false);
    duplex.end();
    await expect(pending).rejects.toThrow('Migration channel closed.');
    expect(await wire.ends.daemon.read()).toBeNull();
    duplex.destroy();
  });

  it('closes for good after a failed write, so the peer reads a truncation', async () => {
    const wire = await opened();
    wire.tap = (from, bytes): Buffer[] => {
      if (from === 'launcher') throw new Error('write failed');
      return [bytes];
    };
    await expect(wire.ends.launcher.write(Buffer.from('lost'))).rejects.toThrow(
      'write failed',
    );
    await expectRetired(wire, 'launcher', wire.ends.launcher);
    await expect(wire.ends.daemon.read()).rejects.toThrow(
      'Migration channel truncated.',
    );
  });

  // Both ends share one implementation, so this pins the wire format against
  // the design itself: keys, nonce and additional data derived here.
  describe('against independently derived keys', () => {
    const specKey = (sender: Side): Buffer =>
      Buffer.from(
        hkdfSync(
          'sha256',
          Buffer.from(RECORD_AUTH.secret, 'utf8'),
          Buffer.from(RECORD_AUTH.dataRootHash, 'hex'),
          MIGRATION_RECORD_LABELS[sender],
          32,
        ),
      );
    const specNonce = (sequence: bigint): Buffer => {
      const nonce = Buffer.alloc(12);
      nonce.writeBigUInt64BE(sequence, 4);
      return nonce;
    };

    it('opens a record with HKDF keys, a counter nonce and the header as additional data', async () => {
      const wire = await opened();
      await wire.ends.daemon.write(Buffer.from('payload'));
      const [record] = wire.wire.daemon.slice(1);
      const decipher = createDecipheriv(
        'aes-256-gcm',
        specKey('daemon'),
        specNonce(0n),
      );
      decipher.setAAD(record.subarray(0, 13));
      decipher.setAuthTag(record.subarray(-16));
      expect(
        Buffer.concat([
          decipher.update(record.subarray(13, -16)),
          decipher.final(),
        ]),
      ).toEqual(Buffer.from('payload'));
    });

    it('refuses a record sealed under the right key without its header as additional data', async () => {
      const wire = await opened();
      const header = crafted(1, 0n, 7).subarray(0, 13);
      const cipher = createCipheriv(
        'aes-256-gcm',
        specKey('daemon'),
        specNonce(0n),
      );
      const body = Buffer.concat([
        cipher.update(Buffer.from('payload')),
        cipher.final(),
      ]);
      wire.deliver(
        'launcher',
        Buffer.concat([header, body, cipher.getAuthTag()]),
      );
      await expect(wire.ends.launcher.read()).rejects.toThrow(
        'Migration records refused.',
      );
      await expectRetired(wire, 'launcher', wire.ends.launcher);
    });
  });

  it('keeps its record keys apart from D3’s proof labels', () => {
    const labels = Object.values(MIGRATION_RECORD_LABELS);
    expect(new Set(labels).size).toBe(2);
    for (const label of labels) {
      expect(label).not.toBe(CANOPY_OWNER_PROOF_LABEL);
      expect(label).not.toBe(CANOPY_DESKTOP_PEER_PROOF_LABEL);
    }
  });
});

describe('vault family seed seal and server proof (CAN-5865 L10)', () => {
  const secret = Buffer.alloc(32, 7);
  const dataRootHash = 'b'.repeat(64);
  const family = 'remote-control-device-key.mirror';
  const generation = 'c'.repeat(64);
  const material = Buffer.from('device key pkcs8 bytes');
  const sealed = async (
    overrides: Partial<{
      secret: Uint8Array;
      dataRootHash: string;
      family: string;
      generation: string;
    }> = {},
  ): Promise<string> =>
    sealVaultFamilySeed({
      key: await deriveVaultSeedKey(
        overrides.secret ?? secret,
        overrides.dataRootHash ?? dataRootHash,
        overrides.family ?? family,
      ),
      family: overrides.family ?? family,
      generation: overrides.generation ?? generation,
      material,
    });
  let key: Buffer = Buffer.alloc(0);
  beforeAll(async () => {
    key = await deriveVaultSeedKey(secret, dataRootHash, family);
  });
  const open = (envelope: string | Uint8Array): Buffer =>
    openVaultFamilySeed({ key, family, generation, envelope });
  /**
   * An envelope built by hand under the right key, with a valid tag for
   * whatever it binds, so only the opener's own checks can refuse it.
   */
  const handSealed = (
    plaintext: Uint8Array,
    bound: { family?: string; generation?: string } = {},
  ): string => {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(
      Buffer.from(
        `${VAULT_SEED_SEAL_LABEL}\n${bound.family ?? family}\n${bound.generation ?? generation}`,
      ),
    );
    const body = Buffer.concat([
      nonce,
      cipher.update(plaintext),
      cipher.final(),
      cipher.getAuthTag(),
    ]);
    return `cvs1.${body.toString('base64url')}`;
  };

  it('round-trips under HKDF-SHA256 and AES-256-GCM as specified, as text or bytes', async () => {
    const envelope = await sealed();
    expect(envelope).toMatch(/^cvs1\.[A-Za-z0-9_-]+$/);
    expect(open(envelope)).toEqual(material);
    expect(open(Buffer.from(envelope, 'utf8'))).toEqual(material);
    // Independently: the key, the body layout and the additional data.
    const expected = Buffer.from(
      hkdfSync(
        'sha256',
        secret,
        Buffer.from(dataRootHash, 'hex'),
        `${VAULT_SEED_SEAL_LABEL}\n${family}`,
        32,
      ),
    );
    expect(key).toEqual(expected);
    // The caller may zero-fill its secret as soon as the call returns.
    const handoff = Buffer.from(secret);
    const deriving = deriveVaultSeedKey(handoff, dataRootHash, family);
    handoff.fill(0);
    await expect(deriving).resolves.toEqual(expected);
    const body = Buffer.from(envelope.slice('cvs1.'.length), 'base64url');
    expect(body.length).toBe(12 + material.length + 16);
    const decipher = createDecipheriv('aes-256-gcm', key, body.subarray(0, 12));
    decipher.setAAD(
      Buffer.from(`${VAULT_SEED_SEAL_LABEL}\n${family}\n${generation}`),
    );
    decipher.setAuthTag(body.subarray(body.length - 16));
    expect(
      Buffer.concat([
        decipher.update(body.subarray(12, body.length - 16)),
        decipher.final(),
      ]),
    ).toEqual(material);
    // A fresh nonce per seal.
    expect(await sealed()).not.toBe(envelope);
  });

  it('opens only for the secret, data root, family and generation it was sealed for', async () => {
    const refusals = await Promise.all([
      sealed({ secret: Buffer.alloc(32, 8) }),
      sealed({ dataRootHash: 'd'.repeat(64) }),
      sealed({ family: 'remote-control-device-key' }),
      sealed({ generation: 'e'.repeat(64) }),
    ]);
    for (const envelope of refusals)
      expect(() => open(envelope)).toThrow('Vault family seed seal refused.');
    // The family and generation are bound even under the right key.
    const envelope = await sealed();
    expect(() =>
      openVaultFamilySeed({
        key,
        family,
        generation: 'e'.repeat(64),
        envelope,
      }),
    ).toThrow('Vault family seed seal refused.');
  });

  it('refuses a tampered, truncated, non-canonical or foreign envelope', async () => {
    const envelope = await sealed();
    const body = Buffer.from(envelope.slice('cvs1.'.length), 'base64url');
    const at = (index: number): string => {
      const copy = Buffer.from(body);
      copy[index] ^= 1;
      return `cvs1.${copy.toString('base64url')}`;
    };
    // The same bytes with the last character's unused low bits set.
    const alphabet =
      'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const last = alphabet.indexOf(envelope.slice(-1));
    const nonCanonical = `${envelope.slice(0, -1)}${alphabet[last ^ 1]}`;
    expect(
      Buffer.from(nonCanonical.slice('cvs1.'.length), 'base64url'),
    ).toEqual(body);
    const tampered = [
      nonCanonical,
      at(0),
      at(12),
      at(body.length - 1),
      `cvs1.${body.subarray(0, body.length - 1).toString('base64url')}`,
      `cvs1.${body.subarray(0, 28).toString('base64url')}`,
      `cvs2.${body.toString('base64url')}`,
      envelope.slice('cvs1.'.length),
      `${envelope}=`,
      `${envelope}A`,
      `cvs1.${body.toString('base64')}`,
      'cvs1.',
      `${envelope.slice(0, -1)}é`,
      material.toString('utf8'),
      `cvs1.${'A'.repeat(1_000_000)}`,
    ];
    for (const candidate of tampered)
      expect(() => open(candidate)).toThrow('Vault family seed seal refused.');
    expect(() => open(Buffer.from([...Buffer.from(envelope), 0xff]))).toThrow(
      'Vault family seed seal refused.',
    );
    // A nonce and a valid tag over nothing: only the body bound refuses it.
    expect(open(handSealed(material))).toEqual(material);
    expect(() => open(handSealed(new Uint8Array(0)))).toThrow(
      'Vault family seed seal refused.',
    );
  });

  it('refuses an unusable secret, data root, family, generation or material', async () => {
    for (const unusable of [
      Buffer.alloc(32),
      Buffer.alloc(31, 7),
      Buffer.alloc(33, 7),
      Buffer.alloc(0),
    ])
      await expect(
        deriveVaultSeedKey(unusable, dataRootHash, family),
      ).rejects.toThrow('Vault family seed seal refused.');
    for (const hash of ['B'.repeat(64), 'b'.repeat(63), ''])
      await expect(deriveVaultSeedKey(secret, hash, family)).rejects.toThrow(
        'Vault family seed seal refused.',
      );
    for (const name of ['', '../vault', 'Remote', 'a'.repeat(65)])
      await expect(
        deriveVaultSeedKey(secret, dataRootHash, name),
      ).rejects.toThrow('Vault family seed seal refused.');
    expect(() =>
      sealVaultFamilySeed({
        key,
        family,
        generation,
        material: new Uint8Array(0),
      }),
    ).toThrow('Vault family seed seal refused.');
    expect(() =>
      sealVaultFamilySeed({
        key,
        family,
        generation: 'C'.repeat(64),
        material,
      }),
    ).toThrow('Vault family seed seal refused.');
    expect(() =>
      sealVaultFamilySeed({
        key: key.subarray(0, 16),
        family,
        generation,
        material,
      }),
    ).toThrow('Vault family seed seal refused.');
    expect(() =>
      sealVaultFamilySeed({ key, family: 'Remote', generation, material }),
    ).toThrow('Vault family seed seal refused.');
    // The largest material whose envelope fits the seed's field seals and
    // opens; one byte more is refused before it reaches the wire.
    const largest = new Uint8Array(
      Math.floor(((VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH - 5) * 3) / 4) - 28,
    ).fill(1);
    const fits = sealVaultFamilySeed({
      key,
      family,
      generation,
      material: largest,
    });
    expect(fits.length).toBeLessThanOrEqual(
      VAULT_FAMILY_SEED_MATERIAL_MAX_LENGTH,
    );
    expect(open(fits).equals(largest)).toBe(true);
    expect(() =>
      sealVaultFamilySeed({
        key,
        family,
        generation,
        material: new Uint8Array(largest.length + 1).fill(1),
      }),
    ).toThrow('Vault family seed seal refused.');
    // The opener's own checks: a short key, and a malformed family or
    // generation even when the tag binds it.
    const envelope = await sealed();
    expect(() =>
      openVaultFamilySeed({
        key: key.subarray(0, 16),
        family,
        generation,
        envelope,
      }),
    ).toThrow('Vault family seed seal refused.');
    for (const bound of [{ family: 'Remote' }, { generation: 'C'.repeat(64) }])
      expect(() =>
        openVaultFamilySeed({
          key,
          family: bound.family ?? family,
          generation: bound.generation ?? generation,
          envelope: handSealed(material, bound),
        }),
      ).toThrow('Vault family seed seal refused.');
  });

  it('proves the spawn secret per connection and challenge under its own label', () => {
    const challenge = randomBytes(32).toString('base64url');
    const proof = createCanopyDaemonServerProof(
      secret,
      'connection-1',
      dataRootHash,
      challenge,
    );
    expect(proof).toBe(
      createHmac('sha256', secret)
        .update(
          `${CANOPY_DAEMON_SERVER_PROOF_LABEL}\nconnection-1\n${dataRootHash}\n${challenge}`,
        )
        .digest('base64url'),
    );
    expect(proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(
      createCanopyDaemonServerProof(
        secret,
        'connection-2',
        dataRootHash,
        challenge,
      ),
    ).not.toBe(proof);
    expect(
      createCanopyDaemonServerProof(
        secret,
        'connection-1',
        dataRootHash,
        randomBytes(32).toString('base64url'),
      ),
    ).not.toBe(proof);
    const labels = [
      CANOPY_DAEMON_SERVER_PROOF_LABEL,
      VAULT_SEED_SEAL_LABEL,
      CANOPY_OWNER_PROOF_LABEL,
      CANOPY_DESKTOP_PEER_PROOF_LABEL,
      ...Object.values(MIGRATION_RECORD_LABELS),
    ];
    expect(new Set(labels).size).toBe(labels.length);
  });
});
