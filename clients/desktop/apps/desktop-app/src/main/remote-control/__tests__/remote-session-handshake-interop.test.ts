import {
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  sign,
  verify,
} from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  createCanopyDispatcher,
} from '@canopy/core-runtime';
import * as appErrorRecording from '@canopy/desktop-instrumentation/node';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import {
  AppErrorSchema,
  classifyError,
  type AppError,
} from '@canopy/protocol/app-errors';
import { projectDeletionRefusalMessage } from '@canopy/protocol/app-errors/ipc-rejection';
import { WORKER_FILESYSTEM_QUERY_DEFINITIONS } from '@canopy/protocol/canopy-core';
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
  hostedDelegationSigningBytes,
  type HelloResult,
  type HostedDelegation,
} from '@canopy/protocol/remote-control';
import { decodeEnvelope, encodeEnvelope } from '../transport/envelope';
import { REMOTE_IPC_CHANNELS } from '@canopy/protocol/remote-control/channels';
import {
  HANDSHAKE_PROTOCOL,
  HandshakeInitiator,
  HandshakeResponder,
  HostUnsupportedError,
  MAX_PENDING_RPC_REQUESTS,
  RelayClient,
  RelayUnsupportedError,
  RemoteControllerConnection,
  RemoteSessionManager,
  RpcClosedError,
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
  type IncomingSessionAuthorization,
  type RelaySocket,
  type RelaySocketHandlers,
  type SecureSession,
} from '@canopy/remote-session';
import * as preloadAppErrors from '../../../preload/ipc-app-errors';
import * as rendererAppErrors from '../../../renderer/src/lib/ipc-app-error';
import { normalizeDaemonFilesError } from '../../canopy-runtime/daemon-files-route';
import * as appErrorPolicy from '../../ipc/app-error-policy';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import { rethrowLegacyFileReadError } from '../../ipc/file-preview';
import {
  rethrowLegacyFileIndexError,
  rethrowLegacyFileTreeError,
} from '../../ipc/file-tree';
import { WorkspaceDeletionRefusedError } from '../../lib/workspace-deletion-refusal';
import { WorktreeArchiveRefusedError } from '../../lib/worktree-archive-refusal';
import {
  exportDeviceKeyPair,
  generateDeviceKeyPair,
  importDeviceKeyPair,
  type DeviceKeyPair,
} from '../crypto/device-key';
import type * as BridgeWindowModule from '../host/bridge-window';
import type * as HostSessionModule from '../host/host-session';
import type * as CoreAccessModule from '../host/remote-core-access';
import type * as UploadsModule from '../host/uploads';
import {
  RpcPeer as DesktopRpcPeer,
  RpcPublicError,
} from '../transport/rpc-peer';
import type * as RpcPeerModule from '../transport/rpc-peer';
import {
  RemoteSessionManager as DesktopSessionManager,
  type SecureSession as DesktopSecureSession,
  type SessionGrant,
} from '../transport/session-manager';
import { ipcResultCorpus } from './helpers/ipc-result-corpus';
import {
  ManualScheduler,
  MemoryRelayHub,
  flush,
  type FrameEvent,
  type MemoryRelayEndpoint,
} from './helpers/remote-session-harness';

const DESKTOP_GRANT: SessionGrant = {
  kind: 'desktop',
  kindAuthenticated: false,
  rootDeviceId: null,
  expiresAt: null,
};
const FIXED_PKCS8 = Buffer.from(
  '302e020100300506032b6570042204200102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f20',
  'hex',
);
const FIXED_PUBLIC_KEY = 'ebVWLo_mVPlAeLES6KmLp5AfhTrmlb7X4OORC60ElmQ';
const FIXED_DEVICE_ID = 'ZbYGc9btiEvwHCwiLYKtoA';
const NEW_REFERENCE = /^ERR-[0-9A-HJKMNP-TV-Z]{8}$/;
const NO_CONNECTIONS = { sessions: 0, initiators: 0, responders: 0 };

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  jest.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  Reflect.deleteProperty(globalThis, 'window');
});

const ignore = (): void => undefined;
const caught = (call: Promise<unknown>): Promise<unknown> =>
  call.catch((error: unknown) => error);

async function waitFor<T>(
  read: () => T | undefined | false,
  label: string,
): Promise<T> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined && value !== false) return value;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Timed out waiting for ${label}.`);
}

type Hello = Record<string, string>;

function frameJson(event: FrameEvent | undefined): Hello {
  if (!event) throw new Error('No frame.');
  return z
    .looseObject({})
    .transform((value) =>
      Object.fromEntries(
        Object.entries(value).map(([key, entry]) => [
          key,
          typeof entry === 'string' ? entry : JSON.stringify(entry),
        ]),
      ),
    )
    .parse(JSON.parse(event.payload.subarray(17).toString('utf8')));
}

function oracleTranscript(
  purpose: string,
  sessionId: Uint8Array,
  hello1: { initiatorKey: string; commitment: string },
  hello2: { responderKey: string; ephemeral: string; nonce: string },
  hello3: { ephemeral: string; nonce: string },
): Buffer {
  const hash = createHash('sha256');
  const keyed = [
    hello1.initiatorKey,
    hello2.responderKey,
    hello1.commitment,
    hello3.ephemeral,
    hello3.nonce,
    hello2.ephemeral,
    hello2.nonce,
  ].map((field) => Buffer.from(field, 'base64url'));
  for (const part of [
    Buffer.from(HANDSHAKE_PROTOCOL),
    Buffer.from(purpose),
    sessionId,
    ...keyed,
  ]) {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(part.byteLength, 0);
    hash.update(length).update(part);
  }
  return hash.digest();
}

const oracleCommitment = (ephemeral: string, nonce: string): string =>
  createHash('sha256')
    .update('commit')
    .update(Buffer.from(ephemeral, 'base64url'))
    .update(Buffer.from(nonce, 'base64url'))
    .digest('base64url');

const signedBy = (
  publicKey: string,
  message: Uint8Array,
  signature: string,
): boolean =>
  verify(
    null,
    message,
    createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: publicKey },
      format: 'jwk',
    }),
    Buffer.from(signature, 'base64url'),
  );

interface Pair {
  hub: MemoryRelayHub;
  desktopKey: DeviceKeyPair;
  webIdentity: DeviceIdentity;
  desktopEndpoint: MemoryRelayEndpoint;
  webEndpoint: MemoryRelayEndpoint;
  desktop: DesktopSessionManager;
  web: RemoteSessionManager;
  desktopIncoming: DesktopSecureSession[];
  webIncoming: SecureSession[];
  desktopAllows: { value: boolean };
  webAuthorizations: IncomingSessionAuthorization[];
}

async function createPair(scheduler?: ManualScheduler): Promise<Pair> {
  const hub = new MemoryRelayHub();
  const desktopKey = generateDeviceKeyPair();
  const webIdentity = await generateDeviceIdentity();
  const desktopEndpoint = hub.endpoint(desktopKey.deviceId);
  const webEndpoint = hub.endpoint(webIdentity.deviceId);
  const desktopIncoming: DesktopSecureSession[] = [];
  const webIncoming: SecureSession[] = [];
  const desktopAllows = { value: true };
  const webAuthorizations: IncomingSessionAuthorization[] = [];
  const desktop = new DesktopSessionManager({
    transport: desktopEndpoint,
    identity: (): DeviceKeyPair => desktopKey,
    authorize: ({ purpose, initiatorKey }): SessionGrant | null =>
      desktopAllows.value &&
      (purpose === 'pair' || initiatorKey === webIdentity.publicKey)
        ? DESKTOP_GRANT
        : null,
    onIncomingSession: (session): number => desktopIncoming.push(session),
  });
  const web = new RemoteSessionManager({
    transport: webEndpoint,
    identity: (): DeviceIdentity => webIdentity,
    authorize: (request): boolean => {
      webAuthorizations.push(request);
      return request.initiatorKey === desktopKey.publicKey;
    },
    onIncomingSession: (session): number => webIncoming.push(session),
    ...(scheduler ? { scheduler } : {}),
  });
  cleanups.push(
    () => desktop.dispose(),
    () => web.dispose(),
  );
  return {
    hub,
    desktopKey,
    webIdentity,
    desktopEndpoint,
    webEndpoint,
    desktop,
    web,
    desktopIncoming,
    webIncoming,
    desktopAllows,
    webAuthorizations,
  };
}

describe('device identities, pairing proofs and hosted delegations', () => {
  it('reads the same identity on the web and desktop, and keeps an imported key non-exportable', async () => {
    const identity = await importDeviceIdentityPkcs8(FIXED_PKCS8);
    const desktop = importDeviceKeyPair(FIXED_PKCS8);
    const { kty, crv, x, d } = createPrivateKey({
      key: FIXED_PKCS8,
      format: 'der',
      type: 'pkcs8',
    }).export({ format: 'jwk' });
    const fromJwk = await importDeviceIdentityJwk({ kty, crv, x, d });
    for (const { publicKey, deviceId } of [identity, desktop, fromJwk])
      expect([publicKey, deviceId]).toEqual([
        FIXED_PUBLIC_KEY,
        FIXED_DEVICE_ID,
      ]);
    expect(identity.privateKey.extractable).toBe(false);
    await expect(exportDeviceIdentityPkcs8(identity)).rejects.toThrow(
      'cannot be exported',
    );
    expect(Buffer.from(exportDeviceKeyPair(desktop))).toEqual(FIXED_PKCS8);
    const message = Buffer.from('responderx');
    expect(Buffer.from(await signWithIdentity(identity, message))).toEqual(
      sign(null, message, desktop.privateKey),
    );
    const extractable = await generateDeviceIdentity({ extractable: true });
    expect(
      importDeviceKeyPair(
        Buffer.from(await exportDeviceIdentityPkcs8(extractable)),
      ),
    ).toMatchObject({
      publicKey: extractable.publicKey,
      deviceId: extractable.deviceId,
    });
    await expect(
      importDeviceIdentityJwk({
        kty,
        crv,
        x,
        d: encodeBase64Url(new Uint8Array(32)),
      }),
    ).rejects.toThrow('does not match');
  });

  it('computes the fixed pairing proof and refuses a short secret', async () => {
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

  it('accepts a hosted delegation only for its session key, time and trusted root', async () => {
    const root = await generateDeviceIdentity();
    const session = await generateDeviceIdentity();
    const now = 1_762_560_000_000;
    const expiresAt = now + 60_000;
    const delegation = await signHostedDelegation(
      root,
      session.publicKey,
      expiresAt,
    );
    expect(
      signedBy(
        root.publicKey,
        hostedDelegationSigningBytes(session.publicKey, expiresAt),
        delegation.signature,
      ),
    ).toBe(true);
    const far = await signHostedDelegation(
      root,
      session.publicKey,
      now + HOSTED_DELEGATION_MAX_MS + 1,
    );
    const valid = {
      initiatorKey: session.publicKey,
      now,
      isTrustedRoot: (key: string): boolean => key === root.publicKey,
    };
    expect(await verifyHostedDelegation(delegation, valid)).toEqual({
      ok: true,
      rootPublicKey: root.publicKey,
      expiresAt,
    });
    for (const [reason, value, change] of [
      ['expired', delegation, { now: expiresAt }],
      ['session_key_mismatch', delegation, { initiatorKey: root.publicKey }],
      ['expiry_too_far', far, {}],
      ['root_not_trusted', delegation, { isTrustedRoot: (): boolean => false }],
      ['bad_signature', { ...delegation, expiresAt: expiresAt + 1 }, {}],
      ['malformed', { ...delegation, signature: 'short' }, {}],
    ] as const)
      expect(
        await verifyHostedDelegation(value, { ...valid, ...change }),
      ).toEqual({ ok: false, reason });
  });
});

describe('encrypted sessions between the web client and the desktop', () => {
  it.each([
    ['web', 'control'],
    ['web', 'pair'],
    ['desktop', 'control'],
    ['desktop', 'pair'],
  ] as const)(
    'opens a session the %s starts for %s: same code and keys, signed by both, with every value, event and ending intact',
    async (starter, purpose) => {
      const pair = await createPair();
      const webStarts = starter === 'web';
      const delegation = await signHostedDelegation(
        await generateDeviceIdentity(),
        pair.webIdentity.publicKey,
        Date.now() + 60_000,
      );
      const pin = (key: string): string | null =>
        purpose === 'control' ? key : null;
      const started = webStarts
        ? await pair.web.connect({
            peerDeviceId: pair.desktopKey.deviceId,
            purpose,
            pinnedPeerPublicKey: pin(pair.desktopKey.publicKey),
            delegation,
          })
        : null;
      const answered = webStarts
        ? null
        : await pair.desktop.connect({
            peerDeviceId: pair.webIdentity.deviceId,
            purpose,
            pinnedPeerPublicKey: pin(pair.webIdentity.publicKey),
          });
      const web =
        started ?? (await waitFor(() => pair.webIncoming[0], 'web session'));
      const desktop =
        answered ??
        (await waitFor(() => pair.desktopIncoming[0], 'desktop session'));
      const [first, second] = webStarts
        ? [pair.webEndpoint, pair.desktopEndpoint]
        : [pair.desktopEndpoint, pair.webEndpoint];
      const { initiatorKey = '', commitment = '' } = frameJson(first.sent[0]);
      const {
        responderKey = '',
        ephemeral = '',
        nonce = '',
      } = frameJson(second.sent[0]);
      const hello3 = frameJson(first.sent[1]);
      const revealed = {
        ephemeral: hello3.ephemeral ?? '',
        nonce: hello3.nonce ?? '',
      };
      const transcript = oracleTranscript(
        purpose,
        web.sessionId,
        { initiatorKey, commitment },
        { responderKey, ephemeral, nonce },
        revealed,
      );
      expect(commitment).toBe(
        oracleCommitment(revealed.ephemeral, revealed.nonce),
      );
      for (const [role, key, signature] of [
        ['initiator', initiatorKey, hello3.signature],
        ['responder', responderKey, frameJson(second.sent[1]).signature],
      ] as const)
        expect(
          signedBy(
            key,
            Buffer.concat([Buffer.from(role), transcript]),
            signature ?? '',
          ),
        ).toBe(true);
      expect(web.handshake.shortAuthenticationString).toMatch(/^\d{6}$/);
      expect({
        code: web.handshake.shortAuthenticationString,
        purpose: web.handshake.purpose,
        transcript: Buffer.from(web.handshake.transcriptHash),
        send: Buffer.from(web.handshake.sendKey),
        receive: Buffer.from(web.handshake.receiveKey),
        desktopKey: web.handshake.peerPublicKey,
        webKey: pair.webIdentity.publicKey,
      }).toEqual({
        code: desktop.handshake.shortAuthenticationString,
        purpose,
        transcript,
        send: desktop.handshake.receiveKey,
        receive: desktop.handshake.sendKey,
        desktopKey: pair.desktopKey.publicKey,
        webKey: desktop.handshake.peerPublicKey,
      });
      expect(desktop.handshake.transcriptHash).toEqual(transcript);
      expect(web.peerDeviceId).toBe(pair.desktopKey.deviceId);
      expect(desktop.peerDeviceId).toBe(pair.webIdentity.deviceId);
      if (webStarts) expect(web.handshake.delegation).toEqual(delegation);
      else
        expect(
          pair.webAuthorizations.map(
            ({ stage, purpose: requested, transcriptHash }): unknown[] => [
              requested,
              stage,
              transcriptHash && Buffer.from(transcriptHash),
            ],
          ),
        ).toEqual([
          [purpose, 'hello1', null],
          [purpose, 'hello3', transcript],
        ]);

      const events: unknown[] = [];
      const handlers = {
        onRequest: (method: string, params: unknown): Promise<unknown> =>
          Promise.resolve({ method, params }),
        onEvent: (name: string, payload: unknown): void => {
          events.push([name, payload]);
        },
      };
      const shared = new RpcPeer(web, handlers);
      const peers = [new DesktopRpcPeer(desktop, handlers), shared];
      const payloads = [
        ...ipcResultCorpus().map((entry) => entry.value),
        {
          text: 'compressible line\n'.repeat(30_000),
          bytes: new Uint8Array(randomBytes(150_000)),
        },
      ];
      for (const peer of peers) {
        const answers = await Promise.all(
          payloads.map((params, index) => peer.request(`m${index}`, params)),
        );
        expect(answers).toEqual(
          payloads.map((params, index) => ({ method: `m${index}`, params })),
        );
        events.length = 0;
        for (let index = 0; index < 5; index += 1) peer.notify('ev', index);
        await waitFor(() => events.length === 5, 'events');
        expect(events).toEqual([0, 1, 2, 3, 4].map((index) => ['ev', index]));
      }
      events.length = 0;
      const withdrawn = new AbortController();
      const lines = 'compressible line\n'.repeat(30_000);
      for (const text of [lines, 'waiting'])
        shared.notify('ev', text, withdrawn.signal);
      await Promise.resolve();
      withdrawn.abort();
      shared.notify('ev', 'next');
      await waitFor(() => events.length > 0, 'the next event');
      expect(events).toEqual([['ev', 'next']]);
      const closes: string[] = [];
      const [ender, other] = webStarts ? [peers[1], desktop] : [peers[0], web];
      other.onClose((reason) => closes.push(reason));
      ender?.close();
      await waitFor(() => closes.length > 0, 'the other side to close');
      expect(closes).toEqual(['peer_closed']);
    },
  );

  it.each(['downgraded hello1', 'altered hello3', 'replayed hello3'])(
    'refuses %s before granting control',
    async (change): Promise<void> => {
      const pair = await createPair();
      const connect = (): Promise<SecureSession> =>
        pair.web.connect({
          peerDeviceId: pair.desktopKey.deviceId,
          purpose: 'control',
          pinnedPeerPublicKey: pair.desktopKey.publicKey,
        });
      if (change === 'replayed hello3') await connect();
      const previous = pair.webEndpoint.sent.find(
        ({ payload }): boolean => decodeEnvelope(payload)?.type === 'hello3',
      );
      const accepted = pair.desktopIncoming.length;
      let changed = false;
      pair.hub.filter = (event): Buffer<ArrayBufferLike>[] => {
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

  it('refuses a computer whose key changed and one that does not allow this device', async () => {
    const pair = await createPair();
    const connect = (pinnedPeerPublicKey: string): Promise<unknown> =>
      caught(
        pair.web.connect({
          peerDeviceId: pair.desktopKey.deviceId,
          purpose: 'control',
          pinnedPeerPublicKey,
        }),
      );
    const changed = await connect(generateDeviceKeyPair().publicKey);
    expect(changed).toMatchObject({ code: 'peer_key_mismatch' });
    expect(isPeerRefusal(changed)).toBe(false);
    pair.desktopAllows.value = false;
    const refused = await connect(pair.desktopKey.publicKey);
    expect(refused).toMatchObject({
      name: 'HandshakeError',
      code: 'unauthorized_peer',
    });
    expect(isPeerRefusal(refused)).toBe(true);
    await flush();
    expect(pair.web.counts).toEqual(NO_CONNECTIONS);
  });

  it.each([0, 1])(
    'refuses the weak X25519 point %i in both handshake roles',
    async (firstByte) => {
      const desktopKey = importDeviceKeyPair(FIXED_PKCS8);
      const identity = await generateDeviceIdentity();
      const point = new Uint8Array(32);
      point[0] = firstByte;
      const weak = encodeBase64Url(point);
      const nonce = encodeBase64Url(new Uint8Array(randomBytes(32)));
      const sessionId = new Uint8Array(randomBytes(16));
      const signed = (role: string, transcript: Buffer): string =>
        sign(
          null,
          Buffer.concat([Buffer.from(role), transcript]),
          desktopKey.privateKey,
        ).toString('base64url');

      const responder = await HandshakeResponder.create({
        sessionId,
        identity,
        peerDeviceId: desktopKey.deviceId,
        authorize: () => true,
      });
      const offer: Parameters<HandshakeResponder['receiveHello1']>[0] = {
        protocol: HANDSHAKE_PROTOCOL,
        purpose: 'control',
        initiatorKey: desktopKey.publicKey,
        commitment: oracleCommitment(weak, nonce),
      };
      const hello2 = await responder.receiveHello1(offer);
      const revealed = { ephemeral: weak, nonce };
      await expect(
        responder.receiveHello3({
          ...revealed,
          signature: signed(
            'initiator',
            oracleTranscript('control', sessionId, offer, hello2, revealed),
          ),
        }),
      ).rejects.toMatchObject({ name: 'HandshakeError', code: 'weak_key' });

      const initiator = await HandshakeInitiator.create({
        sessionId,
        purpose: 'control',
        identity,
        peerDeviceId: desktopKey.deviceId,
        pinnedPeerPublicKey: desktopKey.publicKey,
      });
      const hello1 = await initiator.start();
      const answer = { responderKey: desktopKey.publicKey, ...revealed };
      const hello3 = await initiator.receiveHello2(answer);
      const hello4 = {
        signature: signed(
          'responder',
          oracleTranscript('control', sessionId, hello1, answer, hello3),
        ),
      };
      await expect(initiator.receiveHello4(hello4)).rejects.toMatchObject({
        code: 'weak_key',
      });
      await expect(initiator.receiveHello4(hello4)).rejects.toMatchObject({
        code: 'unexpected_message',
      });
    },
  );

  type HostState = { now: number; roots: Set<string> };
  it.each<
    [
      string,
      {
        between?: (state: HostState) => void;
        send?: (valid: HostedDelegation, other: string) => unknown;
        verdicts: string[][];
      },
    ]
  >([
    ['valid at both checks', { verdicts: [['hello1'], ['hello3']] }],
    [
      'expired after the first check',
      {
        between: (state): number => (state.now += 60_000),
        verdicts: [['hello1'], ['hello3', 'expired']],
      },
    ],
    [
      'from a root revoked after the first check',
      {
        between: (state): void => state.roots.clear(),
        verdicts: [['hello1'], ['hello3', 'root_not_trusted']],
      },
    ],
    [
      'missing',
      { send: (): null => null, verdicts: [['hello1', 'malformed']] },
    ],
    [
      'made for another session',
      {
        send: (valid, sessionPublicKey): HostedDelegation => ({
          ...valid,
          sessionPublicKey,
        }),
        verdicts: [['hello1', 'session_key_mismatch']],
      },
    ],
  ])(
    'checks a hosted delegation twice before a session opens: %s',
    async (_name, { between, send, verdicts }) => {
      const hub = new MemoryRelayHub();
      const host = await generateDeviceIdentity();
      const root = await generateDeviceIdentity();
      const hosted = await generateDeviceIdentity();
      const state = {
        now: 1_762_560_000_000,
        roots: new Set([root.publicKey]),
      };
      const seen: string[][] = [];
      const hostManager = new RemoteSessionManager({
        transport: hub.endpoint(host.deviceId),
        identity: (): DeviceIdentity => host,
        authorize: async (request): Promise<boolean> => {
          const verdict = await verifyHostedDelegation(request.delegation, {
            initiatorKey: request.initiatorKey,
            now: state.now,
            isTrustedRoot: (key) => state.roots.has(key),
          });
          seen.push([request.stage, ...(verdict.ok ? [] : [verdict.reason])]);
          if (request.stage === 'hello1') between?.(state);
          return verdict.ok;
        },
      });
      const controller = new RemoteSessionManager({
        transport: hub.endpoint(hosted.deviceId),
        identity: (): DeviceIdentity => hosted,
      });
      cleanups.push(
        () => hostManager.dispose(),
        () => controller.dispose(),
      );
      const valid = await signHostedDelegation(
        root,
        hosted.publicKey,
        state.now + 60_000,
      );
      const other = (await generateDeviceIdentity()).publicKey;
      const opened = await caught(
        controller.connect({
          peerDeviceId: host.deviceId,
          purpose: 'control',
          pinnedPeerPublicKey: host.publicKey,
          delegation: send
            ? z.custom<HostedDelegation | null>().parse(send(valid, other))
            : valid,
        }),
      );
      expect(seen).toEqual(verdicts);
      if (verdicts.every((verdict) => verdict.length === 1)) {
        expect(opened).toMatchObject({ handshake: { delegation: valid } });
      } else {
        expect(opened).toMatchObject({ code: 'unauthorized_peer' });
        expect(hostManager.counts).toEqual(NO_CONNECTIONS);
      }
    },
  );

  async function establish(scheduler?: ManualScheduler): Promise<{
    pair: Pair;
    session: SecureSession;
    asked: string[];
    events: string[];
    desktop: DesktopRpcPeer;
    web: RpcPeer;
    fromDesktop: (event: FrameEvent) => boolean;
  }> {
    const pair = await createPair(scheduler);
    const session = await pair.web.connect({
      peerDeviceId: pair.desktopKey.deviceId,
      purpose: 'control',
      pinnedPeerPublicKey: pair.desktopKey.publicKey,
    });
    const asked: string[] = [];
    const events: string[] = [];
    const desktop = new DesktopRpcPeer(
      await waitFor(() => pair.desktopIncoming[0], 'desktop session'),
      {
        onRequest: (method, params): Promise<unknown> => {
          asked.push(method);
          return method === 'hold'
            ? new Promise(ignore)
            : Promise.resolve(params);
        },
        onEvent: ignore,
      },
    );
    const web = new RpcPeer(session, {
      onRequest: (): Promise<null> => Promise.resolve(null),
      onEvent: (name): number => events.push(name),
      ...(scheduler ? { scheduler } : {}),
    });
    return {
      pair,
      session,
      asked,
      events,
      desktop,
      web,
      fromDesktop: (event) =>
        event.from === pair.desktopKey.deviceId && event.payload[0] === 0x20,
    };
  }

  const flipLastBit = (payload: Buffer): Buffer => {
    const copy = Buffer.from(payload);
    copy[copy.length - 1] = (copy[copy.length - 1] ?? 0) ^ 1;
    return copy;
  };
  it.each<[string, (payload: Buffer) => Buffer[], string[]]>([
    [
      'tampered with',
      (payload): Buffer<ArrayBufferLike>[] => [flipLastBit(payload)],
      [],
    ],
    [
      'replayed',
      (payload): Buffer<ArrayBufferLike>[] => [payload, payload],
      ['first'],
    ],
    ['dropped', (): never[] => [], []],
  ])(
    'closes the session when a message is %s, without repeating anything',
    async (_name, attack, delivered) => {
      const { pair, session, asked, events, desktop, web, fromDesktop } =
        await establish();
      const held = caught(web.request('hold', 1));
      await waitFor(() => asked.length === 1, 'the held request');
      let attacked = false;
      pair.hub.filter = (event): Buffer<ArrayBufferLike>[] => {
        if (attacked || !fromDesktop(event)) return [event.payload];
        attacked = true;
        return attack(event.payload);
      };
      desktop.notify('first', 1);
      desktop.notify('second', 2);
      expect(await held).toBeInstanceOf(RpcClosedError);
      expect(session.closeReason).toBe('protocol_error');
      await waitFor(() => desktop.isClosed, 'the desktop to close');
      expect(events).toEqual(delivered);
      expect(asked).toEqual(['hold']);
    },
  );

  it('gives up on a silent computer, caps open attempts and ends an idle session', async () => {
    const scheduler = new ManualScheduler();
    const { web } = await createPair(scheduler);
    const { pair, session, web: peer } = await establish(scheduler);
    const silent = generateDeviceKeyPair().deviceId;
    pair.hub.endpoint(silent);
    const attempt = (): Promise<unknown> =>
      caught(
        pair.web.connect({
          peerDeviceId: silent,
          purpose: 'pair',
          pinnedPeerPublicKey: null,
        }),
      );
    const attempts = [attempt(), attempt(), attempt(), attempt()];
    expect(await attempt()).toMatchObject({ code: 'admission_refused' });
    await flush();
    scheduler.advance(15_000);
    for (const result of await Promise.all(attempts))
      expect(result).toMatchObject({ code: 'handshake_timeout' });
    pair.hub.filter = (event): Buffer<ArrayBufferLike>[] =>
      event.from === pair.desktopKey.deviceId ? [] : [event.payload];
    const pending = caught(peer.request('hold', null, { timeoutMs: null }));
    await flush();
    scheduler.advance(60_000);
    expect(await pending).toMatchObject({ reason: 'timeout' });
    expect(session.closeReason).toBe('timeout');
    expect(pair.web.counts).toEqual(NO_CONNECTIONS);
    expect(web.counts).toEqual(NO_CONNECTIONS);
    expect(scheduler.pending).toBe(0);
  });

  it('rejects an answer at its deadline before the timer fires', async (): Promise<void> => {
    const scheduler = new ManualScheduler();
    const { pair, web, fromDesktop } = await establish(scheduler);
    const held: Buffer[] = [];
    pair.hub.filter = (event): Buffer<ArrayBufferLike>[] => {
      if (!fromDesktop(event)) return [event.payload];
      held.push(event.payload);
      return [];
    };
    const expiresAt = scheduler.now() + 1_000;
    const onSettled = jest.fn();
    const call = web.request('read', 1, { expiresAt, onSettled });
    const answer = await waitFor(
      (): Buffer | undefined => held[0],
      'the answer',
    );
    const now = jest.spyOn(scheduler, 'now').mockReturnValue(expiresAt);
    try {
      pair.webEndpoint.deliver(pair.desktopKey.deviceId, answer);
      await expect(call).rejects.toMatchObject({ code: 'timeout' });
      expect(web.outstandingRequests).toBe(0);
      expect(onSettled).toHaveBeenCalledTimes(1);
    } finally {
      now.mockRestore();
    }
    scheduler.advance(1_000);
    expect(onSettled).toHaveBeenCalledTimes(1);
  });

  it('counts timed-out requests against the limit until each is answered or the session closes', async () => {
    const scheduler = new ManualScheduler();
    const { pair, web, fromDesktop, desktop } = await establish(scheduler);
    const held: Buffer[] = [];
    pair.hub.filter = (event): Buffer<ArrayBufferLike>[] => {
      if (!fromDesktop(event)) return [event.payload];
      held.push(event.payload);
      return [];
    };
    let settled = 0;
    const ask = (): Promise<unknown> =>
      caught(
        web.request('read', 1, {
          timeoutMs: 1_000,
          onSettled: () => (settled += 1),
        }),
      );
    const asked = Array.from({ length: MAX_PENDING_RPC_REQUESTS }, ask);
    await waitFor(() => held.length === MAX_PENDING_RPC_REQUESTS, 'answers');
    scheduler.advance(1_000);
    for (const answer of await Promise.all(asked))
      expect(answer).toMatchObject({ code: 'timeout' });
    expect(settled).toBe(0);
    expect(await ask()).toMatchObject({ code: 'queue_full' });
    expect(settled).toBe(1);
    pair.hub.filter = (event): Buffer<ArrayBufferLike>[] => [event.payload];
    const [firstAnswer] = held;
    if (firstAnswer)
      pair.webEndpoint.deliver(pair.desktopKey.deviceId, firstAnswer);
    await waitFor(() => settled === 2, 'one late answer');
    const admitted = ask();
    await flush();
    desktop.close();
    pair.hub.disconnect(pair.desktopKey.deviceId);
    expect(await admitted).toBeInstanceOf(RpcClosedError);
    expect(settled).toBe(MAX_PENDING_RPC_REQUESTS + 2);
    expect(web.outstandingRequests).toBe(0);
  });

  const PRIVATE = 'private-provider-detail';
  const containing = (fields: object): unknown =>
    expect.objectContaining(fields);
  const failing = (message: string, operationFailure: object): RpcPublicError =>
    Object.assign(new RpcPublicError(message), { operationFailure });
  it.each<[string, () => Error, object, object]>([
    [
      'a known code',
      (): RpcPublicError =>
        new RpcPublicError(
          'Open it there.',
          'input.remote_pipeline_editor_refused',
        ),
      { code: 'input.remote_pipeline_editor_refused' },
      {
        appError: containing({
          code: 'input.remote_pipeline_editor_refused',
          recordedBy: 'main',
          copy: containing({
            title: 'The Pipeline Editor takes messages only on this computer.',
          }),
        }),
      },
    ],
    [
      'an unavailable background service',
      (): RpcPublicError =>
        new RpcPublicError(
          'Host text.',
          'external.background_service_unavailable',
        ),
      { code: 'external.background_service_unavailable' },
      {
        appError: containing({
          code: 'external.remote_background_service_unavailable',
          recordedBy: 'main',
        }),
      },
    ],
    [
      'an invented code',
      (): RpcPublicError => new RpcPublicError('Forged.', 'external.forged'),
      { code: 'external.forged' },
      {},
    ],
    [
      'only a message',
      (): RpcPublicError => new RpcPublicError('Legacy refusal.'),
      { code: undefined, operationFailure: undefined },
      {},
    ],
    [
      'private details',
      (): RpcPublicError =>
        failing('Safe refusal.', {
          status: 'unavailable',
          code: PRIVATE,
          effects: { diagnostic: PRIVATE },
          retry: { kind: 'after_refresh', resource: PRIVATE, delayMs: 12 },
        }),
      {},
      {
        operationFailure: {
          status: 'unavailable',
          retry: {
            kind: 'after_refresh',
            resource: PAIRED_SESSION_REFRESH_RESOURCE,
            delayMs: 12,
          },
          effects: 'unknown',
        },
      },
    ],
    [
      'a conflict to read again',
      (): RpcPublicError =>
        failing('Plan changed.', {
          status: 'conflict',
          code: PRIVATE,
          retry: { kind: 'after_refresh', resource: PRIVATE },
        }),
      {},
      {
        operationFailure: {
          status: 'conflict',
          retry: {
            kind: 'after_refresh',
            resource: PAIRED_SESSION_REFRESH_RESOURCE,
          },
          effects: 'unknown',
        },
      },
    ],
    [
      'a failure that must not be retried',
      (): RpcPublicError =>
        failing('Never refusal.', {
          status: 'unavailable',
          code: PRIVATE,
          retry: { kind: 'never' },
        }),
      {},
      {
        operationFailure: {
          status: 'unavailable',
          retry: { kind: 'never' },
          effects: 'unknown',
        },
      },
    ],
  ])(
    'passes on a refusal with %s without anything private',
    async (_name, refusal, remote, shown) => {
      jest
        .spyOn(appErrorRecording, 'reportMainAppError')
        .mockImplementation((value) => ({
          error: { ...AppErrorSchema.parse(value), recordedBy: 'main' },
          disposition: 'counted',
        }));
      const pair = await createPair();
      const session = await pair.web.connect({
        peerDeviceId: pair.desktopKey.deviceId,
        purpose: 'control',
        pinnedPeerPublicKey: pair.desktopKey.publicKey,
      });
      const handlers = {
        onRequest: (): Promise<unknown> => Promise.reject(refusal()),
        onEvent: ignore,
      };
      const peers = [
        new DesktopRpcPeer(
          await waitFor(() => pair.desktopIncoming[0], 'desktop session'),
          handlers,
        ),
        new RpcPeer(session, handlers),
      ];
      const { message } = refusal();
      for (const peer of peers) {
        const refused = await caught(peer.request('ask', {}));
        expect(refused).toMatchObject({ message, ...remote });
        expect(JSON.stringify(refused)).not.toContain(PRIVATE);
        if (peer instanceof DesktopRpcPeer)
          expect(
            JSON.parse(toIpcRejection('remote:call', refused).message),
          ).toEqual({ v: 1, legacy: `RpcRemoteError: ${message}`, ...shown });
      }
    },
  );
});

describe('the relay connection', () => {
  interface FakeSocket {
    url: string;
    protocols: string[];
    handlers: RelaySocketHandlers;
    sent: Array<string | Uint8Array>;
    closed: boolean;
  }

  async function relay(refusal?: Error): Promise<{
    scheduler: ManualScheduler;
    sockets: FakeSocket[];
    minted: string[];
    errors: string[];
    client: RelayClient;
    socket: (index: number) => FakeSocket;
    pass: (ms: number) => Promise<void>;
  }> {
    const scheduler = new ManualScheduler();
    const sockets: FakeSocket[] = [];
    const minted: string[] = [];
    const errors: string[] = [];
    const client = new RelayClient({
      kind: 'browser',
      scheduler,
      mintToken: (kind): Promise<DeviceRelayTokenResponse> => {
        const token = `token-${minted.length + 1}`;
        minted.push(`${kind}:${token}`);
        if (refusal) return Promise.reject(refusal);
        return Promise.resolve({
          token,
          relayUrl: 'wss://relay.example/ignored',
          expiresAt: new Date(scheduler.now() + 600_000).toISOString(),
        });
      },
      deviceInfo: (): {
        deviceId: string;
        name: string;
        platform: 'darwin';
        appVersion: string;
        publicKey: string;
        acceptsRemoteControl: false;
      } => ({
        deviceId: FIXED_DEVICE_ID,
        name: 'Browser',
        platform: 'darwin',
        appVersion: '1.0.0',
        publicKey: FIXED_PUBLIC_KEY,
        acceptsRemoteControl: false,
      }),
      createSocket: (url, protocols, handlers): RelaySocket => {
        const socket: FakeSocket = {
          url,
          protocols,
          handlers,
          sent: [],
          closed: false,
        };
        sockets.push(socket);
        return {
          bufferedAmount: 0,
          transmit: (data) => socket.sent.push(data),
          close: () => {
            socket.closed = true;
          },
        };
      },
      isRetryableTokenError: (): boolean => refusal === undefined,
      onRelayError: (code): number => errors.push(code),
    });
    cleanups.push(() => client.stop());
    client.start();
    await flush();
    return {
      scheduler,
      sockets,
      minted,
      errors,
      client,
      socket: (index) => {
        const socket = sockets[index];
        if (!socket) throw new Error(`No socket ${index}.`);
        return socket;
      },
      pass: async (ms) => {
        scheduler.advance(ms);
        await flush();
      },
    };
  }

  const HOST: DeviceRelayDeviceInfo = {
    deviceId: 'AAAAAAAAAAAAAAAAAAAAAA',
    name: 'Host',
    platform: 'darwin',
    kind: 'desktop',
    appVersion: '1.0.0',
    publicKey: FIXED_PUBLIC_KEY,
    acceptsRemoteControl: true,
  };
  const ready = (features: string[]): string =>
    JSON.stringify({
      type: 'ready',
      deviceId: FIXED_DEVICE_ID,
      peers: [HOST],
      features,
    });

  it('uses a new token for each connection and stops at a relay that cannot tell device kinds apart', async () => {
    const { client, socket, sockets, minted, pass } = await relay();
    const offline: string[] = [];
    client.onPeerOffline((deviceId) => offline.push(deviceId));
    const first = socket(0);
    expect([first.url, first.protocols]).toEqual([
      'wss://relay.example/v2/connect',
      [DEVICE_RELAY_SUBPROTOCOL, 'canopy-relay-token.token-1'],
    ]);
    first.handlers.onOpen();
    first.handlers.onText(ready([DEVICE_RELAY_FEATURE_DEVICE_KIND]));
    expect(JSON.parse(String(first.sent[0]))).toMatchObject({
      type: 'hello',
      device: { kind: 'browser', deviceId: FIXED_DEVICE_ID },
    });
    expect(client.connectionStatus).toBe('connected');
    expect(client.peers).toEqual([HOST]);
    const frame = new Uint8Array(20);
    expect(client.sendFrame(HOST.deviceId, frame)).toBe(true);
    first.handlers.onClose();
    expect(offline).toEqual([HOST.deviceId]);
    expect(client.sendFrame(HOST.deviceId, frame)).toBe(false);
    await pass(500);
    const second = socket(1);
    expect(second.protocols).toContain('canopy-relay-token.token-2');
    second.handlers.onOpen();
    second.handlers.onText(ready(['something-else']));
    expect(client.connectionStatus).toBe('unsupported');
    expect(client.lastError).toBeInstanceOf(RelayUnsupportedError);
    expect(second.closed).toBe(true);
    await pass(120_000);
    expect(sockets).toHaveLength(2);
    expect(minted).toEqual(['browser:token-1', 'browser:token-2']);
  });

  it('reports the account device limit and waits longest before retrying', async () => {
    const { client, socket, sockets, errors, pass } = await relay();
    socket(0).handlers.onOpen();
    socket(0).handlers.onText(
      JSON.stringify({
        type: 'error',
        code: 'too_many_devices',
        message: 'An account can connect at most 32 devices at once.',
      }),
    );
    socket(0).handlers.onClose();
    expect(errors).toEqual(['too_many_devices']);
    expect(client.connectionStatus).toBe('reconnecting');
    await pass(14_000);
    expect(sockets).toHaveLength(1);
    await pass(16_000);
    expect(sockets).toHaveLength(2);
  });

  it('retries a relay that never gets ready but not a refused account', async () => {
    const silent = await relay();
    await silent.pass(15_000);
    expect(silent.socket(0).closed).toBe(true);
    await silent.pass(1_000);
    expect(silent.sockets).toHaveLength(2);
    const refused = await relay(new Error('entitlement_denied'));
    expect(refused.client.connectionStatus).toBe('failed');
    expect(refused.client.lastError?.message).toBe('entitlement_denied');
    await refused.pass(120_000);
    expect(refused.sockets).toHaveLength(0);
    expect(refused.minted).toEqual(['browser:token-1']);
  });
});

describe('controlling and pairing with a desktop host', () => {
  const FEATURES = {
    controllerProfiles: true,
    pairingProof: true,
    hostedDelegation: true,
  };
  const Invoke = z.object({ channel: z.string(), args: z.array(z.unknown()) });

  interface Host {
    scheduler: ManualScheduler;
    hub: MemoryRelayHub;
    hostKey: DeviceKeyPair;
    controllerIdentity: DeviceIdentity;
    invokes: Array<z.infer<typeof Invoke>>;
    sends: unknown[];
    hellos: unknown[];
    revokes: { count: number };
    pairRequests: Array<{ params: unknown; transcript: Buffer; sas: string }>;
    peers: DesktopRpcPeer[];
    releases: Array<() => void>;
    connection: RemoteControllerConnection;
    statuses: string[];
    pair: (
      proofSecret?: Uint8Array,
      onShortAuthenticationString?: (code: string) => void,
    ) => ReturnType<typeof pairWithHost>;
  }

  async function desktopHost(
    options: {
      features?: HelloResult['features'];
      chatState?: unknown;
      servesPairHello?: boolean;
      pairingSecret?: Buffer;
      holdHello?: boolean;
      delegated?: boolean;
    } = {},
  ): Promise<Host> {
    const scheduler = new ManualScheduler();
    const hub = new MemoryRelayHub();
    const hostKey = generateDeviceKeyPair();
    const controllerIdentity = await generateDeviceIdentity();
    const invokes: Host['invokes'] = [];
    const sends: unknown[] = [];
    const hellos: unknown[] = [];
    const revokes = { count: 0 };
    const pairRequests: Host['pairRequests'] = [];
    const peers: DesktopRpcPeer[] = [];
    const releases: Array<() => void> = [];
    const statuses: string[] = [];
    const held = (): Promise<void> =>
      new Promise((resolve) => releases.push(resolve));
    const host = new DesktopSessionManager({
      transport: hub.endpoint(hostKey.deviceId),
      identity: (): DeviceKeyPair => hostKey,
      authorize: ({ purpose, initiatorKey }): SessionGrant | null =>
        purpose === 'pair' || initiatorKey === controllerIdentity.publicKey
          ? DESKTOP_GRANT
          : null,
      onIncomingSession: (session): void => {
        const control = session.purpose === 'control';
        const peer = new DesktopRpcPeer(session, {
          onEvent: (name, payload): number => sends.push([name, payload]),
          onRequest: async (method, params): Promise<unknown> => {
            if (
              method === 'session.hello' &&
              (control || options.servesPairHello)
            ) {
              hellos.push(params);
              if (options.holdHello) await held();
              return {
                name: 'Host',
                platform: 'darwin',
                appVersion: '9.9.9',
                version: { protocolVersion: 17, appVersion: '9.9.9' },
                ...(options.features ? { features: options.features } : {}),
              };
            }
            if (method === 'pair.request' && !control) {
              const { transcriptHash, shortAuthenticationString } =
                session.handshake;
              pairRequests.push({
                params,
                transcript: transcriptHash,
                sas: shortAuthenticationString,
              });
              return {
                approved:
                  !options.pairingSecret ||
                  z.looseObject({ proof: z.string() }).parse(params).proof ===
                    pairProof(options.pairingSecret, transcriptHash),
                name: 'Host',
                platform: 'darwin',
              };
            }
            if (method === 'pair.revoke' && control) {
              revokes.count += 1;
              setImmediate(() => peer.close('revoked'));
              return { revoked: true };
            }
            if (method === 'ipc.invoke' && control) {
              const call = Invoke.parse(params);
              invokes.push(call);
              if (call.channel === 'chat:get-state' && options.chatState)
                return options.chatState;
              if (call.channel === 'slow') await held();
              return call;
            }
            throw new RpcPublicError(`Unknown remote method ${method}.`);
          },
        });
        peers.push(peer);
      },
    });
    const sessions = new RemoteSessionManager({
      transport: hub.endpoint(controllerIdentity.deviceId),
      identity: (): DeviceIdentity => controllerIdentity,
      scheduler,
    });
    const controller: ControllerProfile = {
      kind: options.delegated ? 'hosted' : 'browser',
      version: { protocolVersion: 17, appVersion: '1.0.0' },
      minVersion: 17,
    };
    const connection = new RemoteControllerConnection({
      sessions,
      host: { deviceId: hostKey.deviceId, publicKey: hostKey.publicKey },
      controller,
      scheduler,
      onStatusChange: (status): number => statuses.push(status),
      onReconnected: (): number => statuses.push('back'),
      ...(options.delegated
        ? {
            delegation: await signHostedDelegation(
              await generateDeviceIdentity(),
              controllerIdentity.publicKey,
              scheduler.now() + 60_000,
            ),
          }
        : {}),
    });
    cleanups.push(
      () => host.dispose(),
      () => sessions.dispose(),
      () => connection.close(),
    );
    return {
      scheduler,
      hub,
      hostKey,
      controllerIdentity,
      invokes,
      sends,
      hellos,
      revokes,
      pairRequests,
      peers,
      releases,
      connection,
      statuses,
      pair: (proofSecret, onShortAuthenticationString) =>
        pairWithHost({
          sessions,
          hostDeviceId: hostKey.deviceId,
          controller,
          request: { name: 'Chrome on Mac', platform: 'darwin' },
          scheduler,
          ...(proofSecret ? { proofSecret } : {}),
          ...(onShortAuthenticationString
            ? { onShortAuthenticationString }
            : {}),
        }),
    };
  }

  const pairProof = (secret: Uint8Array, transcript: Uint8Array): string =>
    createHmac('sha256', secret)
      .update(Buffer.concat([Buffer.from(PAIR_PROOF_LABEL), transcript]))
      .digest('base64url');

  it('refuses an older host once, naming what it lacks', async () => {
    const { connection, hellos, invokes, scheduler } = await desktopHost();
    const refusal = await caught(connection.connect());
    expect(refusal).toBeInstanceOf(HostUnsupportedError);
    expect(refusal).toMatchObject({
      code: 'host_unsupported',
      missing: ['controllerProfiles'],
    });
    scheduler.advance(120_000);
    await flush();
    expect(hellos).toEqual([
      {
        version: { protocolVersion: 17, appVersion: '1.0.0' },
        controller: { kind: 'browser', minVersion: 17 },
        secretRequestSettleReason: true,
        codexPersistentEffort: true,
        expiries: true,
      },
    ]);
    expect(connection.status).toBe('error');
    await expect(
      connection.transport.invoke('projects:load'),
    ).rejects.toMatchObject({ code: 'not_connected' });
    expect(invokes).toEqual([]);
    const undelegated = await desktopHost({
      features: { ...FEATURES, hostedDelegation: false },
      delegated: true,
    });
    await expect(undelegated.connection.connect()).rejects.toMatchObject({
      missing: ['hostedDelegation'],
    });
  });

  it('keeps Persistent Codex commands from an older host but passes the same text to other agents', async () => {
    const { connection, invokes } = await desktopHost({
      features: FEATURES,
      chatState: {
        tabsFile: {
          tabs: [
            { id: 'claude', providerType: 'claude' },
            { id: 'codex', providerType: 'codex', executionHarness: 'codex' },
          ],
        },
      },
    });
    await connection.connect();
    const text = '/persistent Fix this';
    const type = 'chat.send_message';
    const scope = { projectId: 'project', worktreeId: 'task' };
    for (const [allowed, command] of [
      [false, { type, providerType: 'codex', text }],
      [
        false,
        {
          type: 'chat.patch_tab_settings',
          patch: { modelConfig: { thinkingLevel: 'persistent' } },
        },
      ],
      [false, { type, chatId: 'codex', text }],
      [true, { type, providerType: 'claude', text }],
      [true, { type, chatId: 'claude', text }],
      [true, { type, chatId: 'codex', text: 'An ordinary send' }],
    ] as const) {
      invokes.length = 0;
      const sent = await caught(
        connection.transport.invoke('chat:command', { ...scope, command }),
      );
      const commands = invokes.filter(
        ({ channel }) => channel === 'chat:command',
      );
      if (allowed)
        expect(commands).toEqual([
          { channel: 'chat:command', args: [{ ...scope, command }] },
        ]);
      else {
        expect(sent).toMatchObject({ code: 'remote_arguments_refused' });
        expect(commands).toEqual([]);
      }
    }
  });

  it('revokes its own pairing only on a host that supports it, even when the host hangs up at once', async () => {
    const old = await desktopHost({ features: FEATURES });
    await old.connection.connect();
    await expect(old.connection.revokeOwnPairing()).rejects.toMatchObject({
      code: 'host_unsupported',
      missing: ['pairRevoke'],
    });
    expect(old.revokes.count).toBe(0);
    const { connection, hub, hostKey, revokes, scheduler } = await desktopHost({
      features: { ...FEATURES, pairRevoke: true },
    });
    await connection.connect();
    const held: Buffer[] = [];
    hub.filter = (event): Buffer<ArrayBufferLike>[] => {
      if (event.from !== hostKey.deviceId) return [event.payload];
      held.push(event.payload);
      return event.payload[0] === 0x30 ? held.splice(0) : [];
    };
    await connection.revokeOwnPairing();
    expect(connection.status).toBe('idle');
    scheduler.advance(120_000);
    await flush();
    expect(revokes.count).toBe(1);
  });

  it('carries calls and pushes, reconnects without repeating a lost call, and stays away once ended', async () => {
    const { connection, invokes, sends, peers, releases, scheduler, statuses } =
      await desktopHost({ features: FEATURES });
    expect((await connection.connect()).features).toEqual(FEATURES);
    const { transport } = connection;
    expect(
      await transport.invoke('projects:load', { scope: 'all' }, 2),
    ).toEqual({ channel: 'projects:load', args: [{ scope: 'all' }, 2] });
    transport.send('chat:set-interest', { chatId: 'c1' });
    await waitFor(() => sends.length > 0, 'the send');
    expect(sends).toEqual([
      ['ipc.send', { channel: 'chat:set-interest', args: [{ chatId: 'c1' }] }],
    ]);
    const pushes: unknown[][] = [];
    const channel = 'chat:state-changed';
    const unsubscribe = transport.on(channel, (...args) => pushes.push(args));
    for (const push of [
      { channel, args: ['advisor-only'], surface: 'app-advisor' },
      { channel: 'other', args: [1] },
      { channel, args: [{ chatId: 'c1' }] },
    ])
      peers[0]?.notify('ipc.push', push);
    await waitFor(() => pushes.length > 0, 'the push');
    unsubscribe();
    peers[0]?.notify('ipc.push', { channel, args: ['after'] });
    await transport.invoke('projects:load');
    expect(pushes).toEqual([[{ chatId: 'c1' }]]);

    const slow = caught(transport.invoke('slow', 'mutation'));
    await waitFor(() => releases.length === 1, 'the slow call');
    peers[0]?.close('closed');
    expect(await slow).toMatchObject({
      name: 'RemoteTransportDisconnectedError',
      outcome: 'unknown',
    });
    scheduler.advance(2_000);
    await waitFor(() => statuses.includes('back'), 'the reconnect');
    expect(await transport.invoke('projects:load')).toEqual({
      channel: 'projects:load',
      args: [],
    });
    expect(invokes.filter((call) => call.channel === 'slow')).toHaveLength(1);

    peers[1]?.notify('session.ended', { reason: 'revoked' });
    await flush();
    peers[1]?.close('closed');
    await waitFor(() => connection.status === 'error', 'the end');
    expect(connection.error).toMatchObject({ code: 'session_ended' });
    scheduler.advance(120_000);
    await flush();
    expect(peers).toHaveLength(2);
  });

  describe('a call with a deadline', () => {
    const timed = (
      { connection, scheduler }: Host,
      expiresIn: number,
    ): { answer: Promise<unknown>; settled: jest.Mock } => {
      const settled = jest.fn();
      const answer = connection.transport.invokeWithDeadline?.('slow', [], {
        expiresAt: scheduler.now() + expiresIn,
        onSettled: settled,
      });
      if (!answer) throw new Error('The transport takes no deadlines.');
      return { answer: caught(answer), settled };
    };

    it('times out on time and never answers a later call with the late result', async () => {
      const host = await desktopHost({ features: FEATURES });
      const { connection, scheduler, releases } = host;
      await connection.connect();
      const first = timed(host, 20_000);
      await waitFor(() => releases.length === 1, 'the first call');
      scheduler.advance(19_999);
      expect(connection.pendingCalls).toBe(1);
      scheduler.advance(1);
      expect(await first.answer).toMatchObject({ code: 'timeout' });
      expect(connection.pendingCalls).toBe(0);
      expect(first.settled).not.toHaveBeenCalled();
      let answered = false;
      const second = connection.transport.invoke('slow', 'second');
      void second.then(() => (answered = true));
      await waitFor(() => releases.length === 2, 'the second call');
      releases[0]?.();
      await waitFor(() => first.settled.mock.calls.length, 'the late answer');
      expect(answered).toBe(false);
      releases[1]?.();
      expect(await second).toEqual({ channel: 'slow', args: ['second'] });
      const expired = timed(host, 0);
      expect(await expired.answer).toMatchObject({ code: 'timeout' });
      expect(expired.settled).toHaveBeenCalledTimes(1);
      expect(releases).toHaveLength(2);
      expect(first.settled).toHaveBeenCalledTimes(1);
      const closing = timed(host, 1_000);
      await waitFor((): boolean => releases.length === 3, 'the closing call');
      scheduler.advance(1_000);
      expect(await closing.answer).toMatchObject({ code: 'timeout' });
      expect(closing.settled).not.toHaveBeenCalled();
      connection.close();
      expect(closing.settled).toHaveBeenCalledTimes(1);
    });

    it('is never sent when the session opens too late or was never opened', async () => {
      const host = await desktopHost({ features: FEATURES, holdHello: true });
      const lone = timed(host, 5_000);
      expect(await lone.answer).toMatchObject({ code: 'not_connected' });
      expect(lone.settled).toHaveBeenCalledTimes(1);
      const connecting = host.connection.connect();
      await waitFor(() => host.releases.length === 1, 'the hello');
      const waiting = timed(host, 5_000);
      host.scheduler.advance(5_000);
      expect(await waiting.answer).toMatchObject({ code: 'timeout' });
      expect(waiting.settled).toHaveBeenCalledTimes(1);
      host.releases[0]?.();
      await connecting;
      await host.connection.transport.invoke('fast');
      expect(host.invokes.map((call) => call.channel)).toEqual(['fast']);
    });
  });

  it('pairs with the scanned secret or by comparing codes, and not with a wrong secret', async () => {
    const pairingSecret = randomBytes(32);
    const host = await desktopHost({
      features: FEATURES,
      servesPairHello: true,
      pairingSecret,
    });
    const shown: string[] = [];
    const paired = await host.pair(pairingSecret, (code) => shown.push(code));
    const seen = host.pairRequests[0];
    if (!seen) throw new Error('No pair request.');
    expect(paired).toMatchObject({
      approved: true,
      method: 'proof',
      hostPublicKey: host.hostKey.publicKey,
      hostName: 'Host',
      shortAuthenticationString: seen.sas,
    });
    expect(Buffer.from(paired.transcriptHash)).toEqual(seen.transcript);
    expect(seen.params).toEqual({
      kind: 'browser',
      name: 'Chrome on Mac',
      platform: 'darwin',
      proof: pairProof(pairingSecret, seen.transcript),
    });
    expect(shown).toEqual([seen.sas]);
    expect((await host.pair(randomBytes(32))).approved).toBe(false);

    const comparing = await desktopHost({
      features: FEATURES,
      servesPairHello: true,
    });
    const compared = await comparing.pair();
    expect(compared).toMatchObject({ approved: true, method: 'sas' });
    expect(comparing.pairRequests).toMatchObject([
      { sas: compared.shortAuthenticationString },
    ]);
    expect(comparing.pairRequests[0]?.params).not.toHaveProperty('proof');
  });

  it.each([
    [
      'says it cannot check one',
      { features: { ...FEATURES, pairingProof: false }, servesPairHello: true },
    ],
    ['answers no pairing hello', { features: FEATURES }],
  ])(
    'never sends a pairing proof to a host that %s',
    async (_name, options) => {
      const host = await desktopHost(options);
      await expect(host.pair(randomBytes(32))).rejects.toBeInstanceOf(
        HostUnsupportedError,
      );
      expect(host.pairRequests).toEqual([]);
    },
  );
});

describe('the reference a person quotes for a failure', () => {
  const REFERENCE = 'ERR-0123ABCD';
  const CHANNEL = 'mcp-servers:rewrite-refs';
  const FAILURE = {
    kind: 'unavailable',
    message: "Couldn't move every project and chat to the new MCP server.",
    code: 'core.catalog.mcpServer.rewriteIncomplete',
    retry: { kind: 'never' },
    referenceId: REFERENCE,
  } as const;
  const MISSING = {
    kind: 'not_found',
    message: "Couldn't find that folder.",
    retry: { kind: 'never' },
    referenceId: REFERENCE,
  } as const;

  function presented(thrown: unknown): {
    reported: AppError | undefined;
    rendered: AppError | undefined;
  } {
    const report = jest.spyOn(appErrorRecording, 'reportMainAppError');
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
    return {
      reported: AppErrorSchema.safeParse(report.mock.calls.at(-1)?.[0]).data,
      rendered: rendererAppErrors.resolveIpcAppError(restored),
    };
  }

  const routed = (
    daemon: CanopyClientError,
    operation: 'directory' | 'roots' = 'directory',
  ): CanopyOperationError =>
    normalizeDaemonFilesError(
      operation,
      normalizeDaemonFilesError(operation, daemon),
    );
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
  const missing = (): CanopyOperationError =>
    routed(new CanopyClientError(MISSING));
  const rootChanged = (): unknown =>
    thrownBy(
      rethrowLegacyFileIndexError,
      routed(
        new CanopyClientError({
          ...MISSING,
          code: 'worker.filesystem.roots.notFound',
          message: 'That root is gone.',
        }),
        'roots',
      ),
    );

  it.each<[string, () => unknown]>([
    [
      'a background service failure',
      (): CanopyClientError => new CanopyClientError(FAILURE),
    ],
    ['a Files refusal', missing],
    [
      'a file tree refusal',
      (): unknown => thrownBy(rethrowLegacyFileTreeError, missing()),
    ],
    ['a changed root', rootChanged],
    [
      'a file preview refusal',
      (): unknown => thrownBy(rethrowLegacyFileReadError, missing()),
    ],
  ])('stays the same from the service to the window: %s', (_name, thrown) => {
    const { reported, rendered } = presented(thrown());
    expect(reported?.referenceId).toBe(REFERENCE);
    expect(rendered).toMatchObject({
      referenceId: REFERENCE,
      code: reported?.code,
    });
  });

  it.each<[string, () => unknown]>([
    [
      'an in-process failure',
      (): CanopyOperationError => new CanopyOperationError(FAILURE),
    ],
    [
      'a lookalike error',
      (): Error =>
        Object.assign(new Error(FAILURE.message), { payload: FAILURE }),
    ],
    [
      'a malformed reference',
      (): CanopyClientError =>
        Object.defineProperty(new CanopyClientError(FAILURE), 'payload', {
          value: { ...FAILURE, referenceId: 'ERR-forged' },
        }),
    ],
    [
      'a forged carrier',
      (): Error =>
        Object.defineProperty(
          new Error(MISSING.message),
          Symbol.for('canopy.daemonClientError'),
          { value: new CanopyClientError(MISSING) },
        ),
    ],
  ])('is new for %s', (_name, thrown) => {
    const { reported, rendered } = presented(thrown());
    expect(reported?.referenceId).toMatch(NEW_REFERENCE);
    expect(reported?.referenceId).not.toBe(REFERENCE);
    expect(rendered?.referenceId).toBe(reported?.referenceId);
  });

  const shareReports = (): void => {
    jest
      .spyOn(appErrorRecording, 'reportMainAppError')
      .mockImplementation((value) => ({
        error: {
          ...AppErrorSchema.parse(value),
          referenceId: 'ERR-AAAAAAAA',
          recordedBy: 'main',
        },
        disposition: 'counted',
      }));
  };

  it('stays its own when matching failures share one report', () => {
    shareReports();
    expect(presented(new CanopyClientError(FAILURE)).rendered).toMatchObject({
      referenceId: REFERENCE,
      recordedBy: 'main',
    });
  });

  it('comes with what older file screens show: a changed root, a full disk, the local error, and no undeclared code', () => {
    expect(presented(rootChanged()).rendered).toMatchObject({
      code: 'external.state_changed',
    });
    const full = routed(
      new CanopyClientError({
        ...MISSING,
        kind: 'resource_exhausted',
        message: 'The disk is full.',
        details: { errno: 'ENOSPC' },
      }),
    );
    expect(thrownBy(rethrowLegacyFileTreeError, full)).toMatchObject({
      message: 'The disk is full.',
      code: 'ENOSPC',
    });
    const undeclared = routed(
      new CanopyClientError({ ...FAILURE, retry: { kind: 'same_request' } }),
    );
    expect(readIpcOperationFailure(undeclared)).toEqual({
      status: 'unavailable',
      retry: { kind: 'never' },
    });
    const cause = new Error('ENOENT: no such file or directory');
    const local = new CanopyOperationError(MISSING, cause);
    for (const rethrow of [
      rethrowLegacyFileTreeError,
      rethrowLegacyFileReadError,
    ]) {
      const thrown = thrownBy(rethrow, undeclared);
      expect(readIpcOperationFailure(thrown)).toBeUndefined();
      expect(JSON.stringify(presented(thrown))).not.toContain(FAILURE.code);
      expect(thrownBy(rethrow, local)).toBe(cause);
    }
    expect(JSON.stringify(presented(undeclared))).not.toContain(FAILURE.code);
  });

  const CODE = 'input.remote_pipeline_editor_refused';

  async function pairedDesktops(
    hostPeer: (session: DesktopSecureSession) => DesktopRpcPeer,
  ): Promise<DesktopRpcPeer> {
    const hub = new MemoryRelayHub();
    const hostKey = generateDeviceKeyPair();
    const controllerKey = generateDeviceKeyPair();
    const host = new DesktopSessionManager({
      transport: hub.endpoint(hostKey.deviceId),
      identity: (): DeviceKeyPair => hostKey,
      authorize: ({ initiatorKey }): SessionGrant | null =>
        initiatorKey === controllerKey.publicKey ? DESKTOP_GRANT : null,
      onIncomingSession: hostPeer,
    });
    const controller = new DesktopSessionManager({
      transport: hub.endpoint(controllerKey.deviceId),
      identity: (): DeviceKeyPair => controllerKey,
      authorize: (): null => null,
      onIncomingSession: ignore,
    });
    cleanups.push(
      () => host.dispose(),
      () => controller.dispose(),
    );
    const session = await controller.connect({
      peerDeviceId: hostKey.deviceId,
      purpose: 'control',
      pinnedPeerPublicKey: hostKey.publicKey,
    });
    return new DesktopRpcPeer(session, {
      onRequest: () => Promise.resolve(null),
      onEvent: ignore,
    });
  }

  const carriedAppError = (thrown: unknown): AppError | undefined =>
    z
      .object({ appError: AppErrorSchema })
      .parse(
        JSON.parse(toIpcRejection('remote-control:invoke', thrown).message),
      ).appError;

  type BridgeOptions = Parameters<
    typeof BridgeWindowModule.createBridgeWindow
  >[0];
  type InBridge = (
    bridge: BridgeWindowModule.HostBridge,
    failures: Map<string, string>,
    ask: (channel: string) => Promise<unknown>,
  ) => Promise<void>;
  async function throughBridge(
    run: InBridge,
    options: Partial<BridgeOptions> = {},
  ): Promise<void> {
    type Listener = (event: { sender: unknown }, ...args: unknown[]) => void;
    const mainListeners = new Map<string, Listener>();
    const pageListeners = new Map<string, Listener>();
    const failures = new Map<string, string>();
    const webContents = {
      id: 42,
      on: ignore,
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
            Promise.reject(
              new Error(
                `Error invoking remote method '${channel}': ${failures.get(channel)}`,
              ),
            ),
        },
        BrowserWindow: class {
          readonly webContents = webContents;
          readonly on = ignore;
          readonly destroy = ignore;
          isDestroyed(): boolean {
            return false;
          }
          loadURL(): Promise<void> {
            jest.requireActual('../../../preload/remote-bridge');
            return Promise.resolve();
          }
        },
      }));
      const { createBridgeWindow } = jest.requireActual<
        typeof BridgeWindowModule
      >('../host/bridge-window');
      const { RpcPeer: HostRpcPeer } = jest.requireActual<typeof RpcPeerModule>(
        '../transport/rpc-peer',
      );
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
      await run(bridge, failures, async (asked) => {
        const controller = await pairedDesktops(
          (session) =>
            new HostRpcPeer(session, {
              onRequest: (channel): Promise<unknown> =>
                bridge.invoke(channel, []),
              onEvent: ignore,
            }),
        );
        return controller.request(asked, {});
      });
    });
  }

  it("carries the other computer's reference and code through its bridge window, and drops an invented code", () =>
    throughBridge(async (bridge, failures, ask) => {
      const refusal = toIpcRejection(
        'pipelines:send',
        classifyError(new Error('refused'), CODE),
      );
      failures.set('pipelines:send', String(refusal));
      failures.set(
        'forged:call',
        `CanopyIpcAppError: ${JSON.stringify({
          v: 1,
          legacy: 'Forged.',
          appError: { code: 'external.forged' },
        })}`,
      );
      const shown = carriedAppError(await caught(ask('pipelines:send')));
      const { appError } = z
        .object({ appError: AppErrorSchema })
        .parse(JSON.parse(refusal.message));
      expect(appError.referenceId).toMatch(NEW_REFERENCE);
      expect(shown).toMatchObject({
        code: CODE,
        referenceId: appError.referenceId,
      });
      const forged = await caught(bridge.invoke('forged:call', []));
      expect(forged).toMatchObject({
        name: 'RpcPublicError',
        message: 'Forged.',
        code: undefined,
      });
    }));

  it.each([WorkspaceDeletionRefusedError, WorktreeArchiveRefusedError])(
    "shows a released host's reason for refusing to delete a project: %p",
    (Refusal) =>
      throughBridge(async (_bridge, failures, ask) => {
        const reason = 'This project holds the only copy of its archives.';
        const release = jest
          .spyOn(appErrorPolicy, 'ipcShowsRawErrorDetail')
          .mockReturnValue(false);
        try {
          failures.set(
            'project:delete',
            String(
              toIpcRejection(
                'project:delete',
                new Refusal('checkout-shared', reason),
              ),
            ),
          );
          const channel = 'remote-control:invoke';
          const refusal = toIpcRejection(
            channel,
            await caught(ask('project:delete')),
          );
          const restored = await caught(
            Promise.resolve().then(() =>
              preloadAppErrors.restoreIpcAppError(
                new Error(
                  `Error invoking remote method '${channel}': ${String(refusal)}`,
                ),
              ),
            ),
          );
          expect(projectDeletionRefusalMessage(restored)).toBe(reason);
        } finally {
          release.mockRestore();
        }
      }),
  );

  it("names a phone as the owner's device only while its pairing and account hold (CAN-11267)", async () => {
    const holds = { pairing: true, account: true };
    const owner = (): BridgeWindowModule.RemoteBridgeOwnerDevice | null =>
      jest
        .requireActual<typeof BridgeWindowModule>('../host/bridge-window')
        .remoteBridgeOwnerDevice({ id: 42 });
    const phone: Partial<BridgeOptions> = {
      controllerDeviceId: 'phone',
      controllerKind: 'mobile',
      isAuthorized: () => holds.pairing,
    };
    await throughBridge(
      (bridge) => {
        const device = owner();
        expect(device).toMatchObject({ kind: 'mobile', deviceId: 'phone' });
        for (const lost of ['pairing', 'account'] as const) {
          expect(device?.holds()).toBe(true);
          holds[lost] = false;
          expect([owner(), device?.holds()]).toEqual([null, false]);
          holds[lost] = true;
        }
        expect(device?.holds()).toBe(true);
        bridge.destroy();
        expect([owner(), device?.holds()]).toEqual([null, false]);
        return Promise.resolve();
      },
      { ...phone, isOwnerDevice: () => holds.account },
    );
    await throughBridge(() => {
      expect(owner()).toBeNull();
      return Promise.resolve();
    }, phone);
  });

  it("keeps the other computer's reference in a shared report, but not a malformed one", async () => {
    let referenceId: unknown;
    const controller = await pairedDesktops(
      (session) =>
        new DesktopRpcPeer(session, {
          onRequest: (): Promise<unknown> =>
            Promise.reject(
              Object.assign(new RpcPublicError('Open it there.', CODE), {
                referenceId,
              }),
            ),
          onEvent: ignore,
        }),
    );
    const shown = async (value: unknown): Promise<AppError | undefined> => {
      referenceId = value;
      return carriedAppError(await caught(controller.request('ask', {})));
    };
    for (const malformed of [
      'XYZ-0123ABCD',
      'ERR-0123abcd',
      'ERR-0123ABCDE',
      `ERR-${'A'.repeat(4_096)}`,
      42,
      { id: REFERENCE },
    ]) {
      const error = await shown(malformed);
      expect(error?.code).toBe(CODE);
      expect(error?.referenceId).toMatch(NEW_REFERENCE);
    }
    shareReports();
    expect(await shown(REFERENCE)).toMatchObject({
      code: CODE,
      referenceId: REFERENCE,
      recordedBy: 'main',
    });
  });
});

describe("the web client's calls to the other computer's background service", () => {
  const SEARCH = {
    scope: { chatId: 'chat-1' },
    fileRootId: 'project',
    query: '',
    mode: 'name',
  };
  const NO_MATCHES = {
    ok: true,
    result: { matches: [], nextCursor: null, truncated: false },
  };
  const Stamped = z.object({
    expiry: z.object({ at: z.number(), generation: z.number() }),
  });

  interface CoreHost {
    connection: RemoteControllerConnection;
    scheduler: ManualScheduler;
    searches: unknown[];
    directories: unknown[];
    controllerDeviceId: string;
    time: { wall: number; monotonic: number; resumes: number };
    local: { monotonic: number };
    alwaysWaking: boolean;
    onHostClock: Array<() => void>;
    onHostHello: () => void;
    onConnected: () => void;
    sent: () => string[];
    stamps: () => Array<{ at: number; generation: number }>;
    dropHost: () => void;
    dropHostDevice: () => void;
    search: (deadlineMs?: number) => Promise<unknown>;
  }

  type HostOptions = ConstructorParameters<
    typeof HostSessionModule.RemoteHostSession
  >[0];
  function hostModules(): Pick<typeof HostSessionModule, 'RemoteHostSession'> &
    Pick<typeof UploadsModule, 'RemoteUploadStore'> &
    Pick<typeof CoreAccessModule, 'createRemoteCoreAccess'> {
    const loaded: { modules?: ReturnType<typeof hostModules> } = {};
    jest.isolateModules(() => {
      jest.doMock('../../observability', () => ({
        getObservabilityService: (): { recordAppDiagnostic: () => void } => ({
          recordAppDiagnostic: ignore,
        }),
      }));
      loaded.modules = {
        ...jest.requireActual<typeof HostSessionModule>('../host/host-session'),
        ...jest.requireActual<typeof UploadsModule>('../host/uploads'),
        ...jest.requireActual<typeof CoreAccessModule>(
          '../host/remote-core-access',
        ),
      };
    });
    if (!loaded.modules) throw new Error('The host modules did not load.');
    return loaded.modules;
  }

  async function coreHost(
    kind: 'desktop' | 'browser' = 'browser',
    hostVersion: number = REMOTE_PROTOCOL_VERSION,
  ): Promise<CoreHost> {
    const scheduler = new ManualScheduler();
    const hub = new MemoryRelayHub();
    const hostKey = generateDeviceKeyPair();
    const identity = await generateDeviceIdentity();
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
            host.searches.push(params);
            return { matches: [], nextCursor: null, truncated: false };
          },
          'worker.filesystem.directory.list': (params, { caller }) => {
            host.directories.push({
              params,
              principalId: caller.principalId,
              grants: [...caller.grants],
            });
            return { entries: [] };
          },
        },
        instructions: {},
        streams: {},
      },
    });
    const { RemoteHostSession, RemoteUploadStore, createRemoteCoreAccess } =
      hostModules();
    const hostSessions: HostSessionModule.RemoteHostSession[] = [];
    const manager = new DesktopSessionManager({
      transport: hub.endpoint(hostKey.deviceId),
      identity: (): DeviceKeyPair => hostKey,
      authorize: ({ initiatorKey }): SessionGrant | null =>
        initiatorKey === identity.publicKey
          ? { ...DESKTOP_GRANT, kind, kindAuthenticated: kind === 'browser' }
          : null,
      onIncomingSession: (session): void => {
        hostSessions.push(
          new RemoteHostSession({
            session,
            kind,
            attributedDeviceId: session.peerDeviceId,
            createBridge: (): ReturnType<HostOptions['createBridge']> =>
              Promise.resolve({
                getChatInterest: () => undefined,
                window: null,
                invoke: () => Promise.resolve(null),
                post: ignore,
                onPush: () => ignore,
                onClosed: () => ignore,
                destroy: ignore,
              }),
            mainWindowPushes: { subscribe: (): (() => void) => ignore },
            uploads: new RemoteUploadStore(
              join(tmpdir(), 'portable-core-uploads'),
            ),
            readFile: (): Promise<{
              fileName: string;
              sizeBytes: number;
              modifiedAtMs: number;
              bytes: Uint8Array<ArrayBuffer>;
            }> => Promise.reject(new Error('no reads in this test')),
            disposition: (): 'tunnel' => 'tunnel',
            isAuthorized: (): true => true,
            version: {
              protocolVersion: hostVersion,
              appVersion: '9.9.9',
            },
            hello: (): { name: string; platform: 'darwin' } => {
              host.onHostHello();
              return { name: 'Host', platform: 'darwin' };
            },
            onClose: ignore,
            core: createRemoteCoreAccess(() => files),
            clock: {
              wall: (): number => {
                host.onHostClock.shift()?.();
                return host.time.wall;
              },
              monotonic: (): number => host.time.monotonic,
              resumes: (): number =>
                host.alwaysWaking
                  ? (host.time.resumes += 1)
                  : host.time.resumes,
            },
          }),
        );
      },
    });
    const sessions = new RemoteSessionManager({
      transport: hub.endpoint(identity.deviceId),
      identity: (): DeviceIdentity => identity,
      scheduler,
    });
    const connection = new RemoteControllerConnection({
      sessions,
      host: { deviceId: hostKey.deviceId, publicKey: hostKey.publicKey },
      controller: {
        ...webControllerProfile('browser', '1.0.0'),
        ...(kind === 'desktop'
          ? {
              kind,
              version: {
                protocolVersion: REMOTE_PROTOCOL_VERSION,
                appVersion: '1.0.0',
              },
              minVersion: REMOTE_PROTOCOL_VERSION,
            }
          : {}),
      },
      scheduler,
      onStatusChange: (status): void => {
        if (status === 'connected') host.onConnected();
      },
    });
    const request = jest.spyOn(RpcPeer.prototype, 'request');
    const names = new Map<string, string>([
      [REMOTE_METHODS.coreCall, 'call'],
      [REMOTE_METHODS.sessionClock, 'clock'],
    ]);
    const closeSessions = (): void => {
      for (const session of hostSessions) session.close('closed');
    };
    const host: CoreHost = {
      connection,
      scheduler,
      searches: [],
      directories: [],
      controllerDeviceId: identity.deviceId,
      time: { wall: 1_000_000, monotonic: 5_000, resumes: 0 },
      local: { monotonic: 50_000 },
      alwaysWaking: false,
      onHostClock: [],
      onHostHello: ignore,
      onConnected: ignore,
      sent: () =>
        request.mock.calls.flatMap(([method]) => names.get(method) ?? []),
      stamps: () =>
        request.mock.calls
          .filter(([method]) => method === REMOTE_METHODS.coreCall)
          .map(([, params]) => Stamped.parse(params).expiry),
      dropHost: closeSessions,
      dropHostDevice: () => hub.disconnect(hostKey.deviceId),
      search: (deadlineMs = 10_000) =>
        caught(
          connection.coreCall('worker.filesystem.search', 1, SEARCH, {
            deadlineMs,
          }),
        ),
    };
    jest
      .spyOn(performance, 'now')
      .mockImplementation(() => host.local.monotonic);
    cleanups.push(
      () => files.shutdown(),
      () => manager.dispose(),
      () => sessions.dispose(),
      closeSessions,
      () => connection.close(),
    );
    return host;
  }

  const unreadable = (): never => {
    throw new Error('The clock could not be read.');
  };
  const jump = (h: CoreHost): void => {
    const later = h.scheduler.now() + 5_000;
    jest.spyOn(h.scheduler, 'now').mockReturnValue(later);
  };
  const deviceSleeps = (h: CoreHost): void => h.scheduler.advance(3_000);
  const NOT_SENT = { name: 'RemoteSessionError', code: 'not_connected' };

  it.each(
    Array.from(
      {
        length:
          REMOTE_PROTOCOL_VERSION - WEB_CONTROLLER_MIN_PROTOCOL_VERSION + 1,
      },
      (_, i): number => WEB_CONTROLLER_MIN_PROTOCOL_VERSION + i,
    ),
  )(
    'connects a browser to desktop protocol %i',
    async (hostVersion): Promise<void> => {
      const h = await coreHost('browser', hostVersion);
      const hello = await h.connection.connect();
      expect(hello.version?.protocolVersion).toBe(hostVersion);
      expect(hello.clock).toBeDefined();
    },
  );
  it('refuses a desktop below the browser protocol floor', async (): Promise<void> => {
    const h = await coreHost(
      'browser',
      WEB_CONTROLLER_MIN_PROTOCOL_VERSION - 1,
    );
    await expect(h.connection.connect()).rejects.toMatchObject({
      code: 'host_unsupported',
      missing: ['protocolVersion'],
    });
    expect(h.sent()).toEqual([]);
  });

  it('rejects both the connection and unsent work on disconnect during hello', async (): Promise<void> => {
    const h = await coreHost();
    h.onHostHello = h.dropHost;
    const opening = expect(h.connection.connect()).rejects.toBeInstanceOf(
      Error,
    );
    expect(await h.search()).toMatchObject(NOT_SENT);
    await opening;
    expect(h.sent()).toEqual([]);
    expect(h.searches).toEqual([]);
  });
  const TOO_LATE = { ok: false, error: { kind: 'deadline_exceeded' } };
  const TIMED_OUT = { name: 'RpcRemoteError', code: 'timeout' };

  it.each<
    [
      string,
      {
        arrange?: (h: CoreHost) => void;
        connected?: (h: CoreHost) => void;
        opening?: (h: CoreHost) => void;
        deadlineMs?: number;
        answer: object;
        sent: string[];
        searches: number;
        next?: string[];
      },
    ]
  >([
    [
      'nothing interrupts it',
      { answer: NO_MATCHES, sent: ['call'], searches: 1 },
    ],
    [
      'this device slept',
      {
        connected: deviceSleeps,
        answer: NO_MATCHES,
        sent: ['clock', 'call'],
        searches: 1,
      },
    ],
    [
      'this device slept while connecting',
      {
        arrange: (h): void => {
          h.onHostHello = (): void => {
            h.onHostHello = ignore;
            deviceSleeps(h);
          };
        },
        connected: (h): void => {
          h.time.wall += 3_000;
          h.time.monotonic += 3_000;
        },
        deadlineMs: 1_000,
        answer: NO_MATCHES,
        sent: ['clock', 'call'],
        searches: 1,
      },
    ],
    [
      'this device slept during the clock read',
      {
        connected: (h): void => {
          deviceSleeps(h);
          h.onHostClock = [(): void => deviceSleeps(h)];
        },
        answer: NO_MATCHES,
        sent: ['clock', 'clock', 'call'],
        searches: 1,
      },
    ],
    [
      'the first refresh of a stale clock fails',
      {
        connected: (h): void => {
          h.time.resumes += 1;
          h.onHostClock = [ignore, unreadable];
        },
        answer: NO_MATCHES,
        sent: ['call', 'clock', 'clock', 'call'],
        searches: 1,
      },
    ],
    [
      'the first clock read uses up the budget',
      {
        connected: (h): void => {
          deviceSleeps(h);
          h.onHostClock = [
            (): void => {
              h.local.monotonic += 5_000;
              jump(h);
            },
          ];
        },
        deadlineMs: 1_000,
        answer: TOO_LATE,
        sent: ['clock'],
        searches: 0,
      },
    ],
    [
      'the other computer slept',
      {
        connected: (h): number => (h.time.resumes += 1),
        answer: NO_MATCHES,
        sent: ['call', 'clock', 'call'],
        searches: 1,
      },
    ],
    [
      'the other computer keeps sleeping',
      {
        connected: (h): boolean => (h.alwaysWaking = true),
        answer: { ok: false, error: { code: 'stale_clock' } },
        sent: ['call', 'clock', 'call'],
        searches: 0,
        next: ['clock', 'call'],
      },
    ],
    [
      'both clock reads fail',
      {
        connected: (h): void => {
          deviceSleeps(h);
          h.onHostClock = [unreadable, unreadable];
        },
        answer: TOO_LATE,
        sent: ['clock', 'clock'],
        searches: 0,
        next: ['clock', 'call'],
      },
    ],
    [
      'it arrived too late',
      {
        connected: (h): void => {
          h.time.wall += 3_000;
          h.time.monotonic += 3_000;
        },
        deadlineMs: 1_000,
        answer: { ok: false, error: { code: 'delivery_expired' } },
        sent: ['call'],
        searches: 0,
        next: ['clock', 'call'],
      },
    ],
    [
      'it has no time left',
      { deadlineMs: 0, answer: TOO_LATE, sent: [], searches: 0 },
    ],
    [
      'connecting used up its time',
      {
        opening: (h): number => (h.local.monotonic += 5_000),
        deadlineMs: 1_000,
        answer: TOO_LATE,
        sent: [],
        searches: 0,
      },
    ],
    [
      'a sleep used up its time before a resend',
      {
        connected: (h): void => {
          h.time.resumes += 1;
          h.onHostClock = [(): void => jump(h)];
        },
        deadlineMs: 1_000,
        answer: TIMED_OUT,
        sent: ['call'],
        searches: 0,
      },
    ],
    [
      'its answer came after the deadline',
      {
        connected: (h): (() => void)[] =>
          (h.onHostClock = [(): void => jump(h)]),
        deadlineMs: 1_000,
        answer: TIMED_OUT,
        sent: ['call'],
        searches: 1,
      },
    ],
    [
      'the session drops during the clock read',
      {
        connected: (h): void => {
          deviceSleeps(h);
          h.onHostClock = [h.dropHost];
        },
        answer: { name: 'RemoteTransportDisconnectedError' },
        sent: ['clock'],
        searches: 0,
      },
    ],
    [
      'the other computer goes offline as it connects',
      {
        arrange: (h): (() => void) => (h.onConnected = h.dropHostDevice),
        opening: ignore,
        answer: NOT_SENT,
        sent: [],
        searches: 0,
      },
    ],
    [
      'the connection is closed while it opens',
      {
        opening: (h): void => h.connection.close(),
        answer: NOT_SENT,
        sent: [],
        searches: 0,
      },
    ],
  ])(
    'runs a call at most once and says so when %s',
    async (
      _name,
      { arrange, connected, opening, deadlineMs, answer, sent, searches, next },
    ) => {
      const h = await coreHost();
      arrange?.(h);
      const connecting = caught(h.connection.connect());
      if (!opening) await connecting;
      connected?.(h);
      const call = h.search(deadlineMs);
      opening?.(h);
      await connecting;
      expect(await call).toMatchObject(answer);
      expect(h.sent()).toEqual(sent);
      expect(h.searches).toHaveLength(searches);
      const generations = h.stamps().map((stamp) => stamp.generation);
      expect(generations).toHaveLength(
        sent.filter((method): boolean => method === 'call').length,
      );
      expect(generations).toEqual(
        [...new Set(generations)].sort((a, b) => a - b),
      );
      if (next) {
        h.alwaysWaking = false;
        expect(await h.search(deadlineMs)).toMatchObject({ ok: true });
        expect(h.sent()).toEqual([...sent, ...next]);
      }
    },
  );

  it("states the deadline in the other computer's time", async () => {
    const h = await coreHost();
    const { clock } = await h.connection.connect();
    if (!clock) throw new Error('The host sent no session clock.');
    h.local.monotonic += 1_500;
    h.scheduler.advance(1_500);
    await h.search();
    expect(h.stamps()).toEqual([
      { generation: clock.generation, at: clock.reading + 11_500 },
    ]);
  });

  it('lists a folder as this device with only the read grant, and not over the old channel', async () => {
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

  it.each([
    ['browser', 'worker.filesystem.search', 2],
    ['browser', 'core.chat.list', 1],
    ['desktop', 'core.update.status.get', 1],
  ] as const)(
    'refuses a %s calling %s version %i without sending it',
    async (kind, operation, version) => {
      const h = await coreHost(kind);
      await h.connection.connect();
      expect(
        await h.connection.coreCall(operation, version, SEARCH, {
          deadlineMs: 10_000,
        }),
      ).toMatchObject({ ok: false, error: { kind: 'capability_unavailable' } });
      expect(h.sent()).toEqual([]);
    },
  );
});
