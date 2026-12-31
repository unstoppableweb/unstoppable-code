import { InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, openControlSession } from './session-pair';
import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import {
  DEVICE_RELAY_FEATURE_DEVICE_KIND,
  DEVICE_RELAY_SUBPROTOCOL,
  type DeviceRelayDeviceInfo,
  type DeviceRelayTokenResponse,
} from '@canopy/protocol/device-relay';
import {
  HOSTED_DELEGATION_MAX_MS,
  PAIR_PROOF_LABEL,
  PAIRED_SESSION_REFRESH_RESOURCE,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
  WEB_CONTROLLER_MIN_PROTOCOL_VERSION,
  RemoteTransportDisconnectedError,
  hostedDelegationSigningBytes,
  type HelloResult,
  type HostedDelegation,
} from '@canopy/protocol/remote-control';
import {
  HANDSHAKE_PROTOCOL,
  HandshakeInitiator,
  HandshakeResponder,
  HostUnsupportedError,
  RelayClient,
  RelayUnsupportedError,
  RemoteControllerConnection,
  RemoteSessionManager,
  RemoteSessionError,
  RpcClosedError,
  MAX_PENDING_RPC_REQUESTS,
  RpcPeer,
  computePairProof,
  encodeBase64Url,
  exportDeviceIdentityPkcs8,
  generateDeviceIdentity,
  importDeviceIdentityJwk,
  importDeviceIdentityPkcs8,
  isPeerRefusal,
  pairWithHost,
  signHostedDelegation,
  signWithIdentity,
  verifyHostedDelegation,
  webControllerProfile,
  type ControllerProfile,
  type DeviceIdentity,
  type HandshakeResult,
  type IncomingSessionAuthorization,
  type RelaySocket,
  type RelaySocketHandlers,
  type SecureSession,
} from '@canopy/remote-session';
import {
  exportDeviceKeyPair,
  generateDeviceKeyPair,
  importDeviceKeyPair,
  type DeviceKeyPair,
} from '../crypto/device-key';
import {
  RemoteSessionManager as DesktopSessionManager,
  type SecureSession as DesktopSecureSession,
  type SessionGrant,
} from '../transport/session-manager';

const DESKTOP_GRANT: SessionGrant = {
  kind: 'desktop',
  kindAuthenticated: false,
  rootDeviceId: null,
  expiresAt: null,
};
import {
  RpcPeer as DesktopRpcPeer,
  RpcPublicError,
} from '../transport/rpc-peer';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import { decodeEnvelope, encodeEnvelope } from '../transport/envelope';
import {
  rethrowLegacyFileIndexError,
  rethrowLegacyFileTreeError,
} from '../../ipc/file-tree';
import { rethrowLegacyFileReadError } from '../../ipc/file-preview';
import { carriedDaemonError } from '../../canopy-runtime/daemon-error-carrier';
import { normalizeDaemonFilesError } from '../../canopy-runtime/daemon-files-route';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import type * as BridgeWindowModule from '../host/bridge-window';
import * as appErrorRecording from '@canopy/desktop-instrumentation/node';
import { AppErrorSchema, classifyError } from '@canopy/protocol/app-errors';
import { projectDeletionRefusalMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import { WorkspaceDeletionRefusedError } from '../../lib/workspace-deletion-refusal';
import { WorktreeArchiveRefusedError } from '../../lib/worktree-archive-refusal';
import * as appErrorPolicy from '../../ipc/app-error-policy';
import { ipcResultCorpus } from './helpers/ipc-result-corpus';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { AppError } from '@canopy/protocol/app-errors';
import * as preloadAppErrors from '../../../preload/ipc-app-errors';
import * as rendererAppErrors from '../../../renderer/src/lib/ipc-app-error';
import type * as RpcPeerModule from '../transport/rpc-peer';
import type * as HostSessionModule from '../host/host-session';
import type * as UploadsModule from '../host/uploads';
import type * as CoreAccessModule from '../host/remote-core-access';
import type { HostBridge } from '../host/bridge-window';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import { WORKER_FILESYSTEM_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import {
  ManualScheduler,
  MemoryRelayHub,
  flush,
  type MemoryRelayEndpoint,
} from './helpers/remote-session-harness';

const FIXED_PKCS8 =
  '302e020100300506032b6570042204200102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20';
const FIXED_PUBLIC_KEY = 'ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ';
const FIXED_DEVICE_ID = 'ZbYGc9btiEvwHCwiLYKtoA';

function lengthPrefixed(bytes: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.byteLength, 0);
  return Buffer.concat([length, bytes]);
}

function oracleTranscript(fields: {
  purpose: string;
  sessionId: Uint8Array;
  initiatorKey: string;
  responderKey: string;
  commitment: string;
  initiatorEphemeral: string;
  initiatorNonce: string;
  responderEphemeral: string;
  responderNonce: string;
}): Buffer {
  const hash = createHash('sha256');
  for (const part of [
    Buffer.from(HANDSHAKE_PROTOCOL),
    Buffer.from(fields.purpose),
    fields.sessionId,
    Buffer.from(fields.initiatorKey, 'base64url'),
    Buffer.from(fields.responderKey, 'base64url'),
    Buffer.from(fields.commitment, 'base64url'),
    Buffer.from(fields.initiatorEphemeral, 'base64url'),
    Buffer.from(fields.initiatorNonce, 'base64url'),
    Buffer.from(fields.responderEphemeral, 'base64url'),
    Buffer.from(fields.responderNonce, 'base64url'),
  ]) {
    hash.update(lengthPrefixed(part));
  }
  return hash.digest();
}

function oracleCommitment(ephemeral: string, nonce: string): string {
  return createHash('sha256')
    .update('commit')
    .update(Buffer.from(ephemeral, 'base64url'))
    .update(Buffer.from(nonce, 'base64url'))
    .digest('base64url');
}

function frameJson(event: { payload: Buffer }): Record<string, unknown> {
  const value: unknown = JSON.parse(
    event.payload.subarray(17).toString('utf8'),
  );
  if (typeof value !== 'object' || value === null)
    throw new Error('Not a JSON object.');
  return Object.fromEntries(Object.entries(value));
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== 'string') throw new Error(`Missing ${key}.`);
  return value;
}

const managers: Array<DesktopSessionManager | RemoteSessionManager> = [];
afterEach(() => {
  for (const manager of managers.splice(0)) manager.dispose();
});
const emptyCounts = { sessions: 0, initiators: 0, responders: 0 };
interface Pair {
  hub: MemoryRelayHub;
  desktopKey: DeviceKeyPair;
  portableIdentity: DeviceIdentity;
  desktopEndpoint: MemoryRelayEndpoint;
  portableEndpoint: MemoryRelayEndpoint;
  desktop: DesktopSessionManager;
  portable: RemoteSessionManager;
  desktopIncoming: DesktopSecureSession[];
  portableIncoming: SecureSession[];
  desktopAllows: { value: boolean };
  portableAuthorizations: IncomingSessionAuthorization[];
}

async function createPair(
  options: {
    onDesktopSession?: (session: DesktopSecureSession) => void;
    grant?: SessionGrant;
    scheduler?: ManualScheduler;
  } = {},
): Promise<Pair> {
  const hub = new MemoryRelayHub();
  const desktopKey = generateDeviceKeyPair();
  const portableIdentity = await generateDeviceIdentity();
  const desktopEndpoint = hub.endpoint(desktopKey.deviceId);
  const portableEndpoint = hub.endpoint(portableIdentity.deviceId);
  const desktopIncoming: DesktopSecureSession[] = [];
  const portableIncoming: SecureSession[] = [];
  const desktopAllows = { value: true };
  const portableAuthorizations: IncomingSessionAuthorization[] = [];
  const desktop = new DesktopSessionManager({
    transport: desktopEndpoint,
    identity: (): DeviceKeyPair => desktopKey,
    authorize: ({ purpose, initiatorKey }): SessionGrant | null =>
      desktopAllows.value &&
      ((purpose === 'pair' && !options.grant) ||
        initiatorKey === portableIdentity.publicKey)
        ? (options.grant ?? DESKTOP_GRANT)
        : null,
    onIncomingSession: (session): void => {
      desktopIncoming.push(session);
      options.onDesktopSession?.(session);
    },
  });
  const portable = new RemoteSessionManager({
    transport: portableEndpoint,
    identity: (): DeviceIdentity => portableIdentity,
    authorize: (request): boolean | Promise<boolean> => {
      portableAuthorizations.push(request);
      return request.initiatorKey === desktopKey.publicKey;
    },
    onIncomingSession: (session): void => {
      portableIncoming.push(session);
    },
    ...(options.scheduler ? { scheduler: options.scheduler } : {}),
  });
  managers.push(desktop, portable);
  return {
    hub,
    desktopKey,
    portableIdentity,
    desktopEndpoint,
    portableEndpoint,
    desktop,
    portable,
    desktopIncoming,
    portableIncoming,
    desktopAllows,
    portableAuthorizations,
  };
}

function connectPortable(
  pair: Pair,
  purpose: 'control' | 'pair' = 'control',
  delegation?: HostedDelegation,
): Promise<SecureSession> {
  return pair.portable.connect({
    purpose,
    peerDeviceId: pair.desktopKey.deviceId,
    pinnedPeerPublicKey: purpose === 'pair' ? null : pair.desktopKey.publicKey,
    ...(delegation ? { delegation } : {}),
  });
}
async function waitFor<T>(
  read: () => T | undefined,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

function expectSameHandshake(
  portable: HandshakeResult,
  desktop: DesktopSecureSession['handshake'],
): void {
  expect(portable.shortAuthenticationString).toMatch(/^\d{6}$/);
  expect(portable.shortAuthenticationString).toBe(
    desktop.shortAuthenticationString,
  );
  expect(Buffer.from(portable.transcriptHash)).toEqual(desktop.transcriptHash);
  expect(Buffer.from(portable.sendKey)).toEqual(desktop.receiveKey);
  expect(Buffer.from(portable.receiveKey)).toEqual(desktop.sendKey);
  expect(portable.purpose).toBe(desktop.purpose);
}

function echoDesktopPeer(session: DesktopSecureSession): DesktopRpcPeer {
  return new DesktopRpcPeer(session, {
    onRequest: (_method, params): Promise<unknown> => Promise.resolve(params),
    onEvent: (): void => undefined,
  });
}

describe('identity, delegation and proof vectors', () => {
  it('imports desktop PKCS#8 keys non-extractably and derives the same device ID', async () => {
    const identity = await importDeviceIdentityPkcs8(
      Buffer.from(FIXED_PKCS8, 'hex'),
    );
    expect(identity.publicKey).toBe(FIXED_PUBLIC_KEY);
    expect(identity.deviceId).toBe(FIXED_DEVICE_ID);
    expect(identity.privateKey.extractable).toBe(false);
    await expect(exportDeviceIdentityPkcs8(identity)).rejects.toThrow(
      'cannot be exported',
    );
    const desktop = importDeviceKeyPair(Buffer.from(FIXED_PKCS8, 'hex'));
    expect([desktop.publicKey, desktop.deviceId]).toEqual([
      FIXED_PUBLIC_KEY,
      FIXED_DEVICE_ID,
    ]);
    const message = Buffer.from('responderx');
    const signature = await signWithIdentity(identity, message);
    expect(Buffer.from(signature)).toEqual(
      sign(null, message, desktop.privateKey),
    );
    const jwk = createPrivateKey({
      key: Buffer.from(FIXED_PKCS8, 'hex'),
      format: 'der',
      type: 'pkcs8',
    }).export({ format: 'jwk' });
    const fromJwk = await importDeviceIdentityJwk({
      kty: jwk.kty,
      crv: jwk.crv,
      x: jwk.x,
      d: jwk.d,
    });
    expect(fromJwk.deviceId).toBe(FIXED_DEVICE_ID);
    const extractable = await generateDeviceIdentity({ extractable: true });
    const exported = await exportDeviceIdentityPkcs8(extractable);
    const roundTrip = importDeviceKeyPair(Buffer.from(exported));
    expect([roundTrip.publicKey, roundTrip.deviceId]).toEqual([
      extractable.publicKey,
      extractable.deviceId,
    ]);
    await expect(
      importDeviceIdentityJwk({
        ...jwk,
        kty: 'OKP',
        crv: 'Ed25519',
        x: FIXED_PUBLIC_KEY,
        d: encodeBase64Url(new Uint8Array(32)),
      }),
    ).rejects.toThrow('does not match');
    expect(Buffer.from(exportDeviceKeyPair(desktop)).toString('hex')).toBe(
      FIXED_PKCS8,
    );
  });

  it('computes the transcript-bound pairing proof', async () => {
    const secret = Buffer.from(
      Array.from({ length: 32 }, (_, index) => 0xa0 + (index % 16)),
    );
    const transcript = createHash('sha256')
      .update('canopy transcript vector')
      .digest();
    expect(await computePairProof(secret, transcript)).toBe(
      '-Ttu8BAHKxQEEt5u8qgPAY_RZm6c_I2tQEb-YoJAxI0',
    );
    await expect(
      computePairProof(new Uint8Array(16), transcript),
    ).rejects.toThrow('32 bytes');
  });

  it('signs and verifies hosted delegations over the protocol signing bytes', async () => {
    const root = await generateDeviceIdentity();
    const session = await generateDeviceIdentity();
    const now = 1_762_560_000_000;
    const delegation = await signHostedDelegation(
      root,
      session.publicKey,
      now + 60_000,
    );
    const rootKey = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: root.publicKey },
      format: 'jwk',
    });
    expect(
      verify(
        null,
        hostedDelegationSigningBytes(session.publicKey, now + 60_000),
        rootKey,
        Buffer.from(delegation.signature, 'base64url'),
      ),
    ).toBe(true);
    const trusted = (key: string): boolean => key === root.publicKey;
    const check = (
      value: unknown,
      at = now,
      initiatorKey = session.publicKey,
    ): ReturnType<typeof verifyHostedDelegation> =>
      verifyHostedDelegation(value, {
        initiatorKey,
        now: at,
        isTrustedRoot: trusted,
      });
    expect(await check(delegation)).toEqual({
      ok: true,
      rootPublicKey: root.publicKey,
      expiresAt: now + 60_000,
    });
    expect(await check(delegation, now + 60_000)).toEqual({
      ok: false,
      reason: 'expired',
    });
    expect(await check(delegation, now, root.publicKey)).toEqual({
      ok: false,
      reason: 'session_key_mismatch',
    });
    const far = await signHostedDelegation(
      root,
      session.publicKey,
      now + HOSTED_DELEGATION_MAX_MS + 1,
    );
    expect(await check(far)).toEqual({ ok: false, reason: 'expiry_too_far' });
    expect(
      await verifyHostedDelegation(delegation, {
        initiatorKey: session.publicKey,
        now,
        isTrustedRoot: () => false,
      }),
    ).toEqual({ ok: false, reason: 'root_not_trusted' });
    const forged = { ...delegation, expiresAt: now + 61_000 };
    expect(await check(forged)).toEqual({ ok: false, reason: 'bad_signature' });
    expect(await check({ ...delegation, signature: 'short' })).toEqual({
      ok: false,
      reason: 'malformed',
    });
  });
});

describe('handshake interop with the desktop', () => {
  it.each<[string, 'pair' | 'control']>([
    ['portable', 'control'],
    ['desktop', 'control'],
    ['desktop', 'pair'],
    ['portable', 'pair'],
  ])(
    '%s initiates %s with matching SAS, transcript, keys and bidirectional RPC',
    async (from, purpose) => {
      const pair = await createPair();
      const {
        portableIdentity,
        desktopKey,
        portableEndpoint,
        desktopEndpoint,
      } = pair;
      const forward = from === 'portable';
      const delegation =
        forward && purpose === 'pair'
          ? await signHostedDelegation(
              await generateDeviceIdentity(),
              portableIdentity.publicKey,
              Date.now() + 60000,
            )
          : undefined;
      const session = forward
        ? await connectPortable(pair, purpose, delegation)
        : undefined;
      const desktopSession = forward
        ? await waitFor(() => pair.desktopIncoming[0], 'desktop')
        : await pair.desktop.connect({
            peerDeviceId: portableIdentity.deviceId,
            purpose,
            pinnedPeerPublicKey:
              purpose === 'pair' ? null : portableIdentity.publicKey,
          });
      const portable =
        session ?? (await waitFor(() => pair.portableIncoming[0], 'portable'));
      expectSameHandshake(portable.handshake, desktopSession.handshake);
      expect(portable.peerDeviceId).toBe(desktopKey.deviceId);
      expect(desktopSession.handshake.peerPublicKey).toBe(
        portableIdentity.publicKey,
      );
      if (!forward)
        expect(
          pair.portableAuthorizations.map((r) => [
            r.stage,
            r.purpose,
            r.transcriptHash !== null,
          ]),
        ).toEqual([
          ['hello1', purpose, false],
          ['hello3', purpose, true],
        ]);
      const frames = (
        e: MemoryRelayEndpoint,
        index: number,
      ): Record<string, unknown> =>
        frameJson(e.sent[index] ?? { payload: Buffer.alloc(0) });
      const [sender, receiver] = forward
        ? [portableEndpoint, desktopEndpoint]
        : [desktopEndpoint, portableEndpoint];
      const one = frames(sender, 0),
        two = frames(receiver, 0),
        three = frames(sender, 1),
        four = frames(receiver, 1);
      expect(one.protocol).toBe('canopy-remote-control/1');
      if (delegation) {
        expect(portable.handshake.delegation).toEqual(delegation);
        expect(one.delegation).toEqual(delegation);
      }
      const ephemeral = stringField(three, 'ephemeral'),
        nonce = stringField(three, 'nonce');
      expect(one.commitment).toBe(oracleCommitment(ephemeral, nonce));
      const transcript = oracleTranscript({
        purpose,
        sessionId: portable.sessionId,
        initiatorKey: stringField(one, 'initiatorKey'),
        responderKey: stringField(two, 'responderKey'),
        commitment: stringField(one, 'commitment'),
        initiatorEphemeral: ephemeral,
        initiatorNonce: nonce,
        responderEphemeral: stringField(two, 'ephemeral'),
        responderNonce: stringField(two, 'nonce'),
      });
      expect(Buffer.from(portable.handshake.transcriptHash)).toEqual(
        transcript,
      );
      function check(
        role: string,
        x: string,
        frame: Record<string, unknown>,
      ): void {
        const key = createPublicKey({
          key: { kty: 'OKP', crv: 'Ed25519', x },
          format: 'jwk',
        });
        expect(
          verify(
            null,
            Buffer.concat([Buffer.from(role), transcript]),
            key,
            Buffer.from(stringField(frame, 'signature'), 'base64url'),
          ),
        ).toBe(true);
      }
      check(
        'initiator',
        forward ? portableIdentity.publicKey : desktopKey.publicKey,
        three,
      );
      check(
        'responder',
        forward ? desktopKey.publicKey : portableIdentity.publicKey,
        four,
      );
      const events: unknown[][] = [];
      const options = {
        onRequest: (method: string, params: unknown): Promise<unknown> =>
          Promise.resolve({ method, params }),
        onEvent: (name: string, value: unknown): void => {
          events.push([name, value]);
        },
      };
      const desktopPeer = new DesktopRpcPeer(desktopSession, options);
      const portablePeer = new RpcPeer(portable, options);
      const payload =
        forward && purpose === 'control'
          ? {
              corpus: ipcResultCorpus().map((entry) => entry.value),
              text: 'compressible line\n'.repeat(30000),
              bytes: new Uint8Array(randomBytes(150000)),
            }
          : { purpose, at: new Date(0) };
      for (const [name, peer] of Object.entries({
        desktop: desktopPeer,
        portable: portablePeer,
      })) {
        peer.notify(name, 1);
        peer.notify(name, 2);
        const calls: Array<{ method: string; params: unknown }> = [
          { method: name, params: payload },
        ];
        if (forward && purpose === 'control')
          calls.push({
            method: 'second',
            params: { purpose, at: new Date(1) },
          });
        await expect(
          Promise.all(
            calls.map(({ method, params }) => peer.request(method, params)),
          ),
        ).resolves.toEqual(calls);
        expect(events.splice(0)).toEqual([
          [name, 1],
          [name, 2],
        ]);
      }
      (forward ? portablePeer : desktopPeer).close();
      await waitFor(
        () => (forward ? desktopPeer : portablePeer).isClosed || undefined,
        'peer close',
      );
    },
  );

  it('sanitizes refusals on both RPC peers and maps only trusted errors into IPC', async () => {
    const pair = await createPair();
    const session = await connectPortable(pair);
    const desktop = await waitFor(() => pair.desktopIncoming[0], 'desktop');
    const secret = 'private-provider-detail';
    const refresh = {
      kind: 'after_refresh',
      resource: PAIRED_SESSION_REFRESH_RESOURCE,
    };
    const failures: Record<string, RpcPublicError> = {
      editor: new RpcPublicError(
        'Editor',
        'input.remote_pipeline_editor_refused',
      ),
      restart: new RpcPublicError(
        'Restart',
        'external.background_service_unavailable',
      ),
      forged: new RpcPublicError('Forged', 'external.forged'),
      legacy: new RpcPublicError('Legacy'),
      typed: Object.assign(new RpcPublicError('Safe'), {
        operationFailure: {
          status: 'unavailable',
          code: secret,
          effects: { diagnostic: secret },
          retry: { kind: 'after_refresh', resource: secret, delayMs: 12 },
        },
      }),
      never: Object.assign(new RpcPublicError('Never'), {
        operationFailure: {
          status: 'unavailable',
          code: secret,
          retry: { kind: 'never' },
        },
      }),
      conflict: Object.assign(new RpcPublicError('Conflict'), {
        operationFailure: {
          status: 'conflict',
          code: 'core.plan.revisionConflict',
          retry: { kind: 'after_refresh', resource: 'core.plan' },
        },
      }),
    };
    const options = {
      onRequest: (method: string): Promise<unknown> =>
        Promise.reject(failures[method]),
      onEvent: (): void => undefined,
    };
    const desktopPeer = new DesktopRpcPeer(desktop, options);
    for (const peer of [desktopPeer, new RpcPeer(session, options)]) {
      const refusal: unknown = await peer
        .request('typed', {})
        .catch((error: unknown) => error);
      expect(refusal).toMatchObject({
        message: 'Safe',
        operationFailure: {
          status: 'unavailable',
          retry: { kind: 'after_refresh', delayMs: 12 },
        },
      });
      expect(JSON.stringify(refusal)).not.toContain(secret);
      await expect(peer.request('legacy', {})).rejects.toMatchObject({
        message: 'Legacy',
        code: undefined,
        operationFailure: undefined,
      });
      for (const method of ['editor', 'restart', 'forged']) {
        const error = failures[method];
        await expect(peer.request(method, {})).rejects.toMatchObject({
          message: error?.message,
          code: error?.code,
        });
      }
    }
    const report = jest
      .spyOn(appErrorRecording, 'reportMainAppError')
      .mockImplementation((value) => ({
        error: { ...AppErrorSchema.parse(value), recordedBy: 'main' as const },
        disposition: 'counted',
      }));
    const shown = async (method: string): Promise<unknown> =>
      JSON.parse(
        toIpcRejection(
          'remote:call',
          await desktopPeer
            .request(method, {})
            .catch((error: unknown) => error),
        ).message,
      );

    for (const [method, code] of Object.entries({
      editor: 'input.remote_pipeline_editor_refused',
      restart: 'external.remote_background_service_unavailable',
    })) {
      expect(await shown(method)).toMatchObject({
        legacy: 'RpcRemoteError: ' + failures[method]?.message,
        appError: { code, recordedBy: 'main' },
      });
    }
    for (const method of ['forged', 'legacy']) {
      const rejection = await shown(method);
      expect(rejection).toHaveProperty(
        'legacy',
        'RpcRemoteError: ' + failures[method]?.message,
      );
      expect(rejection).not.toHaveProperty('appError');
      expect(rejection).not.toHaveProperty('operationFailure');
    }
    for (const [method, retry] of Object.entries({
      typed: { ...refresh, delayMs: 12 },
      never: { kind: 'never' },
      conflict: refresh,
    })) {
      expect(await shown(method)).toEqual({
        v: 1,
        legacy: 'RpcRemoteError: ' + failures[method]?.message,
        operationFailure: {
          status: method === 'conflict' ? 'conflict' : 'unavailable',
          retry,
          effects: 'unknown',
        },
      });
    }
    expect(report).toHaveBeenCalledTimes(2);
    report.mockRestore();
  });

  it('refuses a mismatched pin and an unauthorized initiator', async () => {
    const pair = await createPair();
    const other = generateDeviceKeyPair();
    const mismatch: unknown = await pair.portable
      .connect({
        peerDeviceId: pair.desktopKey.deviceId,
        purpose: 'control',
        pinnedPeerPublicKey: other.publicKey,
      })
      .catch((error: unknown) => error);
    expect(mismatch).toMatchObject({ code: 'peer_key_mismatch' });
    expect(isPeerRefusal(mismatch)).toBe(false);
    pair.desktopAllows.value = false;
    const refused: unknown = await pair.portable
      .connect({
        peerDeviceId: pair.desktopKey.deviceId,
        purpose: 'control',
        pinnedPeerPublicKey: pair.desktopKey.publicKey,
      })
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({
      name: 'HandshakeError',
      code: 'unauthorized_peer',
    });
    expect(isPeerRefusal(refused)).toBe(true);
    await flush();
    expect(pair.portable.counts).toEqual(emptyCounts);
  });
  it.each(['downgraded hello1', 'altered hello3', 'replayed hello3'])(
    'refuses %s before granting control',
    async (change) => {
      const pair = await createPair();
      const connect = (): Promise<SecureSession> => connectPortable(pair);
      if (change === 'replayed hello3') await connect();
      const previous = pair.portableEndpoint.sent.find(
        ({ payload }) => decodeEnvelope(payload)?.type === 'hello3',
      );
      const accepted = pair.desktopIncoming.length;
      let changed = false;
      pair.hub.filter = (event): Buffer[] => {
        const frame = decodeEnvelope(event.payload);
        if (
          frame?.type !== (change === 'downgraded hello1' ? 'hello1' : 'hello3')
        )
          return [event.payload];
        const message = frameJson(event);
        if (frame.type === 'hello1')
          message.protocol = 'canopy-remote-control/0';
        else if (change === 'replayed hello3') {
          if (!previous) throw new Error('Missing previous hello3');
          Object.assign(message, frameJson(previous));
        } else message.signature = Buffer.alloc(64).toString('base64url');
        changed = true;
        return [
          encodeEnvelope(
            frame.type,
            frame.sessionId,
            Buffer.from(JSON.stringify(message)),
          ),
        ];
      };
      await expect(connect()).rejects.toMatchObject({
        code: 'unauthorized_peer',
      });
      expect(changed).toBe(true);
      expect(pair.desktopIncoming).toHaveLength(accepted);
    },
  );
  it.each<[string, 'pair' | 'control', number]>([
    ['responder', 'control', 0],
    ['responder', 'control', 1],
    ['initiator', 'control', 0],
    ['initiator', 'control', 1],
    ['initiator', 'pair', 0],
  ])(
    '%s refuses a weak %s key with first byte %i',
    async (role, purpose, first) => {
      const key = generateDeviceKeyPair();
      const sessionId = randomBytes(16);
      const common = {
        sessionId,
        identity: await generateDeviceIdentity(),
        peerDeviceId: key.deviceId,
      };
      const weak = {
        ephemeral: encodeBase64Url(Uint8Array.of(first, ...new Uint8Array(31))),
        nonce: encodeBase64Url(randomBytes(32)),
      };
      function signature(
        signer: string,
        one: { initiatorKey: string; commitment: string },
        two: { responderKey: string; ephemeral: string; nonce: string },
        three: typeof weak,
      ): string {
        const hash = oracleTranscript({
          purpose,
          sessionId,
          initiatorKey: one.initiatorKey,
          commitment: one.commitment,
          responderKey: two.responderKey,
          initiatorEphemeral: three.ephemeral,
          initiatorNonce: three.nonce,
          responderEphemeral: two.ephemeral,
          responderNonce: two.nonce,
        });
        return sign(
          null,
          Buffer.concat([Buffer.from(signer), hash]),
          key.privateKey,
        ).toString('base64url');
      }
      const failure = { name: 'HandshakeError', code: 'weak_key' };
      if (role === 'responder') {
        const responder = await HandshakeResponder.create({
          ...common,
          authorize: () => true,
        });
        const one = {
          initiatorKey: key.publicKey,
          commitment: oracleCommitment(weak.ephemeral, weak.nonce),
        };
        const two = await responder.receiveHello1({
          ...one,
          protocol: HANDSHAKE_PROTOCOL,
          purpose,
        });
        await expect(
          responder.receiveHello3({
            ...weak,
            signature: signature('initiator', one, two, weak),
          }),
        ).rejects.toMatchObject(failure);
      } else {
        const initiator = await HandshakeInitiator.create({
          ...common,
          purpose,
          pinnedPeerPublicKey: purpose === 'pair' ? null : key.publicKey,
        });
        const one = await initiator.start();
        const two = { ...weak, responderKey: key.publicKey };
        const three = await initiator.receiveHello2(two);
        const four = { signature: signature('responder', one, two, three) };
        await expect(initiator.receiveHello4(four)).rejects.toMatchObject(
          failure,
        );
        await expect(initiator.receiveHello4(four)).rejects.toMatchObject({
          code: 'unexpected_message',
        });
      }
    },
  );
});

describe('delegated handshakes between the two authorization checks', () => {
  it.each([
    'ok',
    'expired',
    'root_not_trusted',
    'malformed',
    'session_key_mismatch',
  ])('checks delegated access through hello3 for %s', async (outcome) => {
    const hub = new MemoryRelayHub();
    const host = await generateDeviceIdentity();
    const root = await generateDeviceIdentity();
    const sessionIdentity = await generateDeviceIdentity();
    const state = { now: 1_762_560_000_000, roots: new Set([root.publicKey]) };
    const verdicts: unknown[] = [];
    const hostManager = new RemoteSessionManager({
      transport: hub.endpoint(host.deviceId),
      identity: (): DeviceIdentity => host,
      authorize: async (request): Promise<boolean> => {
        const verdict = await verifyHostedDelegation(request.delegation, {
          initiatorKey: request.initiatorKey,
          now: state.now,
          isTrustedRoot: (key): boolean => state.roots.has(key),
        });
        verdicts.push([request.stage, verdict.ok ? 'ok' : verdict.reason]);
        if (outcome === 'expired') state.now += 60000;
        if (outcome === 'root_not_trusted') state.roots.clear();
        return verdict.ok;
      },
    });
    const controller = new RemoteSessionManager({
      transport: hub.endpoint(sessionIdentity.deviceId),
      identity: (): DeviceIdentity => sessionIdentity,
    });
    managers.push(hostManager, controller);
    const delegation = await signHostedDelegation(
      root,
      sessionIdentity.publicKey,
      state.now + 60_000,
    );
    const connect = controller.connect({
      peerDeviceId: host.deviceId,
      purpose: 'control',
      pinnedPeerPublicKey: host.publicKey,
      ...(outcome === 'malformed'
        ? {}
        : {
            delegation:
              outcome === 'session_key_mismatch'
                ? { ...delegation, sessionPublicKey: root.publicKey }
                : delegation,
          }),
    });
    if (outcome === 'ok')
      expect((await connect).handshake.delegation).toEqual(delegation);
    else {
      await expect(connect).rejects.toMatchObject({
        code: 'unauthorized_peer',
      });
      expect(hostManager.counts).toEqual(emptyCounts);
    }
    expect(verdicts).toEqual(
      outcome === 'malformed' || outcome === 'session_key_mismatch'
        ? [['hello1', outcome]]
        : [
            ['hello1', 'ok'],
            ['hello3', outcome],
          ],
    );
  });
});

describe('encrypted session integrity and lifecycle', () => {
  async function establish(scheduler?: ManualScheduler): Promise<{
    pair: Pair;
    session: SecureSession;
    desktopSession: DesktopSecureSession;
    desktopPeer: DesktopRpcPeer;
    portablePeer: RpcPeer;
  }> {
    const pair = await createPair(scheduler ? { scheduler } : {});
    const session = await connectPortable(pair);
    const desktopSession = await waitFor(
      () => pair.desktopIncoming[0],
      'desktop session',
    );
    const desktopPeer = echoDesktopPeer(desktopSession);
    const portablePeer = new RpcPeer(session, {
      onRequest: (_method, params): Promise<unknown> => Promise.resolve(params),
      onEvent: (): void => undefined,
      ...(scheduler ? { scheduler } : {}),
    });
    return { pair, session, desktopSession, desktopPeer, portablePeer };
  }

  const dataFrom =
    (from: string) =>
    (event: { from: string; payload: Buffer }): boolean =>
      event.from === from && event.payload[0] === 0x20;

  it('closes on a tampered frame and fails pending requests without retrying', async () => {
    const { pair, session, desktopSession, portablePeer } = await establish();
    let tampered = false;
    pair.hub.filter = (event): Buffer[] => {
      if (!tampered && dataFrom(pair.desktopKey.deviceId)(event)) {
        tampered = true;
        const copy = Buffer.from(event.payload);
        copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 1;
        return [copy];
      }
      return [event.payload];
    };
    await expect(portablePeer.request('echo', { n: 1 })).rejects.toBeInstanceOf(
      RpcClosedError,
    );
    expect(session.closeReason).toBe('protocol_error');
    await waitFor(
      () => (desktopSession.isClosed ? true : undefined),
      'desktop abort',
    );
    const requests = pair.portableEndpoint.sent.filter(
      dataFrom(pair.portableIdentity.deviceId),
    );
    expect(requests).toHaveLength(1);
  });

  it('closes on a replayed frame and on a gap', async () => {
    for (const mode of ['replay', 'gap'] as const) {
      const { pair, session, desktopPeer, portablePeer } = await establish();
      expect(await portablePeer.request('warmup', 1)).toBe(1);
      let applied = false;
      pair.hub.filter = (event): Buffer[] => {
        if (!applied && dataFrom(pair.desktopKey.deviceId)(event)) {
          applied = true;
          return mode === 'replay' ? [event.payload, event.payload] : [];
        }
        return [event.payload];
      };
      desktopPeer.notify('first', 1);
      desktopPeer.notify('second', 2);
      await waitFor(
        () => (session.isClosed ? true : undefined),
        `${mode} close`,
      );
      expect(session.closeReason).toBe('protocol_error');
    }
  });

  it('cleans up handshakes, admissions and idle sessions on timeouts', async () => {
    const scheduler = new ManualScheduler();
    const silent = await createPair({ scheduler });
    silent.hub.filter = (): Buffer[] => [];
    const attemptPair = (): Promise<SecureSession> =>
      connectPortable(silent, 'pair');
    const attempts = Array.from({ length: 4 }, attemptPair);
    await expect(attemptPair()).rejects.toMatchObject({
      code: 'admission_refused',
    });
    await flush();
    scheduler.advance(15_000);
    for (const attempt of attempts) {
      await expect(attempt).rejects.toMatchObject({
        code: 'handshake_timeout',
      });
    }
    expect(silent.portable.counts).toEqual(emptyCounts);
    expect(scheduler.pending).toBe(0);

    const { pair, session, portablePeer } = await establish(scheduler);
    pair.hub.filter = (event): Buffer[] =>
      event.from === pair.desktopKey.deviceId ? [] : [event.payload];
    const pending = portablePeer.request('never-answered', null, {
      timeoutMs: null,
    });
    await flush();
    scheduler.advance(60_000);
    await expect(pending).rejects.toMatchObject({ reason: 'timeout' });
    expect(session.closeReason).toBe('timeout');
    expect(scheduler.pending).toBe(0);
  });
});

describe('relay client', () => {
  interface FakeSocket extends RelaySocketHandlers {
    url: string;
    protocols: string[];
    sent: Array<string | Uint8Array>;
    closed: boolean;
  }
  function relayHarness(denied = false): {
    scheduler: ManualScheduler;
    sockets: FakeSocket[];
    minted: string[];
    relayErrors: string[];
    client: RelayClient;
  } {
    const scheduler = new ManualScheduler();
    const sockets: FakeSocket[] = [];
    const minted: string[] = [];
    const relayErrors: string[] = [];
    const device = {
      deviceId: FIXED_DEVICE_ID,
      name: 'Browser',
      platform: 'darwin' as const,
      appVersion: '1.0.0',
      publicKey: FIXED_PUBLIC_KEY,
      acceptsRemoteControl: false,
    };
    const client = new RelayClient({
      kind: 'browser',
      scheduler,
      mintToken: (kind): Promise<DeviceRelayTokenResponse> => {
        const token = 'token-' + (minted.length + 1);
        minted.push(kind + ':' + token);
        if (denied) return Promise.reject(new Error('entitlement_denied'));
        expect(kind).toBe('browser');
        return Promise.resolve({
          token,
          relayUrl: 'wss://relay.example/ignored',
          expiresAt: new Date(scheduler.now() + 600_000).toISOString(),
        });
      },
      deviceInfo: (): typeof device => device,
      createSocket: (url, protocols, handlers): RelaySocket => {
        const socket: FakeSocket = {
          url,
          protocols,
          ...handlers,
          sent: [],
          closed: false,
        };
        sockets.push(socket);
        return {
          bufferedAmount: 0,
          transmit: (data): void => {
            socket.sent.push(data);
          },
          close: (): void => {
            socket.closed = true;
          },
        };
      },
      isRetryableTokenError: (): boolean => !denied,
      onRelayError: (code): void => {
        relayErrors.push(code);
      },
    });
    return { scheduler, sockets, client, minted, relayErrors };
  }
  function ready(
    socket: FakeSocket,
    features: string[],
    peers: DeviceRelayDeviceInfo[] = [],
  ): void {
    socket.onOpen();
    socket.onText(
      JSON.stringify({
        type: 'ready',
        deviceId: FIXED_DEVICE_ID,
        peers,
        features,
      }),
    );
  }

  const peer: DeviceRelayDeviceInfo = {
    deviceId: 'AAAAAAAAAAAAAAAAAAAAAA',
    name: 'Host',
    platform: 'darwin',
    kind: 'desktop',
    appVersion: '1.0.0',
    publicKey: FIXED_PUBLIC_KEY,
    acceptsRemoteControl: true,
  };

  it('mints a fresh token for every connection and requires device-kind', async () => {
    const harness = relayHarness();
    const offline: string[] = [];
    harness.client.onPeerOffline((deviceId) => offline.push(deviceId));
    harness.client.start();
    await flush();
    const first = harness.sockets[0];
    if (!first) throw new Error('No socket.');
    expect(first.url).toBe('wss://relay.example/v2/connect');
    expect(first.protocols).toEqual([
      DEVICE_RELAY_SUBPROTOCOL,
      'canopy-relay-token.token-1',
    ]);
    ready(first, [DEVICE_RELAY_FEATURE_DEVICE_KIND], [peer]);
    expect(JSON.parse(String(first.sent[0]))).toMatchObject({
      type: 'hello',
      device: { kind: 'browser', deviceId: FIXED_DEVICE_ID },
    });
    expect(harness.client.connectionStatus).toBe('connected');
    expect(harness.client.peers).toEqual([peer]);
    expect(harness.client.sendFrame(peer.deviceId, new Uint8Array(20))).toBe(
      true,
    );
    first.onClose();
    expect(offline).toEqual([peer.deviceId]);
    expect(harness.client.sendFrame(peer.deviceId, new Uint8Array(20))).toBe(
      false,
    );
    harness.scheduler.advance(500);
    await flush();
    const second = harness.sockets[1];
    if (!second) throw new Error('No reconnect.');
    expect(second.protocols).toEqual([
      DEVICE_RELAY_SUBPROTOCOL,
      'canopy-relay-token.token-2',
    ]);
    expect(harness.minted).toEqual(['browser:token-1', 'browser:token-2']);
    ready(second, ['something-else']);
    expect(harness.client.connectionStatus).toBe('unsupported');
    expect(harness.client.lastError).toBeInstanceOf(RelayUnsupportedError);
    expect(second.closed).toBe(true);
    harness.scheduler.advance(120_000);
    await flush();
    expect(harness.sockets).toHaveLength(2);
    expect(harness.minted).toHaveLength(2);
  });

  it('reports relay errors such as the account device cap, then retries at the longest backoff', async () => {
    const harness = relayHarness();
    harness.client.start();
    await flush();
    const first = harness.sockets[0];
    if (!first) throw new Error('No socket.');
    first.onOpen();
    first.onText(
      JSON.stringify({
        type: 'error',
        code: 'too_many_devices',
        message: 'An account can connect at most 32 devices at once.',
      }),
    );
    first.onClose();
    expect(harness.relayErrors).toEqual(['too_many_devices']);
    expect(harness.client.connectionStatus).toBe('reconnecting');
    harness.scheduler.advance(14_000);
    await flush();
    expect(harness.sockets).toHaveLength(1);
    harness.scheduler.advance(16_000);
    await flush();
    expect(harness.sockets).toHaveLength(2);
    expect(harness.minted).toHaveLength(2);
    harness.client.stop();
  });

  it('reconnects when ready never arrives and stops on a permanent token refusal', async () => {
    const harness = relayHarness();
    harness.client.start();
    await flush();
    harness.scheduler.advance(15_000);
    expect(harness.sockets[0]?.closed).toBe(true);
    harness.scheduler.advance(1_000);
    await flush();
    expect(harness.sockets).toHaveLength(2);
    harness.client.stop();
    const refused = relayHarness(true);
    refused.client.start();
    await flush();
    expect(refused.client.connectionStatus).toBe('failed');
    expect(refused.client.lastError?.message).toBe('entitlement_denied');
    refused.scheduler.advance(120_000);
    await flush();
    expect(refused.sockets).toHaveLength(0);
    expect(refused.minted).toHaveLength(1);
  });
});

describe('controller connection and pairing against a desktop host', () => {
  function proof(secret: Buffer, hash: Buffer): string {
    return createHmac('sha256', secret)
      .update(PAIR_PROOF_LABEL)
      .update(hash)
      .digest('base64url');
  }
  function pairing(
    h: HostHarness,
    proofSecret?: Buffer,
    shown?: string[],
  ): ReturnType<typeof pairWithHost> {
    return pairWithHost({
      sessions: h.portable,
      hostDeviceId: h.desktopKey.deviceId,
      controller: h.profile,
      request: { name: 'Chrome on Mac', platform: 'darwin' },
      scheduler: h.scheduler,
      ...(proofSecret ? { proofSecret } : {}),
      onShortAuthenticationString: (code): void => {
        shown?.push(code);
      },
    });
  }
  interface HostOptions {
    features?: HelloResult['features'];
    chatState?: unknown;
    servesPairHello?: boolean;
    pairingSecret?: Buffer;
    holdHello?: boolean;
  }

  interface HostHarness extends Pair {
    scheduler: ManualScheduler;
    invokes: Array<{ channel: string; args: unknown[] }>;
    sends: unknown[];
    hellos: unknown[];
    revokes: number[];
    pairRequests: Array<{
      params: Record<string, unknown>;
      transcript: Buffer;
      sas: string;
    }>;
    hostPeers: DesktopRpcPeer[];
    profile: ControllerProfile;
    releaseSlow: () => void;
    releaseHello: () => void;
  }

  async function hostHarness(options: HostOptions = {}): Promise<HostHarness> {
    const scheduler = new ManualScheduler();
    const invokes: Array<{ channel: string; args: unknown[] }> = [];
    const sends: unknown[] = [];
    const hellos: unknown[] = [];
    const revokes: number[] = [];
    const pairRequests: HostHarness['pairRequests'] = [];
    const hostPeers: DesktopRpcPeer[] = [];
    const releases: Array<() => void> = [];
    const helloReleases: Array<() => void> = [];
    const hello = (): HelloResult => ({
      name: 'Host',
      platform: 'darwin',
      appVersion: '9.9.9',
      version: { protocolVersion: 17, appVersion: '9.9.9' },
      ...(options.features ? { features: options.features } : {}),
    });
    const pair = await createPair({
      scheduler,
      onDesktopSession: (session): void => {
        const peer = new DesktopRpcPeer(session, {
          onEvent: (name, payload): void => {
            sends.push([name, payload]);
          },
          onRequest: async (method, params): Promise<unknown> => {
            if (
              method === 'session.hello' &&
              (session.purpose === 'control' || options.servesPairHello)
            ) {
              hellos.push(params);
              if (options.holdHello)
                await new Promise<void>((resolve) => {
                  helloReleases.push(resolve);
                });
              return hello();
            }
            if (method === 'pair.request' && session.purpose === 'pair') {
              const record = z.record(z.string(), z.unknown()).parse(params);
              pairRequests.push({
                params: record,
                transcript: session.handshake.transcriptHash,
                sas: session.handshake.shortAuthenticationString,
              });
              const secret = options.pairingSecret;
              const expected = secret
                ? proof(secret, session.handshake.transcriptHash)
                : null;
              return {
                approved: expected === null || record.proof === expected,
                name: 'Host',
                platform: 'darwin',
              };
            }
            if (method === 'pair.revoke' && session.purpose === 'control') {
              revokes.push(Date.now());
              setImmediate(() => peer.close('revoked'));
              return { revoked: true };
            }
            if (method === 'ipc.invoke' && session.purpose === 'control') {
              const call = z.record(z.string(), z.unknown()).parse(params);
              const channel = String(call.channel);
              const args = Array.isArray(call.args) ? call.args : [];
              invokes.push({ channel, args });
              if (channel === 'chat:get-state' && options.chatState)
                return options.chatState;
              if (channel === 'slow') {
                await new Promise<void>((resolve) => {
                  releases.push(resolve);
                });
              }
              return { channel, args };
            }
            throw new RpcPublicError(`Unknown remote method ${method}.`);
          },
        });
        hostPeers.push(peer);
      },
    });
    const profile: ControllerProfile = {
      kind: 'browser',
      version: { protocolVersion: 17, appVersion: '1.0.0' },
      minVersion: 17,
    };
    return {
      ...pair,
      scheduler,
      revokes,
      invokes,
      sends,
      hellos,
      pairRequests,
      hostPeers,

      profile,
      releaseSlow: (): void => releases.shift()?.(),
      releaseHello: (): void => helloReleases.shift()?.(),
    };
  }

  const fullFeatures = {
    controllerProfiles: true,
    pairingProof: true,
    hostedDelegation: true,
  };
  function controllerFor(
    h: HostHarness,
    delegation?: HostedDelegation,
    onReconnected?: () => void,
  ): RemoteControllerConnection {
    return new RemoteControllerConnection({
      sessions: h.portable,
      host: {
        deviceId: h.desktopKey.deviceId,
        publicKey: h.desktopKey.publicKey,
      },
      controller: delegation ? { ...h.profile, kind: 'hosted' } : h.profile,
      scheduler: h.scheduler,
      ...(onReconnected ? { onReconnected } : {}),
      ...(delegation ? { delegation } : {}),
    });
  }
  it('refuses a host without controller profiles and never retries with another version', async () => {
    const harness = await hostHarness();
    const connection = controllerFor(harness);
    const refusal = connection.connect();
    await expect(refusal).rejects.toBeInstanceOf(HostUnsupportedError);
    await expect(refusal).rejects.toMatchObject({
      code: 'host_unsupported',
      missing: ['controllerProfiles'],
    });
    expect(harness.hellos).toEqual([
      {
        version: harness.profile.version,
        controller: { kind: 'browser', minVersion: harness.profile.minVersion },
        secretRequestSettleReason: true,
        codexPersistentEffort: true,
        expiries: true,
      },
    ]);
    harness.scheduler.advance(120_000);
    await flush();
    expect(harness.hellos).toHaveLength(1);
    expect(connection.status).toBe('error');
    await expect(
      connection.transport.invoke('projects:load'),
    ).rejects.toMatchObject({ code: 'not_connected' });
    expect(harness.invokes).toHaveLength(0);
  });

  it('does not forward Persistent commands to an older host without support', async () => {
    const harness = await hostHarness({
      features: fullFeatures,
      chatState: {
        tabsFile: {
          tabs: [
            { id: 'first', providerType: 'claude' },
            { id: 'second', providerType: 'codex', executionHarness: 'codex' },
          ],
        },
      },
    });
    const connection = controllerFor(harness);
    await connection.connect();
    await expect(
      connection.transport.invoke('chat:command', {
        command: {
          type: 'chat.send_message',
          providerType: 'codex',
          text: '/persistent Run the task',
        },
      }),
    ).rejects.toMatchObject({ code: 'remote_arguments_refused' });
    await expect(
      connection.transport.invoke('chat:command', {
        command: {
          type: 'chat.patch_tab_settings',
          patch: { modelConfig: { thinkingLevel: 'persistent' } },
        },
      }),
    ).rejects.toMatchObject({ code: 'remote_arguments_refused' });
    expect(harness.invokes).toHaveLength(0);
    await connection.transport.invoke('chat:command', {
      command: {
        type: 'chat.send_message',
        providerType: 'claude',
        text: '/persistent Keep this text',
        modelConfig: { thinkingLevel: 'high' },
      },
    });
    expect(harness.invokes).toMatchObject([
      {
        channel: 'chat:command',
        args: [{ command: { text: '/persistent Keep this text' } }],
      },
    ]);

    const scope = { projectId: 'project', worktreeId: 'task' };
    const send = (chatId: string, text: string): Promise<unknown> =>
      connection.transport.invoke('chat:command', {
        ...scope,
        command: { type: 'chat.send_message', chatId, text },
      });
    await expect(send('second', '/persistent Fix this')).rejects.toMatchObject({
      code: 'remote_arguments_refused',
    });
    await send('first', '/persistent Keep this literal');
    await send('second', 'An ordinary send');
    expect(
      harness.invokes
        .filter((call) => call.channel === 'chat:get-state')
        .map((call) => call.args),
    ).toEqual([[scope], [scope]]);
    expect(
      harness.invokes
        .slice(1)
        .filter((call) => call.channel === 'chat:command')
        .map((call) => call.args),
    ).toMatchObject([
      [{ command: { text: '/persistent Keep this literal' } }],
      [{ command: { text: 'An ordinary send' } }],
    ]);
  });

  it('requires hostedDelegation when a delegation is sent', async () => {
    const harness = await hostHarness({
      features: {
        controllerProfiles: true,
        pairingProof: true,
        hostedDelegation: false,
      },
    });
    const root = await generateDeviceIdentity();
    const delegation = await signHostedDelegation(
      root,
      harness.portableIdentity.publicKey,
      harness.scheduler.now() + 60_000,
    );
    const connection = controllerFor(harness, delegation);
    await expect(connection.connect()).rejects.toMatchObject({
      missing: ['hostedDelegation'],
    });
  });

  it('revokes its own pairing only on a host that advertises pair.revoke', async () => {
    const without = await hostHarness({ features: fullFeatures });
    const old = controllerFor(without);
    await old.connect();
    await expect(old.revokeOwnPairing()).rejects.toMatchObject({
      code: 'host_unsupported',
      missing: ['pairRevoke'],
    });
    expect(without.revokes).toHaveLength(0);
    old.close();

    const harness = await hostHarness({
      features: { ...fullFeatures, pairRevoke: true },
    });
    const connection = controllerFor(harness);
    await connection.connect();
    const held: Buffer[] = [];
    harness.hub.filter = (event): Buffer[] => {
      if (event.from !== harness.desktopKey.deviceId) return [event.payload];
      held.push(event.payload);
      return event.payload[0] === 0x30 ? held.splice(0) : [];
    };
    await connection.revokeOwnPairing();
    expect(harness.revokes).toHaveLength(1);
    expect(connection.status).toBe('idle');
    harness.scheduler.advance(120_000);
    await flush();
    expect(harness.revokes).toHaveLength(1);
  });

  it('exposes RemoteIpcTransport: invoke, send, filtered pushes and no replay after a drop', async () => {
    const harness = await hostHarness({ features: fullFeatures });
    const onReconnected = jest.fn();
    const connection = controllerFor(harness, undefined, onReconnected);
    const hello = await connection.connect();
    expect(onReconnected).not.toHaveBeenCalled();
    expect(hello.features).toEqual(fullFeatures);
    const transport = connection.transport;
    expect(
      await transport.invoke('projects:load', { scope: 'all' }, 2),
    ).toEqual({ channel: 'projects:load', args: [{ scope: 'all' }, 2] });
    transport.send('chat:set-interest', { chatId: 'c1' });
    const pushes: unknown[][] = [];
    const unsubscribe = transport.on('chat:state-changed', (...args) =>
      pushes.push(args),
    );
    const hostPeer = harness.hostPeers[0];
    if (!hostPeer) throw new Error('No host session.');
    hostPeer.notify('ipc.push', {
      channel: 'chat:state-changed',
      args: [{ chatId: 'c1' }],
    });
    hostPeer.notify('ipc.push', {
      channel: 'chat:state-changed',
      args: ['advisor-only'],
      surface: 'app-advisor',
    });
    hostPeer.notify('ipc.push', { channel: 'other', args: [1] });
    await waitFor(
      () =>
        pushes.length === 1 && harness.sends.length > 0 ? true : undefined,
      'push and send',
    );
    await flush();
    expect(pushes).toEqual([[{ chatId: 'c1' }]]);
    expect(harness.sends).toEqual([
      ['ipc.send', { channel: 'chat:set-interest', args: [{ chatId: 'c1' }] }],
    ]);
    unsubscribe();
    unsubscribe();
    hostPeer.notify('ipc.push', {
      channel: 'chat:state-changed',
      args: ['after'],
    });
    await flush();
    expect(pushes).toHaveLength(1);
    const slow = transport.invoke('slow', 'mutation');
    await waitFor(
      () =>
        harness.invokes.some((call) => call.channel === 'slow')
          ? true
          : undefined,
      'slow invoke',
    );
    hostPeer.close('closed');
    await expect(slow).rejects.toBeInstanceOf(RemoteTransportDisconnectedError);
    harness.releaseSlow();
    harness.scheduler.advance(2_000);
    await waitFor(
      () => (connection.status === 'connected' ? true : undefined),
      'reconnect',
    );
    expect(onReconnected).toHaveBeenCalledTimes(1);
    expect(await transport.invoke('projects:load')).toEqual({
      channel: 'projects:load',
      args: [],
    });
    expect(
      harness.invokes.filter((call) => call.channel === 'slow'),
    ).toHaveLength(1);
    const second = harness.hostPeers[1];
    second?.notify('session.ended', { reason: 'revoked' });
    await flush();
    second?.close('closed');
    await waitFor(
      () => (connection.status === 'error' ? true : undefined),
      'ended',
    );
    expect(connection.error).toMatchObject({ code: 'session_ended' });
    harness.scheduler.advance(120_000);
    await flush();
    expect(harness.hostPeers).toHaveLength(2);
    connection.close();
  });

  describe('timed invokes (CAN-9494)', () => {
    it.each(['disconnected', 'opening', 'expired', 'late answer', 'close'])(
      'settles a timed invoke on %s without replay',
      async (outcome) => {
        const holding = outcome === 'opening';
        const h = await hostHarness({
          features: fullFeatures,
          holdHello: holding,
        });
        const { scheduler, invokes } = h;
        const connection = controllerFor(h);
        const { transport } = connection;
        const opened =
          outcome === 'disconnected' ? undefined : connection.connect();
        if (holding) await waitFor(() => h.hellos[0], 'held hello');
        else await opened;
        if (!transport.invokeWithDeadline)
          throw new Error('Missing deadline support');
        const onSettled = jest.fn();
        const active = outcome === 'late answer' || outcome === 'close';
        const deadline = scheduler.now() + (outcome === 'expired' ? 0 : 5000);
        const completed = jest.fn();
        const call = transport.invokeWithDeadline('slow', ['first'], {
          expiresAt: deadline,
          onSettled,
        });
        void call.then(completed, completed);
        if (active) await waitFor(() => invokes[0], 'dispatch');
        if (holding || active) {
          scheduler.advance(4999);
          await flush();
          expect(completed).not.toHaveBeenCalled();
          if (active) expect(connection.pendingCalls).toBe(1);
          scheduler.advance(1);
          if (active) expect(connection.pendingCalls).toBe(0);
        }
        await expect(call).rejects.toMatchObject({
          code: outcome === 'disconnected' ? 'not_connected' : 'timeout',
        });
        expect(connection.pendingCalls).toBe(0);
        if (active) {
          expect(onSettled).not.toHaveBeenCalled();
          if (outcome === 'late answer') {
            const second = transport.invoke('slow', 'second');
            await waitFor(() => invokes[1], 'second dispatch');
            h.releaseSlow();
            await waitFor(
              () => onSettled.mock.calls.length > 0 || undefined,
              'late answer',
            );
            expect(connection.pendingCalls).toBe(1);
            h.releaseSlow();
            await expect(second).resolves.toEqual({
              channel: 'slow',
              args: ['second'],
            });
          } else connection.close();
        } else {
          expect(invokes).toEqual([]);
          if (holding) {
            expect(onSettled).toHaveBeenCalledTimes(1);
            h.releaseHello();
            await opened;
            await expect(transport.invoke('fast', 'after')).resolves.toEqual({
              channel: 'fast',
              args: ['after'],
            });
            expect(invokes.map((c) => c.channel)).toEqual(['fast']);
          }
        }
        expect(onSettled).toHaveBeenCalledTimes(1);
        connection.close();
      },
    );
  });

  describe('rpc-peer settle, cap and deadline (CAN-9494)', () => {
    async function drivenPeer(): Promise<{
      peer: RpcPeer;
      scheduler: ManualScheduler;
      sent: number[];
      answer: (index: number) => void;
    }> {
      const scheduler = new ManualScheduler();
      const session = await connectPortable(await createPair({ scheduler }));
      const sent: number[] = [];
      jest.spyOn(session, 'send').mockImplementation((message) => {
        const request = z.object({ id: z.number() }).safeParse(message);
        if (request.success) sent.push(request.data.id);
        return Promise.resolve();
      });
      const messages = jest.spyOn(session, 'onMessage');
      const peer = new RpcPeer(session, {
        scheduler,
        onRequest: (): Promise<unknown> => Promise.resolve(null),
        onEvent: (): void => undefined,
      });
      const deliver = messages.mock.calls[0]?.[0];
      if (!deliver) throw new Error('No message listener');
      return {
        peer,
        scheduler,
        sent,
        answer: (index): void => {
          const id = sent[index];
          deliver({ kind: 'response', id, ok: true, value: id });
        },
      };
    }
    it('counts every timed-out request against the cap until it ends', async () => {
      const { peer, scheduler, sent, answer } = await drivenPeer();
      const settled = jest.fn();
      const cap = MAX_PENDING_RPC_REQUESTS;
      const calls = Promise.allSettled(
        Array.from({ length: cap }, (_, i) =>
          peer.request('read', i, {
            timeoutMs: 1000,
            ...(i % 2 === 0
              ? {
                  onSettled: (): void => {
                    settled(i);
                  },
                }
              : {}),
          }),
        ),
      );
      scheduler.advance(999);
      expect(peer.pendingRequests).toBe(cap);
      scheduler.advance(1);
      expect(
        (await calls).every(
          (r) =>
            r.status === 'rejected' &&
            z.object({ code: z.literal('timeout') }).safeParse(r.reason)
              .success,
        ),
      ).toBe(true);
      expect(peer.pendingRequests).toBe(0);
      expect(peer.outstandingRequests).toBe(cap);
      expect(settled).not.toHaveBeenCalled();
      const onSettled = jest.fn();
      const refused = peer.request('read', 'over', { onSettled });
      await expect(refused).rejects.toBeInstanceOf(RemoteSessionError);
      await expect(refused).rejects.toMatchObject({ code: 'queue_full' });
      expect(onSettled).toHaveBeenCalledTimes(1);
      expect(sent).toHaveLength(cap);
      answer(1);
      expect(peer.outstandingRequests).toBe(cap - 1);
      const admitted = peer.request('read', 'admitted');
      answer(cap);
      await expect(admitted).resolves.toBe(sent[cap]);
      answer(0);
      expect(settled.mock.calls).toEqual([[0]]);
      expect(peer.outstandingRequests).toBe(cap - 2);
      peer.close();
      expect(peer.outstandingRequests).toBe(0);
      expect(settled).toHaveBeenCalledTimes(cap / 2);
    });
    it("rejects a reply that lands exactly at the caller's expiresAt", async () => {
      const { peer, scheduler, answer } = await drivenPeer();
      const expiresAt = scheduler.now() + 1000;
      const now = jest.spyOn(scheduler, 'now').mockReturnValue(expiresAt - 700);
      const onSettled = jest.fn();
      const call = peer.request('read', 'x', { expiresAt, onSettled });
      now.mockReturnValue(expiresAt);
      answer(0);
      await expect(call).rejects.toMatchObject({ code: 'timeout' });
      expect(peer.outstandingRequests).toBe(0);
      expect(onSettled).toHaveBeenCalledTimes(1);
      now.mockRestore();
      scheduler.advance(1000);
      expect(onSettled).toHaveBeenCalledTimes(1);
    });
  });

  it('pairs with a transcript-bound proof or with SAS comparison', async () => {
    const secret = randomBytes(32);
    const harness = await hostHarness({
      features: fullFeatures,
      servesPairHello: true,
      pairingSecret: secret,
    });
    const shown: string[] = [];
    const proofResult = await pairing(harness, secret, shown);
    const hostView = harness.pairRequests[0];
    if (!hostView) throw new Error('No pair request.');
    expect(proofResult).toMatchObject({
      approved: true,
      method: 'proof',
      hostPublicKey: harness.desktopKey.publicKey,
      hostName: 'Host',
    });
    expect(proofResult.shortAuthenticationString).toBe(hostView.sas);
    expect(Buffer.from(proofResult.transcriptHash)).toEqual(
      hostView.transcript,
    );
    expect(hostView.params).toEqual({
      kind: 'browser',
      name: 'Chrome on Mac',
      platform: 'darwin',
      proof: proof(secret, hostView.transcript),
    });
    expect(shown).toEqual([hostView.sas]);
    const wrong = await pairing(harness, randomBytes(32));
    expect(wrong.approved).toBe(false);

    const sasHarness = await hostHarness({
      features: fullFeatures,
      servesPairHello: true,
    });
    const sas = await pairing(sasHarness);
    expect(sas).toMatchObject({ approved: true, method: 'sas' });
    expect(sasHarness.pairRequests[0]?.params.proof).toBeUndefined();
    expect(sas.shortAuthenticationString).toBe(sasHarness.pairRequests[0]?.sas);
  });

  it('never sends a proof to a host that cannot verify one', async () => {
    for (const options of [
      {
        features: {
          controllerProfiles: true,
          pairingProof: false,
          hostedDelegation: false,
        },
        servesPairHello: true,
      },
      { features: fullFeatures, servesPairHello: false },
    ]) {
      const harness = await hostHarness(options);
      await expect(pairing(harness, randomBytes(32))).rejects.toBeInstanceOf(
        HostUnsupportedError,
      );
      expect(harness.pairRequests).toHaveLength(0);
    }
  });
});

describe('a daemon failure reference through main, preload and the renderer (CAN-8606)', () => {
  const REFERENCE = 'ERR-0123ABCD';
  const CHANNEL = 'mcp-servers:rewrite-refs';
  const FAILURE = {
    kind: 'unavailable',
    message: "Couldn't move every project and chat to the new MCP server.",
    code: 'core.catalog.mcpServer.rewriteIncomplete',
    retry: { kind: 'never' },
  } as const;

  let report: jest.SpiedFunction<typeof appErrorRecording.reportMainAppError>;
  beforeEach(() => {
    report = jest.spyOn(appErrorRecording, 'reportMainAppError');
  });
  afterEach(() => {
    report.mockRestore();
    Reflect.deleteProperty(globalThis, 'window');
  });

  function presented(thrown: unknown): {
    reported: AppError | undefined;
    rendered: AppError | undefined;
  } {
    const rejection = toIpcRejection(CHANNEL, thrown);
    let restored: unknown;
    try {
      preloadAppErrors.restoreIpcAppError(
        new Error(
          `Error invoking remote method '${CHANNEL}': ${String(rejection)}`,
        ),
      );
    } catch (error) {
      restored = error;
    }
    Reflect.set(globalThis, 'window', {
      appErrors: {
        resolve: preloadAppErrors.resolveIpcAppError,
        resolveOperationFailure: preloadAppErrors.resolveIpcOperationFailure,
      },
    });
    const reported = AppErrorSchema.safeParse(report.mock.calls.at(-1)?.[0]);
    return {
      reported: reported.success ? reported.data : undefined,
      rendered: rendererAppErrors.resolveIpcAppError(restored),
    };
  }

  it("keeps the daemon's reference in main's report, preload's appErrors.resolve lookup and the renderer's error", () => {
    const { reported, rendered } = presented(
      new CanopyClientError({ ...FAILURE, referenceId: REFERENCE }),
    );
    expect(reported?.referenceId).toBe(REFERENCE);
    expect(rendered?.referenceId).toBe(REFERENCE);
    expect(rendered?.code).toBe(reported?.code);
  });

  it('gives a reference from anything but a daemon client, or a malformed one, a new reference of its own', () => {
    const malformed = new CanopyClientError(FAILURE);
    Object.defineProperty(malformed, 'payload', {
      value: { ...FAILURE, referenceId: 'ERR-forged' },
    });
    for (const thrown of [
      new CanopyOperationError({ ...FAILURE, referenceId: REFERENCE }),
      Object.assign(new Error(FAILURE.message), {
        payload: { ...FAILURE, referenceId: REFERENCE },
      }),
      malformed,
    ]) {
      const { reported, rendered } = presented(thrown);
      expect(reported?.referenceId).toMatch(/^ERR-[0-9A-HJKMNP-TV-Z]{8}$/);
      expect(reported?.referenceId).not.toBe(REFERENCE);
      expect(rendered?.referenceId).toBe(reported?.referenceId);
    }
  });

  describe('a routed Files refusal and the legacy rethrows', () => {
    const ROUTED = 'ERR-AAAAAAAA';
    function routed(daemon: CanopyClientError): CanopyOperationError {
      return normalizeDaemonFilesError(
        'directory',
        normalizeDaemonFilesError('directory', daemon),
      );
    }
    function thrownBy(
      rethrow: (error: unknown) => never,
      error: unknown,
    ): unknown {
      try {
        rethrow(error);
      } catch (thrown) {
        return thrown;
      }
      throw new Error('The rethrow returned');
    }
    it('never presents a code the operation does not declare', () => {
      const failure = routed(
        new CanopyClientError({
          ...FAILURE,
          retry: { kind: 'same_request' },
          referenceId: ROUTED,
        }),
      );
      expect(readIpcOperationFailure(failure)).toEqual({
        status: 'unavailable',
        retry: { kind: 'never' },
      });
      const legacy = [
        thrownBy(rethrowLegacyFileTreeError, failure),
        thrownBy(rethrowLegacyFileIndexError, failure),
        thrownBy(rethrowLegacyFileReadError, failure),
      ];
      for (const thrown of legacy)
        expect(readIpcOperationFailure(thrown)).toBeUndefined();
      for (const thrown of [failure, ...legacy]) {
        const { reported, rendered } = presented(thrown);
        expect(JSON.stringify([reported, rendered])).not.toContain(
          FAILURE.code,
        );
      }
    });

    it('ignores a daemon error carried under any other key, the global-registry symbol included', () => {
      const spoof = new Error("Couldn't find that folder.");
      Object.defineProperty(spoof, Symbol.for('canopy.daemonClientError'), {
        value: new CanopyClientError({
          kind: 'not_found',
          message: "Couldn't find that folder.",
          retry: { kind: 'never' },
          referenceId: ROUTED,
        }),
      });
      expect(carriedDaemonError(spoof)).toBeUndefined();
      const { reported, rendered } = presented(spoof);
      expect(reported?.referenceId).toMatch(/^ERR-[0-9A-HJKMNP-TV-Z]{8}$/);
      expect(reported?.referenceId).not.toBe(ROUTED);
      expect(rendered?.referenceId).toBe(reported?.referenceId);
    });
  });
});

describe("a paired host's failure reference on the controlling desktop (CAN-8606)", () => {
  const REFERENCE_SHAPE = /^ERR-[0-9A-HJKMNP-TV-Z]{8}$/;
  const CODE = 'input.remote_pipeline_editor_refused';
  const CHANNEL = 'remote-control:invoke';

  function carriedAppError(rejection: Error): AppError | undefined {
    const carrier: unknown = JSON.parse(rejection.message);
    const appError = AppErrorSchema.safeParse(
      typeof carrier === 'object' && carrier !== null
        ? Reflect.get(carrier, 'appError')
        : undefined,
    );
    return appError.success ? appError.data : undefined;
  }

  async function pairedDesktops(
    hostPeerFor: (session: DesktopSecureSession) => DesktopRpcPeer,
  ): Promise<{ controller: DesktopRpcPeer; close: () => void }> {
    const hub = new InMemoryRelayHub();
    const laptop = createTestDevice(hub, 'Laptop');
    const studio = createTestDevice(hub, 'Studio');
    const { initiator, responder } = await openControlSession(laptop, studio);
    const hostPeer = hostPeerFor(responder);
    const controller = echoDesktopPeer(initiator);
    return {
      controller,
      close: (): void => {
        controller.close();
        hostPeer.close();
        laptop.manager.dispose();
        studio.manager.dispose();
      },
    };
  }

  async function withBridge(
    run: (
      bridge: HostBridge,
      rejectWith: (channel: string, carrier: string) => void,
    ) => Promise<void>,
    options: Partial<
      Parameters<typeof BridgeWindowModule.createBridgeWindow>[0]
    > = {},
  ): Promise<void> {
    type Listener = (event: { sender: unknown }, ...args: unknown[]) => void;
    const mainListeners = new Map<string, Listener>();
    const pageListeners = new Map<string, Listener>();
    const handlers = new Map<string, () => Promise<unknown>>();
    const webContents = {
      id: 42,
      on: (): void => undefined,
      isDestroyed: (): boolean => false,
      send: (channel: string, ...args: unknown[]): void =>
        pageListeners.get(channel)?.({ sender: webContents }, ...args),
    };
    await jest.isolateModulesAsync(async () => {
      jest.doMock('electron', () => ({
        app: { isPackaged: false },
        ipcMain: {
          on: (channel: string, listener: Listener): void => {
            mainListeners.set(channel, listener);
          },
        },
        ipcRenderer: {
          on: (channel: string, listener: Listener): void => {
            pageListeners.set(channel, listener);
          },
          send: (channel: string, ...args: unknown[]): void =>
            mainListeners.get(channel)?.({ sender: webContents }, ...args),
          invoke: (channel: string): Promise<unknown> =>
            (handlers.get(channel) ?? (() => Promise.resolve()))(),
        },
        BrowserWindow: class {
          readonly webContents = webContents;
          on(): void {}
          isDestroyed(): boolean {
            return false;
          }
          destroy(): void {}
          loadURL(): Promise<void> {
            jest.requireActual('../../../preload/remote-bridge');
            return Promise.resolve();
          }
        },
      }));
      const { createBridgeWindow } = jest.requireActual<
        typeof BridgeWindowModule
      >('../host/bridge-window');
      const rejectWith = (channel: string, carrier: string): void => {
        handlers.set(channel, () =>
          Promise.reject(
            new Error(`Error invoking remote method '${channel}': ${carrier}`),
          ),
        );
      };
      const bridge = await createBridgeWindow({
        controllerDeviceId: 'controller',
        controllerKind: 'desktop',
        exactWorktreeBaseBranch: true,
        supportsCodexPersistentEffort: true,
        preloadPath: 'remote-bridge.js',
        isAuthorized: () => true,
        oneWindow: false,
        readsSendRefusal: true,
        holdOwner: 'remote-session:test',
        ...options,
      });
      await run(bridge, rejectWith);
    });
  }
  async function askThroughBridge(
    asked: string,
    hostRejection: Error,
  ): Promise<unknown> {
    let thrown: unknown;
    await withBridge(async (bridge, rejectWith) => {
      rejectWith(asked, String(hostRejection));
      const { RpcPeer: HostRpcPeer } = jest.requireActual<typeof RpcPeerModule>(
        '../transport/rpc-peer',
      );
      const { controller, close } = await pairedDesktops(
        (session) =>
          new HostRpcPeer(session, {
            onRequest: (): Promise<unknown> => bridge.invoke(asked, []),
            onEvent: (): void => undefined,
          }),
      );
      try {
        thrown = await controller
          .request('ipc.invoke', {})
          .catch((error: unknown) => error);
      } finally {
        close();
      }
    });
    return thrown;
  }

  it("names a phone as the owner's device only while its pairing and account hold (CAN-11267)", async () => {
    const holds = { pairing: true, account: true };
    const owner = (): ReturnType<
      typeof BridgeWindowModule.remoteBridgeOwnerDevice
    > =>
      jest
        .requireActual<typeof BridgeWindowModule>('../host/bridge-window')
        .remoteBridgeOwnerDevice({ id: 42 });
    const phone = {
      controllerDeviceId: 'phone',
      controllerKind: 'mobile' as const,
      isAuthorized: (): boolean => holds.pairing,
    };
    await withBridge(
      (bridge) => {
        const device = owner();
        expect(device).toMatchObject({ kind: 'mobile', deviceId: 'phone' });
        expect(device?.holds()).toBe(true);
        for (const lost of ['pairing', 'account'] as const) {
          holds[lost] = false;
          expect(owner()).toBeNull();
          expect(device?.holds()).toBe(false);
          holds[lost] = true;
        }
        expect(device?.holds()).toBe(true);
        bridge.destroy();
        expect(owner()).toBeNull();
        expect(device?.holds()).toBe(false);
        return Promise.resolve();
      },
      { ...phone, isOwnerDevice: () => holds.account },
    );
    await withBridge(() => {
      expect(owner()).toBeNull();
      return Promise.resolve();
    }, phone);
  });

  it("keeps the host's reference from its bridge's refusal to this computer's report", async () => {
    const hostRejection = toIpcRejection(
      'pipelines:send',
      classifyError(new Error('refused'), CODE),
    );
    const hostReference = carriedAppError(hostRejection)?.referenceId;
    const thrown = await askThroughBridge('pipelines:send', hostRejection);
    const shown = carriedAppError(toIpcRejection(CHANNEL, thrown));
    expect(hostReference).toMatch(REFERENCE_SHAPE);
    expect(shown?.code).toBe(CODE);
    expect(shown?.referenceId).toBe(hostReference);
  });

  it('gives a malformed host reference a reference of its own', async () => {
    const { controller, close } = await pairedDesktops(
      (session) =>
        new DesktopRpcPeer(session, {
          onRequest: (_method, params): Promise<unknown> => {
            const referenceId: unknown =
              typeof params === 'object' && params !== null
                ? Reflect.get(params, 'referenceId')
                : undefined;
            return Promise.reject(
              Object.assign(new RpcPublicError('Open it there.', CODE), {
                referenceId,
              }),
            );
          },
          onEvent: (): void => undefined,
        }),
    );
    try {
      for (const referenceId of [
        'XYZ-0123ABCD',
        'ERR-0123abcd',
        'ERR-0123ABCDE',
        `ERR-${'A'.repeat(4_096)}`,
        42,
        { id: 'ERR-0123ABCD' },
      ]) {
        const thrown: unknown = await controller
          .request('ipc.invoke', { referenceId })
          .catch((error: unknown) => error);
        expect(thrown).toHaveProperty('referenceId', referenceId);
        const shown = carriedAppError(toIpcRejection(CHANNEL, thrown));
        expect(shown?.code).toBe(CODE);
        expect(shown?.referenceId).toMatch(REFERENCE_SHAPE);
        expect(shown?.referenceId).not.toBe(referenceId);
      }
    } finally {
      close();
    }
  });

  it.each([WorkspaceDeletionRefusedError, WorktreeArchiveRefusedError])(
    "shows a released host's reason when it refuses to delete a project: %p",
    async (Refusal) => {
      const reason = 'This project holds the only copy of its archives.';
      const release = jest
        .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
        .mockReturnValue(false);
      try {
        const thrown = await askThroughBridge(
          'project:delete',
          toIpcRejection(
            'project:delete',
            new Refusal('checkout-shared', reason),
          ),
        );
        const page = new Error(
          `Error invoking remote method '${CHANNEL}': ${String(toIpcRejection(CHANNEL, thrown))}`,
        );
        let restored: unknown;
        try {
          preloadAppErrors.restoreIpcAppError(page);
        } catch (error) {
          restored = error;
        }
        expect(projectDeletionRefusalMessage(restored)).toBe(reason);
      } finally {
        release.mockRestore();
      }
    },
  );
  it("carries a bridged failure's app error code over remote-bridge:result", async () => {
    await withBridge(async (bridge, rejectWith) => {
      rejectWith(
        'pipelines:send',
        String(
          toIpcRejection(
            'pipelines:send',
            classifyError(
              new Error('refused'),
              'input.remote_pipeline_editor_refused',
            ),
          ),
        ),
      );
      rejectWith(
        'forged:call',
        `CanopyIpcAppError: ${JSON.stringify({
          v: 1,
          legacy: 'Forged.',
          appError: { code: 'external.forged' },
        })}`,
      );
      await expect(bridge.invoke('pipelines:send', [])).rejects.toMatchObject({
        name: 'RpcPublicError',
        code: 'input.remote_pipeline_editor_refused',
      });
      const forged: unknown = await bridge
        .invoke('forged:call', [])
        .catch((error: unknown) => error);
      expect(forged).toMatchObject({
        name: 'RpcPublicError',
        message: 'Forged.',
      });
      expect(forged).toHaveProperty('code', undefined);
    });
  });
});
describe("a portable controller's core calls (CAN-8398 4a)", () => {
  const SEARCH = {
    scope: { chatId: 'chat-1' },
    fileRootId: 'project',
    query: '',
    mode: 'name',
  };
  const BROWSER_GRANT: SessionGrant = {
    kind: 'browser',
    kindAuthenticated: true,
    rootDeviceId: null,
    expiresAt: null,
  };

  interface CoreHost {
    connection: RemoteControllerConnection;
    scheduler: ManualScheduler;
    searches: unknown[];
    directories: Array<{
      params: unknown;
      principalId: string;
      grants: string[];
    }>;
    controllerDeviceId: string;
    time: { wall: number; monotonic: number; resumes: number };
    local: { monotonic: number };
    onHostClock: (() => void) | null;
    onHostHello: (() => void) | null;
    onStatus: ((status: string) => void) | null;
    sent: () => Array<{ method: string; params: unknown }>;
    dropHost: () => void;
    dropHostDevice: () => void;
    close: () => Promise<void>;
  }

  let current: CoreHost | null = null;
  afterEach(async () => {
    jest.restoreAllMocks();
    await current?.close();
    current = null;
  });

  interface HostModules {
    RemoteHostSession: typeof HostSessionModule.RemoteHostSession;
    RemoteUploadStore: typeof UploadsModule.RemoteUploadStore;
    createRemoteCoreAccess: typeof CoreAccessModule.createRemoteCoreAccess;
  }

  function hostModules(): HostModules {
    const loaded: { modules?: HostModules } = {};
    jest.isolateModules(() => {
      jest.doMock('../../observability', () => ({
        getObservabilityService: (): { recordAppDiagnostic: () => void } => ({
          recordAppDiagnostic: (): void => undefined,
        }),
      }));
      loaded.modules = {
        RemoteHostSession: jest.requireActual<typeof HostSessionModule>(
          '../host/host-session',
        ).RemoteHostSession,
        RemoteUploadStore:
          jest.requireActual<typeof UploadsModule>('../host/uploads')
            .RemoteUploadStore,
        createRemoteCoreAccess: jest.requireActual<typeof CoreAccessModule>(
          '../host/remote-core-access',
        ).createRemoteCoreAccess,
      };
    });
    if (!loaded.modules) throw new Error('The host modules did not load.');
    return loaded.modules;
  }

  async function coreHost(
    options: {
      resumes?: () => number;
      kind?: 'desktop';
      hostVersion?: number;
    } = {},
  ): Promise<CoreHost> {
    const desktop = options.kind === 'desktop';
    const scheduler = new ManualScheduler();
    const searches: unknown[] = [];
    const directories: CoreHost['directories'] = [];
    const files = createCanopyDispatcher({
      profile: 'worker',
      definitions: {
        queries: {
          'worker.filesystem.search':
            WORKER_FILESYSTEM_QUERY_DEFINITIONS['worker.filesystem.search'],
          'worker.filesystem.directory.list':
            WORKER_FILESYSTEM_QUERY_DEFINITIONS[
              'worker.filesystem.directory.list'
            ],
        },
        instructions: {},
        streams: {},
      },
      handlers: {
        queries: {
          'worker.filesystem.search': (params) => {
            searches.push(params);
            return { matches: [], nextCursor: null, truncated: false };
          },
          'worker.filesystem.directory.list': (params, context) => {
            directories.push({
              params,
              principalId: context.caller.principalId,
              grants: [...context.caller.grants].sort(),
            });
            return { entries: [] };
          },
        },
        instructions: {},
        streams: {},
      },
    });
    const time = { wall: 1_000_000, monotonic: 5_000, resumes: 0 };
    const { RemoteHostSession, RemoteUploadStore, createRemoteCoreAccess } =
      hostModules();
    const hostSessions: HostSessionModule.RemoteHostSession[] = [];
    const {
      hub,
      desktopKey: hostKey,
      portableIdentity: controllerIdentity,
      portable: controllerSessions,
    } = await createPair({
      scheduler,
      grant: desktop ? DESKTOP_GRANT : BROWSER_GRANT,
      onDesktopSession: (session): void => {
        hostSessions.push(
          new RemoteHostSession({
            session,
            kind: desktop ? 'desktop' : 'browser',
            attributedDeviceId: session.peerDeviceId,
            createBridge: (): Promise<HostBridge> =>
              Promise.resolve({
                getChatInterest: () => undefined,
                window: null,
                invoke: (): Promise<null> => Promise.resolve(null),
                post: (): void => undefined,
                onPush: () => (): void => undefined,
                onClosed: () => (): void => undefined,
                destroy: (): void => undefined,
              }),
            mainWindowPushes: {
              subscribe: (): (() => void) => (): void => undefined,
            },
            uploads: new RemoteUploadStore(
              join(tmpdir(), 'portable-core-uploads'),
            ),
            readFile: (): Promise<never> =>
              Promise.reject(new Error('no reads in this test')),
            disposition: (): 'tunnel' => 'tunnel',
            isAuthorized: (): boolean => true,
            version: {
              protocolVersion: options.hostVersion ?? REMOTE_PROTOCOL_VERSION,
              appVersion: '9.9.9',
            },
            hello: (): { name: string; platform: 'darwin' } => {
              current?.onHostHello?.();
              return { name: 'Host', platform: 'darwin' };
            },
            onClose: (): void => undefined,
            core: createRemoteCoreAccess(() => files),
            clock: {
              wall: (): number => {
                current?.onHostClock?.();
                return time.wall;
              },
              monotonic: (): number => time.monotonic,
              resumes: options.resumes ?? ((): number => time.resumes),
            },
          }),
        );
      },
    });
    const connection = new RemoteControllerConnection({
      sessions: controllerSessions,
      host: { deviceId: hostKey.deviceId, publicKey: hostKey.publicKey },
      controller: desktop
        ? {
            kind: 'desktop',
            version: {
              protocolVersion: REMOTE_PROTOCOL_VERSION,
              appVersion: '1.0.0',
            },
            minVersion: REMOTE_PROTOCOL_VERSION,
          }
        : webControllerProfile('browser', '1.0.0'),
      scheduler,
      onStatusChange: (status): void => current?.onStatus?.(status),
    });
    const local = { monotonic: 50_000 };
    jest
      .spyOn(performance, 'now')
      .mockImplementation((): number => local.monotonic);
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    current = {
      connection,
      scheduler,
      searches,
      directories,
      controllerDeviceId: controllerIdentity.deviceId,
      time,
      local,
      onHostClock: null,
      onHostHello: null,
      onStatus: null,
      dropHost: (): void => {
        for (const session of hostSessions) session.close('closed');
      },
      dropHostDevice: (): void => hub.disconnect(hostKey.deviceId),
      sent: (): Array<{ method: string; params: unknown }> =>
        request.mock.calls
          .filter(
            ([method]) =>
              method === REMOTE_METHODS.coreCall ||
              method === REMOTE_METHODS.sessionClock,
          )
          .map(([method, params]) => ({ method, params })),
      close: async (): Promise<void> => {
        connection.close();
        for (const session of hostSessions) session.close('closed');
        await files.shutdown();
      },
    };
    return current;
  }

  it.each(
    Array.from(
      {
        length:
          REMOTE_PROTOCOL_VERSION - WEB_CONTROLLER_MIN_PROTOCOL_VERSION + 1,
      },
      (_, i) => WEB_CONTROLLER_MIN_PROTOCOL_VERSION + i,
    ),
  )('connects a browser to desktop protocol %i', async (hostVersion) => {
    const h = await coreHost({ hostVersion });
    const hello = await h.connection.connect();
    expect(hello.version?.protocolVersion).toBe(hostVersion);
    expect(hello.clock).toBeDefined();
  });
  it('refuses a desktop below the browser protocol floor', async () => {
    const h = await coreHost({
      hostVersion: WEB_CONTROLLER_MIN_PROTOCOL_VERSION - 1,
    });
    await expect(h.connection.connect()).rejects.toMatchObject({
      code: 'host_unsupported',
      missing: ['protocolVersion'],
    });
    expect(h.sent()).toEqual([]);
  });
  it('lists a directory over core.call as remote-device:<id> with only the read grant, and loses the directory channel', async () => {
    const h = await coreHost();
    await h.connection.connect();
    const params = {
      scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
      fileRootId: 'project',
      relativePath: 'src',
    };
    expect(
      await h.connection.coreCall(
        'worker.filesystem.directory.list',
        1,
        params,
        { deadlineMs: 10_000 },
      ),
    ).toEqual({ ok: true, result: { entries: [] } });
    expect(h.directories).toEqual([
      {
        params,
        principalId: `remote-device:${h.controllerDeviceId}`,
        grants: ['worker.filesystem.read'],
      },
    ]);
    await expect(
      h.connection
        .transportFor('main')
        .invoke(REMOTE_IPC_CHANNELS.fileTreeDirectory, {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          repoId: 'project',
          relativeDir: 'src',
        }),
    ).rejects.toMatchObject({ code: 'remote_channel_unavailable' });
  });

  function search(
    h: CoreHost,
    deadlineMs: number,
  ): ReturnType<RemoteControllerConnection['coreCall']> {
    return h.connection.coreCall('worker.filesystem.search', 1, SEARCH, {
      deadlineMs,
    });
  }

  it("stamps the expiry on the host's clock, and reads it again after a sleep", async () => {
    const h = await coreHost();
    const hello = await h.connection.connect();
    const clock = hello.clock;
    if (!clock) throw new Error('The host sent no session clock.');
    h.local.monotonic += 1_500;
    h.scheduler.advance(1_500);
    await search(h, 10_000);
    const [first] = h.sent();
    const expiry = z
      .object({ expiry: z.object({ at: z.number(), generation: z.number() }) })
      .parse(first?.params).expiry;
    expect(expiry.generation).toBe(clock.generation);
    expect(expiry.at).toBe(clock.reading + 1_500 + 10_000);
    h.scheduler.advance(3_000);
    await search(h, 10_000);
    expect(
      h
        .sent()
        .slice(1)
        .map((call) => call.method),
    ).toEqual([REMOTE_METHODS.sessionClock, REMOTE_METHODS.coreCall]);
    expect(h.searches).toHaveLength(2);
  });

  it('returns a second stale clock without sending again', async () => {
    let resumes = 0;
    const h = await coreHost({ resumes: () => (resumes += 1) });
    await h.connection.connect();
    expect(await search(h, 10_000)).toMatchObject({
      ok: false,
      error: { code: 'stale_clock' },
    });
    expect(
      h.sent().filter((call) => call.method === REMOTE_METHODS.coreCall),
    ).toHaveLength(2);
    expect(h.searches).toEqual([]);
    const before = h.sent().length;
    await search(h, 10_000);
    expect(h.sent()[before]?.method).toBe(REMOTE_METHODS.sessionClock);
  });

  it('refuses an operation the hello did not list without sending it', async () => {
    const h = await coreHost();
    await h.connection.connect();
    for (const [operation, version] of [
      ['worker.filesystem.search', 2],
      ['core.chat.list', 1],
    ] as const)
      expect(
        await h.connection.coreCall(operation, version, SEARCH, {
          deadlineMs: 10_000,
        }),
      ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
    expect(h.sent()).toEqual([]);
    expect(h.searches).toEqual([]);
  });

  it('refuses a call out of time without sending it', async () => {
    const h = await coreHost();
    await h.connection.connect();
    expect(await search(h, 0)).toMatchObject({
      ok: false,
      error: { kind: 'deadline_exceeded' },
    });
    expect(h.sent()).toEqual([]);
    expect(h.searches).toEqual([]);
  });

  it('counts the wait for an opening session against the deadline', async () => {
    const h = await coreHost();
    const connecting = h.connection.connect();
    const call = search(h, 1_000);
    h.local.monotonic += 5_000;
    await connecting;
    expect(await call).toMatchObject({
      ok: false,
      error: { kind: 'deadline_exceeded' },
    });
    expect(h.sent()).toEqual([]);
    expect(h.searches).toEqual([]);
  });

  it('rejects as disconnected when the session drops during a clock read', async () => {
    const h = await coreHost();
    await h.connection.connect();
    h.scheduler.advance(3_000);
    h.onHostClock = (): void => {
      h.onHostClock = null;
      h.dropHost();
    };
    await expect(search(h, 10_000)).rejects.toBeInstanceOf(
      RemoteTransportDisconnectedError,
    );
    expect(h.searches).toEqual([]);
  });

  it('reads the clock again when this device slept during the read', async () => {
    const h = await coreHost();
    await h.connection.connect();
    h.scheduler.advance(3_000);
    h.onHostClock = (): void => {
      h.onHostClock = null;
      h.scheduler.advance(3_000);
    };
    expect(await search(h, 10_000)).toMatchObject({ ok: true });
    expect(h.sent().map((call) => call.method)).toEqual([
      REMOTE_METHODS.sessionClock,
      REMOTE_METHODS.sessionClock,
      REMOTE_METHODS.coreCall,
    ]);
    expect(h.searches).toHaveLength(1);
  });

  it('resends after stale_clock only on a newer reading when the clock read fails', async () => {
    const h = await coreHost();
    await h.connection.connect();
    h.time.resumes += 1;
    let reads = 0;
    h.onHostClock = (): void => {
      reads += 1;
      if (reads !== 2) return;
      h.onHostClock = null;
      throw new Error('The clock could not be read.');
    };
    expect(await search(h, 10_000)).toEqual({
      ok: true,
      result: { matches: [], nextCursor: null, truncated: false },
    });
    expect(h.sent().map((call) => call.method)).toEqual([
      REMOTE_METHODS.coreCall,
      REMOTE_METHODS.sessionClock,
      REMOTE_METHODS.sessionClock,
      REMOTE_METHODS.coreCall,
    ]);
    const generations = h
      .sent()
      .filter((call) => call.method === REMOTE_METHODS.coreCall)
      .map(
        (call) =>
          z
            .object({ expiry: z.object({ generation: z.number() }) })
            .parse(call.params).expiry.generation,
      );
    expect(generations).toHaveLength(2);
    const [first = Infinity, resent = -Infinity] = generations;
    expect(resent).toBeGreaterThan(first);
    expect(h.searches).toHaveLength(1);
  });

  it.each(['hello', 'connected', 'opening'])(
    'refuses unsent work on session loss at %s',
    async (phase) => {
      const h = await coreHost();
      if (phase === 'hello') h.onHostHello = h.dropHost;
      if (phase === 'connected')
        h.onStatus = (status): void => {
          if (status === 'connected') h.dropHostDevice();
        };
      const connecting = Promise.allSettled([h.connection.connect()]);
      const call = search(h, 10000);
      if (phase === 'opening') h.connection.close();
      await expect(call).rejects.toMatchObject({
        name: 'RemoteSessionError',
        code: 'not_connected',
      });
      const [result] = await connecting;
      if (phase === 'hello') expect(result.status).toBe('rejected');
      expect(h.sent()).toEqual([]);
      expect(h.searches).toEqual([]);
    },
  );

  it('starts no clock read after its two reads fail', async () => {
    const h = await coreHost();
    h.onHostHello = (): void => {
      h.onHostHello = null;
      h.scheduler.advance(3_000);
    };
    await h.connection.connect();
    let reads = 0;
    h.onHostClock = (): void => {
      reads += 1;
      if (reads === 2) h.onHostClock = null;
      throw new Error('The clock could not be read.');
    };
    expect(await search(h, 10_000)).toMatchObject({
      ok: false,
      error: { kind: 'deadline_exceeded' },
    });
    expect(h.sent().map((call) => call.method)).toEqual([
      REMOTE_METHODS.sessionClock,
      REMOTE_METHODS.sessionClock,
    ]);
    expect(await search(h, 10_000)).toMatchObject({ ok: true });
    expect(
      h
        .sent()
        .slice(2)
        .map((call) => call.method),
    ).toEqual([REMOTE_METHODS.sessionClock, REMOTE_METHODS.coreCall]);
    expect(h.searches).toHaveLength(1);
  });

  it('resends nothing once a sleep has used up the deadline', async () => {
    const h = await coreHost();
    await h.connection.connect();
    h.time.resumes += 1;
    h.onHostClock = (): void => {
      h.onHostClock = null;
      const woke = h.scheduler.now() + 5_000;
      jest.spyOn(h.scheduler, 'now').mockReturnValue(woke);
    };
    await expect(search(h, 1_000)).rejects.toMatchObject({
      name: 'RpcRemoteError',
      code: 'timeout',
    });
    expect(h.sent().map((call) => call.method)).toEqual([
      REMOTE_METHODS.coreCall,
    ]);
    expect(h.searches).toEqual([]);
  });

  it('reads the clock before the next call after delivery_expired', async () => {
    const h = await coreHost();
    await h.connection.connect();
    h.time.wall += 3_000;
    h.time.monotonic += 3_000;
    expect(await search(h, 1_000)).toMatchObject({
      ok: false,
      error: { code: 'delivery_expired' },
    });
    expect(await search(h, 1_000)).toMatchObject({ ok: true });
    expect(h.sent().map((call) => call.method)).toEqual([
      REMOTE_METHODS.coreCall,
      REMOTE_METHODS.sessionClock,
      REMOTE_METHODS.coreCall,
    ]);
    expect(h.searches).toHaveLength(1);
  });

  it('treats an answer that arrives after the wall clock passed the deadline as a timeout', async () => {
    const h = await coreHost();
    await h.connection.connect();
    h.onHostClock = (): void => {
      h.onHostClock = null;
      const later = h.scheduler.now() + 5_000;
      jest.spyOn(h.scheduler, 'now').mockReturnValue(later);
    };
    await expect(search(h, 1_000)).rejects.toMatchObject({
      name: 'RpcRemoteError',
      code: 'timeout',
    });
    expect(h.sent().map((call) => call.method)).toEqual([
      REMOTE_METHODS.coreCall,
    ]);
    expect(h.searches).toHaveLength(1);
  });

  it("refuses an update operation a desktop session's hello lists without sending it", async () => {
    const h = await coreHost({ kind: 'desktop' });
    await h.connection.connect();
    const answer = await h.connection
      .coreCall('core.update.status.get', 1, {}, { deadlineMs: 10_000 })
      .catch((error: unknown) => error);
    expect(h.sent().map((call) => call.method)).toEqual([]);
    expect(answer).toMatchObject({
      ok: false,
      error: { kind: 'capability_unavailable' },
    });
  });

  it('sends nothing when its budget runs out during the clock read', async () => {
    const h = await coreHost();
    h.onHostHello = (): void => {
      h.onHostHello = null;
      h.scheduler.advance(3_000);
    };
    await h.connection.connect();
    h.onHostClock = (): void => {
      h.onHostClock = null;
      h.local.monotonic += 5_000;
      const later = h.scheduler.now() + 5_000;
      jest.spyOn(h.scheduler, 'now').mockReturnValue(later);
    };
    expect(await search(h, 1_000)).toMatchObject({
      ok: false,
      error: { kind: 'deadline_exceeded' },
    });
    expect(h.sent().map((call) => call.method)).toEqual([
      REMOTE_METHODS.sessionClock,
    ]);
    expect(h.searches).toEqual([]);
  });
});
