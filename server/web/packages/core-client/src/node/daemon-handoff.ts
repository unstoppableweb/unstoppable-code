import { CANOPY_CLIENT_PROTOCOL_VERSIONS, CanopyClientError } from '../errors';
import type { CanopyEffectiveManifest } from '../types';
import type {
  CanopyDaemonProcessInspector,
  CanopyRuntimeDescriptor,
  CanopyRuntimeDescriptorSource,
} from './daemon-ports';
import {
  canopyDaemonRefusalError,
  canopyLaunchStepDetails,
} from './daemon-refusal';
import {
  classifyCanopyDescriptor,
  type CanopyDescriptorState,
} from './descriptor';
import {
  canopyConnectError,
  validateCanopyTimeout,
  type CanopyClientEndpoint,
} from './endpoint';
import { Deadline, fixed, ignore, typed } from './launch-deadline';

export { isOlderCanopyBuild } from '@canopy/core-transport';

export const CANOPY_DAEMON_W5_HOST_CHECK = 'core.daemon.w5-commit-log';
const WRITER_UNAVAILABLE = 'writer_unavailable';

export interface CanopyDaemonCapabilityInput {
  readonly required: Readonly<Record<string, { readonly version: number }>>;
  readonly manifest: Pick<CanopyEffectiveManifest, 'has'>;
  readonly operations: readonly {
    readonly name: string;
    readonly version: number;
    readonly available: boolean;
  }[];
  readonly checks?: readonly {
    readonly name: string;
    readonly status: 'pass' | 'warn' | 'fail';
    readonly [extension: string]: unknown;
  }[];
  readonly awaited?: Readonly<Record<string, { readonly version: number }>>;
}

export type CanopyDaemonCapability =
  | { readonly kind: 'accept' }
  | { readonly kind: 'wait'; readonly afterWait?: 'accept' }
  | {
      readonly kind: 'refuse';
      readonly refusal: 'writer_held' | 'version_skew';
    };

function servesAll(
  input: CanopyDaemonCapabilityInput,
  wanted: readonly (readonly [string, { readonly version: number }])[],
): boolean {
  return wanted.every(
    ([name, { version }]) =>
      input.manifest.has('operations', name) &&
      input.operations.some(
        (op) => op.name === name && op.available && op.version === version,
      ),
  );
}

export function classifyCanopyDaemonCapability(
  input: CanopyDaemonCapabilityInput,
): CanopyDaemonCapability {
  const required = Object.entries(input.required);
  if (required.length === 0)
    throw canopyConnectError(
      'invalid_argument',
      'At least one required operation is needed.',
    );
  const served = required.filter(([name]) =>
    input.manifest.has('operations', name),
  );
  if (served.length === 0) {
    const w5 = input.checks?.find(
      (c) => c.name === CANOPY_DAEMON_W5_HOST_CHECK,
    );
    return w5 && w5.status !== 'pass' && w5.reason === WRITER_UNAVAILABLE
      ? { kind: 'refuse', refusal: 'writer_held' }
      : { kind: 'wait' };
  }
  const skew: CanopyDaemonCapability = {
    kind: 'refuse',
    refusal: 'version_skew',
  };
  if (served.length < required.length) return skew;
  if (!servesAll(input, required)) return skew;
  return servesAll(input, Object.entries(input.awaited ?? {}))
    ? { kind: 'accept' }
    : { kind: 'wait', afterWait: 'accept' };
}

export function isAnotherCanopyBuild(
  daemonBuildVersion: string,
  appBuildVersion: string | undefined,
): boolean {
  if (appBuildVersion === undefined || appBuildVersion.trim() === '')
    return false;
  return daemonBuildVersion !== appBuildVersion;
}

interface DiscoveryPorts {
  readonly descriptor: CanopyRuntimeDescriptorSource;
  readonly supervisor: CanopyDaemonProcessInspector;
}

export type CanopyDaemonProbe<T> =
  | Extract<CanopyDescriptorState, { kind: 'absent' | 'stale' }>
  | {
      readonly kind: 'incompatible' | 'unreachable';
      readonly descriptor: CanopyRuntimeDescriptor;
    }
  | {
      readonly kind: 'live';
      readonly descriptor: CanopyRuntimeDescriptor;
      readonly value: T;
    };

export interface CanopyDaemonProbeOptions<T> {
  readonly secureStorageLayout?: string;
  readonly dataRootHash: string;
  readonly ports: DiscoveryPorts;
  readonly connect: (
    endpoint: CanopyClientEndpoint,
    setup: { readonly timeoutMs: number; readonly signal: AbortSignal },
  ) => Promise<T>;
  readonly dispose: (value: T) => void | PromiseLike<void>;
  readonly protocolVersions?: readonly number[];
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function versionsOf(options: {
  readonly protocolVersions?: readonly number[];
}): readonly number[] {
  const versions = options.protocolVersions ?? CANOPY_CLIENT_PROTOCOL_VERSIONS;
  if (
    versions.length === 0 ||
    !versions.every((v) => Number.isSafeInteger(v) && v > 0)
  )
    throw canopyConnectError(
      'invalid_argument',
      'Protocol versions must be positive integers.',
    );
  return versions;
}

export async function probeCanopyDaemon<T>(
  options: CanopyDaemonProbeOptions<T>,
): Promise<CanopyDaemonProbe<T>> {
  if (!/^[0-9a-f]{64}$/.test(options.dataRootHash))
    throw canopyConnectError(
      'invalid_argument',
      'dataRootHash must be 64 lowercase hex characters.',
    );
  const protocolVersions = versionsOf(options);
  const timeoutMs = validateCanopyTimeout(options.timeoutMs ?? 30_000);
  const { descriptor: source, supervisor } = options.ports;
  const deadline = new Deadline(timeoutMs, options.signal);
  try {
    const state = await deadline.run(
      (signal) =>
        classifyCanopyDescriptor({
          source,
          supervisor,
          protocolVersions,
          secureStorageLayout: options.secureStorageLayout,
          signal,
        }),
      typed('Core discovery failed.'),
    );
    if (state.kind === 'absent' || state.kind === 'stale') return state;
    const { descriptor } = state;
    if (state.kind === 'incompatible')
      return { kind: 'incompatible', descriptor };
    const secret = await deadline.run(
      (signal) => source.readToken(descriptor.tokenRef, signal),
      fixed('Core token read failed.', canopyLaunchStepDetails('read_token')),
    );
    if (secret === null) return { kind: 'unreachable', descriptor };
    const { kind, path } = descriptor.endpoint;
    const auth = { secret, dataRootHash: options.dataRootHash };
    try {
      const value = await deadline.run(
        (signal) =>
          options.connect(
            { kind, path, auth },
            { timeoutMs: deadline.remainingMs(), signal },
          ),
        typed('Core probe failed.'),
        (pending) => void pending.then(options.dispose).then(ignore, ignore),
      );
      return { kind: 'live', descriptor, value };
    } catch (error) {
      if (
        deadline.failure ||
        !(error instanceof CanopyClientError) ||
        error.payload.kind !== 'unavailable'
      )
        throw error;
      return { kind: 'unreachable', descriptor };
    }
  } finally {
    deadline.dispose();
  }
}

export interface CanopyDaemonReleaseWaitOptions {
  readonly ports: DiscoveryPorts;
  readonly descriptor: CanopyRuntimeDescriptor;
  readonly protocolVersions?: readonly number[];
  readonly timeoutMs?: number;
  readonly probeIntervalMs?: number;
  readonly signal?: AbortSignal;
}

const isSame = (
  a: CanopyRuntimeDescriptor,
  b: CanopyRuntimeDescriptor,
): boolean => a.pid === b.pid && a.startIdentity === b.startIdentity;

export async function waitForCanopyDaemonRelease(
  options: CanopyDaemonReleaseWaitOptions,
): Promise<CanopyDescriptorState> {
  const protocolVersions = versionsOf(options);
  const timeoutMs = validateCanopyTimeout(options.timeoutMs ?? 45_000);
  const probeMs = validateCanopyTimeout(options.probeIntervalMs ?? 250);
  const { descriptor: source, supervisor } = options.ports;
  const deadline = new Deadline(timeoutMs, options.signal);
  try {
    for (;;) {
      const state = await deadline.run(
        (signal) =>
          classifyCanopyDescriptor({
            source,
            supervisor,
            protocolVersions,
            signal,
          }),
        typed('Core discovery failed.'),
      );
      if (state.kind === 'absent' || state.kind === 'stale') return state;
      if (!isSame(state.descriptor, options.descriptor)) return state;
      await deadline.sleep(probeMs);
    }
  } catch (error) {
    const { failure } = deadline;
    if (failure === error && failure?.payload.kind === 'deadline_exceeded')
      throw canopyDaemonRefusalError(
        'peer_held',
        'Another core is still running and cannot serve this app.',
      );
    throw error;
  } finally {
    deadline.dispose();
  }
}
