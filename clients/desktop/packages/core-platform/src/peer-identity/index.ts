import path from 'node:path';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  type ByteChannel,
  type ChannelPeer,
  channelPeer,
  createPolledChannel,
  type OwnedChildChannel,
} from '../supervision/owned-child';
import {
  sealedDaemonResource,
  teamIdentifierRequirement,
  teamRequirement,
} from './static-requirements';

export const PEER_IDENTITY_FILE = 'core-peer-identity.node';

export type PeerIdentityErrorCode =
  | 'capability_unavailable'
  | 'invalid_argument'
  | 'failed_precondition'
  | 'unavailable';

export class PeerIdentityError extends Error {
  override readonly name = 'PeerIdentityError';
  readonly code: PeerIdentityErrorCode;

  constructor(code: PeerIdentityErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export type PeerRefusalReason =
  | 'no_channel'
  | 'wrong_channel_type'
  | 'reparented'
  | 'no_frame'
  | 'not_connected'
  | 'not_running'
  | 'pid_mismatch'
  | 'pidversion_changed'
  | 'code_unavailable'
  | 'requirement_unsatisfied'
  | 'runtime_missing';

const REFUSALS: readonly PeerRefusalReason[] = [
  'no_channel',
  'wrong_channel_type',
  'reparented',
  'no_frame',
  'not_connected',
  'not_running',
  'pid_mismatch',
  'pidversion_changed',
  'code_unavailable',
  'requirement_unsatisfied',
  'runtime_missing',
];

const ISSUED: unique symbol = Symbol('peer-identity requirement');

interface CodeRequirement<Role extends PeerEvidence['role']> {
  readonly [ISSUED]: Role;
  readonly role: Role;
  readonly text: string;
}

export type LauncherRequirement = CodeRequirement<'launcher'>;

export type DaemonRequirement = CodeRequirement<'daemon'>;

export interface LauncherIdentity {
  readonly team: string;
  readonly identifier: string;
  readonly buildId: string;
}

export type DaemonBuildBinding =
  | {
      readonly kind: 'entitlement';
      readonly key: string;
      readonly value: string;
    }
  | { readonly kind: 'cdhash'; readonly cdhash: string };

export interface DaemonIdentity {
  readonly team: string;
  readonly identifier: string;
  readonly build: DaemonBuildBinding;
}

export interface PeerEvidence {
  readonly role: 'launcher' | 'daemon';
  readonly pid: number;
  readonly pidversion: number;
}

export type EvidenceCapture =
  | { readonly ok: true; readonly evidence: PeerEvidence }
  | { readonly ok: false; readonly reason: PeerRefusalReason };

export type LauncherChannel = ByteChannel;

export type StaticCdhashRead =
  | { readonly ok: true; readonly cdhash: string }
  | {
      readonly ok: false;
      readonly reason: 'requirement' | 'seal' | 'unavailable';
      readonly status?: number;
    };

export type LauncherChannelClaim =
  | { readonly ok: true; readonly channel: LauncherChannel }
  | { readonly ok: false; readonly reason: PeerRefusalReason };

export interface PeerIdentityServices {
  claimLauncherChannel(): LauncherChannelClaim;
  captureLauncherEvidence(
    channel: LauncherChannel,
    requirement: LauncherRequirement,
  ): EvidenceCapture;
  captureDaemonEvidence(
    channel: OwnedChildChannel,
    requirement: DaemonRequirement,
  ): EvidenceCapture;
  readStaticCdhash(
    file: string,
    identity: { readonly team: string; readonly identifier: string },
  ): StaticCdhashRead;
  readSealedDaemonCdhash(
    app: string,
    identity: { readonly team: string; readonly identifier: string },
  ): StaticCdhashRead;
}

const UNSUPPORTED = 'Peer identity is unavailable on this host.';
const INVALID = 'Peer identity request is invalid.';
const CAPTURED = 'Peer evidence was already captured for this channel.';
const CLAIMED = 'Launcher channel was already claimed.';
const CLOSED = 'Launcher channel is closed.';
const BUSY = 'Launcher channel is already in use.';

const fail = (
  code: PeerIdentityErrorCode,
  message: string,
): PeerIdentityError => new PeerIdentityError(code, message);

const TEAM = /^[A-Z0-9]{10}$/;
const IDENTIFIER = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,253}[A-Za-z0-9])?$/;
const VALUE = /^[A-Za-z0-9._-]{1,128}$/;
const CDHASH = /^[0-9a-f]{40}$/;

const issued = new WeakMap<object, PeerEvidence['role']>();

function requirement<Role extends PeerEvidence['role']>(
  role: Role,
  team: string,
  identifier: string,
  binding: string,
  compact = false,
): CodeRequirement<Role> {
  if (!TEAM.test(team) || !IDENTIFIER.test(identifier))
    throw fail('invalid_argument', INVALID);
  const value: CodeRequirement<Role> = Object.freeze({
    [ISSUED]: role,
    role,
    text: `anchor apple generic and certificate leaf[subject.OU]${compact ? '=' : ' = '}"${team}" and identifier "${identifier}" and ${binding}`,
  });
  issued.set(value, role);
  return value;
}

function cdhashBinding(cdhash: unknown): string {
  const lower = typeof cdhash === 'string' ? cdhash.toLowerCase() : '';
  if (!CDHASH.test(lower)) throw fail('invalid_argument', INVALID);
  return `cdhash H"${lower}"`;
}

export function launcherRequirement(
  identity: LauncherIdentity,
  compact = false,
): LauncherRequirement {
  const { team, identifier, buildId } = identity;
  if (typeof buildId !== 'string' || !VALUE.test(buildId))
    throw fail('invalid_argument', INVALID);
  return requirement(
    'launcher',
    team,
    identifier,
    `info[CanopyBuildId]${compact ? '=' : ' = '}"${buildId}"`,
    compact,
  );
}

export function daemonRequirement(
  identity: DaemonIdentity,
  compact = false,
): DaemonRequirement {
  const { team, identifier, build } = identity;
  if (build.kind === 'entitlement') {
    if (!IDENTIFIER.test(build.key) || !VALUE.test(build.value))
      throw fail('invalid_argument', INVALID);
    return requirement(
      'daemon',
      team,
      identifier,
      `entitlement["${build.key}"] = "${build.value}"`,
      compact,
    );
  }
  return requirement(
    'daemon',
    team,
    identifier,
    cdhashBinding(build.cdhash),
    compact,
  );
}

interface PeerIdentityNative {
  claimLauncherChannel(): unknown;
  channelRead(handle: object, max: number): unknown;
  channelWrite(handle: object, bytes: Uint8Array): unknown;
  channelClose(handle: object): unknown;
  launcherEvidence(handle: object, requirement: string): unknown;
  checkGuest(token: Buffer, requirement: string): unknown;
  captureGuest?(token: Buffer, requirement: string): unknown;
  staticCdhash?(file: string, requirement: string): unknown;
  sealedDaemonCdhash?(
    app: string,
    resource: string,
    appRequirement: string,
    daemonRequirement: string,
  ): unknown;
}

const METHODS = [
  'claimLauncherChannel',
  'channelRead',
  'channelWrite',
  'channelClose',
  'launcherEvidence',
  'checkGuest',
];

const field = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null
    ? Object.getOwnPropertyDescriptor(value, key)?.value
    : undefined;

function isNative(value: unknown): value is PeerIdentityNative {
  return METHODS.every((method) => typeof field(value, method) === 'function');
}

function loadNative(file: string): PeerIdentityNative {
  const module = { exports: {} };
  if (!path.isAbsolute(file)) throw fail('capability_unavailable', UNSUPPORTED);
  try {
    process.dlopen(module, file);
  } catch {
    throw fail('capability_unavailable', UNSUPPORTED);
  }
  if (!isNative(module.exports))
    throw fail('capability_unavailable', UNSUPPORTED);
  return module.exports;
}

const NATIVE_ERRORS: Readonly<
  Record<string, readonly [PeerIdentityErrorCode, string]>
> = {
  ERR_PEER_IDENTITY_ARGUMENT: ['invalid_argument', INVALID],
  ERR_PEER_IDENTITY_CLAIMED: ['failed_precondition', CLAIMED],
  ERR_PEER_IDENTITY_CHANNEL: ['unavailable', CLOSED],
};

function mapError(error: unknown): PeerIdentityError {
  const code = field(error, 'code');
  const mapped = typeof code === 'string' ? NATIVE_ERRORS[code] : undefined;
  return fail(...(mapped ?? ['unavailable', UNSUPPORTED]));
}

function call(run: () => unknown): unknown {
  try {
    return run();
  } catch (error) {
    throw mapError(error);
  }
}

function refusal(value: unknown): PeerRefusalReason | undefined {
  if (field(value, 'state') !== 'refused') return undefined;
  const reason = field(value, 'reason');
  const known = REFUSALS.find((item) => item === reason);
  if (!known) throw fail('unavailable', UNSUPPORTED);
  return known;
}

function staticRead(result: unknown): StaticCdhashRead {
  const cdhash = field(result, 'cdhash');
  if (
    field(result, 'state') === 'satisfied' &&
    typeof cdhash === 'string' &&
    CDHASH.test(cdhash)
  )
    return { ok: true, cdhash };
  const reason = field(result, 'reason');
  const status = field(result, 'status');
  return {
    ok: false,
    reason:
      reason === 'requirement' || reason === 'seal' ? reason : 'unavailable',
    ...(integer(status) && status !== 0 && { status }),
  };
}

const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);

const evidence = new WeakMap<ByteChannel, PeerEvidence>();
const attempted = new WeakSet<ByteChannel>();
const captures = new WeakMap<ByteChannel, unknown>();

export function peerCaptureFor(channel: ByteChannel): unknown {
  return captures.get(channel);
}

export function peerEvidenceFor(
  channel: ByteChannel,
): PeerEvidence | undefined {
  return evidence.get(channel);
}

function requirementText(value: unknown, role: PeerEvidence['role']): string {
  if (typeof value !== 'object' || value === null || issued.get(value) !== role)
    throw fail('invalid_argument', INVALID);
  const text = field(value, 'text');
  if (typeof text !== 'string') throw fail('invalid_argument', INVALID);
  return text;
}

function spend(channel: ByteChannel): void {
  if (attempted.has(channel)) throw fail('failed_precondition', CAPTURED);
  attempted.add(channel);
}

function accept(
  channel: ByteChannel,
  role: PeerEvidence['role'],
  pid: unknown,
  pidversion: unknown,
): EvidenceCapture {
  if (!integer(pid) || pid <= 1 || !integer(pidversion))
    throw fail('unavailable', UNSUPPORTED);
  const accepted: PeerEvidence = Object.freeze({ role, pid, pidversion });
  evidence.set(channel, accepted);
  return { ok: true, evidence: accepted };
}

export function createPeerIdentityServices(options: {
  readonly os: PlatformOperatingSystem;
  readonly nativePath: string;
}): PeerIdentityServices {
  const { os, nativePath } = options;
  let native: PeerIdentityNative | undefined;
  const handles = new WeakMap<LauncherChannel, object>();
  const load = (): PeerIdentityNative => {
    if (os !== 'darwin') throw fail('capability_unavailable', UNSUPPORTED);
    return (native ??= loadNative(nativePath));
  };

  const services: PeerIdentityServices = {
    claimLauncherChannel() {
      const loaded = load();
      const result = call(() => loaded.claimLauncherChannel());
      const reason = refusal(result);
      if (reason) return { ok: false, reason };
      const handle = field(result, 'handle');
      if (
        field(result, 'state') !== 'channel' ||
        typeof handle !== 'object' ||
        handle === null
      )
        throw fail('unavailable', UNSUPPORTED);
      const channel = createPolledChannel(
        {
          read: (max) => loaded.channelRead(handle, max),
          write: (bytes) => loaded.channelWrite(handle, bytes),
          close: () => loaded.channelClose(handle),
        },
        {
          closed: () => fail('unavailable', CLOSED),
          busy: () => fail('failed_precondition', BUSY),
        },
      );
      handles.set(channel, handle);
      return { ok: true, channel };
    },
    captureLauncherEvidence(channel, required) {
      const loaded = load();
      const handle = handles.get(channel);
      if (!handle) throw fail('invalid_argument', INVALID);
      const text = requirementText(required, 'launcher');
      spend(channel);
      let result: unknown;
      try {
        result = loaded.launcherEvidence(handle, text);
      } catch (error) {
        if (field(error, 'code') === 'ERR_PEER_IDENTITY_CHANNEL')
          return { ok: false, reason: 'not_connected' };
        throw mapError(error);
      }
      const reason = refusal(result);
      if (reason) return { ok: false, reason };
      if (field(result, 'state') !== 'launcher')
        throw fail('unavailable', UNSUPPORTED);
      captures.set(channel, field(result, 'capture'));
      return accept(
        channel,
        'launcher',
        field(result, 'pid'),
        field(result, 'pidversion'),
      );
    },
    readStaticCdhash(file, { team, identifier }) {
      if (
        !path.isAbsolute(file) ||
        !TEAM.test(team) ||
        !IDENTIFIER.test(identifier)
      )
        throw fail('invalid_argument', INVALID);
      const loaded = load();
      return staticRead(
        call(() =>
          loaded.staticCdhash?.(
            file,
            teamIdentifierRequirement(team, identifier),
          ),
        ),
      );
    },
    readSealedDaemonCdhash(app, { team, identifier }) {
      if (
        !path.isAbsolute(app) ||
        path.normalize(app) !== app ||
        !app.endsWith('.app') ||
        !TEAM.test(team) ||
        !IDENTIFIER.test(identifier)
      )
        throw fail('invalid_argument', INVALID);
      const loaded = load();
      return staticRead(
        call(() =>
          loaded.sealedDaemonCdhash?.(
            app,
            sealedDaemonResource(identifier),
            teamRequirement(team),
            teamIdentifierRequirement(team, identifier),
          ),
        ),
      );
    },
    captureDaemonEvidence(channel, required) {
      const loaded = load();
      const text = requirementText(required, 'daemon');
      let peer: ChannelPeer | undefined;
      try {
        peer = channelPeer(channel);
      } catch (error) {
        if (field(error, 'code') === 'invalid_argument')
          throw fail('invalid_argument', INVALID);
      }
      spend(channel);
      if (!peer) throw fail('unavailable', UNSUPPORTED);
      if (peer.state === 'refused') return { ok: false, reason: peer.reason };
      const result = call(() =>
        loaded.captureGuest
          ? loaded.captureGuest(peer.token, text)
          : loaded.checkGuest(peer.token, text),
      );
      const reason = refusal(result);
      if (reason) return { ok: false, reason };
      if (field(result, 'state') !== 'satisfied')
        throw fail('unavailable', UNSUPPORTED);
      captures.set(channel, {
        os: 'darwin',
        spawned: { pid: peer.pid, pidversion: peer.pidversion, unreaped: true },
        peer: field(result, 'capture'),
      });
      return accept(channel, 'daemon', peer.pid, peer.pidversion);
    },
  };
  return Object.freeze(services);
}
