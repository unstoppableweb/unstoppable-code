import type {
  MigrationLaunchChannel,
  MigrationLinuxArtifact,
  MigrationLinuxDestinationEvidence,
  MigrationLinuxLauncherEvidence,
  MigrationLinuxProcessIdentity,
  MigrationPackageObservation,
  MigrationPlatformPeer,
  MigrationProcessIdentity,
  MigrationWindowsArtifact,
  MigrationWindowsDestinationEvidence,
  MigrationWindowsLauncherEvidence,
  MigrationWindowsProcessIdentity,
} from './migration-platform';

export interface MigrationProcessToken {
  readonly pid: number;
  readonly pidversion: number;
}

export interface MigrationCodeSigning {
  readonly teamId: string | null;
  readonly identifier: string;
  readonly buildId: string | null;
  readonly codeFlags: number;
  readonly cdhash: string;
}

export type MigrationPeerCapture =
  | {
      readonly kind: 'captured';
      readonly token: MigrationProcessToken;
      readonly codeToken: MigrationProcessToken;
      readonly signing: MigrationCodeSigning;
      readonly requirement: {
        readonly text: string;
        readonly satisfied: boolean;
      };
      readonly staticCheck: 'passed' | 'failed' | 'not-run';
    }
  | { readonly kind: 'peer-gone'; readonly errno: 'EINVAL' | 'ENOTCONN' }
  | { readonly kind: 'capture-failed' };

export interface MigrationDarwinLauncherEvidence {
  readonly os: 'darwin';
  readonly launched: boolean;
  readonly fd3: { readonly family: string; readonly type: string } | null;
  readonly fd3CloexecAtStartup: boolean;
  readonly startupParentPid: number;
  readonly captureParentPid: number;
  readonly peer: MigrationPeerCapture;
}

export interface MigrationDarwinDestinationEvidence {
  readonly os: 'darwin';
  readonly spawned: MigrationProcessToken & { readonly unreaped: boolean };
  readonly peer: MigrationPeerCapture;
}

export interface MigrationUnsupportedOsEvidence {
  readonly os: 'win32' | 'linux';
}

export type MigrationLauncherEvidence =
  | MigrationDarwinLauncherEvidence
  | MigrationWindowsLauncherEvidence
  | MigrationLinuxLauncherEvidence
  | MigrationUnsupportedOsEvidence;

export type MigrationDestinationEvidence =
  | MigrationDarwinDestinationEvidence
  | MigrationWindowsDestinationEvidence
  | MigrationLinuxDestinationEvidence
  | MigrationUnsupportedOsEvidence;

export const MIGRATION_SIGNING_PATTERNS = Object.freeze({
  cdhash: /^[0-9a-f]{40}$/,
  teamId: /^[A-Z0-9]{10}$/,
  identifier: /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/,
  buildId: /^[A-Za-z0-9._-]{1,128}$/,
});

const {
  cdhash: CDHASH,
  teamId: TEAM_ID,
  identifier: IDENTIFIER,
  buildId: BUILD_ID,
} = MIGRATION_SIGNING_PATTERNS;
const SOCKET_NAME = /^[A-Z][A-Z0-9_]{0,31}$/;
const MAX_REQUIREMENT_CHARS = 2048;
const MAX_IDENTIFIER_CHARS = 255;
const UINT32_MAX = 0xffff_ffff;

class MalformedEvidence extends Error {}

type Fields = Readonly<Record<string, unknown>>;

function plain(value: unknown): Fields {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new MalformedEvidence();
  return Object.fromEntries(Object.entries(value));
}

function exact(copy: Fields, keys: readonly string[]): Fields {
  const present = Object.keys(copy);
  if (
    present.length !== keys.length ||
    present.some((key) => !keys.includes(key))
  )
    throw new MalformedEvidence();
  return copy;
}

const fields = (value: unknown, keys: readonly string[]): Fields =>
  exact(plain(value), keys);

function integer(value: unknown, min: number, max: number): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < min ||
    value > max
  )
    throw new MalformedEvidence();
  return value;
}

function bool(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new MalformedEvidence();
  return value;
}

function text(value: unknown, pattern: RegExp, max = 256): string {
  if (typeof value !== 'string' || value.length > max || !pattern.test(value))
    throw new MalformedEvidence();
  return value;
}

function nullable<T>(value: unknown, read: (value: unknown) => T): T | null {
  return value === null ? null : read(value);
}

function oneOf<T extends string>(value: unknown, values: readonly T[]): T {
  const match = values.find((candidate) => candidate === value);
  if (match === undefined) throw new MalformedEvidence();
  return match;
}

function token(value: unknown): MigrationProcessToken {
  const copy = fields(value, ['pid', 'pidversion']);
  return Object.freeze({
    pid: integer(copy.pid, 1, UINT32_MAX),
    pidversion: integer(copy.pidversion, 0, UINT32_MAX),
  });
}

function signing(value: unknown): MigrationCodeSigning {
  const copy = fields(value, [
    'teamId',
    'identifier',
    'buildId',
    'codeFlags',
    'cdhash',
  ]);
  return Object.freeze({
    teamId: nullable(copy.teamId, (v) => text(v, TEAM_ID)),
    identifier: text(copy.identifier, IDENTIFIER, MAX_IDENTIFIER_CHARS),
    buildId: nullable(copy.buildId, (v) => text(v, BUILD_ID)),
    codeFlags: integer(copy.codeFlags, 0, UINT32_MAX),
    cdhash: text(copy.cdhash, CDHASH),
  });
}

function requirement(value: unknown): {
  readonly text: string;
  readonly satisfied: boolean;
} {
  const copy = fields(value, ['text', 'satisfied']);
  if (
    typeof copy.text !== 'string' ||
    copy.text.length === 0 ||
    copy.text.length > MAX_REQUIREMENT_CHARS
  )
    throw new MalformedEvidence();
  return Object.freeze({ text: copy.text, satisfied: bool(copy.satisfied) });
}

function peer(value: unknown): MigrationPeerCapture {
  const copy = plain(value);
  if (copy.kind === 'capture-failed') {
    exact(copy, ['kind']);
    return Object.freeze({ kind: 'capture-failed' });
  }
  if (copy.kind === 'peer-gone') {
    exact(copy, ['kind', 'errno']);
    return Object.freeze({
      kind: 'peer-gone',
      errno: oneOf(copy.errno, ['EINVAL', 'ENOTCONN'] as const),
    });
  }
  exact(copy, [
    'kind',
    'token',
    'codeToken',
    'signing',
    'requirement',
    'staticCheck',
  ]);
  if (copy.kind !== 'captured') throw new MalformedEvidence();
  return Object.freeze({
    kind: 'captured',
    token: token(copy.token),
    codeToken: token(copy.codeToken),
    signing: signing(copy.signing),
    requirement: requirement(copy.requirement),
    staticCheck: oneOf(copy.staticCheck, [
      'passed',
      'failed',
      'not-run',
    ] as const),
  });
}

function socket(
  value: unknown,
): { readonly family: string; readonly type: string } | null {
  return nullable(value, (v) => {
    const copy = fields(v, ['family', 'type']);
    return Object.freeze({
      family: text(copy.family, SOCKET_NAME),
      type: text(copy.type, SOCKET_NAME),
    });
  });
}

function unsupportedOs(copy: Fields): MigrationUnsupportedOsEvidence | null {
  const os = copy.os;
  if ((os !== 'win32' && os !== 'linux') || Object.keys(copy).length !== 1)
    return null;
  exact(copy, ['os']);
  return Object.freeze({ os });
}

function parse<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

export function readMigrationLauncherEvidence(
  value: unknown,
): MigrationLauncherEvidence | null {
  return parse((): MigrationLauncherEvidence => {
    const copy = plain(value);
    const other = unsupportedOs(copy);
    if (other !== null) return other;
    if (copy.os === 'win32') return windowsLauncher(copy);
    if (copy.os === 'linux') return linuxLauncher(copy);
    exact(copy, [
      'os',
      'launched',
      'fd3',
      'fd3CloexecAtStartup',
      'startupParentPid',
      'captureParentPid',
      'peer',
    ]);
    if (copy.os !== 'darwin') throw new MalformedEvidence();
    return Object.freeze({
      os: 'darwin',
      launched: bool(copy.launched),
      fd3: socket(copy.fd3),
      fd3CloexecAtStartup: bool(copy.fd3CloexecAtStartup),
      startupParentPid: integer(copy.startupParentPid, 1, UINT32_MAX),
      captureParentPid: integer(copy.captureParentPid, 1, UINT32_MAX),
      peer: peer(copy.peer),
    });
  });
}

export function readMigrationDestinationEvidence(
  value: unknown,
): MigrationDestinationEvidence | null {
  return parse((): MigrationDestinationEvidence => {
    const copy = plain(value);
    const other = unsupportedOs(copy);
    if (other !== null) return other;
    if (copy.os === 'win32') return windowsDestination(copy);
    if (copy.os === 'linux') return linuxDestination(copy);
    exact(copy, ['os', 'spawned', 'peer']);
    if (copy.os !== 'darwin') throw new MalformedEvidence();
    const spawned = fields(copy.spawned, ['pid', 'pidversion', 'unreaped']);
    return Object.freeze({
      os: 'darwin',
      spawned: Object.freeze({
        ...token({ pid: spawned.pid, pidversion: spawned.pidversion }),
        unreaped: bool(spawned.unreaped),
      }),
      peer: peer(copy.peer),
    });
  });
}

const SHA256 = /^sha256:[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const DECIMAL = /^(?:0|[1-9][0-9]*)$/;
const UINT64_MAX = 0xffff_ffff_ffff_ffffn;

function observationText(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 256 ||
    Array.from(value).some((char) => {
      const code = char.charCodeAt(0);
      return code < 32 || code === 127;
    })
  )
    throw new MalformedEvidence();
  return value;
}

function windowsIdentity(value: unknown): MigrationWindowsProcessIdentity {
  const copy = fields(value, ['os', 'pid', 'creationTime']);
  if (
    copy.os !== 'win32' ||
    typeof copy.creationTime !== 'bigint' ||
    copy.creationTime <= 0n ||
    copy.creationTime > UINT64_MAX
  )
    throw new MalformedEvidence();
  return Object.freeze({
    os: 'win32',
    pid: integer(copy.pid, 1, UINT32_MAX),
    creationTime: copy.creationTime,
  });
}

function linuxIdentity(value: unknown): MigrationLinuxProcessIdentity {
  const copy = fields(value, [
    'os',
    'pid',
    'bootId',
    'startTime',
    'continuity',
  ]);
  const startTime = text(copy.startTime, DECIMAL, 20);
  if (
    copy.os !== 'linux' ||
    BigInt(startTime) > UINT64_MAX ||
    copy.continuity !== 'process-instance'
  )
    throw new MalformedEvidence();
  return Object.freeze({
    os: 'linux',
    pid: integer(copy.pid, 1, UINT32_MAX),
    bootId: text(copy.bootId, UUID),
    startTime,
    continuity: 'process-instance',
  });
}

export function readMigrationProcessIdentity(
  value: unknown,
): MigrationProcessIdentity | null {
  return parse(() => {
    const copy = plain(value);
    if (copy.os === 'win32') return windowsIdentity(copy);
    if (copy.os === 'linux') return linuxIdentity(copy);
    exact(copy, ['os', 'pid', 'pidversion']);
    if (copy.os !== 'darwin') throw new MalformedEvidence();
    return Object.freeze({
      os: 'darwin',
      ...token({ pid: copy.pid, pidversion: copy.pidversion }),
    });
  });
}

function packageObservation(value: unknown): MigrationPackageObservation {
  const copy = fields(value, [
    'flavorId',
    'secureMode',
    'buildId',
    'packageDigest',
    'codeDigest',
    'nativeDigest',
    'updateEpoch',
  ]);
  return Object.freeze({
    flavorId: text(copy.flavorId, IDENTIFIER, MAX_IDENTIFIER_CHARS),
    secureMode: text(copy.secureMode, /^[a-z0-9][a-z0-9-]{0,31}$/),
    buildId: text(copy.buildId, BUILD_ID),
    packageDigest: text(copy.packageDigest, SHA256),
    codeDigest: text(copy.codeDigest, SHA256),
    nativeDigest: text(copy.nativeDigest, SHA256),
    updateEpoch: observationText(copy.updateEpoch),
  });
}

function windowsArtifact(value: unknown): MigrationWindowsArtifact {
  const copy = fields(value, [
    'executableDigest',
    'role',
    'signing',
    'package',
  ]);
  const signer = fields(copy.signing, [
    'publisher',
    'certificateDigest',
    'status',
  ]);
  return Object.freeze({
    executableDigest: text(copy.executableDigest, SHA256),
    role: oneOf(copy.role, ['electron-main', 'daemon', 'other'] as const),
    signing: Object.freeze({
      publisher: nullable(signer.publisher, observationText),
      certificateDigest: nullable(signer.certificateDigest, (v) =>
        text(v, SHA256),
      ),
      status: oneOf(signer.status, ['valid', 'invalid', 'unsigned'] as const),
    }),
    package: packageObservation(copy.package),
  });
}

function linuxArtifact(value: unknown): MigrationLinuxArtifact {
  const copy = fields(value, [
    'executableDigest',
    'role',
    'installedPackage',
    'package',
  ]);
  const installed = fields(copy.installedPackage, ['identity', 'status']);
  return Object.freeze({
    executableDigest: text(copy.executableDigest, SHA256),
    role: oneOf(copy.role, ['electron-main', 'daemon', 'other'] as const),
    installedPackage: Object.freeze({
      identity: nullable(installed.identity, observationText),
      status: oneOf(installed.status, [
        'verified',
        'invalid',
        'unavailable',
      ] as const),
    }),
    package: packageObservation(copy.package),
  });
}

function platformPeer<I, A>(
  value: unknown,
  identity: (value: unknown) => I,
  artifact: (value: unknown) => A,
): MigrationPlatformPeer<I, A> {
  const copy = plain(value);
  if (copy.kind === 'peer-gone' || copy.kind === 'capture-failed') {
    exact(copy, ['kind']);
    return Object.freeze({ kind: copy.kind });
  }
  exact(copy, ['kind', 'identity', 'artifact']);
  if (copy.kind !== 'captured') throw new MalformedEvidence();
  return Object.freeze({
    kind: 'captured',
    identity: identity(copy.identity),
    artifact: artifact(copy.artifact),
  });
}

function launchChannel<K extends string>(
  value: unknown,
  kind: K,
): MigrationLaunchChannel<K> {
  const copy = fields(value, ['kind', 'nonInheritable', 'processCustody']);
  if (copy.kind !== kind) throw new MalformedEvidence();
  return Object.freeze({
    kind,
    nonInheritable: bool(copy.nonInheritable),
    processCustody: oneOf(copy.processCustody, ['retained', 'lost'] as const),
  });
}

const LAUNCHER_FIELDS = [
  'os',
  'launched',
  'channel',
  'startupParent',
  'captureParent',
  'peer',
];

function windowsLauncher(copy: Fields): MigrationWindowsLauncherEvidence {
  exact(copy, LAUNCHER_FIELDS);
  return Object.freeze({
    os: 'win32',
    launched: bool(copy.launched),
    channel: launchChannel(copy.channel, 'named-pipe'),
    startupParent: windowsIdentity(copy.startupParent),
    captureParent: windowsIdentity(copy.captureParent),
    peer: platformPeer(copy.peer, windowsIdentity, windowsArtifact),
  });
}

function linuxLauncher(copy: Fields): MigrationLinuxLauncherEvidence {
  exact(copy, LAUNCHER_FIELDS);
  const channel = fields(copy.channel, [
    'kind',
    'nonInheritable',
    'processCustody',
    'peerPidfd',
  ]);
  const { peerPidfd, ...custody } = channel;
  return Object.freeze({
    os: 'linux',
    launched: bool(copy.launched),
    channel: Object.freeze({
      ...launchChannel(custody, 'socketpair'),
      peerPidfd: oneOf(peerPidfd, ['held', 'lost', 'unavailable'] as const),
    }),
    startupParent: linuxIdentity(copy.startupParent),
    captureParent: linuxIdentity(copy.captureParent),
    peer: platformPeer(copy.peer, linuxIdentity, linuxArtifact),
  });
}

function spawned<I>(
  value: unknown,
  keys: readonly string[],
  identity: (value: unknown) => I,
): I & { readonly unreaped: boolean } {
  const copy = fields(value, [...keys, 'unreaped']);
  const { unreaped, ...process } = copy;
  return Object.freeze({ ...identity(process), unreaped: bool(unreaped) });
}

function windowsDestination(copy: Fields): MigrationWindowsDestinationEvidence {
  exact(copy, ['os', 'spawned', 'peer']);
  return Object.freeze({
    os: 'win32',
    spawned: spawned(
      copy.spawned,
      ['os', 'pid', 'creationTime'],
      windowsIdentity,
    ),
    peer: platformPeer(copy.peer, windowsIdentity, windowsArtifact),
  });
}

function linuxDestination(copy: Fields): MigrationLinuxDestinationEvidence {
  exact(copy, ['os', 'spawned', 'peer']);
  return Object.freeze({
    os: 'linux',
    spawned: spawned(
      copy.spawned,
      ['os', 'pid', 'bootId', 'startTime', 'continuity'],
      linuxIdentity,
    ),
    peer: platformPeer(copy.peer, linuxIdentity, linuxArtifact),
  });
}

export interface MigrationEvidenceEntry {
  readonly evidence: MigrationLauncherEvidence | null;
}

export interface MigrationEvidenceStore {
  attach(capture: unknown): object;
  lookup(handle: object): MigrationEvidenceEntry | null;
  retire(handle: object): void;
}

export function createMigrationEvidenceStore(): MigrationEvidenceStore {
  const entries = new WeakMap<object, MigrationEvidenceEntry>();
  return Object.freeze({
    attach(capture: unknown): object {
      const handle = {};
      Reflect.setPrototypeOf(handle, null);
      Object.freeze(handle);
      entries.set(
        handle,
        Object.freeze({ evidence: readMigrationLauncherEvidence(capture) }),
      );
      return handle;
    },
    lookup: (handle: object): MigrationEvidenceEntry | null =>
      entries.get(handle) ?? null,
    retire(handle: object): void {
      entries.delete(handle);
    },
  });
}
