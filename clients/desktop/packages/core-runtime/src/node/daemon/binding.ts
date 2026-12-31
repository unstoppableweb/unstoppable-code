import { readFile, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  CanopyRuntimeDescriptorSchema,
  type CanopyRuntimeDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  PlatformEndpointListener,
  PlatformEndpointPathIdentity,
  PlatformNamedPipeAddress,
  PlatformServices,
  PlatformUnixSocketAddress,
} from '../../platform/platform-services';
import type { DaemonStartupClaimPort } from '../../platform/startup-claim';

export class CanopyEndpointRepairRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanopyEndpointRepairRequiredError';
  }
}

export type CanopyEndpointRecoveryRefusal =
  | 'data_root_not_canonical'
  | 'foreign_runtime_directory'
  | 'foreign_claim'
  | 'runtime_not_private'
  | 'endpoint_live'
  | 'endpoint_ambiguous'
  | 'endpoint_unverified'
  | 'endpoint_changed';

const UNVERIFIED_SOCKET = 'Not a verified socket.';

function recoveryRefusal(
  message: string,
  recovery: CanopyEndpointRecoveryRefusal,
  errno?: string,
): Error {
  return Object.assign(new Error(message), {
    recovery,
    ...(errno !== undefined && { errno }),
  });
}

export interface CanopyDaemonEndpointOptions {
  readonly dataRoot: string;
  readonly signal?: AbortSignal;
  readonly platform: PlatformServices;
  readonly claims: DaemonStartupClaimPort;
  readonly claimHandle: object;
  readonly recoveredEndpointBind?: boolean;
}

export interface CanopyDaemonEndpointBinding {
  readonly listener: PlatformEndpointListener<
    PlatformUnixSocketAddress | PlatformNamedPipeAddress
  >;
  readonly socketIdentity?: CanopyRuntimeDescriptor['socketIdentity'];
}

async function publishedDescriptor(
  path: string,
): Promise<CanopyRuntimeDescriptor | undefined> {
  let raw: string;
  try {
    raw = await readFile(path, 'utf8');
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error.code === 'ENOENT'
    )
      return undefined;
    throw new CanopyEndpointRepairRequiredError(
      'Stale owner unproven; offline repair required.',
    );
  }
  try {
    return CanopyRuntimeDescriptorSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

async function remappedBeforeBoot(
  previous: CanopyRuntimeDescriptor | undefined,
  endpointPath: string,
  identity: PlatformEndpointPathIdentity,
  supervision: PlatformServices['supervision'],
  signal?: AbortSignal,
): Promise<boolean> {
  if (
    previous?.endpoint.kind !== 'socket' ||
    previous.endpoint.path !== endpointPath ||
    !previous.socketIdentity ||
    previous.socketIdentity.inode !== String(identity.inode) ||
    previous.socketIdentity.device === String(identity.device)
  )
    return false;
  try {
    return (
      (await supervision.bootRelation?.({
        startIdentity: previous.startIdentity,
        signal,
      })) === 'before_boot'
    );
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof Error && error.name === 'AbortError') throw error;
    return false;
  }
}

export async function assertCanopyDaemonEndpointStale({
  descriptorPath,
  address,
  identity,
  supervision,
  recoveredEndpointBind = false,
  signal,
}: {
  readonly descriptorPath: string;
  readonly address: PlatformUnixSocketAddress;
  readonly identity: PlatformEndpointPathIdentity;
  readonly supervision: PlatformServices['supervision'];
  readonly recoveredEndpointBind?: boolean;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const previous = await publishedDescriptor(descriptorPath);
  const published =
    previous?.endpoint.kind === 'socket' &&
    previous.endpoint.path === address.path &&
    previous.socketIdentity?.device === String(identity.device) &&
    previous.socketIdentity.inode === String(identity.inode);
  const remapped =
    !published &&
    (await remappedBeforeBoot(
      previous,
      address.path,
      identity,
      supervision,
      signal,
    ));
  if (previous && (published || remapped)) {
    const owner = await supervision.inspectProcess({
      pid: previous.pid,
      ...(signal && { signal }),
    });
    if (
      owner.state === 'unverifiable' ||
      (owner.state === 'running' &&
        owner.startIdentity === previous.startIdentity)
    )
      throw new CanopyEndpointRepairRequiredError(
        'Stale owner unproven; offline repair required.',
      );
  } else if (!recoveredEndpointBind) {
    throw new CanopyEndpointRepairRequiredError(
      previous
        ? 'Foreign endpoint; offline repair required.'
        : 'Stale owner unproven; offline repair required.',
    );
  }
}

export async function recoverStaleCanopyDaemonEndpoint({
  dataRoot,
  platform,
  claims,
  claimHandle,
  recoveredEndpointBind = false,
  signal,
}: CanopyDaemonEndpointOptions & {
  readonly signal?: AbortSignal;
}): Promise<void> {
  signal?.throwIfAborted();
  if (!isAbsolute(dataRoot) || (await realpath(dataRoot)) !== dataRoot)
    throw recoveryRefusal(
      'Canonical data root required.',
      'data_root_not_canonical',
    );
  const directory = platform.paths.runtimeDirectory({ dataRoot });
  if (directory !== join(dataRoot, 'runtime'))
    throw recoveryRefusal(
      'Foreign runtime directory.',
      'foreign_runtime_directory',
    );
  const claim = await claims.identity(claimHandle);
  if (!claim || claim.dataRoot !== dataRoot)
    throw recoveryRefusal('Foreign startup claim.', 'foreign_claim');
  const permissions = await Promise.all(
    [dataRoot, directory].map((path) =>
      platform.secureFiles.permissions({
        path,
        kind: 'directory',
        action: 'verify',
        mode: 'owner-only',
        foreignTrustees: 'accept',
      }),
    ),
  );
  if (permissions.some(({ state }) => state !== 'private'))
    throw recoveryRefusal(
      'Runtime permissions are not private.',
      'runtime_not_private',
    );
  const endpoints = platform.endpoints;
  if (endpoints.semantics === 'filesystem-socket') {
    const address = endpoints.address({ dataRoot, endpointName: 'core' });
    const observed = await endpoints.probe(address);
    if (observed.state === 'live')
      throw recoveryRefusal('Endpoint is live.', 'endpoint_live');
    if (observed.state === 'ambiguous')
      throw observed.reason === UNVERIFIED_SOCKET
        ? recoveryRefusal(
            'Endpoint identity is ambiguous.',
            'endpoint_unverified',
          )
        : recoveryRefusal(
            'Endpoint identity is ambiguous.',
            'endpoint_ambiguous',
            observed.reason === 'timeout' ? 'ETIMEDOUT' : observed.reason,
          );
    if (observed.state === 'refused') {
      await assertCanopyDaemonEndpointStale({
        descriptorPath: join(directory, 'core.json'),
        address,
        identity: observed.identity,
        supervision: platform.supervision,
        recoveredEndpointBind,
        signal,
      });
    }
    signal?.throwIfAborted();
    if (
      observed.state === 'refused' &&
      (await endpoints.unlinkStale({
        address,
        expected: observed.identity,
        claim,
      })) === 'changed'
    )
      throw recoveryRefusal('Stale endpoint changed.', 'endpoint_changed');
  }
}

export async function assertCanopyDaemonEndpointFree(
  options: CanopyDaemonEndpointOptions,
): Promise<void> {
  await recoverStaleCanopyDaemonEndpoint(options);
  const { endpoints } = options.platform;
  if (endpoints.semantics !== 'first-instance-pipe') return;
  const { state } = await endpoints.probe(
    endpoints.address({ dataRoot: options.dataRoot, endpointName: 'core' }),
  );
  options.signal?.throwIfAborted();
  if (state !== 'absent') throw new Error('Endpoint is in use.');
}

export async function bindCanopyDaemonEndpoint(
  options: CanopyDaemonEndpointOptions,
): Promise<CanopyDaemonEndpointBinding> {
  await recoverStaleCanopyDaemonEndpoint(options);
  const { dataRoot, platform, claims, claimHandle } = options;
  const endpoints = platform.endpoints;
  if (endpoints.semantics === 'filesystem-socket') {
    const address = endpoints.address({ dataRoot, endpointName: 'core' });
    if (
      claims.markEndpointBind &&
      !(await claims.markEndpointBind(claimHandle))
    )
      throw new Error('Startup claim unavailable.');
    const bound = await endpoints.bind(address);
    if (bound.kind !== 'bound') throw new Error('Endpoint is in use.');
    return {
      listener: bound.listener,
      socketIdentity: {
        device: String(bound.identity.device),
        inode: String(bound.identity.inode),
      },
    };
  }
  const address = endpoints.address({ dataRoot, endpointName: 'core' });
  const bound = await endpoints.bind(address);
  if (bound.kind !== 'bound') throw new Error('Endpoint is in use.');
  return { listener: bound.listener };
}
