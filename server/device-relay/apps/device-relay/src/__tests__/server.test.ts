import { Duplex } from 'node:stream';
import tokenVectors from '../../../../packages/protocol/src/device-relay/fixtures/token-vectors.json';
import { signDeviceRelayToken, verifyDeviceRelayToken } from '../token';
import { createServer } from 'node:http';
import { main } from '../main';
import {
  MAX_HELD_REVOCATIONS,
  REVOCATION_PAGE_MAX_BYTES,
  type RevocationTimers,
} from '../revocations';
import {
  PRESENCE_NOTICE_BYTES,
  resolveDeviceRelayLimits,
  worstCaseMemoryBytes,
} from '../limits';

import {
  DEVICE_RELAY_TOKEN_TTL_MS,
  decodeDeviceRelayDataFrame,
  DEVICE_RELAY_DATA_FRAME_OVERHEAD_BYTES,
  DEVICE_RELAY_SUBPROTOCOL,
  deviceRelaySubprotocols,
  DEVICE_RELAY_FEATURE_DEVICE_KIND,
  DeviceRelayDeviceInfoSchema,
  DeviceRelayTokenClaimsSchema,
  encodeDeviceRelayDataFrame,
  DEVICE_RELAY_FEATURE_LIVE_SHARE,
  DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES,
  DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES,
  DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES,
  DEVICE_RELAY_MAX_FRAME_BYTES,
  decodeDeviceRelayLiveShareDataFrame,
  encodeDeviceRelayLiveShareDataFrame,
  type DeviceRelayDeviceInfo,
  type DeviceRelayLiveShareGrant,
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
  createLiveShareTestToken,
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

// CAN-7468: the relay pulls the web app's revoked-token list and closes the
// connections it names, with no action from the desktop core.
describe('device relay revoked tokens', () => {
  const SECRET = 's'.repeat(40);
  const URL_ = 'https://web.example.test/api/internal/device-relay/revocations';

  type ManualTimers = RevocationTimers & {
    /** Moves the clock on and runs what falls due, in order. */
    advance(ms: number): void;
    /** Resolves after `ms` of this clock; rejects when `signal` aborts. */
    wait(ms: number, signal?: AbortSignal | null): Promise<void>;
    /** When each pending timer falls due. */
    pending(): number[];
  };

  /**
   * A clock the test moves. `timeoutSkewMs` fires timeouts that much early,
   * as Node's do under load: they run on the loop's cached time, so a timer
   * armed late in a busy turn fires before the clock reads its deadline.
   */
  function manualTimers(timeoutSkewMs = 0): ManualTimers {
    let time = 0;
    let due: { at: number; run: () => void }[] = [];
    const at = (ms: number, run: () => void): (() => void) => {
      const entry = { at: time + ms, run };
      due.push(entry);
      return () => {
        due = due.filter((other) => other !== entry);
      };
    };
    return {
      now: () => time,
      timeout(ms) {
        const controller = new AbortController();
        at(ms - timeoutSkewMs, () =>
          controller.abort(new DOMException('timed out', 'TimeoutError')),
        );
        return controller.signal;
      },
      schedule: (run, ms) => at(ms, run),
      wait: (ms, signal) =>
        new Promise((resolve, reject) => {
          const cancel = at(ms, resolve);
          signal?.addEventListener(
            'abort',
            () => {
              cancel();
              reject(new Error('aborted'));
            },
            { once: true },
          );
        }),
      pending: () => due.map((entry) => entry.at),
      advance(ms) {
        time += ms;
        const ready = due
          .filter((entry) => entry.at <= time)
          .sort((a, b) => a.at - b.at);
        due = due.filter((entry) => entry.at > time);
        for (const entry of ready) entry.run();
      },
    };
  }

  /** A web app whose list the test edits; `failing` makes pulls fail. */
  function revocationSource(): {
    revoke(userId: string, deviceId: string, revokedAt?: number): void;
    /** Replaces what the web app lists, as its newest-first cap would. */
    replace(
      entries: { userId: string; deviceId: string; revokedAt: number }[],
    ): void;
    failing: boolean;
    pulls: number;
    /** Entries per page; every entry on one page by default. */
    pageSize: number;
    /** Delay before each answer. */
    latencyMs: number;
    /** Runs the delay and stamps requests on this clock, not the wall clock. */
    clock: ManualTimers | null;
    /** A cursor whose page always fails. */
    failingAfter: string | null;
    /** The `after` cursor of each pull, and when it started. */
    requests: { after: string | null; at: number }[];
    fetch: typeof fetch;
  } {
    let list: { userId: string; deviceId: string; revokedAt: number }[] = [];
    const source = {
      failing: false,
      pulls: 0,
      pageSize: 1000,
      latencyMs: 0,
      clock: null as ManualTimers | null,
      failingAfter: null as string | null,
      requests: [] as { after: string | null; at: number }[],
      revoke(userId: string, deviceId: string, revokedAt = Date.now()): void {
        list.push({ userId, deviceId, revokedAt });
      },
      replace(
        entries: { userId: string; deviceId: string; revokedAt: number }[],
      ): void {
        list = [...entries];
      },
      fetch: async (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        source.pulls += 1;
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        expect(`${url.origin}${url.pathname}`).toBe(URL_);
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Bearer ${SECRET}`,
        );
        const after = url.searchParams.get('after');
        source.requests.push({
          after,
          at: source.clock?.now() ?? Date.now(),
        });
        if (source.latencyMs > 0 && source.clock) {
          await source.clock.wait(source.latencyMs, init?.signal);
        } else if (source.latencyMs > 0) {
          const { signal } = init ?? {};
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, source.latencyMs);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new Error('aborted'));
              },
              { once: true },
            );
          });
        }
        if (source.failing || after === source.failingAfter)
          throw new Error('web app unreachable');
        // An entry's id is its position, from 1.
        const start = Number(after ?? '0');
        const revocations = list.slice(start, start + source.pageSize);
        const end = start + revocations.length;
        return Response.json({
          revocations,
          nextAfter: end < list.length ? end : null,
        });
      },
    };
    return source;
  }

  async function startWithRevocations(
    source: ReturnType<typeof revocationSource>,
    overrides: Partial<DeviceRelayServerOptions> = {},
  ): ReturnType<typeof startRelay> {
    return startRelay({
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 50,
      },
      ...overrides,
    });
  }

  it('closes a signed-out computer within one interval plus one cycle budget; its controllers see it go offline and stay connected', async () => {
    const source = revocationSource();
    // Scaled down from 10 s and 9 s: the bound is interval plus budget.
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 300,
        cycleBudgetMs: 300,
      },
    });
    const computer = createTestDevice('Computer');
    const phone = createTestDevice('Phone');
    const laptop = createTestDevice('Laptop');
    const host = await connect(relay.port, 'user-1', computer);
    const first = await connect(relay.port, 'user-1', phone);
    const second = await connect(relay.port, 'user-1', laptop);
    await first.client.next('peer.online');

    // Sign-out revokes the computer's credential, so both legs of its
    // sessions end: its socket closes and each controller sees it go
    // offline. A controller's own credential isn't revoked, so its socket
    // stays up for the account's other hosts.
    const revokedAt = Date.now();
    source.revoke('user-1', computer.deviceId);
    expect((await host.client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.unauthorized,
    );
    expect(Date.now() - revokedAt).toBeLessThan(600);
    for (const controller of [first, second]) {
      expect(await controller.client.next('peer.offline')).toEqual({
        type: 'peer.offline',
        deviceId: computer.deviceId,
      });
    }
    await delay(150);
    expect(first.client.socket.readyState).toBe(WebSocket.OPEN);
    expect(second.client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('closes only the forgotten controller; other controllers on the account stay connected', async () => {
    const source = revocationSource();
    const relay = await startWithRevocations(source);
    const computer = createTestDevice('Computer');
    const forgotten = createTestDevice('Forgotten');
    const kept = createTestDevice('Kept');
    const host = await connect(relay.port, 'user-1', computer);
    const gone = await connect(relay.port, 'user-1', forgotten);
    const stays = await connect(relay.port, 'user-1', kept);

    source.revoke('user-1', forgotten.deviceId);
    expect((await gone.client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.unauthorized,
    );
    await delay(150);
    expect(host.client.socket.readyState).toBe(WebSocket.OPEN);
    expect(stays.client.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('refuses a revoked but unexpired token and admits one minted after the revocation', async () => {
    const source = revocationSource();
    const revokedAt = Date.now();
    const { deviceId } = createTestDevice();
    source.revoke('user-1', deviceId, revokedAt);
    const relay = await startWithRevocations(source);
    const before = createTestToken('user-1', deviceId, {
      expiresAt: revokedAt + DEVICE_RELAY_TOKEN_TTL_MS,
    });
    const after = createTestToken('user-1', deviceId, {
      expiresAt: revokedAt + DEVICE_RELAY_TOKEN_TTL_MS + 1,
    });
    const otherAccount = createTestToken('user-2', deviceId, {
      expiresAt: revokedAt + DEVICE_RELAY_TOKEN_TTL_MS,
    });
    // The list was pulled before the relay listened, so a restarted relay
    // refuses a cached revoked token from its first upgrade.
    expect(await upgradeStatus(relay.port, { token: before })).toBe(401);
    expect(await upgradeStatus(relay.port, { token: after })).toBe(101);
    expect(await upgradeStatus(relay.port, { token: otherAccount })).toBe(101);
  });

  it('keeps a revocation the list later drops until its tokens have expired, then forgets it', async () => {
    const source = revocationSource();
    let clock = Date.now();
    const relay = await startWithRevocations(source, {
      now: () => clock,
      statsIntervalMs: 20,
    });
    const revokedAt = clock;
    const { deviceId } = createTestDevice();
    const cached = createTestToken('user-1', deviceId, {
      expiresAt: revokedAt + DEVICE_RELAY_TOKEN_TTL_MS,
    });
    source.revoke('user-1', deviceId, revokedAt);
    const pullsAtRevoke = source.pulls;
    await waitFor(() => source.pulls > pullsAtRevoke + 1);

    // Newer revocations push it off the web's capped, newest-first list.
    const newer = [1, 2, 3].map((offset) => ({
      userId: 'user-2',
      deviceId: createTestDevice().deviceId,
      revokedAt: revokedAt + offset,
    }));
    source.replace(newer);
    const pullsAtReplace = source.pulls;
    await waitFor(() => source.pulls > pullsAtReplace + 1);
    expect(await upgradeStatus(relay.port, { token: cached })).toBe(401);

    // Once every token it revokes has expired, the relay forgets it.
    const held = (): unknown =>
      [...relay.logger.entries]
        .reverse()
        .find((entry) => entry.message === 'device relay stats')?.meta
        ?.revocationListEntries;
    await waitFor(() => held() === newer.length + 1);
    // A token minted at revokedAt is refused from revokedAt + TTL on.
    clock = revokedAt + DEVICE_RELAY_TOKEN_TTL_MS;
    await waitFor(() => held() === newer.length);
  });

  it('keeps serving when pulls fail, warns once the list is stale, and closes on the next successful pull', async () => {
    const source = revocationSource();
    let clock = Date.now();
    const relay = await startWithRevocations(source, { now: () => clock });
    const computer = createTestDevice('Computer');
    const host = await connect(relay.port, 'user-1', computer);

    source.failing = true;
    // After the host's token was minted (on the wall clock), so it matches.
    source.revoke('user-1', computer.deviceId, Date.now());
    const pullsAtFailure = source.pulls;
    await waitFor(() => source.pulls > pullsAtFailure + 1);
    expect(host.client.socket.readyState).toBe(WebSocket.OPEN);
    const watcher = await connect(
      relay.port,
      'user-1',
      createTestDevice('Watcher'),
    );
    expect(watcher.ready.peers).toEqual([computer]);

    clock += 31_000;
    await waitFor(() =>
      relay.logger.entries.some(
        (entry) => entry.message === 'device relay revocation list is stale',
      ),
    );

    source.failing = false;
    expect((await host.client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.unauthorized,
    );
  });

  it('walks every page of the list each cycle', async () => {
    const source = revocationSource();
    source.pageSize = 1;
    const relay = await startWithRevocations(source);
    const first = createTestDevice('First');
    const second = createTestDevice('Second');
    const firstHost = await connect(relay.port, 'user-1', first);
    const secondHost = await connect(relay.port, 'user-1', second);
    source.revoke('user-1', first.deviceId);
    source.revoke('user-1', second.deviceId);
    for (const host of [firstHost, secondHost]) {
      const closed = await Promise.race([
        host.client.closed,
        delay(2_000).then(() => null),
      ]);
      expect(closed?.code).toBe(DEVICE_RELAY_CLOSE_CODES.unauthorized);
    }
  });

  it('resumes a cycle cut short from its cursor, and wraps to the first page only at the end', async () => {
    const source = revocationSource();
    source.pageSize = 1;
    for (const name of ['A', 'B', 'C'])
      source.revoke('user-1', createTestDevice(name).deviceId);
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 50,
        cycleBudgetMs: 0,
      },
    });
    await waitFor(() => source.requests.length >= 5);
    expect(source.requests.slice(0, 5).map((r) => r.after)).toEqual([
      '0',
      '1',
      '2',
      '0',
      '1',
    ]);
    // A walk past its budget is observable: one warning with the cursor only.
    const paused = relay.logger.entries.find(
      (entry) =>
        entry.message === 'device relay revocation cycle did not finish',
    );
    expect(Object.keys(paused?.meta ?? {})).toEqual(['resumesAfter']);
    expect(typeof paused?.meta?.['resumesAfter']).toBe('number');
  });

  it("closes a device when its cutoff moves forward on the same row, as the web app's list does", async () => {
    const source = revocationSource();
    // One row a page, so a reader that skips ids it has seen would miss it.
    source.pageSize = 1;
    const relay = await startWithRevocations(source);
    const computer = createTestDevice('Computer');
    const other = createTestDevice('Other').deviceId;
    const host = await connect(relay.port, 'user-1', computer);
    // Listed before this token was minted: it stays connected.
    source.revoke('user-1', computer.deviceId, Date.now() - 60_000);
    source.revoke('user-1', other, Date.now() - 60_000);
    const pullsAtListing = source.pulls;
    await waitFor(() => source.pulls > pullsAtListing + 4);
    expect(host.client.socket.readyState).toBe(WebSocket.OPEN);
    // The same row (id 1) moves forward past the token's mint time.
    source.replace([
      { userId: 'user-1', deviceId: computer.deviceId, revokedAt: Date.now() },
      { userId: 'user-1', deviceId: other, revokedAt: Date.now() - 60_000 },
    ]);
    expect((await host.client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.unauthorized,
    );
  });

  it('reads every page before it listens, even past the cycle budget', async () => {
    const source = revocationSource();
    source.pageSize = 1;
    const revokedAt = Date.now();
    const devices = [0, 1, 2].map(() => createTestDevice().deviceId);
    for (const deviceId of devices)
      source.revoke('user-1', deviceId, revokedAt);
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 60_000,
        cycleBudgetMs: 0,
      },
    });
    const lastPage = createTestToken('user-1', devices[2] ?? '', {
      expiresAt: revokedAt + DEVICE_RELAY_TOKEN_TTL_MS,
    });
    expect(await upgradeStatus(relay.port, { token: lastPage })).toBe(401);
  });

  it('reads a slow later page with the full timeout before it listens', async () => {
    const source = revocationSource();
    source.pageSize = 1;
    source.latencyMs = 300;
    const revokedAt = Date.now();
    const devices = [0, 1].map(() => createTestDevice().deviceId);
    for (const deviceId of devices)
      source.revoke('user-1', deviceId, revokedAt);
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 60_000,
        cycleBudgetMs: 350,
      },
    });
    // Page 2 is cut at the budget, then retried first with the full timeout.
    const secondPage = createTestToken('user-1', devices[1] ?? '', {
      expiresAt: revokedAt + DEVICE_RELAY_TOKEN_TTL_MS,
    });
    expect(await upgradeStatus(relay.port, { token: secondPage })).toBe(401);
  });

  it('cuts a recurring page off at what is left of its cycle budget, and retries it first', async () => {
    const source = revocationSource();
    // The cut lands a moment before the clock reads the deadline, as a
    // timer does on a loaded host (CAN-9269).
    const timers = manualTimers(1);
    source.clock = timers;
    source.pageSize = 1;
    source.revoke('user-1', createTestDevice().deviceId);
    source.revoke('user-1', createTestDevice().deviceId);
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 400,
        cycleBudgetMs: 350,
        timers,
      },
    });
    // Startup read both pages at once; the next cycle starts at 400.
    await waitFor(() => timers.pending().includes(400));
    source.latencyMs = 300;
    const from = source.requests.length;
    const pulls = (count: number): Promise<void> =>
      waitFor(() => source.requests.length >= from + count);
    timers.advance(400);
    await pulls(1);
    timers.advance(300);
    // Page 2 starts at 700 with 50 left of the budget; uncut, it would end
    // at 1000.
    await pulls(2);
    timers.advance(49);
    // The next cycle starts 400 after this one, at 800.
    await waitFor(() => timers.pending().includes(800));
    timers.advance(51);
    await pulls(3);
    expect(source.requests.slice(from)).toEqual([
      { after: '0', at: 400 },
      { after: '1', at: 700 },
      { after: '1', at: 800 },
    ]);
    // The cut-off page ran out of budget, not a failed pull: it says where
    // the next cycle resumes.
    expect(
      relay.logger.entries.filter(
        (entry) =>
          entry.message === 'device relay revocation cycle did not finish',
      ),
    ).toEqual([expect.objectContaining({ meta: { resumesAfter: 1 } })]);
  });

  it('holds back connection memory for the list when it reads one', async () => {
    const without = await startRelay();
    const withList = await startWithRevocations(revocationSource());
    expect(withList.limits.maxConnections).toBeGreaterThan(0);
    expect(withList.limits.maxConnections).toBeLessThan(
      without.limits.maxConnections,
    );
  });

  it('refuses tokens minted before an entry it evicted over its bound, and admits newer ones', async () => {
    const source = revocationSource();
    const now = Date.now();
    const victim = createTestDevice('Victim').deviceId;
    // The oldest entry is the one evicted once the list passes its bound.
    source.revoke('user-victim', victim, now - 1_000);
    for (let index = 0; index < MAX_HELD_REVOCATIONS; index += 1)
      source.revoke(`user-${index}`, String(index).padStart(22, '0'), now);
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 60_000,
      },
    });
    expect(
      relay.logger.entries.some(
        (entry) =>
          entry.message === 'device relay revocation list over its bound',
      ),
    ).toBe(true);
    const unrelated = createTestDevice('Unrelated').deviceId;
    const mintedAt = (at: number): { expiresAt: number } => ({
      expiresAt: at + DEVICE_RELAY_TOKEN_TTL_MS,
    });
    expect(
      await upgradeStatus(relay.port, {
        token: createTestToken('user-victim', victim, mintedAt(now - 1_000)),
      }),
    ).toBe(401);
    // Failing closed costs an unrelated account's older token a re-mint...
    expect(
      await upgradeStatus(relay.port, {
        token: createTestToken('user-other', unrelated, mintedAt(now - 1_000)),
      }),
    ).toBe(401);
    // ...and one minted after the evicted cutoff connects.
    expect(
      await upgradeStatus(relay.port, {
        token: createTestToken('user-other', unrelated, mintedAt(now - 999)),
      }),
    ).toBe(101);
  });

  it('stops pulling when the relay closes, even mid-page', async () => {
    const source = revocationSource();
    source.pageSize = 1;
    for (const name of ['A', 'B', 'C'])
      source.revoke('user-1', createTestDevice(name).deviceId);
    const relay = await startWithRevocations(source);
    source.latencyMs = 200;
    const from = source.requests.length;
    await waitFor(() => source.requests.length > from);
    await relay.close();
    const atClose = source.requests.length;
    await delay(500);
    expect(source.requests.length).toBe(atClose);
    expect(
      relay.logger.entries.some(
        (entry) => entry.message === 'device relay revocation pull failed',
      ),
    ).toBe(false);
  });

  it('fails a pull whose page is over its size limit and keeps what it holds', async () => {
    const source = revocationSource();
    let oversized = false;
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        intervalMs: 50,
        fetch: async (input, init) => {
          const response = await source.fetch(input, init);
          if (!oversized) return response;
          // Still valid JSON, only padded past the limit.
          const page = (await response.text()).replace(
            '{',
            `{${' '.repeat(REVOCATION_PAGE_MAX_BYTES)}`,
          );
          return new Response(page, {
            headers: { 'content-type': 'application/json' },
          });
        },
      },
    });
    const computer = createTestDevice('Computer');
    const host = await connect(relay.port, 'user-1', computer);
    oversized = true;
    source.revoke('user-1', computer.deviceId);
    const tooBig = (): number =>
      relay.logger.entries.filter(
        (entry) =>
          entry.message === 'device relay revocation page over its size limit',
      ).length;
    await waitFor(() => tooBig() >= 3);
    // Nothing from the oversized page was applied: the device stays up.
    expect(host.client.socket.readyState).toBe(WebSocket.OPEN);
    // The same page within the limit closes the device.
    oversized = false;
    expect((await host.client.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.unauthorized,
    );
  });

  it('treats a redirect from the list as a failed pull, without following it', async () => {
    let moved = 0;
    const computer = createTestDevice('Computer');
    const web = createServer((request, response) => {
      if (request.url?.startsWith('/moved') === true) {
        moved += 1;
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(
          JSON.stringify({
            revocations: [
              {
                userId: 'user-1',
                deviceId: computer.deviceId,
                revokedAt: Date.now(),
              },
            ],
            nextAfter: null,
          }),
        );
        return;
      }
      response.writeHead(302, { location: '/moved?after=0' }).end();
    });
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    try {
      const address = web.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      const relay = await startRelay({
        revocations: {
          url: `http://127.0.0.1:${port}/revocations`,
          secret: SECRET,
          intervalMs: 50,
        },
      });
      const host = await connect(relay.port, 'user-1', computer);
      await waitFor(
        () =>
          relay.logger.entries.filter(
            (entry) => entry.message === 'device relay revocation pull failed',
          ).length >= 3,
      );
      expect(moved).toBe(0);
      expect(host.client.socket.readyState).toBe(WebSocket.OPEN);
    } finally {
      await new Promise<void>((resolve) => web.close(() => resolve()));
    }
  });

  it('re-reads earlier pages while a later page keeps failing, at the pull interval', async () => {
    const source = revocationSource();
    source.pageSize = 1;
    const computer = createTestDevice('Computer');
    const firstCutoff = Date.now() - 60_000;
    const other = {
      userId: 'user-1',
      deviceId: createTestDevice().deviceId,
      revokedAt: Date.now(),
    };
    source.revoke('user-1', computer.deviceId, firstCutoff);
    source.revoke(other.userId, other.deviceId, other.revokedAt);
    source.failingAfter = '1';
    const relay = await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 100,
      },
    });
    // Minted after the first cutoff; the device is then revoked again in
    // place, keeping its row id on page 1.
    const between = createTestToken('user-1', computer.deviceId, {
      expiresAt: firstCutoff + 1 + DEVICE_RELAY_TOKEN_TTL_MS,
    });
    expect(await upgradeStatus(relay.port, { token: between })).toBe(101);
    source.replace([
      { userId: 'user-1', deviceId: computer.deviceId, revokedAt: Date.now() },
      other,
    ]);
    const from = source.requests.length;
    let status = 0;
    for (let tries = 0; tries < 20 && status !== 401; tries += 1) {
      await delay(100);
      status = await upgradeStatus(relay.port, { token: between });
    }
    expect(status).toBe(401);
    await delay(600);
    // No hot loop: cycles alternate between the first page (then the
    // failing one) and the failing page retried first, an interval apart,
    // so page 1 is read every other cycle.
    const pulls = source.requests.slice(from);
    const firstPages = pulls.filter((r) => r.after === '0');
    expect(firstPages.length).toBeGreaterThan(1);
    for (let i = 1; i < firstPages.length; i += 1)
      expect(
        (firstPages[i]?.at ?? 0) - (firstPages[i - 1]?.at ?? 0),
      ).toBeGreaterThanOrEqual(150);
    expect(pulls.every((r) => r.after === '0' || r.after === '1')).toBe(true);
  });

  it('starts cycles on a fixed schedule, so a slow pull does not stretch the interval', async () => {
    const source = revocationSource();
    source.latencyMs = 150;
    await startWithRevocations(source, {
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 400,
      },
    });
    await waitFor(() => source.requests.length >= 4);
    const starts = source.requests.map((r) => r.at);
    const gaps = starts
      .slice(1, 4)
      .map((at, index) => at - (starts[index] ?? 0));
    // End to start would be 400 + 150 ms each.
    expect(Math.max(...gaps)).toBeLessThan(500);
  });

  it('shows a revoked device offline at once and cuts it off if it never answers the close', async () => {
    const source = revocationSource();
    const relay = await startWithRevocations(source, {
      revokedCloseGraceMs: 300,
      statsIntervalMs: 20,
    });
    const computer = createTestDevice('Computer');
    const host = await connect(relay.port, 'user-1', computer);
    const phone = await connect(
      relay.port,
      'user-1',
      createTestDevice('Phone'),
    );
    host.client.pauseReading();
    source.revoke('user-1', computer.deviceId);
    expect(await phone.client.next('peer.offline')).toEqual({
      type: 'peer.offline',
      deviceId: computer.deviceId,
    });
    // The paused client can't see the socket end; the relay's count can.
    await waitFor(
      () =>
        [...relay.logger.entries]
          .reverse()
          .find((entry) => entry.message === 'device relay stats')?.meta
          ?.connections === 1,
      2_000,
    );
  });

  it('closes an open socket for a revocation older than a token lifetime, without holding it', async () => {
    const source = revocationSource();
    let clock = Date.now();
    const relay = await startWithRevocations(source, {
      now: () => clock,
      statsIntervalMs: 20,
      // Long enough that no later cycle prunes before the stats sample.
      revocations: {
        url: URL_,
        secret: SECRET,
        fetch: source.fetch,
        intervalMs: 400,
      },
    });
    const computer = createTestDevice('Computer');
    // Minted on the relay's clock, so the cutoff below is after it.
    const host = await open(relay.port, {
      token: createTestToken('user-1', computer.deviceId, {
        expiresAt: clock + DEVICE_RELAY_TOKEN_TTL_MS,
      }),
    });
    host.sendHello(computer);
    await host.next('ready');
    const mintedAt = clock;
    clock += 2 * DEVICE_RELAY_TOKEN_TTL_MS;
    source.revoke('user-1', computer.deviceId, mintedAt + 1);
    expect((await host.closed).code).toBe(
      DEVICE_RELAY_CLOSE_CODES.unauthorized,
    );
    // The first stats sample after the close, which follows the page's hold.
    const closedAt = relay.logger.entries.length;
    const held = (): unknown =>
      relay.logger.entries
        .slice(closedAt)
        .find((entry) => entry.message === 'device relay stats')?.meta
        ?.revocationListEntries;
    await waitFor(() => held() !== undefined);
    expect(held()).toBe(0);
  });

  it('starts from the environment: a failed first pull does not stop it, half a configuration does, and none checks tokens as before', async () => {
    const revoked = createTestDevice('Revoked');
    let pulls = 0;
    let answering = false;
    const web = createServer((request, response) => {
      pulls += 1;
      if (!answering || request.headers.authorization !== `Bearer ${SECRET}`) {
        response.writeHead(503).end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({
          revocations: [
            {
              userId: 'user-1',
              deviceId: revoked.deviceId,
              revokedAt: Date.now(),
            },
          ],
          nextAfter: null,
        }),
      );
    });
    await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
    const address = web.address();
    const webUrl = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}/revocations`;
    const signals = { on: (): undefined => undefined };
    const base = { DEVICE_RELAY_TOKEN_SECRET: TEST_TOKEN_SECRET, PORT: '0' };
    try {
      await expect(
        main(
          { ...base, DEVICE_RELAY_REVOCATIONS_URL: webUrl },
          signals,
          createMemoryLogger(),
        ),
      ).rejects.toThrow(/must be set together/);
      // The pull carries the bearer, so plaintext http is refused off the
      // loopback host, without echoing the URL's credentials or query.
      const refusal = main(
        {
          ...base,
          DEVICE_RELAY_REVOCATIONS_URL:
            'http://relay:hunter2@web.example.test/revocations?key=leak',
          DEVICE_RELAY_REVOCATIONS_SECRET: SECRET,
        },
        signals,
        createMemoryLogger(),
      ).then((server) => {
        // Accepted by mistake: closed with the others, so the run still ends.
        servers.push(server);
        return server;
      });
      await expect(refusal).rejects.toThrow(
        /DEVICE_RELAY_REVOCATIONS_URL must be an https URL/,
      );
      await expect(refusal).rejects.not.toThrow(/hunter2|leak|example/);
      // Credentials in the URL would make every pull fail, so they stop it.
      const withCredentials = main(
        {
          ...base,
          DEVICE_RELAY_REVOCATIONS_URL:
            'https://relay:hunter2@web.example.test/revocations?key=leak',
          DEVICE_RELAY_REVOCATIONS_SECRET: SECRET,
        },
        signals,
        createMemoryLogger(),
      ).then((server) => {
        servers.push(server);
        return server;
      });
      await expect(withCredentials).rejects.toThrow(
        /DEVICE_RELAY_REVOCATIONS_URL must not carry credentials/,
      );
      await expect(withCredentials).rejects.not.toThrow(/hunter2|leak|example/);

      const plain = await main(base, signals, createMemoryLogger());
      servers.push(plain);
      const token = createTestToken('user-1', revoked.deviceId);
      expect(await upgradeStatus(plain.port, { token })).toBe(101);
      expect(pulls).toBe(0);

      // The web app is down at start: the relay starts anyway. Its URL is
      // plaintext http on the loopback host, which is allowed.
      const pulling = await main(
        {
          ...base,
          DEVICE_RELAY_REVOCATIONS_URL: webUrl,
          DEVICE_RELAY_REVOCATIONS_SECRET: SECRET,
        },
        signals,
        createMemoryLogger(),
      );
      servers.push(pulling);
      expect(pulls).toBeGreaterThan(0);
      expect(
        await upgradeStatus(pulling.port, {
          token: createTestToken('user-2', revoked.deviceId),
        }),
      ).toBe(101);
      answering = true;
      const later = createTestToken('user-1', revoked.deviceId, {
        expiresAt: Date.now() + DEVICE_RELAY_TOKEN_TTL_MS - 60_000,
      });
      await waitFor(() => pulls > 1, 15_000);
      let refused = false;
      for (let attempt = 0; attempt < 30 && !refused; attempt += 1) {
        refused = (await upgradeStatus(pulling.port, { token: later })) === 401;
        if (!refused) await delay(500);
      }
      expect(refused).toBe(true);
    } finally {
      await new Promise<void>((resolve) => web.close(() => resolve()));
    }
  }, 40_000);
});

// CAN-10425: a controllable desktop registering tells the web app, so Bot
// trigger events queued while it was away are delivered right away.
describe('computer connected notices', () => {
  const NOTICE_URL =
    'https://web.example.test/api/internal/device-relay/computer-connected';
  const NOTICE_SECRET = 's'.repeat(40);

  interface NoticePost {
    url: string;
    authorization: string | null;
    body: unknown;
  }

  function noticeSink(status = 202): {
    posts: NoticePost[];
    fetch: typeof fetch;
  } {
    const posts: NoticePost[] = [];
    const fetch = (
      input: string | URL | Request,
      init?: RequestInit,
    ): Promise<Response> => {
      posts.push({
        url:
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        authorization: new Headers(init?.headers).get('authorization'),
        body:
          typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      });
      return Promise.resolve(new Response(null, { status }));
    };
    return { posts, fetch };
  }

  it('names each account whose controllable desktop registers or replaces its socket, batched, and never other devices or user ids in logs', async () => {
    const sink = noticeSink();
    const relay = await startRelay({
      computerConnected: {
        url: NOTICE_URL,
        secret: NOTICE_SECRET,
        fetch: sink.fetch,
        // Wide enough for every connect below to land in one batch.
        flushMs: 2_000,
      },
    });
    const computer = createTestDevice('Computer');
    await connect(relay.port, 'user-1', computer);
    await connect(relay.port, 'user-1', createTestDevice('Second computer'));
    await connect(relay.port, 'user-2', createTestDevice('Other computer'));
    // Not a computer web can deliver to: no notice.
    await connect(relay.port, 'user-3', {
      ...createTestDevice('Phone'),
      kind: 'mobile',
    });
    await connect(relay.port, 'user-4', {
      ...createTestDevice('Hosted'),
      kind: 'hosted',
      acceptsRemoteControl: false,
    });
    await connect(relay.port, 'user-5', {
      ...createTestDevice('Locked computer'),
      acceptsRemoteControl: false,
    });
    await waitFor(() => sink.posts.length > 0);
    await delay(200);
    expect(sink.posts).toEqual([
      {
        url: NOTICE_URL,
        authorization: `Bearer ${NOTICE_SECRET}`,
        body: { userIds: ['user-1', 'user-2'] },
      },
    ]);

    // The computer comes back on a new socket while the old one lingers.
    await connect(relay.port, 'user-1', computer);
    await waitFor(() => sink.posts.length > 1);
    expect(sink.posts[1].body).toEqual({ userIds: ['user-1'] });
    const logged = JSON.stringify(relay.logger.entries);
    expect(logged).not.toContain('user-1');
    expect(logged).not.toContain(NOTICE_SECRET);
  });

  it('logs a refused notice without retrying it, and main points it at the revocations sibling', async () => {
    const sink = noticeSink(503);
    const relay = await startRelay({
      computerConnected: {
        url: NOTICE_URL,
        secret: NOTICE_SECRET,
        fetch: sink.fetch,
        flushMs: 20,
      },
    });
    await connect(relay.port, 'user-1', createTestDevice('Computer'));
    await waitFor(() => sink.posts.length > 0);
    await delay(100);
    expect(sink.posts).toHaveLength(1);
    expect(JSON.stringify(relay.logger.entries)).toContain(
      'device relay computer connected notice refused',
    );

    const requests: { method?: string; url?: string }[] = [];
    const web = createServer((request, response) => {
      requests.push({ method: request.method, url: request.url });
      response.statusCode = request.method === 'POST' ? 202 : 200;
      response.setHeader('content-type', 'application/json');
      response.end(
        request.method === 'POST'
          ? ''
          : JSON.stringify({ revocations: [], nextAfter: null }),
      );
    });
    await new Promise<void>((resolve) =>
      web.listen(0, '127.0.0.1', () => resolve()),
    );
    try {
      const address = web.address();
      if (address === null || typeof address === 'string')
        throw new Error('no port');
      const started = await main(
        {
          DEVICE_RELAY_TOKEN_SECRET: TEST_TOKEN_SECRET,
          PORT: '0',
          DEVICE_RELAY_REVOCATIONS_URL: `http://127.0.0.1:${address.port}/api/internal/device-relay/revocations`,
          DEVICE_RELAY_REVOCATIONS_SECRET: NOTICE_SECRET,
        },
        { on: () => undefined },
        createMemoryLogger(),
      );
      servers.push(started);
      await connect(started.port, 'user-9', createTestDevice('Computer'));
      await waitFor(() => requests.some((r) => r.method === 'POST'));
      expect(requests.find((r) => r.method === 'POST')?.url).toBe(
        '/api/internal/device-relay/computer-connected',
      );
    } finally {
      await new Promise<void>((resolve) => web.close(() => resolve()));
    }
  }, 20_000);
});

// CAN-10166: live share is the relay's one cross-account route. A viewer's
// socket, opened with a token minted for one grant, reaches only the host
// device that grant names, and only while that host advertises live share.
describe('live share viewers', () => {
  const SECRET = 'r'.repeat(40);
  const DEVICE_URL =
    'https://web.example.test/api/internal/device-relay/revocations';
  const GRANT_URL =
    'https://web.example.test/api/internal/device-relay/live-share-revocations';
  const GRANT = '11111111-2222-4333-8444-555555555555';
  const OTHER_GRANT = '11111111-2222-4333-8444-666666666666';

  /** The web app's two revocation lists; the test adds grant entries. */
  function revocationLists(): {
    revokeGrant(grantId: string, revokedAt?: number): void;
    fetch: typeof fetch;
  } {
    const grants: { grantId: string; revokedAt: number }[] = [];
    return {
      revokeGrant(grantId, revokedAt = Date.now()) {
        grants.push({ grantId, revokedAt });
      },
      fetch: (input, init) => {
        const url = new URL(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        expect(new Headers(init?.headers).get('authorization')).toBe(
          `Bearer ${SECRET}`,
        );
        const path = `${url.origin}${url.pathname}`;
        if (path === DEVICE_URL)
          return Promise.resolve(
            Response.json({ revocations: [], nextAfter: null }),
          );
        if (path === GRANT_URL)
          return Promise.resolve(
            Response.json({ revocations: grants, nextAfter: null }),
          );
        return Promise.reject(new Error(`unexpected pull ${path}`));
      },
    };
  }

  async function startLiveShareRelay(
    lists = revocationLists(),
    overrides: Partial<DeviceRelayServerOptions> = {},
  ): ReturnType<typeof startRelay> {
    return startRelay({
      liveShareEnabled: true,
      revocations: {
        url: DEVICE_URL,
        secret: SECRET,
        fetch: lists.fetch,
        intervalMs: 50,
      },
      ...overrides,
    });
  }

  /** An owner's device that serves live-share viewers. */
  async function connectHost(
    port: number,
    userId: string,
    device: DeviceRelayDeviceInfo,
    features: string[] = [DEVICE_RELAY_FEATURE_LIVE_SHARE],
  ): ReturnType<typeof RelayTestClient.connect> {
    const client = await open(port, {
      token: createTestToken(userId, device.deviceId, { kind: 'desktop' }),
    });
    client.sendHello({ ...device, kind: 'desktop' }, features);
    return { client, ready: await client.next('ready') };
  }

  async function connectViewer(
    port: number,
    userId: string,
    device: DeviceRelayDeviceInfo,
    grant: DeviceRelayLiveShareGrant,
  ): ReturnType<typeof RelayTestClient.connect> {
    const client = await open(port, {
      token: createLiveShareTestToken(userId, device.deviceId, grant),
    });
    client.sendHello({ ...device, kind: 'desktop' });
    return { client, ready: await client.next('ready') };
  }

  it('refuses live-share tokens while its kill switch is off, and needs the revocation pull to turn on', async () => {
    const host = createTestDevice('Host');
    const viewer = createTestDevice('Viewer');
    const token = createLiveShareTestToken('viewer-1', viewer.deviceId, {
      grantId: GRANT,
      hostUserId: 'owner-1',
      hostDeviceId: host.deviceId,
    });
    const off = await startRelay();
    expect(await upgradeStatus(off.port, { token })).toBe(401);
    // Ordinary tokens are unaffected.
    expect(
      await upgradeStatus(off.port, {
        token: createTestToken('viewer-1', viewer.deviceId),
      }),
    ).toBe(101);

    await expect(
      createDeviceRelayServer({
        port: 0,
        host: '127.0.0.1',
        tokenSecret: TEST_TOKEN_SECRET,
        logger: createMemoryLogger(),
        liveShareEnabled: true,
      }).then((server) => {
        servers.push(server);
        return server;
      }),
    ).rejects.toThrow(/revocation/);

    const on = await startLiveShareRelay();
    expect(await upgradeStatus(on.port, { token })).toBe(101);
    // An owner never needs a live-share token for their own device.
    expect(
      await upgradeStatus(on.port, {
        token: createLiveShareTestToken('owner-1', viewer.deviceId, {
          grantId: GRANT,
          hostUserId: 'owner-1',
          hostDeviceId: host.deviceId,
        }),
      }),
    ).toBe(401);
  });

  it('routes a viewer only to the host device its grant names, never to the owner’s other devices, the viewer’s own devices or anyone else', async () => {
    const relay = await startLiveShareRelay();
    const hostDevice = createTestDevice('Owner host');
    const ownerLaptop = createTestDevice('Owner laptop');
    const viewerDevice = createTestDevice('Viewer desktop');
    const viewerPhone = createTestDevice('Viewer other desktop');
    const strangerDevice = createTestDevice('Stranger');

    const host = await connectHost(relay.port, 'owner-1', hostDevice);
    // The owner's other device also serves live share; the grant doesn't name it.
    const laptop = await connectHost(relay.port, 'owner-1', ownerLaptop);
    const own = await connect(relay.port, 'viewer-1', viewerPhone);
    const stranger = await connect(relay.port, 'stranger-1', strangerDevice);
    const grant = {
      grantId: GRANT,
      hostUserId: 'owner-1',
      hostDeviceId: hostDevice.deviceId,
    };
    const viewer = await connectViewer(
      relay.port,
      'viewer-1',
      viewerDevice,
      grant,
    );

    // The viewer sees exactly the named host.
    expect(viewer.ready.peers.map((peer) => peer.deviceId)).toEqual([
      hostDevice.deviceId,
    ]);
    expect(viewer.ready.features).toContain(DEVICE_RELAY_FEATURE_LIVE_SHARE);
    // The host is told who connected, as the relay verified it.
    const online = await host.client.next('live-share.peer.online');
    expect(online).toMatchObject({
      grantId: GRANT,
      userId: 'viewer-1',
      peer: { deviceId: viewerDevice.deviceId },
    });

    // Viewer to host: re-framed with the grant and the viewer's device.
    viewer.client.sendBinary(
      encodeDeviceRelayDataFrame(hostDevice.deviceId, payloadOf(64, 3)),
    );
    const atHost = decodeDeviceRelayLiveShareDataFrame(
      await host.client.nextBinary(),
    );
    expect(atHost).toEqual({
      grantId: GRANT,
      deviceId: viewerDevice.deviceId,
      payload: new Uint8Array(payloadOf(64, 3)),
    });

    // Host to viewer: delivered as an ordinary frame from the host.
    host.client.sendBinary(
      encodeDeviceRelayLiveShareDataFrame(
        GRANT,
        viewerDevice.deviceId,
        payloadOf(32, 9),
      ),
    );
    expect(
      decodeDeviceRelayDataFrame(await viewer.client.nextBinary()),
    ).toEqual({
      deviceId: hostDevice.deviceId,
      payload: new Uint8Array(payloadOf(32, 9)),
    });

    // The viewer cannot reach anyone else: the owner's other device, its own
    // account's device, or another account.
    for (const target of [ownerLaptop, viewerPhone, strangerDevice]) {
      viewer.client.sendBinary(
        encodeDeviceRelayDataFrame(target.deviceId, payloadOf(32)),
      );
      expect(await viewer.client.next('undeliverable')).toEqual({
        type: 'undeliverable',
        deviceId: target.deviceId,
      });
    }
    // Nobody else can reach the viewer: not the owner's other device (even
    // with a live-share frame), not its own account, not a stranger.
    laptop.client.sendBinary(
      encodeDeviceRelayLiveShareDataFrame(
        GRANT,
        viewerDevice.deviceId,
        payloadOf(32),
      ),
    );
    expect(await laptop.client.next('live-share.undeliverable')).toEqual({
      type: 'live-share.undeliverable',
      grantId: GRANT,
      deviceId: viewerDevice.deviceId,
    });
    for (const sender of [own, stranger]) {
      sender.client.sendBinary(
        encodeDeviceRelayDataFrame(viewerDevice.deviceId, payloadOf(32)),
      );
      expect(await sender.client.next('undeliverable')).toEqual({
        type: 'undeliverable',
        deviceId: viewerDevice.deviceId,
      });
    }
    // A live-share frame naming another grant or device is not delivered.
    host.client.sendBinary(
      encodeDeviceRelayLiveShareDataFrame(
        OTHER_GRANT,
        viewerDevice.deviceId,
        payloadOf(32),
      ),
    );
    expect(await host.client.next('live-share.undeliverable')).toMatchObject({
      grantId: OTHER_GRANT,
    });
    // A viewer frame too large to re-frame for the host is refused.
    viewer.client.sendBinary(
      encodeDeviceRelayDataFrame(
        hostDevice.deviceId,
        payloadOf(DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES + 1),
      ),
    );
    expect(await viewer.client.next('error')).toMatchObject({
      code: 'invalid_message',
    });

    // The viewer socket is invisible to everyone but the host.
    await delay(50);
    expect(laptop.client.pending('live-share.peer.online')).toEqual([]);
    for (const other of [laptop, own, stranger]) {
      expect(
        other.client
          .pending('peer.online')
          .some((notice) => notice.peer.deviceId === viewerDevice.deviceId),
      ).toBe(false);
    }
    expect(own.client.pendingBinaryCount()).toBe(0);
    expect(stranger.client.pendingBinaryCount()).toBe(0);
    expect(laptop.client.pendingBinaryCount()).toBe(0);

    // Same-account routing is unchanged.
    laptop.client.sendBinary(
      encodeDeviceRelayDataFrame(hostDevice.deviceId, payloadOf(32, 5)),
    );
    expect(decodeDeviceRelayDataFrame(await host.client.nextBinary())).toEqual({
      deviceId: ownerLaptop.deviceId,
      payload: new Uint8Array(payloadOf(32, 5)),
    });

    // The host going away is presence for the viewer, not a disconnect.
    await host.client.close();
    expect(await viewer.client.next('peer.offline')).toEqual({
      type: 'peer.offline',
      deviceId: hostDevice.deviceId,
    });
  });

  it('carries a full data payload both ways between a host and its viewer, and refuses a larger one without closing anyone', async () => {
    // One byte of extra socket room, so the host's oversized live-share
    // frame reaches the relay's own payload check instead of the socket limit.
    const relay = await startLiveShareRelay(undefined, {
      limits: { maxFrameBytes: DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES + 1 },
    });
    const hostDevice = createTestDevice('Owner host');
    const ownerLaptop = createTestDevice('Owner laptop');
    const viewerDevice = createTestDevice('Viewer desktop');
    const host = await connectHost(relay.port, 'owner-1', hostDevice);
    const laptop = await connect(relay.port, 'owner-1', ownerLaptop);
    const viewer = await connectViewer(relay.port, 'viewer-1', viewerDevice, {
      grantId: GRANT,
      hostUserId: 'owner-1',
      hostDeviceId: hostDevice.deviceId,
    });
    await host.client.next('live-share.peer.online');
    // A desktop's largest sealed session fragment fills an ordinary frame,
    // so the host's live-share frame carrying it is over 64 KiB.
    const full = payloadOf(DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES, 4);
    expect(DEVICE_RELAY_LIVE_SHARE_MAX_PAYLOAD_BYTES).toBe(full.byteLength);

    host.client.sendBinary(
      encodeDeviceRelayLiveShareDataFrame(GRANT, viewerDevice.deviceId, full),
    );
    const atViewer = await viewer.client.nextBinary();
    expect(atViewer.byteLength).toBe(DEVICE_RELAY_MAX_FRAME_BYTES);
    expect(decodeDeviceRelayDataFrame(atViewer)).toEqual({
      deviceId: hostDevice.deviceId,
      payload: full,
    });
    viewer.client.sendBinary(
      encodeDeviceRelayDataFrame(hostDevice.deviceId, full),
    );
    const atHost = await host.client.nextBinary();
    expect(atHost.byteLength).toBe(DEVICE_RELAY_LIVE_SHARE_MAX_FRAME_BYTES);
    expect(decodeDeviceRelayLiveShareDataFrame(atHost)).toEqual({
      grantId: GRANT,
      deviceId: viewerDevice.deviceId,
      payload: full,
    });

    // One byte more is refused as malformed on every leg (the host's
    // live-share frame, the viewer's frame and the host's ordinary frame),
    // and nothing closes.
    const over = payloadOf(DEVICE_RELAY_MAX_DATA_PAYLOAD_BYTES + 1);
    host.client.sendBinary(
      encodeDeviceRelayLiveShareDataFrame(GRANT, viewerDevice.deviceId, over),
    );
    expect(await host.client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
    viewer.client.sendBinary(
      encodeDeviceRelayDataFrame(hostDevice.deviceId, over),
    );
    expect(await viewer.client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
    host.client.sendBinary(
      encodeDeviceRelayDataFrame(ownerLaptop.deviceId, over),
    );
    expect(await host.client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
    await delay(50);
    expect(host.client.pendingBinaryCount()).toBe(0);
    expect(laptop.client.pendingBinaryCount()).toBe(0);
    for (const open of [host.client, viewer.client, laptop.client])
      expect(open.socket.readyState).toBe(WebSocket.OPEN);
  });

  it('never shows a live-share peer to a host that has not advertised support', async () => {
    const relay = await startLiveShareRelay();
    const hostDevice = createTestDevice('Older host');
    const viewerDevice = createTestDevice('Viewer');
    // An older desktop: no features in hello.
    const host = await connectHost(relay.port, 'owner-1', hostDevice, []);
    const viewer = await connectViewer(relay.port, 'viewer-1', viewerDevice, {
      grantId: GRANT,
      hostUserId: 'owner-1',
      hostDeviceId: hostDevice.deviceId,
    });
    expect(viewer.ready.peers).toEqual([]);
    viewer.client.sendBinary(
      encodeDeviceRelayDataFrame(hostDevice.deviceId, payloadOf(32)),
    );
    expect(await viewer.client.next('undeliverable')).toMatchObject({
      deviceId: hostDevice.deviceId,
    });
    // A live-share frame from a host that never advertised is malformed.
    host.client.sendBinary(
      encodeDeviceRelayLiveShareDataFrame(
        GRANT,
        viewerDevice.deviceId,
        payloadOf(32),
      ),
    );
    expect(await host.client.next('error')).toMatchObject({
      code: 'invalid_message',
    });
    await delay(50);
    expect(host.client.pending('live-share.peer.online')).toEqual([]);
    expect(host.client.pendingBinaryCount()).toBe(0);

    // Once it advertises, each side learns of the other.
    host.client.sendJson({
      type: 'device.update',
      device: { ...hostDevice, kind: 'desktop' },
      features: [DEVICE_RELAY_FEATURE_LIVE_SHARE],
    });
    expect(await host.client.next('live-share.peer.online')).toMatchObject({
      grantId: GRANT,
      userId: 'viewer-1',
    });
    expect(await viewer.client.next('peer.online')).toMatchObject({
      peer: { deviceId: hostDevice.deviceId },
    });

    // Hosts are desktops: a phone that advertises live share serves no one.
    const phoneDevice = {
      ...createTestDevice('Owner phone'),
      kind: 'mobile' as const,
    };
    const phone = await open(relay.port, {
      token: createTestToken('owner-1', phoneDevice.deviceId, {
        kind: 'mobile',
      }),
    });
    phone.sendHello(phoneDevice, [DEVICE_RELAY_FEATURE_LIVE_SHARE]);
    await phone.next('ready');
    const phoneViewer = await connectViewer(
      relay.port,
      'viewer-2',
      createTestDevice('Phone viewer'),
      {
        grantId: OTHER_GRANT,
        hostUserId: 'owner-1',
        hostDeviceId: phoneDevice.deviceId,
      },
    );
    expect(phoneViewer.ready.peers).toEqual([]);
    await delay(50);
    expect(phone.pending('live-share.peer.online')).toEqual([]);
  });

  it('lets one grant hold only a few viewer sockets, so it cannot take every place on the host', async () => {
    const relay = await startLiveShareRelay();
    const hostDevice = createTestDevice('Host');
    await connectHost(relay.port, 'owner-1', hostDevice);
    const grant = {
      grantId: GRANT,
      hostUserId: 'owner-1',
      hostDeviceId: hostDevice.deviceId,
    };
    for (let index = 0; index < 4; index += 1) {
      await connectViewer(
        relay.port,
        'viewer-1',
        createTestDevice(`Viewer ${index}`),
        grant,
      );
    }
    const extra = createTestDevice('One too many');
    const client = await open(relay.port, {
      token: createLiveShareTestToken('viewer-1', extra.deviceId, grant),
    });
    client.sendHello({ ...extra, kind: 'desktop' });
    expect(await client.closed).toMatchObject({
      code: DEVICE_RELAY_CLOSE_CODES.tooManyDevices,
    });
    // Another grant on the same host still gets a place.
    const other = await connectViewer(
      relay.port,
      'viewer-2',
      createTestDevice('Other viewer'),
      { ...grant, grantId: OTHER_GRANT },
    );
    expect(other.ready.peers.map((peer) => peer.deviceId)).toEqual([
      hostDevice.deviceId,
    ]);
  });

  it('closes a revoked grant’s sockets promptly and refuses its earlier tokens, leaving other grants and the viewer’s own devices connected', async () => {
    const lists = revocationLists();
    const relay = await startLiveShareRelay(lists);
    const hostDevice = createTestDevice('Host');
    const viewerDevice = createTestDevice('Viewer');
    const viewerOther = createTestDevice('Viewer other');
    const host = await connectHost(relay.port, 'owner-1', hostDevice);
    const grant = {
      grantId: GRANT,
      hostUserId: 'owner-1',
      hostDeviceId: hostDevice.deviceId,
    };
    const other = {
      grantId: OTHER_GRANT,
      hostUserId: 'owner-1',
      hostDeviceId: hostDevice.deviceId,
    };
    const viewer = await connectViewer(
      relay.port,
      'viewer-1',
      viewerDevice,
      grant,
    );
    const second = await connectViewer(
      relay.port,
      'viewer-2',
      viewerOther,
      other,
    );
    const own = await connect(relay.port, 'viewer-1', createTestDevice('Own'));
    await host.client.next('live-share.peer.online');
    await host.client.next('live-share.peer.online');
    const earlier = createLiveShareTestToken(
      'viewer-1',
      viewerDevice.deviceId,
      grant,
    );

    lists.revokeGrant(GRANT);
    expect(await viewer.client.closed).toMatchObject({
      code: DEVICE_RELAY_CLOSE_CODES.unauthorized,
    });
    expect(await host.client.next('live-share.peer.offline')).toEqual({
      type: 'live-share.peer.offline',
      grantId: GRANT,
      deviceId: viewerDevice.deviceId,
    });
    expect(await upgradeStatus(relay.port, { token: earlier })).toBe(401);
    // The other grant and the viewer's own device keep working.
    second.client.sendBinary(
      encodeDeviceRelayDataFrame(hostDevice.deviceId, payloadOf(32, 4)),
    );
    expect(
      decodeDeviceRelayLiveShareDataFrame(await host.client.nextBinary()),
    ).toMatchObject({ grantId: OTHER_GRANT });
    expect(own.client.socket.readyState).toBe(WebSocket.OPEN);
  });
});
