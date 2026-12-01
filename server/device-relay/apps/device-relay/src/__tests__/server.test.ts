import { Duplex } from 'node:stream';
import tokenVectors from '../../../../packages/protocol/src/device-relay/fixtures/token-vectors.json';
import { signDeviceRelayToken, verifyDeviceRelayToken } from '../token';
import {
  PRESENCE_NOTICE_BYTES,
  resolveDeviceRelayLimits,
  worstCaseMemoryBytes,
} from '../limits';

import {
  decodeDeviceRelayDataFrame,
  DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES,
  DEVICE_RELAY_SUBPROTOCOL,
  deviceRelaySubprotocols,
  DEVICE_RELAY_FEATURE_DEVICE_KIND,
  DeviceRelayDeviceInfoSchema,
  DeviceRelayTokenClaimsSchema,
  encodeDeviceRelayDataFrame,
  type DeviceRelayDeviceInfo,
} from '@canopy/protocol/device-relay';
import { WebSocket, type ClientOptions } from 'ws';

import {
  createDeviceRelayServer,
  DEVICE_RELAY_CLOSE_CODES,
  QUEUED_FRAME_OVERHEAD_BYTES,
  rejectUpgrade,
  type DeviceRelayServer,
  type DeviceRelayServerOptions,
} from '../server';
import {
  createMemoryLogger,
  createTestDevice,
  createTestToken,
  delay,
  RelayTestClient,
  TEST_TOKEN_SECRET,
  upgradeStatus,
} from '../testing/relay-test-client';

const servers: DeviceRelayServer[] = [];
const clients: RelayTestClient[] = [];

/** Rate limits that never get in the way of a test about something else. */
const UNLIMITED = {
  burstBytes: 1024 ** 3,
  bytesPerSecond: 1024 ** 3,
  burstMessages: 1_000_000,
  messagesPerSecond: 1_000_000,
};

async function startRelay(
  overrides: Partial<DeviceRelayServerOptions> = {},
): Promise<
  DeviceRelayServer & { logger: ReturnType<typeof createMemoryLogger> }
> {
  const logger = createMemoryLogger();
  const server = await createDeviceRelayServer({
    port: 0,
    host: '127.0.0.1',
    tokenSecret: TEST_TOKEN_SECRET,
    logger,
    ...overrides,
  });
  servers.push(server);
  return Object.assign(server, { logger });
}

async function connect(
  port: number,
  userId: string,
  device: DeviceRelayDeviceInfo,
  options: ClientOptions = {},
): ReturnType<typeof RelayTestClient.connect> {
  const connected = await RelayTestClient.connect(
    port,
    userId,
    device,
    options,
  );
  clients.push(connected.client);
  return connected;
}

async function open(
  port: number,
  options: Parameters<typeof RelayTestClient.open>[1] = {},
): Promise<RelayTestClient> {
  const client = await RelayTestClient.open(port, options);
  clients.push(client);
  return client;
}

function payloadOf(size: number, fill = 7): Uint8Array {
  return new Uint8Array(size).fill(fill);
}

/** A payload that carries its sequence number in its first four bytes. */
function numberedPayload(index: number, size: number): Uint8Array {
  const payload = Buffer.alloc(size, 1);
  payload.writeUInt32BE(index, 0);
  return payload;
}

function sequenceOf(frame: Buffer): number {
  const decoded = decodeDeviceRelayDataFrame(frame);
  if (decoded === null) throw new Error('Not a data frame');
  return Buffer.from(decoded.payload).readUInt32BE(0);
}

/** Collects every binary frame a client receives, in order. */
function collectFrames(client: RelayTestClient): Buffer[] {
  const frames: Buffer[] = [];
  client.socket.on('message', (data, isBinary) => {
    if (isBinary && Buffer.isBuffer(data)) frames.push(data);
  });
  return frames;
}

async function waitFor(
  condition: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting');
    await delay(10);
  }
}

/**
 * Sends frames to a paused reader until its kernel buffers are full, so
 * frames stay queued in the relay. A non-zero queue alone does not mean full:
 * a write on its way to the kernel counts until it lands, and a relay that
 * paused the sender at the mark keeps draining into whatever buffer space is
 * left. Full is a queue that stays non-empty and unchanged with nothing more
 * sent. The loop runs to a deadline rather than a round count, because hosts
 * differ in buffer sizes and speed (Cloud Build workers need longer).
 */
async function fillUntilQueued(
  relay: DeviceRelayServer,
  sender: RelayTestClient,
  deviceId: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (sender.socket.bufferedAmount < 8 * 1024 * 1024) {
      for (let index = 0; index < 8; index += 1) {
        sender.sendBinary(
          encodeDeviceRelayDataFrame(deviceId, payloadOf(32 * 1024)),
        );
      }
    }
    await delay(5);
    if (relay.queuedBytes() > 0 && (await queueHoldsWithoutSends(relay))) {
      return;
    }
  }
  throw new Error('The relay never kept frames queued for the paused reader');
}

/** True when the relay queue stays non-empty and unchanged for 300 ms. */
async function queueHoldsWithoutSends(
  relay: DeviceRelayServer,
): Promise<boolean> {
  let last = relay.queuedBytes();
  for (let sample = 0; sample < 3; sample += 1) {
    await delay(100);
    const current = relay.queuedBytes();
    if (current === 0 || current !== last) return false;
    last = current;
  }
  return true;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map((client) => client.close()));
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

describe('device relay HTTP surface', () => {
  it('answers health checks and 404s other paths', async () => {
    const relay = await startRelay();
    const health = await fetch(`http://127.0.0.1:${relay.port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.text()).toBe('ok');

    const other = await fetch(`http://127.0.0.1:${relay.port}/v2/connect`);
    expect(other.status).toBe(404);
  });

  it('upgrades only on the connect path and tells v1 clients to upgrade', async () => {
    const relay = await startRelay();
    const token = createTestToken('user-1', createTestDevice().deviceId);
    expect(await upgradeStatus(relay.port, { path: '/elsewhere', token })).toBe(
      404,
    );
    expect(
      await upgradeStatus(relay.port, { path: '/v1/connect', token }),
    ).toBe(426);
    expect(await upgradeStatus(relay.port, { token })).toBe(101);
  });

  it('survives a client that resets while an upgrade is rejected', async () => {
    const socket = new Duplex({
      read(): void {},
      write(_chunk, _encoding, callback): void {
        callback(
          Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
        );
      },
    });
    rejectUpgrade(socket, '404 Not Found');
    await delay(20);
    expect(socket.destroyed).toBe(true);
  });

  it('refuses upgrades beyond the connection limit', async () => {
    const relay = await startRelay({ limits: { maxConnections: 1 } });
    await connect(relay.port, 'user-1', createTestDevice());
    expect(
      await upgradeStatus(relay.port, {
        token: createTestToken('user-1', createTestDevice().deviceId),
      }),
    ).toBe(503);
  });
});

describe('device relay authentication', () => {
  it('authenticates during the upgrade and never echoes the token', async () => {
    const relay = await startRelay();
    const device = createTestDevice('Laptop');
    const { client, ready } = await connect(relay.port, 'user-1', device);
    expect(client.socket.protocol).toBe(DEVICE_RELAY_SUBPROTOCOL);
    expect(ready).toEqual({
      type: 'ready',
      features: [DEVICE_RELAY_FEATURE_DEVICE_KIND],
      deviceId: device.deviceId,
      peers: [],
    });
  });

  it('advertises the connection lifetime it is configured with', async () => {
    const relay = await startRelay({ maxConnectionAgeMs: 86_400_000 });
    const device = createTestDevice();
    const { ready } = await connect(relay.port, 'user-1', device);
    expect(ready).toEqual({
      type: 'ready',
      features: [DEVICE_RELAY_FEATURE_DEVICE_KIND],
      deviceId: device.deviceId,
      peers: [],
      maxConnectionAgeMs: 86_400_000,
    });
  });

  it('refuses upgrades without a valid token', async () => {
    const relay = await startRelay();
    const deviceId = createTestDevice().deviceId;
    const token = createTestToken('user-1', deviceId);
    expect(await upgradeStatus(relay.port)).toBe(400);
    // The token alone, without the relay protocol.
    expect(
      await upgradeStatus(relay.port, {
        subprotocols: deviceRelaySubprotocols(token).slice(1),
      }),
    ).toBe(400);
    expect(
      await upgradeStatus(relay.port, {
        token: createTestToken('user-1', deviceId, {
          secret: `${TEST_TOKEN_SECRET}-wrong`,
        }),
      }),
    ).toBe(401);
    expect(
      await upgradeStatus(relay.port, {
        token: createTestToken('user-1', deviceId, {
          expiresAt: Date.now() - 1,
        }),
      }),
    ).toBe(401);
    expect(relay.logger.entries).toContainEqual(
      expect.objectContaining({
        message: 'device relay upgrade rejected',
        meta: { reason: 'expired' },
      }),
    );
  });

  it('closes when hello names a device the token was not minted for', async () => {
    const relay = await startRelay();
    const client = await open(relay.port, {
      token: createTestToken('user-1', createTestDevice().deviceId),
    });
    client.sendHello(createTestDevice());
    expect(await client.next('error')).toMatchObject({ code: 'unauthorized' });
    expect((await client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.unauthorized,
    );
  });

  it('rejects a device ID that is not derived from its public key', async () => {
    const relay = await startRelay();
    const device = createTestDevice();
    const other = createTestDevice();
    const client = await open(relay.port, {
      token: createTestToken('user-1', device.deviceId),
    });
    client.sendHello({ ...device, publicKey: other.publicKey });
    expect(await client.next('error')).toMatchObject({ code: 'unauthorized' });
  });

  it('closes when a binary frame arrives before hello', async () => {
    const relay = await startRelay();
    const client = await open(relay.port, {
      token: createTestToken('user-1', createTestDevice().deviceId),
    });
    client.sendBinary(payloadOf(4));
    expect((await client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.invalidMessage,
    );
  });

  it('closes sockets that do not say hello in time', async () => {
    const relay = await startRelay({ helloTimeoutMs: 50 });
    const client = await open(relay.port, {
      token: createTestToken('user-1', createTestDevice().deviceId),
    });
    expect((await client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.helloTimeout,
    );
  });

  it('does not time out a socket that said hello', async () => {
    const relay = await startRelay({ helloTimeoutMs: 50 });
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    await delay(150);
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe('device relay presence', () => {
  it('lists online devices of the same account and announces newcomers', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice('Laptop');
    const desktop = createTestDevice('Desktop');
    const first = await connect(relay.port, 'user-1', laptop);
    await connect(relay.port, 'user-2', createTestDevice('Stranger'));
    const second = await connect(relay.port, 'user-1', desktop);
    expect(second.ready.peers).toEqual([laptop]);
    expect(await first.client.next('peer.online')).toEqual({
      type: 'peer.online',
      peer: desktop,
    });
    await delay(50);
    expect(first.client.pending('peer.online')).toEqual([]);
  });

  it('broadcasts peer.offline when a device disconnects', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice('Laptop');
    const desktop = createTestDevice('Desktop');
    const first = await connect(relay.port, 'user-1', laptop);
    const second = await connect(relay.port, 'user-1', desktop);
    await first.client.next('peer.online');
    await second.client.close();
    expect(await first.client.next('peer.offline')).toEqual({
      type: 'peer.offline',
      deviceId: desktop.deviceId,
    });
  });

  it('replaces an older connection for the same device', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice('Laptop');
    const desktop = createTestDevice('Desktop');
    const watcher = await connect(relay.port, 'user-1', desktop);
    const original = await connect(relay.port, 'user-1', laptop);
    await watcher.client.next('peer.online');

    const replacement = await connect(relay.port, 'user-1', laptop);
    expect(replacement.ready.peers).toEqual([desktop]);
    expect(await original.client.next('error')).toMatchObject({
      code: 'replaced',
    });
    expect((await original.client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.replaced,
    );
    expect(await watcher.client.next('peer.online')).toEqual({
      type: 'peer.online',
      peer: laptop,
    });
    await delay(50);
    expect(watcher.client.pending('peer.offline')).toEqual([]);

    watcher.client.sendBinary(
      encodeDeviceRelayDataFrame(laptop.deviceId, payloadOf(16)),
    );
    const frame = decodeDeviceRelayDataFrame(
      await replacement.client.nextBinary(),
    );
    expect(frame?.deviceId).toBe(desktop.deviceId);
  });

  it('forwards a secret answer byte for byte and never logs or keeps it (U7)', async () => {
    // A paired phone's secret-request.settle travels sealed; even a payload
    // carrying a value in the clear passes through untouched and unlogged.
    const CANARY = 'canary-8d2f4b6a-relay';
    const relay = await startRelay();
    const phone = createTestDevice('Phone');
    const desktop = createTestDevice('Desktop');
    const host = await connect(relay.port, 'user-1', desktop);
    const controller = await connect(relay.port, 'user-1', phone);
    await host.client.next('peer.online');
    const payload = Buffer.from(
      JSON.stringify({
        kind: 'request',
        method: 'secret-request.settle',
        params: { values: { NPM_TOKEN: CANARY } },
      }),
    );
    controller.client.sendBinary(
      encodeDeviceRelayDataFrame(desktop.deviceId, payload),
    );
    const frame = decodeDeviceRelayDataFrame(await host.client.nextBinary());
    expect(frame?.deviceId).toBe(phone.deviceId);
    expect(Buffer.from(frame?.payload ?? []).equals(payload)).toBe(true);
    controller.client.socket.close();
    await host.client.next('peer.offline');
    expect(JSON.stringify(relay.logger.entries)).not.toContain(CANARY);
  });

  it('does not let another account replace a device', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice('Laptop');
    const desktop = createTestDevice('Desktop');
    const sibling = await connect(relay.port, 'user-1', desktop);
    const victim = await connect(relay.port, 'user-1', laptop);
    await sibling.client.next('peer.online');

    // Device info is public to the account's devices; another account
    // presenting it gets its own registration.
    const other = await connect(relay.port, 'user-2', laptop);
    expect(other.ready.peers).toEqual([]);
    await delay(50);
    expect(victim.client.socket.readyState).toBe(WebSocket.OPEN);
    expect(sibling.client.pending('peer.offline')).toEqual([]);

    sibling.client.sendBinary(
      encodeDeviceRelayDataFrame(laptop.deviceId, payloadOf(16)),
    );
    await victim.client.nextBinary();
    await delay(50);
    expect(other.client.pendingBinaryCount()).toBe(0);
  });

  it('limits how many devices one account can connect', async () => {
    const relay = await startRelay({ maxDevicesPerAccount: 2 });
    const laptop = createTestDevice('Laptop');
    await connect(relay.port, 'user-1', laptop);
    await connect(relay.port, 'user-1', createTestDevice('Desktop'));

    const third = createTestDevice('Third');
    const extra = await open(relay.port, {
      token: createTestToken('user-1', third.deviceId),
    });
    extra.sendHello(third);
    expect(await extra.next('error')).toMatchObject({
      code: 'too_many_devices',
    });
    expect((await extra.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.tooManyDevices,
    );

    // A device already counted can reconnect; other accounts are unaffected.
    await connect(relay.port, 'user-1', laptop);
    await connect(relay.port, 'user-2', createTestDevice());
  });

  it('coalesces presence for a peer that is not draining', async () => {
    const highWater = 64 * 1024;
    const relay = await startRelay({
      limits: { socketHighWaterBytes: highWater },
      stallTimeoutMs: 60_000,
      maxMissedPongs: 1_000,
      rateLimits: UNLIMITED,
    });
    const sender = await connect(relay.port, 'user-1', createTestDevice());
    const desktop = createTestDevice('Desktop');
    const stalled = await connect(relay.port, 'user-1', desktop);
    await sender.client.next('peer.online');
    stalled.client.pauseReading();
    for (
      let round = 0;
      round < 400 && relay.queuedBytes() <= highWater;
      round += 1
    ) {
      for (let index = 0; index < 8; index += 1) {
        sender.client.sendBinary(
          encodeDeviceRelayDataFrame(desktop.deviceId, payloadOf(32 * 1024)),
        );
      }
      await delay(5);
    }
    await delay(100);
    const before = relay.queuedBytes();

    // Devices of the account come and go many times.
    const lasting = createTestDevice('Lasting');
    for (let cycle = 0; cycle < 60; cycle += 1) {
      const transient = await connect(
        relay.port,
        'user-1',
        createTestDevice(`Transient ${cycle}`),
      );
      await transient.client.close();
    }
    await connect(relay.port, 'user-1', lasting);
    await delay(200);
    // Notices go out until the stalled peer passes its mark, then coalesce:
    // 120 notices would add over 60 KB. Where the queue stood before depends
    // on how many frames the relay read in its last batch from the sender.
    expect(relay.queuedBytes()).toBeLessThanOrEqual(
      Math.max(before, highWater) + 2048,
    );

    // When it reads again, its view of who is online is exact.
    const notices: Array<{ type: string; deviceId: string }> = [];
    stalled.client.socket.on('message', (data, isBinary) => {
      if (isBinary || !Buffer.isBuffer(data)) return;
      const message: unknown = JSON.parse(data.toString('utf8'));
      if (
        typeof message === 'object' &&
        message !== null &&
        'type' in message &&
        typeof message.type === 'string' &&
        message.type.startsWith('peer.')
      ) {
        const deviceId =
          'deviceId' in message && typeof message.deviceId === 'string'
            ? message.deviceId
            : 'peer' in message &&
                typeof message.peer === 'object' &&
                message.peer !== null &&
                'deviceId' in message.peer &&
                typeof message.peer.deviceId === 'string'
              ? message.peer.deviceId
              : '';
        notices.push({ type: message.type, deviceId });
      }
    });
    stalled.client.resumeReading();
    await waitFor(
      () => notices.some((notice) => notice.deviceId === lasting.deviceId),
      20_000,
    );
    await delay(300);
    const online = new Set<string>();
    for (const notice of notices) {
      if (notice.type === 'peer.online') online.add(notice.deviceId);
      else online.delete(notice.deviceId);
    }
    expect(Array.from(online)).toEqual([lasting.deviceId]);
  }, 60_000);

  it('limits sockets per account before hello, so one account cannot fill the relay', async () => {
    const relay = await startRelay({
      maxDevicesPerAccount: 2,
      limits: { maxConnections: 6 },
    });
    // Twice the device limit: room for each device to replace its socket.
    for (let index = 0; index < 4; index += 1) {
      await open(relay.port, {
        token: createTestToken('user-1', createTestDevice().deviceId),
      });
    }
    expect(
      await upgradeStatus(relay.port, {
        token: createTestToken('user-1', createTestDevice().deviceId),
      }),
    ).toBe(429);
    // Other accounts still get in.
    await connect(relay.port, 'user-2', createTestDevice());
    // A closed socket frees its account's slot.
    const last = clients[clients.length - 2];
    if (last === undefined) throw new Error('No pending socket.');
    await last.close();
    await delay(50);
    await connect(relay.port, 'user-1', createTestDevice());
  });

  it('applies device updates and re-announces the device', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice('Laptop');
    const desktop = createTestDevice('Desktop');
    const first = await connect(relay.port, 'user-1', laptop);
    const second = await connect(relay.port, 'user-1', desktop);
    await first.client.next('peer.online');

    const updated = { ...laptop, acceptsRemoteControl: false };
    first.client.sendJson({ type: 'device.update', device: updated });
    expect(await second.client.next('peer.online')).toEqual({
      type: 'peer.online',
      peer: updated,
    });
  });

  it('refuses a device update that changes the device ID', async () => {
    const relay = await startRelay();
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    client.sendJson({ type: 'device.update', device: createTestDevice() });
    expect(await client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
  });

  it('rate limits device updates on their own', async () => {
    const relay = await startRelay({
      now: () => 0,
      rateLimits: { burstDeviceUpdates: 2, deviceUpdatesPerSecond: 1 },
    });
    const laptop = createTestDevice('Laptop');
    const sender = await connect(relay.port, 'user-1', laptop);
    const watcher = await connect(relay.port, 'user-1', createTestDevice());
    await sender.client.next('peer.online');

    for (let index = 0; index < 3; index += 1) {
      sender.client.sendJson({
        type: 'device.update',
        device: { ...laptop, name: `Laptop ${index}` },
      });
    }
    expect(await sender.client.next('error')).toMatchObject({
      code: 'rate_limited',
    });
    await watcher.client.next('peer.online');
    await watcher.client.next('peer.online');
    await delay(50);
    expect(watcher.client.pending('peer.online')).toEqual([]);
  });

  it('echoes ping as pong and answers unknown messages', async () => {
    const relay = await startRelay();
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    client.sendJson({ type: 'ping', sentAt: 42 });
    expect(await client.next('pong')).toEqual({ type: 'pong', sentAt: 42 });
    client.sendJson({ type: 'teleport' });
    expect(await client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });
});

describe('device relay data frames', () => {
  it('forwards frames between devices of one account, rewriting the source', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const first = await connect(relay.port, 'user-1', laptop);
    const second = await connect(relay.port, 'user-1', desktop);

    first.client.sendBinary(
      encodeDeviceRelayDataFrame(desktop.deviceId, numberedPayload(7, 16)),
    );
    const frame = await second.client.nextBinary();
    expect(decodeDeviceRelayDataFrame(frame)?.deviceId).toBe(laptop.deviceId);
    expect(sequenceOf(frame)).toBe(7);
  });

  it('reports frames to offline devices as undeliverable', async () => {
    const relay = await startRelay();
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    const missing = createTestDevice();
    client.sendBinary(
      encodeDeviceRelayDataFrame(missing.deviceId, payloadOf(16)),
    );
    expect(await client.next('undeliverable')).toEqual({
      type: 'undeliverable',
      deviceId: missing.deviceId,
    });
  });

  it('never forwards frames to another account', async () => {
    const relay = await startRelay();
    const attacker = await connect(relay.port, 'user-2', createTestDevice());
    const victimDevice = createTestDevice();
    const victim = await connect(relay.port, 'user-1', victimDevice);
    attacker.client.sendBinary(
      encodeDeviceRelayDataFrame(victimDevice.deviceId, payloadOf(16)),
    );
    expect(await attacker.client.next('undeliverable')).toMatchObject({
      deviceId: victimDevice.deviceId,
    });
    await delay(50);
    expect(victim.client.pendingBinaryCount()).toBe(0);
  });

  it('answers malformed data frames with invalid_message', async () => {
    const relay = await startRelay();
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    client.sendBinary(Uint8Array.from([0x02, 0x00]));
    expect(await client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
    expect(client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('forwards a frame at the limit and closes on a larger one', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const first = await connect(relay.port, 'user-1', laptop);
    const second = await connect(relay.port, 'user-1', desktop);
    const atLimit =
      relay.limits.maxFrameBytes - DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES;

    first.client.sendBinary(
      encodeDeviceRelayDataFrame(desktop.deviceId, payloadOf(atLimit)),
    );
    expect((await second.client.nextBinary()).byteLength).toBe(
      relay.limits.maxFrameBytes,
    );
    first.client.sendBinary(
      encodeDeviceRelayDataFrame(desktop.deviceId, payloadOf(atLimit + 1)),
    );
    expect((await first.client.closed).code).toBe(1009);
  });

  it('closes a sender that splits one message into too many fragments', async () => {
    const relay = await startRelay();
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    for (let index = 0; index < relay.limits.maxFragments + 1; index += 1) {
      client.socket.send(payloadOf(1), { binary: true, fin: false });
    }
    // ws closes with policy violation for too many fragments.
    expect((await client.closed).code).toBe(1008);
  });

  it('closes a sender that dribbles one frame over too many reads', async () => {
    const relay = await startRelay();
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    // A masked binary frame with a 1,000-byte payload, sent a byte at a time.
    const length = 1000;
    const mask = Buffer.from([1, 2, 3, 4]);
    client.writeRaw(
      Buffer.from([0x82, 0x80 | 126, length >> 8, length & 0xff, ...mask]),
    );
    const closed = client.closed;
    let done = false;
    void closed.then(() => {
      done = true;
    });
    for (let index = 0; index < length && !done; index += 1) {
      client.writeRaw(Buffer.from([(index & 0xff) ^ (mask[index % 4] ?? 0)]));
      await delay(1);
    }
    expect((await closed).code).toBe(1008);
  }, 30_000);

  it('refuses data frames below the payload floor', async () => {
    const relay = await startRelay();
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const first = await connect(relay.port, 'user-1', laptop);
    const second = await connect(relay.port, 'user-1', desktop);
    first.client.sendBinary(
      encodeDeviceRelayDataFrame(desktop.deviceId, payloadOf(15)),
    );
    expect(await first.client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
    await delay(50);
    expect(second.client.pendingBinaryCount()).toBe(0);
  });

  it('closes a sender whose unfinished message passes the frame limit', async () => {
    const relay = await startRelay({ limits: { maxFrameBytes: 4096 } });
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    // Non-final fragments the relay must not keep accumulating.
    for (let index = 0; index < 4; index += 1) {
      client.socket.send(payloadOf(2048), { binary: true, fin: false });
    }
    expect((await client.closed).code).toBe(1009);
  });
});

describe('device relay flow control', () => {
  it('slows a fast sender to a stalled reader without losing or reordering frames', async () => {
    const highWater = 64 * 1024;
    const relay = await startRelay({
      limits: { socketHighWaterBytes: highWater },
      rateLimits: UNLIMITED,
    });
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const sender = await connect(relay.port, 'user-1', laptop);
    const reader = await connect(relay.port, 'user-1', desktop);
    const frames = collectFrames(reader.client);
    reader.client.pauseReading();

    const count = 600;
    for (let index = 0; index < count; index += 1) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(
          desktop.deviceId,
          numberedPayload(index, 32 * 1024),
        ),
      );
    }
    let peak = 0;
    for (let sample = 0; sample < 100; sample += 1) {
      peak = Math.max(peak, relay.queuedBytes());
      await delay(10);
    }
    // The relay holds about one high-water mark plus what the sender had
    // already read; the rest waits in TCP and in the sender.
    expect(peak).toBeLessThanOrEqual(highWater + 256 * 1024);

    reader.client.resumeReading();
    await waitFor(() => frames.length === count, 20_000);
    expect(frames.map(sequenceOf)).toEqual(
      Array.from({ length: count }, (_, index) => index),
    );
    expect(sender.client.pending('undeliverable')).toEqual([]);
    expect(relay.queuedBytes()).toBe(0);
  }, 30_000);

  it('pauses every sender once the relay-wide queue is full, then catches up', async () => {
    const maxQueued = 192 * 1024;
    const relay = await startRelay({
      limits: { socketHighWaterBytes: 1024 ** 3, maxQueuedBytes: maxQueued },
      rateLimits: UNLIMITED,
    });
    const sender = await connect(relay.port, 'user-1', createTestDevice());
    const first = createTestDevice('First');
    const second = createTestDevice('Second');
    const firstReader = await connect(relay.port, 'user-1', first);
    const secondReader = await connect(relay.port, 'user-1', second);
    const firstFrames = collectFrames(firstReader.client);
    const secondFrames = collectFrames(secondReader.client);
    firstReader.client.pauseReading();
    secondReader.client.pauseReading();

    const count = 400;
    for (let index = 0; index < count; index += 1) {
      const destination = index % 2 === 0 ? first : second;
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(
          destination.deviceId,
          numberedPayload(index, 32 * 1024),
        ),
      );
    }
    let peak = 0;
    for (let sample = 0; sample < 100; sample += 1) {
      peak = Math.max(peak, relay.queuedBytes());
      await delay(10);
    }
    expect(peak).toBeLessThanOrEqual(maxQueued + 256 * 1024);

    firstReader.client.resumeReading();
    secondReader.client.resumeReading();
    await waitFor(
      () => firstFrames.length + secondFrames.length === count,
      20_000,
    );
    expect(firstFrames.map(sequenceOf)).toEqual(
      Array.from({ length: count / 2 }, (_, index) => index * 2),
    );
    expect(secondFrames.map(sequenceOf)).toEqual(
      Array.from({ length: count / 2 }, (_, index) => index * 2 + 1),
    );
  }, 30_000);

  it('closes a reader that stays stalled and lets its senders go on', async () => {
    const relay = await startRelay({
      limits: { socketHighWaterBytes: 64 * 1024 },
      heartbeatIntervalMs: 50,
      stallTimeoutMs: 400,
      // Only the stall check may close it.
      maxMissedPongs: 1_000,
      rateLimits: UNLIMITED,
    });
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const sender = await connect(relay.port, 'user-1', laptop);
    const stalled = await connect(relay.port, 'user-1', desktop);
    await sender.client.next('peer.online');
    stalled.client.pauseReading();

    for (let index = 0; index < 400; index += 1) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(desktop.deviceId, payloadOf(32 * 1024)),
      );
    }
    expect(await sender.client.next('peer.offline', 10_000)).toEqual({
      type: 'peer.offline',
      deviceId: desktop.deviceId,
    });
    expect(
      relay.logger.entries.some(
        (entry) =>
          entry.message === 'device relay terminated a connection' &&
          entry.meta?.['reason'] === 'stalled',
      ),
    ).toBe(true);
    // The sender is read again: its remaining frames come back undeliverable
    // and it still answers.
    sender.client.sendJson({ type: 'ping', sentAt: 7 });
    expect(await sender.client.next('pong', 10_000)).toEqual({
      type: 'pong',
      sentAt: 7,
    });
    expect(relay.queuedBytes()).toBe(0);
  }, 20_000);

  it('closes a stalled reader even when its queue never reaches the mark', async () => {
    const relay = await startRelay({
      limits: { socketHighWaterBytes: 1024 ** 3 },
      heartbeatIntervalMs: 50,
      stallTimeoutMs: 400,
      maxMissedPongs: 1_000,
      rateLimits: UNLIMITED,
    });
    const sender = await connect(relay.port, 'user-1', createTestDevice());
    const desktop = createTestDevice();
    const stalled = await connect(relay.port, 'user-1', desktop);
    await sender.client.next('peer.online');
    stalled.client.pauseReading();
    // Enough to fill the kernel buffers and leave some queued in the relay.
    for (let index = 0; index < 1_000; index += 1) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(desktop.deviceId, payloadOf(32 * 1024)),
      );
    }
    expect(await sender.client.next('peer.offline', 10_000)).toEqual({
      type: 'peer.offline',
      deviceId: desktop.deviceId,
    });
    expect(relay.queuedBytes()).toBe(0);
  }, 20_000);

  it('bounds a client that floods pings without reading the pongs', async () => {
    const highWater = 16 * 1024;
    const relay = await startRelay({
      limits: { socketHighWaterBytes: highWater },
      heartbeatIntervalMs: 50,
      stallTimeoutMs: 400,
      rateLimits: UNLIMITED,
    });
    const watcher = await connect(relay.port, 'user-1', createTestDevice());
    const flooderDevice = createTestDevice();
    const flooder = await connect(relay.port, 'user-1', flooderDevice);
    await watcher.client.next('peer.online');
    flooder.client.pauseReading();

    const offline = watcher.client.next('peer.offline', 15_000);
    let closed = false;
    void offline.then(() => {
      closed = true;
    });
    let peak = 0;
    const ping = Buffer.alloc(125, 1);
    for (let sent = 0; sent < 50_000 && !closed; sent += 1) {
      flooder.client.socket.ping(ping);
      if (sent % 100 === 0) {
        peak = Math.max(peak, relay.queuedBytes());
        await delay(1);
      }
    }
    expect(await offline).toEqual({
      type: 'peer.offline',
      deviceId: flooderDevice.deviceId,
    });
    expect(peak).toBeLessThanOrEqual(highWater + 256 * 1024);
  }, 20_000);

  it('counts empty frames toward the queue limits', async () => {
    const relay = await startRelay({
      // No backpressure or stall check gets in the way of the measurement.
      limits: { socketHighWaterBytes: 1024 ** 3 },
      stallTimeoutMs: 60_000,
      maxMissedPongs: 1_000,
      rateLimits: UNLIMITED,
    });
    const sender = await connect(relay.port, 'user-1', createTestDevice());
    const desktop = createTestDevice();
    const reader = await connect(relay.port, 'user-1', desktop);
    reader.client.pauseReading();
    await fillUntilQueued(relay, sender.client, desktop.deviceId);
    const before = relay.queuedBytes();
    expect(before).toBeGreaterThan(0);

    // Empty pings from the stalled reader: each empty pong it is owed now
    // waits in its queue, and must count.
    const pings = 10;
    for (let index = 0; index < pings; index += 1) reader.client.socket.ping();
    await waitFor(
      () =>
        relay.queuedBytes() === before + pings * QUEUED_FRAME_OVERHEAD_BYTES,
    );
  }, 30_000);

  it('answers pings from a stalled connection only up to its mark', async () => {
    const highWater = 64 * 1024;
    const relay = await startRelay({
      limits: { socketHighWaterBytes: highWater },
      stallTimeoutMs: 60_000,
      maxMissedPongs: 1_000,
      rateLimits: UNLIMITED,
    });
    const sender = await connect(relay.port, 'user-1', createTestDevice());
    const desktop = createTestDevice();
    const stalled = await connect(relay.port, 'user-1', desktop);
    stalled.client.pauseReading();
    await fillUntilQueued(relay, sender.client, desktop.deviceId);
    // Data frames can leave the queue past the mark already: the relay pauses
    // the sender only after the frame that crosses it.
    const before = relay.queuedBytes();
    expect(before).toBeGreaterThan(0);

    // A packed burst of empty pings: at most enough pongs to reach the mark,
    // not one per ping (10,000 would queue 2.5 MB).
    for (let index = 0; index < 10_000; index += 1) {
      stalled.client.socket.ping();
    }
    await delay(500);
    expect(relay.queuedBytes()).toBeLessThanOrEqual(
      Math.max(before, highWater + QUEUED_FRAME_OVERHEAD_BYTES),
    );
  }, 30_000);

  it('holds what a paused sender already sent and delivers it in order', async () => {
    const highWater = 64 * 1024;
    const relay = await startRelay({
      limits: { socketHighWaterBytes: highWater },
      stallTimeoutMs: 60_000,
      maxMissedPongs: 1_000,
      rateLimits: UNLIMITED,
    });
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const sender = await connect(relay.port, 'user-1', laptop);
    const reader = await connect(relay.port, 'user-1', desktop);
    const frames = collectFrames(reader.client);
    reader.client.pauseReading();

    // Fill the kernel buffers toward the reader first, then send small
    // frames that pack many to a read chunk.
    for (let index = 0; index < 400; index += 1) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(
          desktop.deviceId,
          numberedPayload(index, 32 * 1024),
        ),
      );
    }
    const small = 4_000;
    for (let index = 0; index < small; index += 1) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(
          desktop.deviceId,
          numberedPayload(400 + index, 16),
        ),
      );
    }
    let peak = 0;
    for (let sample = 0; sample < 100; sample += 1) {
      peak = Math.max(peak, relay.queuedBytes());
      await delay(10);
    }
    // Over the mark by at most one large frame; frames decoded after the
    // pause are held, not queued.
    expect(peak).toBeLessThanOrEqual(highWater + 2 * 64 * 1024);

    reader.client.resumeReading();
    await waitFor(() => frames.length === 400 + small, 20_000);
    expect(frames.map(sequenceOf)).toEqual(
      Array.from({ length: 400 + small }, (_, index) => index),
    );
    expect(sender.client.socket.readyState).toBe(WebSocket.OPEN);
  }, 30_000);

  it('closes a paused sender that floods messages too small to be valid', async () => {
    // A tiny byte budget: the first frame pauses the sender for seconds, and
    // what it already sent in the same write is decoded while paused.
    const relay = await startRelay({
      rateLimits: { ...UNLIMITED, burstBytes: 64, bytesPerSecond: 16 },
    });
    const sender = await connect(relay.port, 'user-1', createTestDevice());
    const desktop = createTestDevice();
    await connect(relay.port, 'user-1', desktop);
    sender.client.sendBinary(
      encodeDeviceRelayDataFrame(desktop.deviceId, payloadOf(16)),
    );
    for (let index = 0; index < 100; index += 1) {
      sender.client.sendBinary(Uint8Array.from([1]));
    }
    expect((await sender.client.closed).code).toBe(1006);
    expect(
      relay.logger.entries.some(
        (entry) =>
          entry.message === 'device relay terminated a connection' &&
          entry.meta?.['reason'] === 'flood_while_paused',
      ),
    ).toBe(true);
  }, 30_000);

  it('keeps a paused sender connected while it cannot answer pings', async () => {
    // Shaping pauses the sender for about a second, far longer than the
    // pong window; the relay must not mistake that for a dead socket.
    const relay = await startRelay({
      heartbeatIntervalMs: 30,
      maxMissedPongs: 1,
      rateLimits: {
        ...UNLIMITED,
        burstBytes: 32 * 1024,
        bytesPerSecond: 64 * 1024,
      },
    });
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const sender = await connect(relay.port, 'user-1', laptop);
    const reader = await connect(relay.port, 'user-1', desktop);
    const frames = collectFrames(reader.client);
    for (let index = 0; index < 3; index += 1) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(
          desktop.deviceId,
          numberedPayload(index, 32 * 1024),
        ),
      );
    }
    await delay(400);
    expect(sender.client.socket.readyState).toBe(WebSocket.OPEN);
    await waitFor(() => frames.length === 3);
    expect(frames.map(sequenceOf)).toEqual([0, 1, 2]);
    expect(sender.client.socket.readyState).toBe(WebSocket.OPEN);
  }, 20_000);

  it('shapes a sender over its rate limit instead of dropping frames', async () => {
    const relay = await startRelay({
      rateLimits: {
        ...UNLIMITED,
        burstBytes: 64 * 1024,
        bytesPerSecond: 256 * 1024,
      },
    });
    const laptop = createTestDevice();
    const desktop = createTestDevice();
    const sender = await connect(relay.port, 'user-1', laptop);
    const reader = await connect(relay.port, 'user-1', desktop);
    const frames = collectFrames(reader.client);

    const startedAt = Date.now();
    for (let index = 0; index < 12; index += 1) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(
          desktop.deviceId,
          numberedPayload(index, 32 * 1024),
        ),
      );
    }
    await waitFor(() => frames.length === 12);
    // 384 KiB at 256 KiB/s after a 64 KiB burst takes about a second
    // (unshaped, it takes milliseconds).
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(700);
    expect(frames.map(sequenceOf)).toEqual(
      Array.from({ length: 12 }, (_, index) => index),
    );
    expect(sender.client.pending('error')).toEqual([]);
  }, 20_000);
});

describe('device relay keepalive and shutdown', () => {
  it('terminates sockets that miss pongs and keeps responsive ones', async () => {
    const relay = await startRelay({
      heartbeatIntervalMs: 40,
      maxMissedPongs: 2,
    });
    const responsive = await connect(relay.port, 'user-1', createTestDevice());
    const silentDevice = createTestDevice();
    const silent = await connect(relay.port, 'user-1', silentDevice, {
      autoPong: false,
    });

    let pings = 0;
    responsive.client.socket.on('ping', () => {
      pings += 1;
    });
    expect((await silent.client.closed).code).toBe(1006);
    expect(await responsive.client.next('peer.offline')).toEqual({
      type: 'peer.offline',
      deviceId: silentDevice.deviceId,
    });
    await delay(150);
    expect(pings).toBeGreaterThanOrEqual(2);
    expect(responsive.client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('closes clients with 1001, fails health checks while draining, and stops listening on close()', async () => {
    const relay = await startRelay({ shutdownGraceMs: 10_000 });
    const { client } = await connect(relay.port, 'user-1', createTestDevice());
    // A client that has not answered the close keeps the relay draining.
    client.pauseReading();
    const closing = relay.close();
    const draining = await fetch(`http://127.0.0.1:${relay.port}/healthz`);
    expect(draining.status).toBe(503);
    client.resumeReading();
    await closing;
    expect((await client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.shuttingDown,
    );
    await expect(
      fetch(`http://127.0.0.1:${relay.port}/healthz`),
    ).rejects.toThrow();
  });
});

describe('authenticated controller kinds', () => {
  it.each(['browser', 'mobile', 'hosted'] as const)(
    'binds %s tokens to the authenticated presence and rejects kind changes',
    async (kind) => {
      const relay = await startRelay();
      const desktop = await connect(relay.port, 'user-1', createTestDevice());
      const device = { ...createTestDevice(), kind };
      const client = await open(relay.port, {
        token: createTestToken('user-1', device.deviceId, { kind }),
      });
      client.sendHello(device);
      expect((await client.next('ready')).features).toContain(
        DEVICE_RELAY_FEATURE_DEVICE_KIND,
      );
      expect((await desktop.client.next('peer.online')).peer.kind).toBe(kind);
      client.sendJson({
        type: 'device.update',
        device: { ...device, kind: 'desktop' },
      });
      expect((await client.next('error')).code).toBe('invalid_message');
      client.sendJson({
        type: 'device.update',
        device: { ...device, name: 'Renamed' },
      });
      expect((await desktop.client.next('peer.online')).peer).toEqual({
        ...device,
        name: 'Renamed',
      });
    },
  );

  it.each(['browser', 'mobile', 'hosted'] as const)(
    'refuses a %s token claiming desktop authority',
    async (kind) => {
      const relay = await startRelay();
      const device = createTestDevice();
      const client = await open(relay.port, {
        token: createTestToken('user-1', device.deviceId, { kind }),
      });
      client.sendHello(device);
      expect((await client.next('error')).code).toBe('unauthorized');
      expect(
        relay.logger.entries.find(
          (entry) => entry.meta?.reason === 'kind_mismatch',
        )?.meta,
      ).toEqual({ reason: 'kind_mismatch' });
    },
  );

  it('rejects unknown kinds and budgets a worst-case presence notice', () => {
    const device = createTestDevice();
    expect(
      DeviceRelayDeviceInfoSchema.safeParse({ ...device, kind: 'admin' })
        .success,
    ).toBe(false);
    const worst = {
      ...device,
      kind: 'browser',
      name: '\u0000'.repeat(120),
      appVersion: '\u0000'.repeat(64),
    };
    // Six-byte JSON escapes can exceed the old one-KiB estimate.
    expect(
      Buffer.byteLength(JSON.stringify({ type: 'peer.online', peer: worst })),
    ).toBeLessThanOrEqual(PRESENCE_NOTICE_BYTES);
    const limits = resolveDeviceRelayLimits(1342177280);
    expect(limits.maxConnections).toBeGreaterThan(0);
    expect(worstCaseMemoryBytes(limits)).toBeLessThanOrEqual(1342177280);
  });
});

it('matches shared web/relay token vectors, including legacy signed bytes', () => {
  for (const vector of tokenVectors) {
    const claims = DeviceRelayTokenClaimsSchema.parse(vector.claims);
    expect(signDeviceRelayToken(claims, vector.secret)).toBe(vector.token);
    expect(verifyDeviceRelayToken(vector.token, vector.secret, 1)).toEqual({
      ok: true,
      claims,
    });
    expect(
      verifyDeviceRelayToken(vector.token, vector.secret, claims.expiresAt),
    ).toEqual({ ok: false, reason: 'expired' });
  }
});
