import { CanopyClientError } from '@canopy/core-client';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  CanopyOperationError,
  DAEMON_LEASE_FENCED_MESSAGES,
} from '@canopy/core-runtime/runtime/errors';
import {
  WORKER_SHARED_ARTIFACT_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyWorkspaceScope,
  type WorkerSharedArtifactSource,
  type WorkerSharedArtifactSourcePageTitleParams,
  type WorkerSharedArtifactSourcePageTitleResult,
  type WorkerSharedArtifactSourcePrepareParams,
  type WorkerSharedArtifactSourcePrepareResult,
  type WorkerSharedArtifactSourceResolveParams,
  type WorkerSharedArtifactSourceResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { resolveReadRoutePlatform } from './daemon-read-route-guard';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { resolveWorktreeTargetIds } from '../lib/resolve-worktree';
import { getWorkspaceType } from '../lib/workspace-registry';

export const DAEMON_SHARED_ARTIFACT_SOURCE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export const DAEMON_SHARED_ARTIFACT_SOURCE_QUERY_DEADLINE_MS = 30_000;

interface DaemonQueryCallOptions {
  readonly signal: AbortSignal;
  readonly metadata: { readonly deadlineAt: string };
}

const OP_RESOLVE = 'worker.sharedArtifact.source.resolve' as const;
const OP_PREPARE = 'worker.sharedArtifact.source.prepare' as const;
const OP_PAGE_TITLE = 'worker.sharedArtifact.source.pageTitle' as const;

const owner = new AbortController();

function deadlineExceeded(operation: string): CanopyOperationError {
  logMainProcessWarn('Shared artifact source daemon operation timed out', {
    operation,
    deadlineMs: DAEMON_SHARED_ARTIFACT_SOURCE_QUERY_DEADLINE_MS,
  });
  return new CanopyOperationError({
    kind: 'deadline_exceeded',
    message: 'The shared artifact source request timed out.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

function unavailable(operation: string, reason: string): CanopyOperationError {
  logMainProcessWarn('Shared artifact source daemon operation unavailable', {
    operation,
    reason,
  });
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'The shared artifact source service is unavailable.',
    retry: { kind: 'same_request', delayMs: 1_000 },
  });
}

function notOffered(operation: string): CanopyOperationError {
  logMainProcessWarn('Shared artifact source daemon operation not advertised', {
    operation,
  });
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'The background service does not serve shared artifact sources.',
    retry: { kind: 'never' },
  });
}

export function selectDaemonSharedArtifactSource(): boolean {
  const platform = resolveReadRoutePlatform();
  return (
    platform !== null &&
    DAEMON_SHARED_ARTIFACT_SOURCE_PLATFORMS[platform] === true &&
    !getElectronDaemonHealth().isLatched()
  );
}

async function acquireSession(
  operation: string,
  signal: AbortSignal,
): Promise<ElectronDaemonClient> {
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (signal.aborted) {
    throw new Error('deadline_exceeded');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw unavailable(operation, 'data_root_mismatch');
  }
  if (signal.aborted) {
    throw new Error('deadline_exceeded');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:share-resolve',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [WORKER_SHARED_ARTIFACT_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (signal.aborted) {
    throw new Error('deadline_exceeded');
  }
  if (!session.manifest.has('operations', operation)) {
    throw notOffered(operation);
  }
  return session;
}

async function runOnDaemon<T>(
  operation: string,
  call: (
    session: ElectronDaemonClient,
    options: DaemonQueryCallOptions,
  ) => Promise<T>,
): Promise<T> {
  if (!selectDaemonSharedArtifactSource()) {
    throw unavailable(operation, 'daemon_unselected');
  }
  const deadlineAt = new Date(
    Date.now() + DAEMON_SHARED_ARTIFACT_SOURCE_QUERY_DEADLINE_MS,
  ).toISOString();
  const deadlineController = new AbortController();
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const execute = async (): Promise<T> => {
    let session: ElectronDaemonClient;
    try {
      session = await acquireSession(operation, deadlineController.signal);
    } catch (error) {
      if (timedOut) {
        throw error;
      }
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        if (reason !== 'connection_lost') {
          getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
        }
        throw unavailable(operation, reason);
      }
      throw error;
    }
    if (timedOut) {
      throw new Error('deadline_exceeded');
    }
    try {
      return await call(session, {
        signal: deadlineController.signal,
        metadata: { deadlineAt },
      });
    } catch (error) {
      if (timedOut) {
        throw error;
      }
      const wrapped =
        session.signal.aborted && !owner.signal.aborted
          ? markUnreachable(error, 'connection_lost')
          : error;
      const reason = daemonUnreachableReason(wrapped);
      if (reason !== null) {
        if (reason !== 'connection_lost') {
          getElectronDaemonHealth().observe({ kind: 'unreachable', reason });
        }
        throw unavailable(operation, reason);
      }
      if (
        (wrapped instanceof CanopyClientError ||
          wrapped instanceof CanopyOperationError) &&
        wrapped.payload.kind === 'failed_precondition' &&
        wrapped.payload.code === undefined &&
        wrapped.payload.message === DAEMON_LEASE_FENCED_MESSAGES.moved
      ) {
        throw unavailable(operation, 'lease_moved');
      }
      if (
        (wrapped instanceof CanopyClientError ||
          wrapped instanceof CanopyOperationError) &&
        wrapped.payload.kind === 'not_found' &&
        wrapped.payload.code === undefined &&
        wrapped.payload.message !== 'The shared artifact source cannot be read.'
      ) {
        throw unavailable(operation, 'lease_lapsed');
      }
      if (wrapped instanceof CanopyClientError) {
        throw new CanopyOperationError(wrapped.payload, wrapped);
      }
      throw wrapped;
    }
  };

  const work = execute();
  void work.catch(() => undefined);

  try {
    return await new Promise<T>((resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        reject(deadlineExceeded(operation));
        deadlineController.abort(new Error('deadline_exceeded'));
      }, DAEMON_SHARED_ARTIFACT_SOURCE_QUERY_DEADLINE_MS);
      timer.unref?.();
      void work.then(resolve, reject);
    });
  } finally {
    clearTimeout(timer);
  }
}

function translateParamsForDaemon<
  P extends {
    readonly scope: CanopyWorkspaceScope;
    readonly source: WorkerSharedArtifactSource;
  },
>(params: P): P {
  const { workspaceId, worktreeId } = params.scope;
  if (workspaceId === undefined || worktreeId === undefined) return params;
  const first = resolveWorktreeTargetIds(workspaceId, worktreeId);
  if (first === null) {
    throw new CanopyOperationError({
      kind: 'not_found',
      message: 'The shared artifact source cannot be read.',
      retry: { kind: 'never' },
    });
  }
  const resolved =
    first.projectId === STANDALONE_CHAT_PROJECT_ID
      ? resolveWorktreeTargetIds(first.projectId, first.worktreeId)
      : first;
  if (resolved === null) {
    throw new CanopyOperationError({
      kind: 'not_found',
      message: 'The shared artifact source cannot be read.',
      retry: { kind: 'never' },
    });
  }
  if (resolved.projectId === workspaceId && resolved.worktreeId === worktreeId)
    return params;
  const isBorrowedChat =
    workspaceId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    workspaceId === CODE_REVIEW_CHAT_PROJECT_ID;
  const targetPrimaryRootId = ((): string => {
    const workspaceType = getWorkspaceType(resolved.projectId);
    if (workspaceType === 'cowork') return COWORK_WORKSPACE_FILE_ROOT_ID;
    if (workspaceType === 'multi-repo') return WORKSPACE_ROOT_REPO_ID;
    return resolved.projectId;
  })();
  const nextSource: WorkerSharedArtifactSource = isBorrowedChat
    ? {
        ...params.source,
        ...(params.source.repoId === workspaceId
          ? { repoId: targetPrimaryRootId }
          : {}),
        ...(params.source.fileRootLocalId === workspaceId
          ? { fileRootLocalId: targetPrimaryRootId }
          : {}),
      }
    : params.source;
  return {
    ...params,
    scope: {
      ...params.scope,
      workspaceId: resolved.projectId,
      worktreeId: resolved.worktreeId,
    },
    source: nextSource,
  };
}

export function resolveSharedArtifactSourceInDaemon(
  params: WorkerSharedArtifactSourceResolveParams,
): Promise<WorkerSharedArtifactSourceResolveResult> {
  return runOnDaemon(OP_RESOLVE, (session, callOptions) =>
    session.query(OP_RESOLVE, translateParamsForDaemon(params), callOptions),
  );
}

export function prepareSharedArtifactSourceInDaemon(
  params: WorkerSharedArtifactSourcePrepareParams,
): Promise<WorkerSharedArtifactSourcePrepareResult> {
  return runOnDaemon(OP_PREPARE, (session, callOptions) =>
    session.query(OP_PREPARE, translateParamsForDaemon(params), callOptions),
  );
}

export function readSharedArtifactPageTitleInDaemon(
  params: WorkerSharedArtifactSourcePageTitleParams,
): Promise<WorkerSharedArtifactSourcePageTitleResult> {
  return runOnDaemon(OP_PAGE_TITLE, (session, callOptions) =>
    session.query(OP_PAGE_TITLE, translateParamsForDaemon(params), callOptions),
  );
}
