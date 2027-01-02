import { readWorkspaceManifest } from '../workspace/read-formats';
import {
  isJsonObject,
  WorkspaceConfigUnreadableError,
  withUnknownFields,
  type W5FileStore,
} from './file-store';
import { withW5RepositoryLock } from './repository-locks';
import { equalW5Contents } from './revision-diff';
import type { W5StorageTarget } from './storage-target';

export type WorkspaceManifestRead =
  | { authority: 'absent' }
  | { authority: 'unreadable'; error?: Error }
  | { authority: 'ok'; document: Record<string, unknown>; raw: string };

export interface W5WorkspaceManifestConfig {
  repos: readonly { id: string }[];
}

export interface WorkspaceManifestRepository<
  Config extends W5WorkspaceManifestConfig = W5WorkspaceManifestConfig,
> {
  read(
    workspaceId: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceManifestRead>;
  remove(workspaceId: string): Promise<void>;
  serialize<T>(workspaceId: string, work: () => Promise<T>): Promise<T>;
  replace(
    workspaceId: string,
    config: Config,
    previous: WorkspaceManifestRead,
  ): Promise<void>;
  replaceDocument(
    workspaceId: string,
    document: Record<string, unknown>,
    previous: WorkspaceManifestRead,
  ): Promise<void>;
}

export interface WorkspaceManifestRepositoryDeps {
  store: W5FileStore;
  filePath: (workspaceId: string) => string;
  storage: W5StorageTarget;
  knownFields: ReadonlySet<string>;
  knownRepoFields: ReadonlySet<string>;
}

export { WorkspaceConfigUnreadableError } from './file-store';

function repositoriesById(
  document: Record<string, unknown> | undefined,
): Map<string, Record<string, unknown>> {
  const byId = new Map<string, Record<string, unknown>>();
  const repos = document?.repos;
  if (!Array.isArray(repos)) return byId;
  for (const repo of repos) {
    if (isJsonObject(repo) && typeof repo.id === 'string' && !byId.has(repo.id))
      byId.set(repo.id, repo);
  }
  return byId;
}

export function createWorkspaceManifestRepository<
  Config extends W5WorkspaceManifestConfig,
>(deps: WorkspaceManifestRepositoryDeps): WorkspaceManifestRepository<Config> {
  async function writeDocument(
    workspaceId: string,
    document: Record<string, unknown>,
    previous: WorkspaceManifestRead,
  ): Promise<void> {
    if (previous.authority === 'unreadable')
      throw new WorkspaceConfigUnreadableError(previous.error);
    const contents = JSON.stringify(document, null, 2);
    const previousRaw = previous.authority === 'ok' ? previous.raw : null;
    if (equalW5Contents(previousRaw, contents)) return;
    await deps.store.replace(
      deps.filePath(workspaceId),
      contents,
      deps.storage,
      {
        operation: 'w5.workspace_manifest.write',
        advance: [{ kind: 'workspace', workspaceId }],
        previousRaw,
      },
    );
  }

  return {
    async remove(workspaceId): Promise<void> {
      await withW5RepositoryLock(
        { kind: 'manifest', path: deps.filePath(workspaceId) },
        async () => {
          const path = deps.filePath(workspaceId);
          const read = await deps.store.read(path);
          if (read.state === 'unreadable')
            throw new WorkspaceConfigUnreadableError(read.error);
          if (read.state === 'absent') return;
          await deps.store.remove(path, deps.storage, {
            operation: 'w5.workspace_manifest.remove',
            advance: [{ kind: 'workspace', workspaceId }],
            previousRaw: read.raw,
          });
        },
        { join: true },
      );
    },
    async read(
      workspaceId: string,
      signal?: AbortSignal,
    ): Promise<WorkspaceManifestRead> {
      const read = await deps.store.read(deps.filePath(workspaceId), signal);
      if (read.state === 'present') {
        const parsed = readWorkspaceManifest(read);
        return parsed.authority === 'ok'
          ? { ...parsed, raw: read.raw }
          : parsed;
      }
      return read.state === 'unreadable'
        ? {
            authority: read.state,
            ...(read.error ? { error: read.error } : {}),
          }
        : { authority: read.state };
    },
    async serialize<T>(
      workspaceId: string,
      work: () => Promise<T>,
    ): Promise<T> {
      return withW5RepositoryLock(
        { kind: 'manifest', path: deps.filePath(workspaceId) },
        work,
      );
    },
    async replace(
      workspaceId: string,
      config: Config,
      previous: WorkspaceManifestRead,
    ): Promise<void> {
      if (previous.authority === 'unreadable') {
        throw new WorkspaceConfigUnreadableError(previous.error);
      }
      const document =
        previous.authority === 'ok' ? previous.document : undefined;
      const previousRepos = repositoriesById(document);
      const next = withUnknownFields(
        {
          ...config,
          repos: config.repos.map((repo) =>
            withUnknownFields(
              repo,
              previousRepos.get(repo.id),
              deps.knownRepoFields,
            ),
          ),
        },
        document,
        deps.knownFields,
      );
      await writeDocument(workspaceId, next, previous);
    },
    async replaceDocument(
      workspaceId: string,
      document: Record<string, unknown>,
      previous: WorkspaceManifestRead,
    ): Promise<void> {
      if (previous.authority === 'unreadable') {
        throw new WorkspaceConfigUnreadableError(previous.error);
      }
      await writeDocument(workspaceId, document, previous);
    },
  };
}
