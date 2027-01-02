import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES,
  WorkerSharedArtifactSourceRefusalDetailsSchema,
  type WorkerSharedArtifactSource,
  type WorkerSharedArtifactSourcePrepareResult,
} from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import {
  prepareSharedArtifactSourceInDaemon,
  readSharedArtifactPageTitleInDaemon,
  resolveSharedArtifactSourceInDaemon,
} from '../canopy-runtime/daemon-shared-artifact-source-route';
import {
  SharedArtifactHostedError,
  sharedArtifactFailure,
  sharedArtifactSiteRefusal,
} from './hosted-client';
import type * as PrepareModule from './prepare';
import type {
  PreparedSharedArtifact,
  ResolvedSharedArtifactSource,
} from './prepare';

type WorkspaceSource = Extract<
  SharedArtifactSource,
  { type: 'workspaceFile' | 'workspaceFolder' }
>;

const prepareModule = (): Promise<typeof PrepareModule> => import('./prepare');

function request(source: WorkspaceSource): {
  scope: { workspaceId: string; worktreeId: string };
  source: WorkerSharedArtifactSource;
} {
  return {
    scope: { workspaceId: source.projectId, worktreeId: source.worktreeId },
    source: {
      type: source.type,
      ...(source.repoId === undefined ? {} : { repoId: source.repoId }),
      ...(source.fileRootLocalId === undefined
        ? {}
        : { fileRootLocalId: source.fileRootLocalId }),
      relativePath: source.relativePath,
    },
  };
}

const PASSED_KINDS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'not_found',
  'failed_precondition',
  'unavailable',
  'deadline_exceeded',
]);

function toFailure(error: unknown): SharedArtifactHostedError {
  if (error instanceof SharedArtifactHostedError) return error;
  if (!(error instanceof CanopyOperationError))
    return sharedArtifactFailure('unavailable');
  const { kind, code, details } = error.payload;
  if (!PASSED_KINDS.has(kind)) return sharedArtifactFailure('unavailable');
  const refusal =
    WorkerSharedArtifactSourceRefusalDetailsSchema.safeParse(details);
  if (
    code === WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.unsupportedContent &&
    refusal.success
  )
    return sharedArtifactSiteRefusal(refusal.data.reason, refusal.data.page);
  if (code === WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.tooLarge)
    return sharedArtifactFailure(kind, SHARED_ARTIFACT_ERROR_CODES.tooLarge);
  if (code === WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES.unsupportedContent)
    return sharedArtifactFailure(
      kind,
      SHARED_ARTIFACT_ERROR_CODES.unsupportedContent,
    );
  return sharedArtifactFailure(kind);
}

export async function resolveSharedArtifactSource(
  source: SharedArtifactSource,
): Promise<ResolvedSharedArtifactSource> {
  if (source.type === 'chatVisual')
    return (await prepareModule()).resolveSharedArtifactSource(source);
  try {
    const resolved = await resolveSharedArtifactSourceInDaemon(request(source));
    return {
      scope: { projectId: source.projectId, worktreeId: source.worktreeId },
      sourceKey: resolved.sourceKey,
      kind: resolved.kind,
    };
  } catch (error) {
    throw toFailure(error);
  }
}

export async function confirmSharedArtifactSource(
  source: WorkspaceSource,
): Promise<void> {
  try {
    await resolveSharedArtifactSourceInDaemon({
      ...request(source),
      confirm: true,
    });
  } catch (error) {
    throw toFailure(error);
  }
}

export async function prepareSharedArtifactSource(
  source: SharedArtifactSource,
): Promise<PreparedSharedArtifact> {
  if (source.type === 'chatVisual')
    return (await prepareModule()).prepareSharedArtifactSource(source);
  let prepared: WorkerSharedArtifactSourcePrepareResult;
  try {
    prepared = await prepareSharedArtifactSourceInDaemon(request(source));
  } catch (error) {
    throw toFailure(error);
  }
  const bytes = Buffer.from(prepared.content, 'base64');
  if (bytes.byteLength !== prepared.sizeBytes)
    throw sharedArtifactFailure('unavailable');
  return {
    kind: prepared.kind,
    mediaType: prepared.mediaType,
    bytes,
    sha256: prepared.sha256,
    ...(prepared.entryPageHtml === undefined
      ? {}
      : { posterHtml: prepared.entryPageHtml }),
  };
}

export async function readSharedArtifactPageTitle(
  source: SharedArtifactSource,
): Promise<string | null> {
  if (source.type === 'chatVisual') return null;
  try {
    const { title } = await readSharedArtifactPageTitleInDaemon(
      request(source),
    );
    return title;
  } catch (error) {
    throw toFailure(error);
  }
}
