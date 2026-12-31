import {
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type CoreWorkspaceReferenceRepoStatus as WorkspaceReferenceRepoStatus,
  type WorkerGitRemoteGetResult,
  type WorkerGitRepoShadowEnsureResult,
} from '@canopy/protocol/canopy-core';
import { access } from 'node:fs/promises';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyDispatcher } from '../../runtime/types';
import type { BaselineFileIndexPorts } from './baseline-file-index';
import { GitRepositoryReadError } from '../git/repository-reads';
import {
  createWorkerGitRemoteHandlers,
  type WorkerGitRemoteHost,
} from '../git/worker-git-remote-get';

/** The repository and the origin URL Git printed, as the remote read saw them. */
export interface GitRemoteLocation {
  repoPath?: string;
  originUrl?: string;
}

/**
 * The daemon's ports (CAN-9912): `worker.git.remote.get` over its recorded
 * host, capturing `location`, and its own dispatch of the `health` shadow
 * ensure, past the mutation fence like any other caller's.
 */
export interface ReferenceRepoProbePorts {
  readonly remoteGet: (
    workspaceId: string,
    location: GitRemoteLocation,
  ) => Promise<WorkerGitRemoteGetResult>;
  readonly ensureShadow: (
    workspaceId: string,
  ) => Promise<WorkerGitRepoShadowEnsureResult>;
  /** The baseline index's origin read, `index` ensure (CAN-9912 G3), and `discovery` ensure (CAN-9912). */
  readonly baseline: Pick<BaselineFileIndexPorts, 'origin' | 'ensureShadow'> & {
    readonly ensureDiscoveryShadow?: BaselineFileIndexPorts['ensureShadow'];
  };
  /**
   * Reads a recorded repository's `origin` URL (strict: null when absent,
   * rejects when not a repository or Git fails) for `core.workspace.projectFacts.read`.
   */
  readonly readOriginUrl: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  /**
   * Optional override for reading the Git checkout top-level (`git rev-parse
   * --show-toplevel`); in production `reference-repo-module` uses the daemon's
   * `fileIndexInputs.readRepositoryToplevel` on the shared Git read host.
   */
  readonly readToplevel?: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

// Legacy callers surfaced the host error itself; the in-process binding
// keeps it as the runtime cause.
/**
 * The owner's ports on core-daemon: the recorded remote host read in
 * process, and `worker.git.checkout.repoShadow.ensure` sent through the
 * daemon's own dispatcher, so its grant check and mutation fence apply as to
 * any caller. The owner's core caller holds the one grant the ensure needs.
 */
export function createReferenceRepoProbePorts(options: {
  readonly authorityId: string;
  readonly remote: WorkerGitRemoteHost<string>;
  /** The main checkout of a configured path, as main named the status's path. */
  readonly referenceRoot: (configured: string) => Promise<string>;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction'>;
}): ReferenceRepoProbePorts {
  const { authorityId, remote } = options;
  const caller: CanopyCallerDescriptor = {
    principalId: 'core',
    clientInstanceId: 'core-daemon:reference-repo-owner',
    authorityId,
    interfaceKind: 'daemon',
    grants: [WORKER_GIT_GRANTS.write],
  };
  return {
    remoteGet: async (workspaceId, location) =>
      createWorkerGitRemoteHandlers<string>({
        ...remote,
        resolveRepository: async (params, context) => {
          const repoPath = await remote.resolveRepository(params, context);
          if (repoPath !== null)
            location.repoPath = await options.referenceRoot(repoPath);
          return repoPath;
        },
        reads: (repoPath, context) => {
          const reads = remote.reads(repoPath, context);
          return {
            ...reads,
            readOriginUrl: async () => {
              const url = await reads.readOriginUrl();
              if (url !== null) location.originUrl = url;
              return url;
            },
          };
        },
      })['worker.git.remote.get'](
        { scope: { workspaceId }, repository: { kind: 'source' } },
        {
          requestId: `reference-repo:${workspaceId}`,
          caller,
          metadata: {},
          signal: new AbortController().signal,
        },
      ),
    ensureShadow: async (workspaceId) =>
      (await options
        .dispatcher()
        .instruction(
          'worker.git.checkout.repoShadow.ensure',
          { scope: { workspaceId, authorityId }, purpose: 'health' },
          { caller },
        )) as WorkerGitRepoShadowEnsureResult,
    baseline: {
      origin: async (scope, context) => {
        try {
          const { origin } = await createWorkerGitRemoteHandlers<string>(
            remote,
          )['worker.git.remote.get'](
            { scope, repository: { kind: 'recorded' } },
            context,
          );
          return origin.state === 'absent' ? 'absent' : 'present';
        } catch (error) {
          if (!(error instanceof CanopyOperationError)) throw error;
          const { code } = error.payload;
          if (
            code === 'worker.git.remote.notRepository' ||
            code === 'worker.git.remote.repositoryUnavailable'
          )
            return 'notRepository';
          throw hostCause(error);
        }
      },
      // Sent as the request's own caller: its grants and fence apply.
      ensureShadow: async (scope, context) =>
        (await options
          .dispatcher()
          .instruction(
            'worker.git.checkout.repoShadow.ensure',
            { scope: { ...scope, authorityId }, purpose: 'index' },
            { caller: context.caller, signal: context.signal },
          )) as WorkerGitRepoShadowEnsureResult,
      ensureDiscoveryShadow: async (scope, context) =>
        (await options
          .dispatcher()
          .instruction(
            'worker.git.checkout.repoShadow.ensure',
            { scope: { ...scope, authorityId }, purpose: 'discovery' },
            { caller: context.caller, signal: context.signal },
          )) as WorkerGitRepoShadowEnsureResult,
    },
    readOriginUrl: (repoPath, signal) =>
      remote
        .reads(repoPath, {
          requestId: `project-facts:${repoPath}`,
          caller,
          metadata: {},
          signal: signal ?? new AbortController().signal,
        })
        .readOriginUrl(),
  };
}

function hostCause(error: CanopyOperationError): unknown {
  return error.runtimeCause === undefined ? error : error.runtimeCause;
}

// Git's output never leaves the daemon's read host, so a failed read keeps
// the default text on purpose (CAN-9912).
function failureMessage(error: unknown): string {
  return error instanceof Error && !(error instanceof GitRepositoryReadError)
    ? error.message
    : 'Shadow sync failed';
}

type RemoteFacts =
  | { kind: 'remote'; remoteUrl: string | null; inRepository: boolean }
  | { kind: 'status'; status: WorkspaceReferenceRepoStatus | null };

/**
 * The source repository's origin through `worker.git.remote.get`, or the
 * status its refusal settles. `location` receives the resolved repository
 * and its origin URL.
 */
async function readRemoteFacts(
  ports: ReferenceRepoProbePorts,
  workspaceId: string,
  location: GitRemoteLocation,
): Promise<RemoteFacts> {
  try {
    const { origin } = await ports.remoteGet(workspaceId, location);
    if (origin.state !== 'absent' && location.originUrl === undefined)
      throw new Error('The origin URL was not read in this context.');
    // Git read the remote configuration, so the location is a repository.
    // The shadow sync and the status need the URL a local remote withholds.
    return {
      kind: 'remote',
      remoteUrl:
        origin.state === 'absent' ? null : (location.originUrl ?? null),
      inRepository: true,
    };
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    const { kind, code } = error.payload;
    // An unknown or malformed workspace id names no source repository.
    if (
      kind === 'invalid_argument' ||
      code === 'worker.git.remote.repositoryUnavailable'
    )
      return { kind: 'status', status: null };
    if (
      code !== 'worker.git.remote.notRepository' ||
      location.repoPath === undefined
    )
      // Git failing inside the repository, like any other failure, surfaces
      // its own error.
      throw hostCause(error);
    // No origin was listed, yet the location is no repository: the shadow
    // sync reports it, as before.
    if (error.runtimeCause === undefined)
      return { kind: 'remote', remoteUrl: null, inRepository: false };
    return {
      kind: 'status',
      status: {
        referenceRepoPath: location.repoPath,
        healthy: false,
        warnings: [
          {
            code: 'shadow-sync-failed',
            // A gone folder keeps main's words; Git's never leave the host.
            message: (await access(location.repoPath).then(
              () => true,
              () => false,
            ))
              ? failureMessage(error.runtimeCause)
              : `Folder ${location.repoPath} no longer exists`,
          },
        ],
        lastCheckedAt: new Date().toISOString(),
      },
    };
  }
}

/** A shadow failure's warning text; a missing default branch keeps its words. */
function shadowFailureMessage(error: unknown, repoPath: string): string {
  return error instanceof CanopyOperationError &&
    error.payload.code === 'worker.git.repoShadow.noDefaultBranch'
    ? `Cannot maintain a default-branch shadow for "${repoPath}": no remote default branch`
    : failureMessage(error);
}

/**
 * The workspace source repository's health. Its remote facts come from
 * `worker.git.remote.get`; the shadow sync is the daemon's own `health`
 * ensure, the single writer of `repo_shadows` (CAN-9912).
 */
export async function inspectReferenceRepo(
  ports: ReferenceRepoProbePorts,
  workspaceId: string,
): Promise<WorkspaceReferenceRepoStatus | null> {
  const location: GitRemoteLocation = {};
  const facts = await readRemoteFacts(ports, workspaceId, location);
  if (facts.kind === 'status') return facts.status;
  const referenceRepoPath = location.repoPath;
  if (referenceRepoPath === undefined)
    throw new Error('The reference repository was not resolved.');
  const { remoteUrl } = facts;
  if (!remoteUrl && facts.inRepository) {
    return {
      referenceRepoPath,
      healthy: true,
      warnings: [],
      lastCheckedAt: new Date().toISOString(),
    };
  }
  try {
    // Health inspection must observe a live sync (poller ticks and
    // user-triggered refreshes both land here); the daemon's `health` purpose
    // always probes past its recent-failure cache.
    const shadow = await ports.ensureShadow(workspaceId);
    if (shadow.outcome !== 'ready')
      throw new Error('The repository has no remote default branch.');
    return {
      referenceRepoPath,
      shadowPath: shadow.checkoutPath,
      healthy: true,
      warnings: [],
      lastCheckedAt: new Date().toISOString(),
      remoteUrl: remoteUrl ?? undefined,
      defaultBranch: shadow.defaultBranch,
    };
  } catch (error) {
    return {
      referenceRepoPath,
      healthy: false,
      warnings: [
        {
          code: 'shadow-sync-failed',
          message: shadowFailureMessage(error, referenceRepoPath),
        },
      ],
      lastCheckedAt: new Date().toISOString(),
      remoteUrl: remoteUrl ?? undefined,
    };
  }
}
