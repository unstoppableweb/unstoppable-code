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
import type * as PrepareSiteModule from '../shared-artifacts/prepare-site';
import type { DesktopDomainAdapter } from './desktop-runtime';
import { requireDesktopScope } from './worker-filesystem-adapter';

type WorkspaceSource = Extract<
  SharedArtifactSource,
  { type: 'workspaceFile' | 'workspaceFolder' }
>;

/**
 * The shared artifact source reads (`apps/desktop-app/src/main/shared-artifacts/
 * prepare.ts` and `prepare-site.ts`); tests inject one. Each resolves the
 * source's root through the desktop file services, the host projection of a
 * root-relative locator onto a local path.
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

const prepareModule = (): Promise<typeof PrepareModule> =>
  import('../shared-artifacts/prepare');
const prepareSiteModule = (): Promise<typeof PrepareSiteModule> =>
  import('../shared-artifacts/prepare-site');

// The preparation code loads only when something is shared.
const desktopSourceHost: WorkerSharedArtifactSourceHost = {
  resolve: async (source) =>
    (await prepareModule()).resolveSharedArtifactSource(source),
  confirmFile: async (source) =>
    (await prepareModule()).confirmWorkspaceFileSource(source),
  confirmFolder: async (source) =>
    (await prepareSiteModule()).confirmWorkspaceFolderSource(source),
  prepare: async (source) =>
    (await prepareModule()).prepareSharedArtifactSource(source),
  pageTitle: async (source) =>
    (await prepareModule()).readSharedArtifactPageTitle(source),
};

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
 * `worker.sharedArtifact.source.*` on the desktop dispatcher (CAN-8223): the
 * shared artifact source reads, served in process. A site folder's page
 * title and its published pages are read by the same preparation code under
 * one confinement rule, the folder's realpath inside its root; a file stays
 * inside the worktree's authorized roots. The daemon does not serve these
 * operations.
 */
export function createWorkerSharedArtifactAdapter(
  host: WorkerSharedArtifactSourceHost = desktopSourceHost,
): DesktopDomainAdapter {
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
