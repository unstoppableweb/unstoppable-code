import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS,
  CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
  type CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
  type WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  type CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
  type CanopyJsonValue,
  type CoreWorkspaceLocalRepository,
  type CoreWorkspaceLocalRepositoryCloneDestinationProbeResult,
  type CoreWorkspaceImportCheckResult,
  type CoreWorkspaceLocalRepositorySelectionResolveResult,
  type CoreWorkspaceStartPageResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  isElectronDaemonRefusal,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonAcquired } from '../canopy-runtime/electron-daemon-connection';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';

/**
 * Electron main's daemon route for the add-repository local reads (CAN-9912):
 * `repo:default-clone-dir`, `repo:list-default-repos` and
 * `repo:probe-clone-destination` send `core.workspace.localRepository.*`; the workspace pre-flight reads
 * `workspace:check-add-from-folder` and `start-page:resolve` send
 * `core.workspace.import.check` and `core.workspace.startPage.resolve`; and
 * the folder checks of `repo:browse` and `repo:add-local` send
 * `core.workspace.localRepository.selection.resolve` with the pre-flight
 * reads' sessions and Remote Control allowances, all on main's proven peer
 * sessions. Remote Control senders of those tunnel channels take the same
 * route. Selected
 * on macOS, Linux and Windows. Nothing is read in process: an unselected
 * host, a hold (W5 recovery, restart required, quit), a session backing off
 * its own failed attach or reconnecting, an unreachable daemon, a daemon that
 * does not offer the operation, a session that closes under the read, or a
 * lapsed lease is refused as unavailable. Any other typed refusal propagates
 * unchanged. Each session's health is its own: another session's failure
 * never stops it (CAN-9912).
 */

/** Which hosts answer the add-repository local reads on the daemon. All three. */
export const DAEMON_LOCAL_REPOSITORY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

interface RepositoryOperations {
  local_repositories: keyof typeof CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS;
  // Shadow work counts under the existing worktree-read consumer; the
  // consumer list is not extended for it.
  worktree_reads:
    | keyof typeof WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS
    // CAN-9912: settings and reference repository status, on the same session.
    | 'core.workspace.settings.get'
    | 'core.workspace.baselineFileIndex.get'
    | 'core.workspace.coworkFileIndex.get'
    | 'core.workspace.projectFacts.read'
    | 'core.workspace.homeEnvironment.discover'
    | 'core.workspace.worktreeEnvironment.discover'
    | keyof typeof CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS
    | keyof typeof CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS;
}

interface StrictRepositoryRoute<Operation> {
  sendStrict<R>(
    this: void,
    operation: Operation,
    send: (
      client: ElectronDaemonClient,
      authorityId: string,
      signal: AbortSignal,
    ) => Promise<R>,
    advisory?: boolean,
    requestSignal?: AbortSignal,
  ): Promise<R>;
  reset(this: void): void;
}

const LEASE_REQUIRED_MESSAGE =
  'This operation requires a live client lease on this connection.';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

/** Whether this host is one the platform table selects. */
export function hostSelects(
  table: Readonly<Record<PlatformOperatingSystem, boolean>>,
): boolean {
  const platform = hostPlatform();
  return platform !== null && table[platform] === true;
}

/** Reads only local state: a host the table selects. */
export function selectDaemonLocalRepositories(): boolean {
  return hostSelects(DAEMON_LOCAL_REPOSITORY_PLATFORMS);
}

/**
 * `readOnly` marks a local repository read, which changes nothing whether it
 * was refused before the send or lost after it.
 */
export function repositoryUnavailable(
  cause?: unknown,
  code?: CanopyErrorPayload['code'],
  readOnly = false,
): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      ...(code && { code }),
      message:
        "The app's background service is unavailable. Try again in a moment.",
      ...(readOnly && { details: { effects: 'none' } }),
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

function errorPayload(error: unknown): CanopyErrorPayload | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

/** A lapsed lease, which no local repository read answers on its own. */
function isLeaseRefusal(error: unknown): boolean {
  const payload = errorPayload(error);
  return (
    payload?.kind === 'not_found' &&
    payload.code === undefined &&
    payload.message === LEASE_REQUIRED_MESSAGE
  );
}

// The two local read sessions share host preparation, but back off failed
// connections independently. Shadow hints never set this retry marker.
let hostFailedAt: number | undefined;

/**
 * A strict route has its own connection owner and grant. Both families
 * refuse unavailable sessions and lapsed leases without an in-process retry.
 */
export function createStrictRepositoryRoute<
  Family extends keyof RepositoryOperations,
>(
  family: Family,
  selected: () => boolean,
  caller: Omit<CanopyCallerDescriptor, 'authorityId' | 'interfaceKind'>,
  unavailableCode?: CanopyErrorPayload['code'],
  /**
   * The owner of a session this route shares with another sender of the same
   * caller (CAN-10106: no new main caller or connection). Without it the
   * route owns its own session.
   */
  sharedOwner?: AbortSignal,
): StrictRepositoryRoute<RepositoryOperations[Family]> {
  const localRead = family === 'local_repositories';
  let owner = new AbortController();
  const unavailable = (cause?: unknown): CanopyOperationError =>
    repositoryUnavailable(cause, unavailableCode, localRead);

  return {
    reset() {
      owner.abort();
      owner = new AbortController();
    },
    // An advisory send (a background hint) neither enables the consumer nor
    // reports a fallback: it must not latch the app's daemon health.
    async sendStrict(operation, send, advisory = false, requestSignal) {
      if (requestSignal?.aborted) {
        throw requestSignal.reason instanceof Error
          ? requestSignal.reason
          : new Error('Request aborted.');
      }
      const health = getElectronDaemonHealth();
      if (!selected()) throw unavailable();
      if (!advisory) health.setConsumerEnabled(family, true);
      if (localRead) {
        if (health.getHold() !== 'none') throw unavailable();
        if (hostFailedAt !== undefined) {
          if (health.isLatched() && health.getRetrySequence() === hostFailedAt)
            throw unavailable();
          hostFailedAt = undefined;
        }
      } else if (health.isLatched()) throw unavailable();
      const sessionSignal = sharedOwner ?? owner.signal;
      const signal = requestSignal
        ? AbortSignal.any([sessionSignal, requestSignal])
        : sessionSignal;
      let fail:
        | ElectronDaemonAcquired<ElectronDaemonClient>['fail']
        | undefined;
      try {
        let authorityId: string;
        try {
          ({ authorityId } = await getElectronDaemonFilesContext());
        } catch (error) {
          if (localRead) hostFailedAt = health.getRetrySequence();
          throw markUnreachable(error, 'host_unavailable');
        }
        let client: ElectronDaemonClient;
        try {
          const descriptor: CanopyCallerDescriptor = {
            ...caller,
            authorityId,
            interfaceKind: 'desktop',
          };
          const connections = getElectronDaemonConnections();
          // The session is keyed by its owner: a per-request signal here
          // would replace, and so cancel, every sibling call on this caller's
          // session. The request signal bounds only this send.
          if (localRead) {
            const acquired = await connections.acquire(
              descriptor,
              sessionSignal,
            );
            fail = acquired.fail;
            client = acquired.session.client;
          } else {
            ({ client } = await connections.get(descriptor, sessionSignal));
          }
        } catch (error) {
          throw signal.aborted ||
            isElectronDaemonRefusal(error) ||
            daemonUnreachableReason(error) !== null
            ? error
            : markUnreachable(error, 'connection_lost');
        }
        // A stream is one by its registry entry, never by its name.
        const kind = Object.prototype.hasOwnProperty.call(
          CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
          operation,
        )
          ? 'streams'
          : 'operations';
        if (!client.manifest.has(kind, operation)) throw unavailable();
        try {
          return await send(
            client,
            authorityId,
            AbortSignal.any([signal, client.signal]),
          );
        } catch (error) {
          throw client.signal.aborted && !signal.aborted
            ? markUnreachable(error, 'connection_lost')
            : error;
        }
      } catch (error) {
        if (requestSignal?.aborted) {
          throw requestSignal.reason instanceof Error
            ? requestSignal.reason
            : error;
        }
        if (isElectronDaemonRefusal(error)) throw unavailable();
        const reason = daemonUnreachableReason(error);
        if (reason !== null) {
          fail?.(reason);
          if (!advisory) health.noteFallback(family, reason);
          throw unavailable(error);
        }
        if (isLeaseRefusal(error)) throw unavailable(error);
        throw error instanceof CanopyClientError
          ? new CanopyOperationError(error.payload, error)
          : error;
      }
    },
  };
}

function localRepositoryRoute(
  clientInstanceId: string,
): StrictRepositoryRoute<RepositoryOperations['local_repositories']> {
  return createStrictRepositoryRoute(
    'local_repositories',
    selectDaemonLocalRepositories,
    {
      principalId: 'local-desktop-user',
      clientInstanceId,
      grants: [CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS.read],
    },
    'core.workspace.localRepository.daemonUnavailable',
  );
}

const shared = localRepositoryRoute('electron-main:local-repositories');
const windowPreflight = localRepositoryRoute(
  'electron-main:workspace-preflight',
);
const queryLocalRepository = shared.sendStrict;

/** `repo:default-clone-dir`: the default clone folder, created when missing. */
export async function readDefaultCloneDirectoryInDaemon(): Promise<string> {
  const { path } = await queryLocalRepository(
    'core.workspace.localRepository.defaultDirectory.get',
    (client) =>
      client.query('core.workspace.localRepository.defaultDirectory.get', {}),
  );
  return path;
}

/** `repo:list-default-repos`: the Git checkouts directly in that folder. */
export async function listDefaultRepositoriesInDaemon(): Promise<
  CoreWorkspaceLocalRepository[]
> {
  const { repositories } = await queryLocalRepository(
    'core.workspace.localRepository.list',
    (client) => client.query('core.workspace.localRepository.list', {}),
  );
  return repositories;
}

/** `repo:probe-clone-destination`: what a clone into the folder would meet. */
export function probeCloneDestinationInDaemon(params: {
  readonly remoteUrl: string;
  readonly destinationDir: string;
}): Promise<CoreWorkspaceLocalRepositoryCloneDestinationProbeResult> {
  return queryLocalRepository(
    'core.workspace.localRepository.cloneDestination.probe',
    (client) =>
      client.query('core.workspace.localRepository.cloneDestination.probe', {
        remoteUrl: params.remoteUrl,
        destinationDir: params.destinationDir,
      }),
  );
}

/**
 * A checkout's validated canopy.json, or null. Its channel,
 * `canopy-json:read`, was retired in Remote Control protocol 34 (CAN-8398);
 * no main path calls this now.
 */
export async function readRepositoryConfigInDaemon(
  repoPath: string,
): Promise<CanopyJsonValue> {
  const { manifest } = await queryLocalRepository(
    'core.workspace.localRepository.config.read',
    (client) =>
      client.query('core.workspace.localRepository.config.read', {
        repoPath,
      }),
  );
  return manifest;
}

/**
 * Remote Control tunnels both pre-flight channels. A controller's reads go on
 * the shared session within these allowances; past them a read is refused at
 * once. This computer's own windows' reads are not limited here and use their
 * own session.
 */
export const DAEMON_PREFLIGHT_REMOTE_READS_MAX_IN_FLIGHT = 4;
export const DAEMON_PREFLIGHT_READS_PER_CONTROLLER_MAX_IN_FLIGHT = 2;

const remoteInFlight = new Map<string, number>();
let remoteInFlightTotal = 0;

/** `controller` is the Remote Control device behind the IPC call, or null. */
async function admitPreflightRead<R>(
  controller: string | null,
  read: () => Promise<R>,
): Promise<R> {
  if (controller === null) return read();
  const mine = remoteInFlight.get(controller) ?? 0;
  if (
    remoteInFlightTotal >= DAEMON_PREFLIGHT_REMOTE_READS_MAX_IN_FLIGHT ||
    mine >= DAEMON_PREFLIGHT_READS_PER_CONTROLLER_MAX_IN_FLIGHT
  )
    throw new CanopyOperationError({
      kind: 'resource_exhausted',
      message: 'Too many project checks are running. Try again in a moment.',
      retry: { kind: 'same_request' },
    });
  remoteInFlightTotal += 1;
  remoteInFlight.set(controller, mine + 1);
  try {
    return await read();
  } finally {
    remoteInFlightTotal -= 1;
    const left = (remoteInFlight.get(controller) ?? 1) - 1;
    if (left > 0) remoteInFlight.set(controller, left);
    else remoteInFlight.delete(controller);
  }
}

/** This computer's own windows read on their own session. */
function preflightSession(remoteController: string | null): typeof shared {
  return remoteController === null ? windowPreflight : shared;
}

/** `workspace:check-add-from-folder`: whether a project already tracks it. */
export function checkTrackedFolderInDaemon(
  repoPath: string,
  remoteController: string | null = null,
): Promise<CoreWorkspaceImportCheckResult> {
  return admitPreflightRead(remoteController, () =>
    preflightSession(remoteController).sendStrict(
      'core.workspace.import.check',
      (client) => client.query('core.workspace.import.check', { repoPath }),
    ),
  );
}

/** `start-page:resolve`: a project's start page and where it came from. */
export async function resolveStartPageInDaemon(
  request: {
    readonly projectId: string;
    readonly worktreeId?: string;
  },
  remoteController: string | null = null,
): Promise<CoreWorkspaceStartPageResolveResult['resolved']> {
  const { resolved } = await admitPreflightRead(remoteController, () =>
    preflightSession(remoteController).sendStrict(
      'core.workspace.startPage.resolve',
      (client) =>
        client.query('core.workspace.startPage.resolve', {
          workspaceId: request.projectId,
          ...(request.worktreeId !== undefined && {
            worktreeId: request.worktreeId,
          }),
        }),
    ),
  );
  return resolved;
}

/**
 * `repo:browse` and `repo:add-local`: the picked or typed folder's repository
 * name. Without `allowNonGit` a folder that is not a Git checkout is refused.
 * Both are tunnel channels, so they take the pre-flight reads' sessions and
 * Remote Control allowances: a controller cannot use up this computer's own
 * picks.
 */
export function resolveRepositorySelectionInDaemon(
  repoPath: string,
  allowNonGit: boolean,
  remoteController: string | null = null,
): Promise<CoreWorkspaceLocalRepositorySelectionResolveResult> {
  return admitPreflightRead(remoteController, () =>
    preflightSession(remoteController).sendStrict(
      'core.workspace.localRepository.selection.resolve',
      (client) =>
        client.query('core.workspace.localRepository.selection.resolve', {
          repoPath,
          allowNonGit,
        }),
    ),
  );
}

/** Tests only: abort and reset both main-process session owners. */
export function resetDaemonLocalRepositorySessionForTests(): void {
  shared.reset();
  windowPreflight.reset();
  hostFailedAt = undefined;
}
