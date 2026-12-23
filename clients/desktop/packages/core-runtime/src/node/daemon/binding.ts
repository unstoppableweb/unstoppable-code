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

/** Fixed-text binding refusals requiring an explicit offline maintenance attempt. */
export class CanopyEndpointRepairRequiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CanopyEndpointRepairRequiredError';
  }
}

/**
 * Which stale-endpoint recovery check refused. Closed and content-free, so a
 * launcher may log it where the message never crosses (CAN-10181).
 */
export type CanopyEndpointRecoveryRefusal =
  | 'data_root_not_canonical'
  | 'foreign_runtime_directory'
  | 'foreign_claim'
  | 'runtime_not_private'
  | 'endpoint_live'
  | 'endpoint_ambiguous'
  | 'endpoint_unverified'
  | 'endpoint_changed';

/** The probe's reason when the endpoint path is not a socket it can verify. */
const UNVERIFIED_SOCKET = 'Not a verified socket.';

/** Fixed text, plus the refusing check and an ambiguous probe's error code. */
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
  /** Caller retains the claim until descriptor publication completes. */
  readonly claimHandle: object;
  /**
   * The claim replaced a departed holder that marked a bind (CAN-3935), so an
   * unpublished socket at the path is that holder's and may be unlinked.
   */
  readonly recoveredEndpointBind?: boolean;
}

export interface CanopyDaemonEndpointBinding {
  readonly listener: PlatformEndpointListener<
    PlatformUnixSocketAddress | PlatformNamedPipeAddress
  >;
  /** POSIX receipt; the publisher (CAN-3934) must record it in the descriptor. */
  readonly socketIdentity?: CanopyRuntimeDescriptor['socketIdentity'];
}

/** Missing or invalid is undefined; an unreadable descriptor cannot be ruled out, so it throws. */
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

/** Decision only: caller holds the startup claim and revalidates before unlink. */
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
  // Refusal also occurs with a live full backlog; it is never owner-death proof.
  const previous = await publishedDescriptor(descriptorPath);
  // Owner death alone could authorize unlinking a later listener's live socket.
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
  // Otherwise only the departed marker's lineage could bind here, and it never published.
}

/** Removes only a proven-stale socket under the caller's already-held startup claim. Never binds or publishes. */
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
  for (const path of [dataRoot, directory]) {
    const permissions = await platform.secureFiles.permissions({
      path,
      kind: 'directory',
      action: 'verify',
      mode: 'owner-only',
      // The launching host admitted the same folders (CAN-7915).
      foreignTrustees: 'accept',
    });
    if (permissions.state !== 'private')
      throw recoveryRefusal(
        'Runtime permissions are not private.',
        'runtime_not_private',
      );
  }
  const endpoints = platform.endpoints;
  if (endpoints.semantics === 'filesystem-socket') {
    const address = endpoints.address({ dataRoot, endpointName: 'core' });
    const observed = await endpoints.probe(address);
    if (observed.state === 'live')
      throw recoveryRefusal('Endpoint is live.', 'endpoint_live');
    // The probe's reason is an error code, `timeout`, `unknown` or fixed
    // text for a path that is not a verifiable socket; the launcher keeps
    // only an allowlisted code.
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

/**
 * Refuses, before the caller starts anything, where the bind would: another
 * daemon serves this data root (CAN-10762). The caller holds the claim until
 * it binds, so no other daemon can publish between the two checks. A pipe has
 * no path to recover, and only an absent name is free; its bind stays the
 * authority.
 */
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

/** Binds under an already-held claim; the caller owns claim release and discovery publication. */
export async function bindCanopyDaemonEndpoint(
  options: CanopyDaemonEndpointOptions,
): Promise<CanopyDaemonEndpointBinding> {
  await recoverStaleCanopyDaemonEndpoint(options);
  const { dataRoot, platform, claims, claimHandle } = options;
  const endpoints = platform.endpoints;
  if (endpoints.semantics === 'filesystem-socket') {
    const address = endpoints.address({ dataRoot, endpointName: 'core' });
    // The path is empty or proven stale: any socket bound after this marker is this lineage's.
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
