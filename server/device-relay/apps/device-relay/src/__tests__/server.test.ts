import { createServer, type RequestListener } from 'node:http';
import { Duplex } from 'node:stream';
import {
  decodeDeviceRelayDataFrame,
  decodeDeviceRelayLiveShareDataFrame,
  DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES,
  DEVICE_RELAY_FEATURE_DEVICE_KIND,
  DEVICE_RELAY_FEATURE_LIVE_SHARE,
  DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES,
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES,
  DEVICE_RELAY_MAX_FRAME_BYTES,
  DEVICE_RELAY_SUBPROTOCOL,
  DEVICE_RELAY_TOKEN_TTL_MS,
  DeviceRelayDeviceInfoSchema,
  deviceRelaySubprotocols,
  DeviceRelayTokenClaimsSchema,
  encodeDeviceRelayDataFrame,
  encodeDeviceRelayLiveShareDataFrame,
  type DeviceRelayDeviceInfo,
  type DeviceRelayLiveShareGrant,
} from '@canopy/protocol/device-relay';
import { WebSocket, type ClientOptions } from 'ws';
import tokenVectors from '../../../../packages/protocol/src/device-relay/fixtures/token-vectors.json';
import {
  PRESENCE_NOTICE_BYTES,
  resolveDeviceRelayLimits,
  worstCaseMemoryBytes,
} from '../limits';
import { main } from '../main';
import {
  MAX_HELD_REVOCATIONS,
  REVOCATION_PAGE_MAX_BYTES,
} from '../revocations';
import {
  createDeviceRelayServer,
  DEVICE_RELAY_CLOSE_CODES,
  QUEUED_FRAME_OVERHEAD_BYTES,
  rejectUpgrade,
  type DeviceRelayServer,
  type DeviceRelayServerOptions,
} from '../server';
import {
  createLiveShareTestToken,
  createMemoryLogger,
  createTestDevice,
  createTestToken,
  delay,
  RelayTestClient,
  TEST_TOKEN_SECRET,
  upgradeStatus,
} from '../testing/relay-test-client';
import { signDeviceRelayToken, verifyDeviceRelayToken } from '../token';

type Relay = DeviceRelayServer & {
  logger: ReturnType<typeof createMemoryLogger>;
};
type Joined = Awaited<ReturnType<typeof join>>;

const KIB = 1024;
const UNLIMITED = {
  burstBytes: KIB ** 3,
  bytesPerSecond: KIB ** 3,
  burstMessages: 1_000_000,
  messagesPerSecond: 1_000_000,
};
const NEVER_STALLED = { stallTimeoutMs: 60_000, maxMissedPongs: 1_000 };
const SECRET = 's'.repeat(40);
const WEB = 'https://web.example.test/api/internal/device-relay';
const { unauthorized } = DEVICE_RELAY_CLOSE_CODES;
const invalid = { code: 'invalid_message' };
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startRelay(
  overrides: Partial<DeviceRelayServerOptions> = {},
): Promise<Relay> {
  const logger = createMemoryLogger();
  const server = await createDeviceRelayServer({
    port: 0,
    host: '127.0.0.1',
    tokenSecret: TEST_TOKEN_SECRET,
    logger,
    ...overrides,
  });
  cleanups.push(() => server.close());
  return Object.assign(server, { logger });
}

async function open(
  relay: { port: number },
  token: string,
  options: ClientOptions = {},
): Promise<RelayTestClient> {
  const client = await RelayTestClient.open(relay.port, { ...options, token });
  cleanups.push(() => client.close());
  return client;
}

async function join(
  relay: { port: number },
  userId = 'user-1',
  device: DeviceRelayDeviceInfo = createTestDevice(),
  options: {
    grant?: DeviceRelayLiveShareGrant;
    features?: string[];
    token?: string;
    socket?: ClientOptions;
  } = {},
): Promise<{
  client: RelayTestClient;
  device: DeviceRelayDeviceInfo;
  id: string;
  ready: Awaited<ReturnType<typeof RelayTestClient.connect>>['ready'];
}> {
  const id = device.deviceId;
  const token =
    options.token ??
    (options.grant
      ? createLiveShareTestToken(userId, id, options.grant)
      : createTestToken(userId, id, { kind: device.kind }));
  const client = await open(relay, token, options.socket);
  client.sendHello(device, options.features);
  return { client, device, id, ready: await client.next('ready') };
}

const of = (kind: DeviceRelayDeviceInfo['kind']): DeviceRelayDeviceInfo => ({
  ...createTestDevice(),
  kind,
});
const bytes = (size: number, fill = 7): Uint8Array =>
  new Uint8Array(size).fill(fill);
const send = (from: Joined, to: string, payload = bytes(16)): void =>
  from.client.sendBinary(encodeDeviceRelayDataFrame(to, payload));
const receive = async (
  at: Joined,
): Promise<ReturnType<typeof decodeDeviceRelayDataFrame>> =>
  decodeDeviceRelayDataFrame(await at.client.nextBinary());
const isOpen = ({ client }: Joined): boolean =>
  client.socket.readyState === WebSocket.OPEN;
const status = (relay: { port: number }, token: string): Promise<number> =>
  upgradeStatus(relay.port, { token });
const mintedAt = (at: number): { expiresAt: number } => ({
  expiresAt: at + DEVICE_RELAY_TOKEN_TTL_MS,
});
const logged = (relay: Relay, message: string): boolean =>
  relay.logger.entries.some((entry) => entry.message.includes(message));
const stat = (relay: Relay, name: string, from = 0): unknown =>
  relay.logger.entries
    .slice(from)
    .reverse()
    .find((entry) => entry.message === 'device relay stats')?.meta?.[name];

async function waitFor(
  condition: () => boolean,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await delay(10);
  }
}

async function listen(listener: RequestListener): Promise<string> {
  const web = createServer(listener);
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => web.close(resolve)));
  const address = web.address();
  if (address === null || typeof address === 'string')
    throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

describe('connecting', () => {
  it('answers health checks, sends old clients to upgrade, and refuses connections past its limit', async () => {
    const relay = await startRelay({ limits: { maxConnections: 1 } });
    const health = await fetch(`http://127.0.0.1:${relay.port}/healthz`);
    expect([health.status, await health.text()]).toEqual([200, 'ok']);
    const other = await fetch(`http://127.0.0.1:${relay.port}/v2/connect`);
    expect(other.status).toBe(404);
    const token = createTestToken('user-1', createTestDevice().deviceId);
    const at = (path: string): Promise<number> =>
      upgradeStatus(relay.port, { path, token });
    expect(await at('/elsewhere')).toBe(404);
    expect(await at('/v1/connect')).toBe(426);
    await join(relay);
    expect(await status(relay, token)).toBe(503);
  });

  it('survives a client that resets while an upgrade is rejected', async () => {
    const socket = new Duplex({
      read(): void {},
      write(_chunk, _encoding, callback): void {
        callback(new Error('read ECONNRESET'));
      },
    });
    rejectUpgrade(socket, '404 Not Found');
    await delay(20);
    expect(socket.destroyed).toBe(true);
  });

  it('greets a device without echoing its token, and keeps it connected', async () => {
    const relay = await startRelay({
      maxConnectionAgeMs: 86_400_000,
      helloTimeoutMs: 100,
    });
    const laptop = await join(relay);
    expect(laptop.client.socket.protocol).toBe(DEVICE_RELAY_SUBPROTOCOL);
    expect(laptop.ready).toEqual({
      type: 'ready',
      features: [DEVICE_RELAY_FEATURE_DEVICE_KIND],
      deviceId: laptop.id,
      peers: [],
      maxConnectionAgeMs: 86_400_000,
    });
    await delay(200);
    expect(isOpen(laptop)).toBe(true);
  });

  it('refuses a missing, forged or expired token before the upgrade', async () => {
    const relay = await startRelay();
    const token = (options: Parameters<typeof createTestToken>[2]): string =>
      createTestToken('user-1', createTestDevice().deviceId, options);
    expect(await upgradeStatus(relay.port)).toBe(400);
    expect(
      await upgradeStatus(relay.port, {
        subprotocols: deviceRelaySubprotocols(token({})).slice(1),
      }),
    ).toBe(400);
    expect(await status(relay, token({ secret: `${SECRET}-wrong` }))).toBe(401);
    expect(await status(relay, token({ expiresAt: Date.now() - 1 }))).toBe(401);
  });

  it.each<[string, number, (client: RelayTestClient) => void]>([
    [
      'names another device',
      unauthorized,
      (client): void => client.sendHello(createTestDevice()),
    ],
    [
      'sends data before hello',
      DEVICE_RELAY_CLOSE_CODES.invalidMessage,
      (client): void => client.sendBinary(bytes(4)),
    ],
    [
      'never says hello',
      DEVICE_RELAY_CLOSE_CODES.helloTimeout,
      (): void => undefined,
    ],
  ])('closes a client that %s', async (_case, code, act) => {
    const relay = await startRelay({ helloTimeoutMs: 300 });
    const client = await open(
      relay,
      createTestToken('user-1', createTestDevice().deviceId),
    );
    act(client);
    expect((await client.closed).code).toBe(code);
  });

  it("refuses a device ID that does not match the device's key", async () => {
    const relay = await startRelay();
    const device = createTestDevice();
    const client = await open(
      relay,
      createTestToken('user-1', device.deviceId),
    );
    client.sendHello({ ...device, publicKey: createTestDevice().publicKey });
    expect((await client.next('error')).code).toBe('unauthorized');
  });

  it.each(['browser', 'mobile', 'hosted'] as const)(
    'never lets a %s token act as a desktop',
    async (kind) => {
      const relay = await startRelay();
      const desktop = await join(relay);
      const device = of(kind);
      const liar = await open(
        relay,
        createTestToken('user-1', device.deviceId, { kind }),
      );
      liar.sendHello({ ...device, kind: 'desktop' });
      expect((await liar.next('error')).code).toBe('unauthorized');
      const { client } = await join(relay, 'user-1', device);
      expect((await desktop.client.next('peer.online')).peer).toEqual(device);
      const update = (changes: object): void =>
        client.sendJson({
          type: 'device.update',
          device: { ...device, ...changes },
        });
      update({ kind: 'desktop' });
      expect(await client.next('error')).toMatchObject(invalid);
      update({ name: 'Renamed' });
      expect((await desktop.client.next('peer.online')).peer).toEqual({
        ...device,
        name: 'Renamed',
      });
    },
  );

  it('signs and reads the same tokens as the web app, old ones included', () => {
    for (const vector of tokenVectors) {
      const claims = DeviceRelayTokenClaimsSchema.parse(vector.claims);
      const verify = (at: number): unknown =>
        verifyDeviceRelayToken(vector.token, vector.secret, at);
      expect(signDeviceRelayToken(claims, vector.secret)).toBe(vector.token);
      expect(verify(1)).toEqual({ ok: true, claims });
      expect(verify(claims.expiresAt)).toEqual({
        ok: false,
        reason: 'expired',
      });
    }
  });

  it('caps the devices and sockets of one account, without holding back others', async () => {
    const relay = await startRelay({
      maxDevicesPerAccount: 2,
      limits: { maxConnections: 6 },
    });
    const laptop = await join(relay);
    await join(relay);
    const third = createTestDevice();
    const token = createTestToken('user-1', third.deviceId);
    const extra = await open(relay, token);
    extra.sendHello(third);
    expect((await extra.next('error')).code).toBe('too_many_devices');
    expect((await extra.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.tooManyDevices,
    );
    await join(relay, 'user-1', laptop.device);
    await waitFor(() => laptop.client.socket.readyState === WebSocket.CLOSED);
    const silent = [await open(relay, token), await open(relay, token)];
    expect(await status(relay, token)).toBe(429);
    await join(relay, 'user-2');
    await silent[0]?.close();
    await delay(50);
    expect(await status(relay, token)).toBe(101);
  });

  it('fits its worst case in the memory budget, and holds some back for the sign-out list', async () => {
    const device = createTestDevice();
    expect(
      DeviceRelayDeviceInfoSchema.safeParse({ ...device, kind: 'admin' })
        .success,
    ).toBe(false);
    const peer = {
      ...device,
      kind: 'browser',
      name: '\u0000'.repeat(120),
      appVersion: '\u0000'.repeat(64),
    };
    expect(
      Buffer.byteLength(JSON.stringify({ type: 'peer.online', peer })),
    ).toBeLessThanOrEqual(PRESENCE_NOTICE_BYTES);
    const budget = 1280 * KIB ** 2;
    const limits = resolveDeviceRelayLimits(budget);
    expect(limits.maxConnections).toBeGreaterThan(0);
    expect(worstCaseMemoryBytes(limits)).toBeLessThanOrEqual(budget);
    const plain = await startRelay();
    const pulling = await startRelay({ revocations: pull(webApp()) });
    expect(pulling.limits.maxConnections).toBeGreaterThan(0);
    expect(pulling.limits.maxConnections).toBeLessThan(
      plain.limits.maxConnections,
    );
  });
});

describe('devices of one account', () => {
  it('see each other arrive, change, reconnect and leave', async () => {
    const relay = await startRelay();
    const laptop = await join(relay);
    const stranger = await join(relay, 'user-2');
    const desktop = await join(relay);
    expect(desktop.ready.peers).toEqual([laptop.device]);
    expect((await laptop.client.next('peer.online')).peer).toEqual(
      desktop.device,
    );
    const update = (device: object): void =>
      laptop.client.sendJson({ type: 'device.update', device });
    const changed = { ...laptop.device, acceptsRemoteControl: false };
    update(changed);
    expect((await desktop.client.next('peer.online')).peer).toEqual(changed);
    update(createTestDevice());
    expect(await laptop.client.next('error')).toMatchObject(invalid);
    laptop.client.sendJson({ type: 'teleport' });
    expect(await laptop.client.next('error')).toMatchObject(invalid);
    laptop.client.sendJson({ type: 'ping', sentAt: 42 });
    expect((await laptop.client.next('pong')).sentAt).toBe(42);

    const again = await join(relay, 'user-1', laptop.device);
    expect(again.ready.peers).toEqual([desktop.device]);
    expect((await laptop.client.next('error')).code).toBe('replaced');
    expect((await laptop.client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.replaced,
    );
    expect((await desktop.client.next('peer.online')).peer).toEqual(
      laptop.device,
    );
    send(desktop, laptop.id);
    expect((await receive(again))?.deviceId).toBe(desktop.id);
    expect(desktop.client.pending('peer.offline')).toEqual([]);
    await desktop.client.close();
    expect((await again.client.next('peer.offline')).deviceId).toBe(desktop.id);
    expect(stranger.client.pending('peer.online')).toEqual([]);
  });

  it('are out of reach of another account, even one using the same device ID', async () => {
    const relay = await startRelay();
    const desktop = await join(relay);
    const laptop = await join(relay);
    const other = await join(relay, 'user-2', laptop.device);
    expect(other.ready.peers).toEqual([]);
    send(other, desktop.id);
    expect((await other.client.next('undeliverable')).deviceId).toBe(
      desktop.id,
    );
    send(desktop, laptop.id);
    await receive(laptop);
    await delay(50);
    expect(isOpen(laptop)).toBe(true);
    expect(desktop.client.pending('peer.offline')).toEqual([]);
    expect(desktop.client.pendingBinaryCount()).toBe(0);
    expect(other.client.pendingBinaryCount()).toBe(0);
  });

  it('pass a secret answer on byte for byte, and the relay never logs it', async () => {
    const relay = await startRelay();
    const phone = await join(relay);
    const desktop = await join(relay);
    const payload = new Uint8Array(
      Buffer.from('{"values":{"NPM_TOKEN":"canary-8d2f4b6a"}}'),
    );
    send(phone, desktop.id, payload);
    expect(await receive(desktop)).toEqual({ deviceId: phone.id, payload });
    const { maxFrameBytes } = relay.limits;
    send(
      phone,
      desktop.id,
      bytes(maxFrameBytes - DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES),
    );
    expect((await desktop.client.nextBinary()).byteLength).toBe(maxFrameBytes);

    const missing = createTestDevice().deviceId;
    send(phone, missing);
    expect(await phone.client.next('undeliverable')).toEqual({
      type: 'undeliverable',
      deviceId: missing,
    });
    phone.client.sendBinary(Uint8Array.from([0x02, 0x00]));
    expect(await phone.client.next('error')).toMatchObject(invalid);
    send(phone, desktop.id, bytes(15));
    expect(await phone.client.next('error')).toMatchObject(invalid);
    expect(isOpen(phone)).toBe(true);
    expect(desktop.client.pendingBinaryCount()).toBe(0);
    await phone.client.close();
    await desktop.client.next('peer.offline');
    expect(JSON.stringify(relay.logger.entries)).not.toContain('canary');
  });

  it('cannot flood each other with device updates', async () => {
    const relay = await startRelay({
      now: () => 0,
      rateLimits: { burstDeviceUpdates: 2, deviceUpdatesPerSecond: 1 },
    });
    const laptop = await join(relay);
    const watcher = await join(relay);
    for (const name of ['A', 'B', 'C'])
      laptop.client.sendJson({
        type: 'device.update',
        device: { ...laptop.device, name },
      });
    expect((await laptop.client.next('error')).code).toBe('rate_limited');
    await delay(50);
    expect(watcher.client.pending('peer.online')).toHaveLength(2);
  });
});

describe('limits on what a client can make the relay hold', () => {
  const FRAME = 32 * KIB;
  const mark = 64 * KIB;
  const slack = 256 * KIB;

  const numbered = (index: number, size = FRAME): Uint8Array => {
    const payload = Buffer.alloc(size, 1);
    payload.writeUInt32BE(index, 0);
    return payload;
  };
  const range = (length: number, step = 1, from = 0): number[] =>
    Array.from({ length }, (_, index) => from + index * step);
  const collect = ({ client }: Joined): number[] => {
    const received: number[] = [];
    client.socket.on('message', (data, isBinary) => {
      if (!isBinary || !Buffer.isBuffer(data)) return;
      const payload = decodeDeviceRelayDataFrame(data)?.payload;
      if (payload) received.push(Buffer.from(payload).readUInt32BE(0));
    });
    return received;
  };
  const peakQueue = async (relay: Relay): Promise<number> => {
    let peak = 0;
    for (let sample = 0; sample < 100; sample += 1) {
      peak = Math.max(peak, relay.queuedBytes());
      await delay(10);
    }
    return peak;
  };

  it.each<
    [
      string,
      number,
      (client: RelayTestClient, relay: Relay) => void | Promise<void>,
    ]
  >([
    [
      'a frame over the limit',
      1009,
      (client, relay): void =>
        client.sendBinary(bytes(relay.limits.maxFrameBytes + 1)),
    ],
    [
      'an unfinished message over the limit',
      1009,
      (client, relay): void => {
        for (let part = 0; part < 4; part += 1)
          client.socket.send(bytes(relay.limits.maxFrameBytes / 2), {
            binary: true,
            fin: false,
          });
      },
    ],
    [
      'too many fragments',
      1008,
      (client, relay): void => {
        for (let part = 0; part <= relay.limits.maxFragments; part += 1)
          client.socket.send(bytes(1), { binary: true, fin: false });
      },
    ],
    [
      'one frame dribbled over too many reads',
      1008,
      async (client): Promise<void> => {
        client.writeRaw(
          Buffer.from([0x82, 0x80 | 126, 1000 >> 8, 1000 & 0xff, 0, 0, 0, 0]),
        );
        for (let index = 0; index < 1000; index += 1) {
          if (client.socket.readyState !== WebSocket.OPEN) return;
          client.writeRaw(Buffer.from([index & 0xff]));
          await delay(1);
        }
      },
    ],
  ])(
    'closes a sender of %s',
    async (_case, code, abuse) => {
      const relay = await startRelay({ limits: { maxFrameBytes: 4096 } });
      const { client } = await join(relay);
      await abuse(client, relay);
      expect((await client.closed).code).toBe(code);
    },
    30_000,
  );

  it('slows a fast sender down for a stalled reader, then delivers everything in order', async () => {
    const relay = await startRelay({
      limits: { socketHighWaterBytes: mark },
      rateLimits: UNLIMITED,
      ...NEVER_STALLED,
    });
    const sender = await join(relay);
    const reader = await join(relay);
    const received = collect(reader);
    reader.client.pauseReading();
    const big = 500;
    const count = big + 4_000;
    for (const index of range(count))
      send(sender, reader.id, numbered(index, index < big ? FRAME : 16));
    expect(await peakQueue(relay)).toBeLessThanOrEqual(mark + 2 * 64 * KIB);
    reader.client.resumeReading();
    await waitFor(() => received.length === count);
    expect(received).toEqual(range(count));
    expect(isOpen(sender)).toBe(true);
    expect(sender.client.pending('undeliverable')).toEqual([]);
    expect(relay.queuedBytes()).toBe(0);
  }, 30_000);

  it('pauses senders once the whole relay is full, then catches up', async () => {
    const maxQueuedBytes = 192 * KIB;
    const relay = await startRelay({
      limits: { socketHighWaterBytes: KIB ** 3, maxQueuedBytes },
      rateLimits: UNLIMITED,
    });
    const sender = await join(relay);
    const readers = [await join(relay), await join(relay)];
    const received = readers.map(collect);
    for (const { client } of readers) client.pauseReading();
    for (const index of range(400))
      send(sender, readers[index % 2]?.id ?? '', numbered(index));
    expect(await peakQueue(relay)).toBeLessThanOrEqual(maxQueuedBytes + slack);
    for (const { client } of readers) client.resumeReading();
    await waitFor(() => received.flat().length === 400);
    expect(received).toEqual([range(200, 2), range(200, 2, 1)]);
  }, 30_000);

  it.each([
    ['full', mark],
    ['not yet full', KIB ** 3],
  ])(
    'disconnects a reader stalled with its queue %s, and its sender carries on',
    async (_case, socketHighWaterBytes) => {
      const relay = await startRelay({
        limits: { socketHighWaterBytes },
        heartbeatIntervalMs: 50,
        stallTimeoutMs: 400,
        maxMissedPongs: 1_000,
        rateLimits: UNLIMITED,
      });
      const sender = await join(relay);
      const reader = await join(relay);
      reader.client.pauseReading();
      for (const index of range(1_000))
        send(sender, reader.id, numbered(index));
      expect((await sender.client.next('peer.offline', 10_000)).deviceId).toBe(
        reader.id,
      );
      sender.client.sendJson({ type: 'ping', sentAt: 7 });
      expect((await sender.client.next('pong', 10_000)).sentAt).toBe(7);
      expect(relay.queuedBytes()).toBe(0);
    },
    20_000,
  );

  it('disconnects a client that floods pings without reading the answers', async () => {
    const relay = await startRelay({
      limits: { socketHighWaterBytes: 16 * KIB },
      heartbeatIntervalMs: 50,
      stallTimeoutMs: 400,
      rateLimits: UNLIMITED,
    });
    const watcher = await join(relay);
    const flooder = await join(relay);
    flooder.client.pauseReading();
    let gone = false;
    const offline = watcher.client
      .next('peer.offline', 15_000)
      .finally(() => (gone = true));
    let peak = 0;
    for (let sent = 0; sent < 50_000 && !gone; sent += 1) {
      flooder.client.socket.ping(Buffer.alloc(125, 1));
      if (sent % 100 > 0) continue;
      peak = Math.max(peak, relay.queuedBytes());
      await delay(1);
    }
    expect((await offline).deviceId).toBe(flooder.id);
    expect(peak).toBeLessThanOrEqual(16 * KIB + slack);
  }, 20_000);

  it.each([
    ['counts each one', KIB ** 3, 10, 10],
    ['stops answering at the mark', mark, 10_000, 1],
  ])(
    'queues empty answers to a stalled reader and %s',
    async (_case, socketHighWaterBytes, pings, most) => {
      const relay = await startRelay({
        limits: { socketHighWaterBytes },
        rateLimits: UNLIMITED,
        ...NEVER_STALLED,
      });
      const sender = await join(relay);
      const reader = await join(relay);
      reader.client.pauseReading();
      let before = 0;
      for (let steady = 0, polls = 0; steady < 3; polls += 1) {
        if (polls === 200) throw new Error(`Queue never settled: ${before}`);
        if (relay.queuedBytes() === 0)
          for (const index of range(8))
            send(sender, reader.id, numbered(index));
        await delay(100);
        const now = relay.queuedBytes();
        steady = now > 0 && now === before ? steady + 1 : 0;
        before = now;
      }
      for (let index = 0; index < pings; index += 1)
        reader.client.socket.ping();
      await delay(500);
      const after = relay.queuedBytes();
      if (most === pings)
        expect(after).toBe(before + pings * QUEUED_FRAME_OVERHEAD_BYTES);
      else
        expect(after).toBeLessThanOrEqual(
          Math.max(before, mark + QUEUED_FRAME_OVERHEAD_BYTES),
        );
    },
    30_000,
  );

  it('disconnects a paused sender that floods messages too small to be valid', async () => {
    const relay = await startRelay({
      rateLimits: { ...UNLIMITED, burstBytes: 64, bytesPerSecond: 16 },
    });
    const sender = await join(relay);
    const reader = await join(relay);
    send(sender, reader.id);
    for (let index = 0; index < 100; index += 1)
      sender.client.sendBinary(Uint8Array.from([1]));
    expect((await sender.client.closed).code).toBe(1006);
  }, 30_000);

  it('slows a sender over its rate limit without dropping frames or the connection', async () => {
    const relay = await startRelay({
      heartbeatIntervalMs: 30,
      maxMissedPongs: 1,
      rateLimits: {
        ...UNLIMITED,
        burstBytes: 32 * KIB,
        bytesPerSecond: 64 * KIB,
      },
    });
    const sender = await join(relay);
    const reader = await join(relay);
    const received = collect(reader);
    const startedAt = Date.now();
    for (const index of range(4)) send(sender, reader.id, numbered(index));
    await waitFor(() => received.length === 4);
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(900);
    expect(received).toEqual(range(4));
    expect(isOpen(sender)).toBe(true);
    expect(sender.client.pending('error')).toEqual([]);
  }, 20_000);

  it('keeps only the latest presence for a stalled device, and it still ends up right', async () => {
    const relay = await startRelay({
      limits: { socketHighWaterBytes: mark },
      rateLimits: UNLIMITED,
      ...NEVER_STALLED,
    });
    const sender = await join(relay);
    const stalled = await join(relay);
    stalled.client.pauseReading();
    for (
      let round = 0;
      round < 400 && relay.queuedBytes() <= mark;
      round += 1
    ) {
      for (const index of range(8)) send(sender, stalled.id, numbered(index));
      await delay(5);
    }
    await delay(100);
    const before = relay.queuedBytes();
    for (let cycle = 0; cycle < 60; cycle += 1)
      await (await join(relay)).client.close();
    const lasting = await join(relay);
    await delay(200);
    expect(relay.queuedBytes()).toBeLessThanOrEqual(
      Math.max(before, mark) + PRESENCE_NOTICE_BYTES,
    );
    stalled.client.resumeReading();
    const online = (): string[] =>
      stalled.client.pending('peer.online').map(({ peer }) => peer.deviceId);
    await waitFor(() => online().includes(lasting.id));
    await delay(300);
    const offline = stalled.client
      .pending('peer.offline')
      .map(({ deviceId }) => deviceId);
    expect(online().filter((id) => !offline.includes(id))).toEqual([
      lasting.id,
    ]);
  }, 60_000);
});

it('drops devices that stop answering, and keeps the others', async () => {
  const relay = await startRelay({
    heartbeatIntervalMs: 40,
    maxMissedPongs: 2,
  });
  const responsive = await join(relay);
  const silent = await join(relay, 'user-1', createTestDevice(), {
    socket: { autoPong: false },
  });
  expect((await silent.client.closed).code).toBe(1006);
  expect((await responsive.client.next('peer.offline')).deviceId).toBe(
    silent.id,
  );
  await delay(150);
  expect(isOpen(responsive)).toBe(true);
});

it('fails health checks while it shuts down, tells clients, and stops listening', async () => {
  const relay = await startRelay({ shutdownGraceMs: 10_000 });
  const { client } = await join(relay);
  const health = (): Promise<Response> =>
    fetch(`http://127.0.0.1:${relay.port}/healthz`);
  client.pauseReading();
  const closing = relay.close();
  expect((await health()).status).toBe(503);
  client.resumeReading();
  await closing;
  expect((await client.closed).code).toBe(
    DEVICE_RELAY_CLOSE_CODES.shuttingDown,
  );
  await expect(health()).rejects.toThrow();
});

type Revocation = { userId: string; deviceId: string; revokedAt: number };

interface WebApp {
  devices: Revocation[];
  grants: { grantId: string; revokedAt: number }[];
  pageSize: number;
  latencyMs: number;
  broken: 'down' | 'oversized' | 'redirected' | null;
  failingAfter: string | null;
  requests: { after: string | null; at: number }[];
  fetch: typeof fetch;
}

function webApp(...devices: Revocation[]): WebApp {
  const web: WebApp = {
    devices,
    grants: [],
    pageSize: 1000,
    latencyMs: 0,
    broken: null,
    failingAfter: null,
    requests: [],
    fetch: async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      const after = url.searchParams.get('after');
      const path = `${url.origin}${url.pathname}`;
      expect(new Headers(init?.headers).get('authorization')).toBe(
        `Bearer ${SECRET}`,
      );
      if (path === `${WEB}/live-share-revocations`)
        return Response.json({ revocations: web.grants, nextAfter: null });
      expect(path).toBe(`${WEB}/revocations`);
      web.requests.push({ after, at: Date.now() });
      if (web.latencyMs > 0)
        await new Promise((resolve, reject) => {
          setTimeout(resolve, web.latencyMs);
          init?.signal?.addEventListener('abort', () =>
            reject(new Error('aborted')),
          );
        });
      if (
        web.broken === 'down' ||
        after === web.failingAfter ||
        (web.broken === 'redirected' && init?.redirect === 'error')
      )
        throw new Error('web app unreachable');
      const start = Number(after);
      const end = start + web.pageSize;
      const page = JSON.stringify({
        revocations: web.devices.slice(start, end),
        nextAfter: end < web.devices.length ? end : null,
      });
      return new Response(
        web.broken === 'oversized'
          ? page.replace('{', `{${' '.repeat(REVOCATION_PAGE_MAX_BYTES)}`)
          : page,
      );
    },
  };
  return web;
}

const pull = (
  web: WebApp,
  options: { intervalMs?: number; cycleBudgetMs?: number } = {},
): NonNullable<DeviceRelayServerOptions['revocations']> => ({
  url: `${WEB}/revocations`,
  secret: SECRET,
  fetch: web.fetch,
  intervalMs: 50,
  ...options,
});
const signOut = (
  deviceId: string,
  revokedAt = Date.now(),
  userId = 'user-1',
): Revocation => ({ userId, deviceId, revokedAt });

describe('signing a device out', () => {
  it('closes it promptly on any page of the list, and leaves the others connected', async () => {
    const web = webApp();
    web.pageSize = 1;
    const relay = await startRelay({
      revocations: pull(web, { intervalMs: 300, cycleBudgetMs: 300 }),
    });
    const computer = await join(relay);
    const forgotten = await join(relay);
    const kept = await join(relay);
    const sameId = await join(relay, 'user-2', computer.device);
    const signedOutAt = Date.now();
    web.devices.push(signOut(computer.id), signOut(forgotten.id));
    for (const { client, id } of [computer, forgotten]) {
      expect((await client.closed).code).toBe(unauthorized);
      expect(Date.now() - signedOutAt).toBeLessThan(600);
      expect((await kept.client.next('peer.offline')).deviceId).toBe(id);
    }
    await delay(150);
    expect([kept, sameId].map(isOpen)).toEqual([true, true]);
  });

  it('closes it when it is signed out again later', async () => {
    const web = webApp();
    const relay = await startRelay({ revocations: pull(web) });
    const computer = await join(relay);
    web.devices = [signOut(computer.id, Date.now() - 60_000)];
    const pulls = web.requests.length;
    await waitFor(() => web.requests.length > pulls + 2);
    expect(isOpen(computer)).toBe(true);
    web.devices = [signOut(computer.id)];
    expect((await computer.client.closed).code).toBe(unauthorized);
  });

  it('refuses its earlier tokens from the first moment, however slow and long the list is', async () => {
    const at = Date.now();
    const ids = [1, 2, 3].map(() => createTestDevice().deviceId);
    const web = webApp(...ids.map((id) => signOut(id, at)));
    web.pageSize = 1;
    web.latencyMs = 100;
    const relay = await startRelay({
      revocations: pull(web, { intervalMs: 60_000, cycleBudgetMs: 0 }),
    });
    const from = (user: string, minted: number): Promise<number> =>
      status(relay, createTestToken(user, ids[2] ?? '', mintedAt(minted)));
    expect(await from('user-1', at)).toBe(401);
    expect(await from('user-1', at + 1)).toBe(101);
    expect(await from('user-2', at)).toBe(101);
  });

  it('refuses its tokens until they expire even if the list forgets it', async () => {
    const at = Date.now();
    let clock = at;
    const { deviceId } = createTestDevice();
    const web = webApp(signOut(deviceId, at));
    const relay = await startRelay({
      revocations: pull(web),
      now: () => clock,
      statsIntervalMs: 20,
    });
    web.devices = [signOut(createTestDevice().deviceId, at + 1, 'user-2')];
    const held = (): unknown => stat(relay, 'revocationListEntries');
    await waitFor(() => held() === 2);
    const token = createTestToken('user-1', deviceId, mintedAt(at));
    expect(await status(relay, token)).toBe(401);
    clock = at + DEVICE_RELAY_TOKEN_TTL_MS;
    await waitFor(() => held() === 1);
  });

  it.each(['down', 'oversized', 'redirected'] as const)(
    'keeps serving while the list is %s, warns, and catches up afterwards',
    async (broken) => {
      const web = webApp();
      let clock = Date.now();
      const relay = await startRelay({
        revocations: pull(web),
        now: () => clock,
      });
      const computer = await join(relay);
      web.broken = broken;
      web.devices.push(signOut(computer.id));
      const pulls = web.requests.length;
      await waitFor(() => web.requests.length > pulls + 2);
      expect((await join(relay)).ready.peers).toEqual([computer.device]);
      expect(logged(relay, 'revocation list is stale')).toBe(false);
      clock += 31_000;
      await waitFor(() => logged(relay, 'revocation list is stale'));
      web.broken = null;
      expect((await computer.client.closed).code).toBe(unauthorized);
    },
  );

  it('resumes a list cut short where it stopped, on a fixed schedule', async () => {
    const web = webApp(signOut('a'), signOut('b'), signOut('c'));
    web.pageSize = 1;
    web.devices = web.devices.map((row) => ({
      ...row,
      deviceId: createTestDevice().deviceId,
    }));
    await startRelay({
      revocations: pull(web, { intervalMs: 800, cycleBudgetMs: 700 }),
    });
    web.requests = [];
    web.latencyMs = 400;
    await waitFor(() => web.requests.length >= 6);
    const requests = web.requests.slice(0, 6);
    expect(requests.map((r) => r.after)).toEqual([
      '0',
      '1',
      '1',
      '2',
      '2',
      '0',
    ]);
    const [first, last] = [requests[0]?.at ?? 0, requests[5]?.at ?? 0];
    expect(last - first).toBeLessThan(3_200);
  }, 20_000);

  it('still reads the first pages while a later one keeps failing, without hammering the web app', async () => {
    const { deviceId } = createTestDevice();
    const earlier = Date.now() - 60_000;
    const other = signOut(createTestDevice().deviceId);
    const web = webApp(signOut(deviceId, earlier), other);
    web.pageSize = 1;
    web.failingAfter = '1';
    const relay = await startRelay({
      revocations: pull(web, { intervalMs: 100 }),
    });
    const token = createTestToken('user-1', deviceId, mintedAt(earlier + 1));
    expect(await status(relay, token)).toBe(101);
    web.devices = [signOut(deviceId), other];
    let refused = false;
    for (let tries = 0; tries < 20 && !refused; tries += 1) {
      await delay(100);
      refused = (await status(relay, token)) === 401;
    }
    expect(refused).toBe(true);
    const from = web.requests.length;
    await delay(600);
    const pulls = web.requests.length - from;
    expect(pulls).toBeGreaterThan(1);
    expect(pulls).toBeLessThan(14);
  });

  it('refuses every token as old as a sign-out it had no room to keep', async () => {
    const now = Date.now();
    const victim = createTestDevice().deviceId;
    const web = webApp(signOut(victim, now - 1_000, 'user-victim'));
    for (let index = 0; index < MAX_HELD_REVOCATIONS; index += 1)
      web.devices.push(
        signOut(String(index).padStart(22, '0'), now, `user-${index}`),
      );
    const relay = await startRelay({
      revocations: pull(web, { intervalMs: 60_000 }),
    });
    const from = (user: string, minted: number): Promise<number> =>
      status(relay, createTestToken(user, victim, mintedAt(minted)));
    expect(await from('user-victim', now - 1_000)).toBe(401);
    expect(await from('user-other', now - 1_000)).toBe(401);
    expect(await from('user-other', now - 999)).toBe(101);
  });

  it('shows it offline at once and cuts it off if it never answers the close', async () => {
    const web = webApp();
    const relay = await startRelay({
      revocations: pull(web),
      revokedCloseGraceMs: 300,
      statsIntervalMs: 20,
    });
    const computer = await join(relay);
    const phone = await join(relay);
    computer.client.pauseReading();
    web.devices.push(signOut(computer.id));
    expect((await phone.client.next('peer.offline')).deviceId).toBe(
      computer.id,
    );
    await waitFor(() => stat(relay, 'connections') === 1, 2_000);
  });

  it('closes a long-lived connection for an old sign-out, without keeping the entry', async () => {
    const web = webApp();
    const at = Date.now();
    let clock = at;
    const relay = await startRelay({
      revocations: pull(web, { intervalMs: 400 }),
      now: () => clock,
      statsIntervalMs: 20,
    });
    const device = createTestDevice();
    const computer = await join(relay, 'user-1', device, {
      token: createTestToken('user-1', device.deviceId, mintedAt(at)),
    });
    clock += 2 * DEVICE_RELAY_TOKEN_TTL_MS;
    web.devices.push(signOut(computer.id, at + 1));
    expect((await computer.client.closed).code).toBe(unauthorized);
    const from = relay.logger.entries.length;
    const held = (): unknown => stat(relay, 'revocationListEntries', from);
    await waitFor(() => held() !== undefined);
    expect(held()).toBe(0);
  });

  it('stops asking for the list when the relay closes, even mid-page', async () => {
    const web = webApp();
    const relay = await startRelay({ revocations: pull(web) });
    web.latencyMs = 200;
    const pulls = web.requests.length;
    await waitFor(() => web.requests.length > pulls);
    await relay.close();
    const atClose = web.requests.length;
    await delay(400);
    expect(web.requests).toHaveLength(atClose);
    expect(logged(relay, 'pull failed')).toBe(false);
  });
});

describe('starting from the environment', () => {
  const start = async (
    environment: Record<string, string>,
  ): Promise<DeviceRelayServer> => {
    const server = await main(
      {
        DEVICE_RELAY_TOKEN_SECRET: TEST_TOKEN_SECRET,
        PORT: '0',
        ...environment,
      },
      { on: () => undefined },
      createMemoryLogger(),
    );
    cleanups.push(() => server.close());
    return server;
  };

  it.each([
    [/must be set together/, `${WEB}/revocations`, ''],
    [
      /must be an https URL/,
      'http://relay:hunter2@web.example.test/revocations?key=leak',
      SECRET,
    ],
    [
      /must not carry credentials/,
      'https://relay:hunter2@web.example.test/revocations?key=leak',
      SECRET,
    ],
  ])(
    'refuses %s and repeats no part of the URL',
    async (reason, url, secret) => {
      const refusal = start({
        DEVICE_RELAY_REVOCATIONS_URL: url,
        DEVICE_RELAY_REVOCATIONS_SECRET: secret,
      });
      await expect(refusal).rejects.toThrow(reason);
      await expect(refusal).rejects.not.toThrow(/hunter2|leak|example/);
    },
  );

  it('runs without the sign-out list, or with one that only answers later, and tells its web app about computers', async () => {
    const { deviceId } = createTestDevice();
    const requests: string[] = [];
    let answering = false;
    const origin = await listen((request, response) => {
      requests.push(`${request.method} ${request.url?.split('?')[0]}`);
      const allowed =
        answering && request.headers.authorization === `Bearer ${SECRET}`;
      response
        .writeHead(allowed ? 200 : 503)
        .end(
          JSON.stringify({ revocations: [signOut(deviceId)], nextAfter: null }),
        );
    });
    const token = createTestToken(
      'user-1',
      deviceId,
      mintedAt(Date.now() - 60_000),
    );
    expect(await status(await start({}), token)).toBe(101);
    expect(requests).toEqual([]);
    const relay = await start({
      DEVICE_RELAY_REVOCATIONS_URL: `${origin}/relay/revocations`,
      DEVICE_RELAY_REVOCATIONS_SECRET: SECRET,
    });
    expect(requests).toContain('GET /relay/revocations');
    expect(await status(relay, token)).toBe(101);
    await join(relay, 'user-9');
    await waitFor(() => requests.includes('POST /relay/computer-connected'));
    answering = true;
    let refused = false;
    for (let tries = 0; tries < 60 && !refused; tries += 1) {
      await delay(500);
      refused = (await status(relay, token)) === 401;
    }
    expect(refused).toBe(true);
  }, 40_000);
});

describe('telling the web app that a computer connected', () => {
  const sink = (
    code: number,
    flushMs: number,
  ): {
    posts: { url: string; authorization: string | null; body: unknown }[];
    computerConnected: DeviceRelayServerOptions['computerConnected'];
  } => {
    const posts: ReturnType<typeof sink>['posts'] = [];
    return {
      posts,
      computerConnected: {
        url: `${WEB}/computer-connected`,
        secret: SECRET,
        flushMs,
        fetch: (input, init) => {
          posts.push({
            url: String(input instanceof Request ? input.url : input),
            authorization: new Headers(init?.headers).get('authorization'),
            body: JSON.parse(
              typeof init?.body === 'string' ? init.body : 'null',
            ),
          });
          return Promise.resolve(new Response(null, { status: code }));
        },
      },
    };
  };

  it('names each account once for its controllable computers only, and logs no account', async () => {
    const { posts, computerConnected } = sink(202, 2_000);
    const relay = await startRelay({ computerConnected });
    const computer = await join(relay);
    await join(relay);
    await join(relay, 'user-2');
    await join(relay, 'user-3', of('mobile'));
    await join(relay, 'user-4', of('hosted'));
    await join(relay, 'user-5', {
      ...createTestDevice(),
      acceptsRemoteControl: false,
    });
    await waitFor(() => posts.length > 0);
    await delay(200);
    expect(posts).toEqual([
      {
        url: `${WEB}/computer-connected`,
        authorization: `Bearer ${SECRET}`,
        body: { userIds: ['user-1', 'user-2'] },
      },
    ]);
    await join(relay, 'user-1', computer.device);
    await waitFor(() => posts.length > 1);
    expect(posts[1]?.body).toEqual({ userIds: ['user-1'] });
    expect(JSON.stringify(relay.logger.entries)).not.toMatch(
      new RegExp(`user-1|${SECRET}`),
    );
  });

  it('does not retry a refused notice', async () => {
    const { posts, computerConnected } = sink(503, 20);
    const relay = await startRelay({ computerConnected });
    await join(relay);
    await waitFor(() => logged(relay, 'computer connected notice refused'));
    await delay(100);
    expect(posts).toHaveLength(1);
  });
});

describe('live share viewers', () => {
  const GRANT = '11111111-2222-4333-8444-555555555555';
  const OTHER_GRANT = '11111111-2222-4333-8444-666666666666';
  const sharing = { features: [DEVICE_RELAY_FEATURE_LIVE_SHARE] };
  const grantTo = (
    hostDeviceId: string,
    grantId = GRANT,
  ): { grant: DeviceRelayLiveShareGrant } => ({
    grant: { grantId, hostUserId: 'owner', hostDeviceId },
  });
  const share = (web = webApp()): ReturnType<typeof startRelay> =>
    startRelay({ liveShareEnabled: true, revocations: pull(web) });
  const answer = (
    from: Joined,
    to: string,
    payload = bytes(32),
    grantId = GRANT,
  ): void =>
    from.client.sendBinary(
      encodeDeviceRelayLiveShareDataFrame(grantId, to, payload),
    );
  const receiveShared = async (at: Joined): Promise<unknown> =>
    decodeDeviceRelayLiveShareDataFrame(await at.client.nextBinary());

  it('are refused while live share is off, when it cannot revoke, and for the owner itself', async () => {
    const { deviceId } = createTestDevice();
    const { grant } = grantTo(createTestDevice().deviceId);
    const token = createLiveShareTestToken('viewer', deviceId, grant);
    const off = await startRelay();
    expect(await status(off, token)).toBe(401);
    expect(await status(off, createTestToken('viewer', deviceId))).toBe(101);
    await expect(startRelay({ liveShareEnabled: true })).rejects.toThrow(
      /revocation/,
    );
    const on = await share();
    expect(await status(on, token)).toBe(101);
    expect(
      await status(on, createLiveShareTestToken('owner', deviceId, grant)),
    ).toBe(401);
  });

  it('reach only the host their grant names, and nobody else reaches them', async () => {
    const relay = await share();
    const host = await join(relay, 'owner', of('desktop'), sharing);
    const laptop = await join(relay, 'owner', of('desktop'), sharing);
    const own = await join(relay, 'viewer');
    const stranger = await join(relay, 'stranger');
    const viewer = await join(relay, 'viewer', of('desktop'), grantTo(host.id));
    expect(viewer.ready.peers).toEqual([host.device]);
    expect(viewer.ready.features).toContain(DEVICE_RELAY_FEATURE_LIVE_SHARE);
    expect(await host.client.next('live-share.peer.online')).toMatchObject({
      grantId: GRANT,
      userId: 'viewer',
      peer: { deviceId: viewer.id },
    });
    send(viewer, host.id, bytes(64, 3));
    expect(await receiveShared(host)).toEqual({
      grantId: GRANT,
      deviceId: viewer.id,
      payload: bytes(64, 3),
    });
    answer(host, viewer.id, bytes(32, 9));
    expect(await receive(viewer)).toEqual({
      deviceId: host.id,
      payload: bytes(32, 9),
    });

    for (const { id } of [laptop, own, stranger]) {
      send(viewer, id);
      expect((await viewer.client.next('undeliverable')).deviceId).toBe(id);
    }
    for (const sender of [own, stranger]) {
      send(sender, viewer.id);
      expect((await sender.client.next('undeliverable')).deviceId).toBe(
        viewer.id,
      );
    }
    answer(laptop, viewer.id);
    answer(host, viewer.id, bytes(32), OTHER_GRANT);
    for (const [at, grantId] of [
      [laptop, GRANT],
      [host, OTHER_GRANT],
    ] as const)
      expect(await at.client.next('live-share.undeliverable')).toEqual({
        type: 'live-share.undeliverable',
        grantId,
        deviceId: viewer.id,
      });
    await delay(50);
    expect(laptop.client.pending('live-share.peer.online')).toEqual([]);
    for (const { client } of [laptop, own, stranger, viewer]) {
      expect(client.pendingBinaryCount()).toBe(0);
      expect(
        client
          .pending('peer.online')
          .filter(({ peer }) => peer.deviceId === viewer.id),
      ).toEqual([]);
    }
    send(laptop, host.id);
    expect((await receive(host))?.deviceId).toBe(laptop.id);
    await host.client.close();
    expect((await viewer.client.next('peer.offline')).deviceId).toBe(host.id);
  });

  it('exchange full-size frames with the host; larger ones are refused without closing anyone', async () => {
    const relay = await startRelay({
      liveShareEnabled: true,
      revocations: pull(webApp()),
      limits: { maxFrameBytes: DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES + 1 },
    });
    const host = await join(relay, 'owner', of('desktop'), sharing);
    const laptop = await join(relay, 'owner');
    const viewer = await join(relay, 'viewer', of('desktop'), grantTo(host.id));
    const full = bytes(DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES);
    answer(host, viewer.id, full);
    const atViewer = await viewer.client.nextBinary();
    expect(atViewer.byteLength).toBe(DEVICE_RELAY_MAX_FRAME_BYTES);
    expect(decodeDeviceRelayDataFrame(atViewer)?.payload).toEqual(full);
    send(viewer, host.id, full);
    expect(await receiveShared(host)).toMatchObject({ payload: full });

    const over = bytes(DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES + 1);
    answer(host, viewer.id, over);
    send(viewer, host.id, over);
    expect(await host.client.next('error')).toMatchObject(invalid);
    expect(await viewer.client.next('error')).toMatchObject(invalid);
    send(host, laptop.id, over);
    expect(await host.client.next('error')).toMatchObject(invalid);
    await delay(50);
    for (const joined of [host, viewer, laptop]) {
      expect(joined.client.pendingBinaryCount()).toBe(0);
      expect(isOpen(joined)).toBe(true);
    }
  });

  it('stay hidden from a host that has not said it supports live share, and from phones', async () => {
    const relay = await share();
    const host = await join(relay, 'owner', of('desktop'));
    const viewer = await join(relay, 'viewer', of('desktop'), grantTo(host.id));
    expect(viewer.ready.peers).toEqual([]);
    send(viewer, host.id);
    expect((await viewer.client.next('undeliverable')).deviceId).toBe(host.id);
    answer(host, viewer.id);
    expect(await host.client.next('error')).toMatchObject(invalid);
    expect(host.client.pending('live-share.peer.online')).toEqual([]);
    expect(host.client.pendingBinaryCount()).toBe(0);
    host.client.sendJson({
      type: 'device.update',
      device: host.device,
      ...sharing,
    });
    expect(await host.client.next('live-share.peer.online')).toMatchObject({
      grantId: GRANT,
      userId: 'viewer',
    });
    expect((await viewer.client.next('peer.online')).peer).toEqual(host.device);

    const phone = await join(relay, 'owner', of('mobile'), sharing);
    const other = await join(
      relay,
      'viewer-2',
      of('desktop'),
      grantTo(phone.id, OTHER_GRANT),
    );
    expect(other.ready.peers).toEqual([]);
    await delay(50);
    expect(phone.client.pending('live-share.peer.online')).toEqual([]);
  });

  it('get only a few connections per grant, so one cannot take every place', async () => {
    const relay = await share();
    const host = await join(relay, 'owner', of('desktop'), sharing);
    for (let index = 0; index < 4; index += 1)
      await join(relay, 'viewer', of('desktop'), grantTo(host.id));
    const extra = of('desktop');
    const client = await open(
      relay,
      createLiveShareTestToken(
        'viewer',
        extra.deviceId,
        grantTo(host.id).grant,
      ),
    );
    client.sendHello(extra);
    expect((await client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.tooManyDevices,
    );
    const other = await join(
      relay,
      'viewer-2',
      of('desktop'),
      grantTo(host.id, OTHER_GRANT),
    );
    expect(other.ready.peers).toEqual([host.device]);
  });

  it('are cut off when their grant is revoked; other grants and their own devices are not', async () => {
    const web = webApp();
    const relay = await share(web);
    const host = await join(relay, 'owner', of('desktop'), sharing);
    const grant = grantTo(host.id);
    const viewer = await join(relay, 'viewer', of('desktop'), grant);
    const other = await join(
      relay,
      'viewer-2',
      of('desktop'),
      grantTo(host.id, OTHER_GRANT),
    );
    const own = await join(relay, 'viewer');
    const earlier = createLiveShareTestToken('viewer', viewer.id, grant.grant);
    web.grants.push({ grantId: GRANT, revokedAt: Date.now() });
    expect((await viewer.client.closed).code).toBe(unauthorized);
    expect(await host.client.next('live-share.peer.offline')).toEqual({
      type: 'live-share.peer.offline',
      grantId: GRANT,
      deviceId: viewer.id,
    });
    expect(await status(relay, earlier)).toBe(401);
    send(other, host.id);
    expect(await receiveShared(host)).toMatchObject({ grantId: OTHER_GRANT });
    expect(isOpen(own)).toBe(true);
  });
});
