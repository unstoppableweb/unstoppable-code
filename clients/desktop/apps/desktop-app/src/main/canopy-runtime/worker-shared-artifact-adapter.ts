import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES,
  type CanopyWorkspaceScope,
  type WorkerSharedArtifactSource,
  type WorkerSharedArtifactSourcePageTitleResult,
  type WorkerSharedArtifactSourcePrepareResult,
  type WorkerSharedArtifactSourceResolveResult,
} from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import { SharedArtifactHostedError } from '../shared-artifacts/hosted-client';
import type * as PrepareModule from '../shared-artifacts/prepare';
import {
  prepareSharedArtifactSourceInDaemon,
  readSharedArtifactPageTitleInDaemon,
  resolveSharedArtifactSourceInDaemon,
} from './daemon-shared-artifact-source-route';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { requireDesktopScope } from './worker-filesystem-adapter';

type WorkspaceSource = Extract<
  SharedArtifactSource,
  { type: 'workspaceFile' | 'workspaceFolder' }
>;

/**
 * Test seam for `worker.sharedArtifact.source.*`. In production the adapter
 * routes fail-closed to `core-daemon` (`daemon-shared-artifact-source-route.ts`).
 */
export interface WorkerSharedArtifactSourceHost {
  readonly resolve: (
    source: WorkspaceSource,
  ) => ReturnType<typeof PrepareModule.resolveSharedArtifactSource>;
  readonly confirmFile: (
    source: Extract<WorkspaceSource, { type: 'workspaceFile' }>,
  ) => Promise<unknown>;
  readonly confirmFolder: (
    source: Extract<WorkspaceSource, { type: 'workspaceFolder' }>,
  ) => Promise<unknown>;
  readonly prepare: (
    source: WorkspaceSource,
  ) => ReturnType<typeof PrepareModule.prepareSharedArtifactSource>;
  readonly pageTitle: (source: WorkspaceSource) => Promise<string | null>;
}

/** The locator preparation reads, with the scope's workspace and worktree. */
function locator(
  scope: CanopyWorkspaceScope,
  source: WorkerSharedArtifactSource,
): WorkspaceSource {
  const { projectId, worktreeId } = requireDesktopScope(scope);
  return {
    type: source.type,
    projectId,
    worktreeId,
    ...(source.repoId === undefined ? {} : { repoId: source.repoId }),
    ...(source.fileRootLocalId === undefined
      ? {}
      : { fileRootLocalId: source.fileRootLocalId }),
    relativePath: source.relativePath,
  };
}

const WORKER_CODES = {
  [SHARED_ARTIFACT_ERROR_CODES.tooLarge]:
    WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.tooLarge,
  [SHARED_ARTIFACT_ERROR_CODES.unsupportedContent]:
    WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.unsupportedContent,
} as const;

/**
 * A preparation refusal as the operation's typed error: its kind, its
 * worker code and a site refusal's reason and page. Anything else is an
 * unexpected failure the dispatcher answers as `internal`.
 */
function toOperationError(error: unknown): unknown {
  if (!(error instanceof SharedArtifactHostedError)) return error;
  const failure = error.toFailure();
  const code =
    failure.code === SHARED_ARTIFACT_ERROR_CODES.tooLarge ||
    failure.code === SHARED_ARTIFACT_ERROR_CODES.unsupportedContent
      ? WORKER_CODES[failure.code]
      : undefined;
  return new CanopyOperationError({
    kind: failure.kind,
    message: 'The shared artifact source cannot be read.',
    ...(code === undefined ? {} : { code }),
    ...(failure.detail === undefined
      ? {}
      : {
          details: {
            reason: failure.detail,
            ...(failure.page === undefined ? {} : { page: failure.page }),
          },
        }),
    retry: { kind: 'never' },
  });
}

async function translated<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw toOperationError(error);
  }
}

/**
 * Validates the local desktop authority/target contract (`requireDesktopScope`)
 * before forwarding a query to `core-daemon`, and strips the desktop-only
 * `authorityId` (`LOCAL_DESKTOP_AUTHORITY_ID`) that does not match the
 * daemon's own authority id.
 */
function validatedDaemonScope(
  scope: CanopyWorkspaceScope,
): CanopyWorkspaceScope {
  const { projectId, worktreeId } = requireDesktopScope(scope);
  return {
    workspaceId: projectId,
    worktreeId,
    ...(scope.organizationId === undefined
      ? {}
      : { organizationId: scope.organizationId }),
  };
}

/**
 * `worker.sharedArtifact.source.*` on the desktop dispatcher (CAN-9907):
 * validates the local desktop authority/target contract and routes fail-closed
 * to `core-daemon` on macOS, Linux, and Windows when no test host is injected.
 */
export function createWorkerSharedArtifactAdapter(
  host?: WorkerSharedArtifactSourceHost,
): DesktopDomainAdapter {
  if (host === undefined) {
    return {
      queries: {
        'worker.sharedArtifact.source.resolve': async (
          params,
        ): Promise<WorkerSharedArtifactSourceResolveResult> => {
          const scope = validatedDaemonScope(params.scope);
          return resolveSharedArtifactSourceInDaemon({ ...params, scope });
        },
        'worker.sharedArtifact.source.prepare': async (
          params,
        ): Promise<WorkerSharedArtifactSourcePrepareResult> => {
          const scope = validatedDaemonScope(params.scope);
          return prepareSharedArtifactSourceInDaemon({ ...params, scope });
        },
        'worker.sharedArtifact.source.pageTitle': async (
          params,
        ): Promise<WorkerSharedArtifactSourcePageTitleResult> => {
          const scope = validatedDaemonScope(params.scope);
          return readSharedArtifactPageTitleInDaemon({ ...params, scope });
        },
      },
    };
  }
  return {
    queries: {
      'worker.sharedArtifact.source.resolve': (
        params,
      ): Promise<WorkerSharedArtifactSourceResolveResult> =>
        translated(async () => {
          const source = locator(params.scope, params.source);
          if (params.confirm === true) {
            if (source.type === 'workspaceFolder')
              await host.confirmFolder(source);
            else await host.confirmFile(source);
          }
          const resolved = await host.resolve(source);
          return { sourceKey: resolved.sourceKey, kind: resolved.kind };
        }),
      'worker.sharedArtifact.source.prepare': (
        params,
      ): Promise<WorkerSharedArtifactSourcePrepareResult> =>
        translated(async () => {
          const prepared = await host.prepare(
            locator(params.scope, params.source),
          );
          return {
            kind: prepared.kind,
            mediaType: prepared.mediaType,
            content: prepared.bytes.toString('base64'),
            sizeBytes: prepared.bytes.byteLength,
            sha256: prepared.sha256,
            ...(prepared.posterHtml === undefined
              ? {}
              : { entryPageHtml: prepared.posterHtml }),
          };
        }),
      'worker.sharedArtifact.source.pageTitle': (
        params,
      ): Promise<WorkerSharedArtifactSourcePageTitleResult> =>
        translated(async () => ({
          title: await host.pageTitle(locator(params.scope, params.source)),
        })),
    },
  };
}
