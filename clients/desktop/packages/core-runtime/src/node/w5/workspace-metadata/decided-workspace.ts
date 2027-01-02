import {
  CoreWorkspaceRepositorySchema,
  CoreWorkspaceUpdateResultSchema,
  type CoreWorkspaceRepository,
  type CoreWorkspaceUpdateResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  projectCoreWorkspace,
  sanitizeRemoteUrl,
} from '../../workspace/core-workspace-projection';
import { w5CoreWorkspaceManifestRead } from '../../workspace/core-workspace-w5-reads';
import type { StoredWorkspaceIndexRepository } from '../workspace-index-repository';
import type { WorkspaceManifestRead } from '../workspace-manifest-repository';
import type { W5ManifestRepositoryView } from './ports';

export interface W5DecidedWorkspaceReads {
  readonly index: Pick<StoredWorkspaceIndexRepository, 'readStored'>;
  readManifest(workspaceId: string): Promise<WorkspaceManifestRead>;
}

export function projectW5Repository(
  repository: Pick<
    W5ManifestRepositoryView,
    'id' | 'name' | 'source' | 'manifestUrl'
  >,
): CoreWorkspaceRepository {
  const url = sanitizeRemoteUrl(repository.manifestUrl);
  const manifestUrl =
    url !== null &&
    CoreWorkspaceRepositorySchema.shape.manifestUrl.safeParse(url).success
      ? url
      : undefined;
  return {
    id: repository.id,
    name: repository.name,
    ...(repository.source !== undefined && { source: repository.source }),
    ...(manifestUrl !== undefined && { manifestUrl }),
  };
}

const RESULT_BYTES_MAX = 1024 * 1024;

export function deliverableW5Result<T>(result: T): T {
  if (Buffer.byteLength(JSON.stringify(result)) > RESULT_BYTES_MAX)
    throw resultUnavailable();
  return result;
}

function resultUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "This project's details can't be returned here, so nothing was changed.",
    details: { reason: 'result-unavailable' },
    retry: { kind: 'never' },
  });
}

export async function readW5DecidedWorkspace(
  reads: W5DecidedWorkspaceReads,
  workspaceId: string,
): Promise<CoreWorkspaceUpdateResult> {
  const snapshot = await reads.index.readStored();
  const rows = snapshot.entries.flatMap((entry, at) =>
    entry.id === workspaceId ? [at] : [],
  );
  const [at] = rows;
  const entry = at === undefined ? undefined : snapshot.entries[at];
  if (rows.length !== 1 || at === undefined || !entry)
    throw resultUnavailable();
  const manifest = w5CoreWorkspaceManifestRead(
    await reads.readManifest(workspaceId),
  );
  const result = CoreWorkspaceUpdateResultSchema.safeParse(
    projectCoreWorkspace({
      index: entry,
      indexStored: snapshot.storedFields[at],
      repositories: manifest.repositories,
      ...(manifest.authority === 'ok' && {
        manifest: { fields: manifest.fields, stored: manifest.stored },
      }),
    }),
  );
  if (!result.success) throw resultUnavailable();
  return deliverableW5Result(result.data);
}

export async function decideW5Workspace(
  reads: W5DecidedWorkspaceReads,
  workspaceId: string,
): Promise<CoreWorkspaceUpdateResult> {
  try {
    return await readW5DecidedWorkspace(reads, workspaceId);
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw new CanopyOperationError(
      {
        kind: 'unavailable',
        message:
          "This project's details couldn't be read, so nothing was changed. Try again.",
        retry: { kind: 'same_idempotency_key' },
      },
      error,
    );
  }
}
