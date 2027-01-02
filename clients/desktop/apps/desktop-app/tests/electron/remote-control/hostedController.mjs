import { createDecipheriv, hkdfSync } from 'node:crypto';
import { REMOTE_PROTOCOL_VERSION } from '@canopy/protocol/remote-control';
import {
  createWebSocketRelaySocketFactory,
  generateDeviceIdentity,
  importDeviceIdentityPkcs8,
  pairWithHost,
  RelayClient,
  RemoteControllerConnection,
  RemoteSessionManager,
  signHostedDelegation,
} from '@canopy/remote-session';
import { withRemoteControlDbClient } from './harness/db.mjs';

const HARNESS_MASTER_KEY = Buffer.alloc(32, 1);
const AAD_FIELD_SEPARATOR = '\u001f';
const RELAY_READY_TIMEOUT_MS = 15_000;

export const HOSTED_TEST_CONTROLLER = {
  kind: 'hosted',
  version: { protocolVersion: REMOTE_PROTOCOL_VERSION, appVersion: 'hosted' },
  minVersion: REMOTE_PROTOCOL_VERSION,
};

function openHarnessEnvelope(envelope, keyVersion, aad) {
  const bytes = Buffer.from(envelope, 'base64');
  const salt = bytes.subarray(0, 16);
  const nonce = bytes.subarray(16, 28);
  const tag = bytes.subarray(28, 44);
  const ciphertext = bytes.subarray(44);
  const dataKey = Buffer.from(
    hkdfSync(
      'sha256',
      HARNESS_MASTER_KEY,
      salt,
      Buffer.from(`${keyVersion}${AAD_FIELD_SEPARATOR}${aad}`, 'utf8'),
      32,
    ),
  );
  const decipher = createDecipheriv('aes-256-gcm', dataKey, nonce);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(tag);
  return Buffer.concat([
    decipher.update(ciphertext),
    decipher.final(),
  ]).toString('utf8');
}

export async function loadHostedRootIdentity(userId) {
  const row = await withRemoteControlDbClient(async (client) => {
    const result = await client.query(
      `SELECT device_id, sealed_private_key, key_version
         FROM hosted_remote_controller_devices WHERE user_id = $1`,
      [userId],
    );
    return result.rows[0] ?? null;
  });
  if (!row) return null;
  const aad = ['relay-hosted-device-key', userId, row.device_id].join(
    AAD_FIELD_SEPARATOR,
  );
  const pkcs8 = Buffer.from(
    openHarnessEnvelope(row.sealed_private_key, row.key_version, aad),
    'base64',
  );
  const identity = await importDeviceIdentityPkcs8(new Uint8Array(pkcs8));
  if (identity.deviceId !== row.device_id) {
    throw new Error('The unsealed hosted root does not match its device ID.');
  }
  return identity;
}

export async function connectTestRelayDevice({
  relay,
  userExternalId,
  identity,
  kind = 'hosted',
  name = 'Hosted test controller',
}) {
  let settle = null;
  const settled = new Promise((resolve) => {
    settle = resolve;
  });
  const client = new RelayClient({
    kind,
    mintToken: async () => {
      const minted = relay.signToken({
        userExternalId,
        deviceId: identity.deviceId,
        kind,
      });
      return { ...minted, relayUrl: relay.url };
    },
    deviceInfo: () => ({
      deviceId: identity.deviceId,
      name,
      platform: 'linux',
      appVersion: 'hosted',
      publicKey: identity.publicKey,
      acceptsRemoteControl: false,
    }),
    createSocket: createWebSocketRelaySocketFactory(WebSocket),
    onStatusChange: (status) => {
      if (['connected', 'unsupported', 'failed'].includes(status)) {
        settle?.(status);
      }
    },
  });
  const sessions = new RemoteSessionManager({
    transport: client,
    identity: () => identity,
  });
  const stop = () => {
    sessions.dispose();
    client.stop();
  };
  client.start();
  const outcome = await Promise.race([
    settled,
    new Promise((resolve) =>
      setTimeout(() => resolve('timeout'), RELAY_READY_TIMEOUT_MS),
    ),
  ]);
  if (outcome !== 'connected') {
    stop();
    throw new Error(`Test relay device did not connect: ${outcome}`);
  }
  return { client, sessions, identity, stop };
}

export async function openDelegatedTestSession({
  relay,
  userExternalId,
  root,
  host,
  expiresAt,
  firstPartyClient,
}) {
  const identity = await generateDeviceIdentity();
  const device = await connectTestRelayDevice({
    relay,
    userExternalId,
    identity,
  });
  const delegation = await signHostedDelegation(
    root,
    identity.publicKey,
    expiresAt,
    firstPartyClient,
  );
  let resolveEnded;
  const ended = new Promise((resolve) => {
    resolveEnded = resolve;
  });
  const connection = new RemoteControllerConnection({
    sessions: device.sessions,
    host,
    controller: HOSTED_TEST_CONTROLLER,
    delegation,
    autoReconnect: false,
    onSessionEnded: () => resolveEnded(Date.now()),
  });
  const stop = () => {
    connection.close();
    device.stop();
  };
  try {
    await connection.connect();
  } catch (error) {
    stop();
    throw error;
  }
  return {
    deviceId: identity.deviceId,
    connection,
    transport: connection.transport,
    ended,
    stop,
  };
}

export async function attemptDelegatedHandshake({
  relay,
  userExternalId,
  root,
  host,
  expiresAt,
}) {
  const identity = await generateDeviceIdentity();
  const device = await connectTestRelayDevice({
    relay,
    userExternalId,
    identity,
  });
  try {
    const delegation = await signHostedDelegation(
      root,
      identity.publicKey,
      expiresAt,
    );
    const outcome = await settle(
      device.sessions.connect({
        peerDeviceId: host.deviceId,
        purpose: 'control',
        pinnedPeerPublicKey: host.publicKey,
        delegation,
      }),
    );
    if (outcome.ok) outcome.value.close('closed');
    return outcome.ok ? { ok: true } : { ok: false, message: outcome.message };
  } finally {
    device.stop();
  }
}

export const BROWSER_TEST_CONTROLLER = {
  kind: 'browser',
  version: { protocolVersion: REMOTE_PROTOCOL_VERSION, appVersion: 'web' },
  minVersion: REMOTE_PROTOCOL_VERSION,
  exactWorktreeBaseBranch: true,
};

export async function pairTestBrowserController({
  relay,
  userExternalId,
  hostDeviceId,
  proofSecret,
  name = 'Browser test controller',
}) {
  const identity = await generateDeviceIdentity();
  const device = await connectTestRelayDevice({
    relay,
    userExternalId,
    identity,
    kind: 'browser',
    name,
  });
  const connections = [];
  try {
    const pairing = await pairWithHost({
      sessions: device.sessions,
      hostDeviceId,
      controller: BROWSER_TEST_CONTROLLER,
      request: { name, platform: 'linux' },
      proofSecret,
      timeoutMs: 60_000,
    });
    if (!pairing.approved) throw new Error('The desktop refused the link.');
    return {
      device,
      pairing,
      async openSession() {
        const connection = new RemoteControllerConnection({
          sessions: device.sessions,
          host: { deviceId: hostDeviceId, publicKey: pairing.hostPublicKey },
          controller: BROWSER_TEST_CONTROLLER,
          autoReconnect: false,
        });
        connections.push(connection);
        await connection.connect();
        return connection;
      },
      stop() {
        for (const connection of connections) connection.close();
        device.stop();
      },
    };
  } catch (error) {
    device.stop();
    throw error;
  }
}

export async function settle(promise) {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    return {
      ok: false,
      error,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
