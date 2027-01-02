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

export interface GitRemoteLocation {
  repoPath?: string;
  originUrl?: string;
}

export interface ReferenceRepoProbePorts {
  readonly remoteGet: (
    workspaceId: string,
    location: GitRemoteLocation,
  ) => Promise<WorkerGitRemoteGetResult>;
  readonly ensureShadow: (
    workspaceId: string,
  ) => Promise<WorkerGitRepoShadowEnsureResult>;
  readonly baseline: Pick<BaselineFileIndexPorts, 'origin' | 'ensureShadow'> & {
    readonly ensureDiscoveryShadow?: BaselineFileIndexPorts['ensureShadow'];
  };
  readonly readOriginUrl: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
  readonly readToplevel?: (
    repoPath: string,
    signal?: AbortSignal,
  ) => Promise<string | null>;
}

export function createReferenceRepoProbePorts(options: {
  readonly authorityId: string;
  readonly remote: WorkerGitRemoteHost<string>;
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

function failureMessage(error: unknown): string {
  return error instanceof Error && !(error instanceof GitRepositoryReadError)
    ? error.message
    : 'Shadow sync failed';
}

type RemoteFacts =
  | { kind: 'remote'; remoteUrl: string | null; inRepository: boolean }
  | { kind: 'status'; status: WorkspaceReferenceRepoStatus | null };

async function readRemoteFacts(
  ports: ReferenceRepoProbePorts,
  workspaceId: string,
  location: GitRemoteLocation,
): Promise<RemoteFacts> {
  try {
    const { origin } = await ports.remoteGet(workspaceId, location);
    if (origin.state !== 'absent' && location.originUrl === undefined)
      throw new Error('The origin URL was not read in this context.');
    return {
      kind: 'remote',
      remoteUrl:
        origin.state === 'absent' ? null : (location.originUrl ?? null),
      inRepository: true,
    };
  } catch (error) {
    if (!(error instanceof CanopyOperationError)) throw error;
    const { kind, code } = error.payload;
    if (
      kind === 'invalid_argument' ||
      code === 'worker.git.remote.repositoryUnavailable'
    )
      return { kind: 'status', status: null };
    if (
      code !== 'worker.git.remote.notRepository' ||
      location.repoPath === undefined
    )
      throw hostCause(error);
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

function shadowFailureMessage(error: unknown, repoPath: string): string {
  return error instanceof CanopyOperationError &&
    error.payload.code === 'worker.git.repoShadow.noDefaultBranch'
    ? `Cannot maintain a default-branch shadow for "${repoPath}": no remote default branch`
    : failureMessage(error);
}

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
