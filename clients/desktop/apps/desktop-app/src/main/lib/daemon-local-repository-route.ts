import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  untilCallAborted,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_WORKSPACE_LOCAL_REPOSITORY_GRANTS,
  CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION,
  CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
  WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
  type CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS,
  type CanopyCallerDescriptor,
  type CanopyErrorPayload,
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
import { isReadLeaseLost } from '../canopy-runtime/daemon-read-lease';
import { isLeaseRefusal } from '../canopy-runtime/electron-daemon-worktree-access';
import { controllerRemoteUrl } from '../remote-control/host/controller-remote-urls';

export const DAEMON_LOCAL_REPOSITORY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

interface RepositoryOperations {
  local_repositories: keyof typeof CORE_WORKSPACE_LOCAL_REPOSITORY_QUERY_DEFINITIONS;
  worktree_reads:
    | keyof typeof WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS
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
    prepare?: () => Promise<void>,
  ): Promise<R>;
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

export function hostSelects(
  table: Readonly<Record<PlatformOperatingSystem, boolean>>,
): boolean {
  const platform = hostPlatform();
  return platform !== null && table[platform] === true;
}

export function selectDaemonLocalRepositories(): boolean {
  return hostSelects(DAEMON_LOCAL_REPOSITORY_PLATFORMS);
}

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

function isInstruction(operation: string): boolean {
  return [
    WORKER_GIT_REPO_SHADOW_INSTRUCTION_DEFINITIONS,
    CORE_WORKSPACE_REFERENCE_REPO_INSTRUCTION_DEFINITIONS,
  ].some((definitions) =>
    Object.prototype.hasOwnProperty.call(definitions, operation),
  );
}

function isLeaseLost(error: unknown, operation: string): boolean {
  return isInstruction(operation)
    ? isLeaseRefusal(error)
    : isReadLeaseLost(error);
}

let hostFailedAt: number | undefined;

export function createStrictRepositoryRoute<
  Family extends keyof RepositoryOperations,
>(
  family: Family,
  selected: () => boolean,
  caller: Omit<CanopyCallerDescriptor, 'authorityId' | 'interfaceKind'>,
  unavailableCode?: CanopyErrorPayload['code'],
  sharedOwner?: AbortSignal,
): StrictRepositoryRoute<RepositoryOperations[Family]> {
  const localRead = family === 'local_repositories';
  const owner = new AbortController();
  const unavailable = (cause?: unknown): CanopyOperationError =>
    repositoryUnavailable(cause, unavailableCode, localRead);

  return {
    async sendStrict(
      operation,
      send,
      advisory = false,
      requestSignal,
      prepare,
    ) {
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
        const connect = async (): Promise<{
          client: ElectronDaemonClient;
          authorityId: string;
        }> => {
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
          const kind = Object.prototype.hasOwnProperty.call(
            CORE_WORKSPACE_REFERENCE_REPO_STREAM_DEFINITIONS,
            operation,
          )
            ? 'streams'
            : 'operations';
          if (!client.manifest.has(kind, operation)) throw unavailable();
          return { client, authorityId };
        };
        let { client, authorityId } = await untilCallAborted(connect(), signal);
        if (prepare) {
          await untilCallAborted(prepare(), signal);
          if (client.signal.aborted) {
            if (!localRead && health.isLatched()) throw unavailable();
            ({ client, authorityId } = await untilCallAborted(
              connect(),
              signal,
            ));
          }
        }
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
        if (isLeaseLost(error, operation)) throw unavailable(error);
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

export async function readDefaultCloneDirectoryInDaemon(): Promise<string> {
  const { path } = await queryLocalRepository(
    'core.workspace.localRepository.defaultDirectory.get',
    (client) =>
      client.query('core.workspace.localRepository.defaultDirectory.get', {}),
  );
  return path;
}

export async function listDefaultRepositoriesInDaemon(): Promise<
  CoreWorkspaceLocalRepository[]
> {
  const { repositories } = await queryLocalRepository(
    'core.workspace.localRepository.list',
    (client) => client.query('core.workspace.localRepository.list', {}),
  );
  return repositories;
}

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

export const DAEMON_PREFLIGHT_REMOTE_READS_MAX_IN_FLIGHT = 4;
export const DAEMON_PREFLIGHT_READS_PER_CONTROLLER_MAX_IN_FLIGHT = 2;

const remoteInFlight = new Map<string, number>();
let remoteInFlightTotal = 0;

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

function preflightSession(remoteController: string | null): typeof shared {
  return remoteController === null ? windowPreflight : shared;
}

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

export async function resolveRepositorySelectionInDaemon(
  repoPath: string,
  allowNonGit: boolean,
  remoteController: string | null = null,
  includeOrigin = false,
): Promise<CoreWorkspaceLocalRepositorySelectionResolveResult> {
  const operation = 'core.workspace.localRepository.selection.resolve';
  const revision = CORE_WORKSPACE_LOCAL_REPOSITORY_SELECTION_REVISION;
  const selection = await admitPreflightRead(remoteController, () =>
    preflightSession(remoteController).sendStrict(operation, (client) =>
      client.query(operation, {
        repoPath,
        allowNonGit,
        ...((client.manifest.schemaRevisions?.get(operation) ?? 1) >= revision
          ? { revision, ...(includeOrigin ? { includeOrigin } : {}) }
          : {}),
      }),
    ),
  );
  const origin = selection.origin;
  if (
    remoteController !== null &&
    origin?.kind === 'network' &&
    controllerRemoteUrl(origin.url) !== origin.url
  )
    return { ...selection, origin: null };
  return selection;
}
