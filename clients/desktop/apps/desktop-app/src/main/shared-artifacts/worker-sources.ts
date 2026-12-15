import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  SHARED_ARTIFACT_ERROR_CODES,
  WORKER_SHARED_ARTIFACT_GRANTS,
  WORKER_SHARED_ARTIFACT_SOURCE_ERROR_CODES,
  WorkerSharedArtifactSourceRefusalDetailsSchema,
  type CanopyCallerDescriptor,
  type WorkerSharedArtifactSource,
  type WorkerSharedArtifactSourcePrepareResult,
} from '@canopy/protocol/canopy-core';
import type { SharedArtifactSource } from '@canopy/protocol/shared-artifacts';
import type { DesktopCanopyDispatcher } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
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

/**
 * Shared artifact source reads through the worker boundary (CAN-8223). A
 * workspace file or site folder is resolved, confirmed, read, prepared and
 * titled by `worker.sharedArtifact.source.*` on the desktop dispatcher, so
 * its default title and its published bytes come from one confined read. A
 * chat visual is chat state: its bytes are read through
 * `core.chat.visual.read` (`chat-visuals.ts`), and its key needs no read.
 *
 * Failures come back as the typed failures preparation always answered
 * (`tooLarge`, `unsupportedContent` with a site refusal's detail and page,
 * `not_found`); anything unexpected is `unavailable`, as before.
 */

/** Its own principal with only the read grant, as the poster capture has. */
const SOURCES_CALLER: CanopyCallerDescriptor = {
  principalId: 'desktop-shared-artifact-sources',
  clientInstanceId: 'desktop-main',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: [WORKER_SHARED_ARTIFACT_GRANTS.read],
};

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
]);

/** The worker's typed error as the failure preparation answered in main. */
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

// The runtime loads only when something is shared.
async function dispatcher(): Promise<DesktopCanopyDispatcher> {
  const { getActiveDesktopRuntime } =
    await import('../canopy-runtime/desktop-runtime');
  return getActiveDesktopRuntime();
}

/** The source index key and kind, without reading content. */
export async function resolveSharedArtifactSource(
  source: SharedArtifactSource,
): Promise<ResolvedSharedArtifactSource> {
  if (source.type === 'chatVisual')
    return (await prepareModule()).resolveSharedArtifactSource(source);
  try {
    const resolved = await (
      await dispatcher()
    ).query('worker.sharedArtifact.source.resolve', request(source), {
      caller: SOURCES_CALLER,
    });
    return {
      scope: { projectId: source.projectId, worktreeId: source.worktreeId },
      sourceKey: resolved.sourceKey,
      kind: resolved.kind,
    };
  } catch (error) {
    throw toFailure(error);
  }
}

/**
 * Confirms a workspace source can be published without reading its content:
 * a regular file of a supported kind, or a folder with a regular top-level
 * `index.html`. Throws a typed failure.
 */
export async function confirmSharedArtifactSource(
  source: WorkspaceSource,
): Promise<void> {
  try {
    await (
      await dispatcher()
    ).query(
      'worker.sharedArtifact.source.resolve',
      { ...request(source), confirm: true },
      { caller: SOURCES_CALLER },
    );
  } catch (error) {
    throw toFailure(error);
  }
}

/** Reads `source` once and prepares it for upload. Throws a typed failure. */
export async function prepareSharedArtifactSource(
  source: SharedArtifactSource,
): Promise<PreparedSharedArtifact> {
  if (source.type === 'chatVisual')
    return (await prepareModule()).prepareSharedArtifactSource(source);
  let prepared: WorkerSharedArtifactSourcePrepareResult;
  try {
    prepared = await (
      await dispatcher()
    ).query('worker.sharedArtifact.source.prepare', request(source), {
      caller: SOURCES_CALLER,
    });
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

/**
 * The `<title>` of the page a source shares (CAN-8219), read by the worker
 * that prepares it. Null for a chat visual (ShowVisual titled it).
 */
export async function readSharedArtifactPageTitle(
  source: SharedArtifactSource,
): Promise<string | null> {
  if (source.type === 'chatVisual') return null;
  try {
    const { title } = await (
      await dispatcher()
    ).query('worker.sharedArtifact.source.pageTitle', request(source), {
      caller: SOURCES_CALLER,
    });
    return title;
  } catch (error) {
    throw toFailure(error);
  }
}
