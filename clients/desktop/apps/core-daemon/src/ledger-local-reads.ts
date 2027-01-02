import { lstat, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import {
  IdentifierValidationError,
  isValidId,
  isWorkspaceId,
} from '@canopy/core-runtime/node/identifiers';
import {
  readLedgerFeedWorkNames,
  type LedgerFeedArchivedWorktreeManifest,
  type LedgerFeedScopeNames,
} from '@canopy/core-runtime/node/ledger/feed-work-names';
import type {
  ArchivedContainerManifest,
  LedgerHostWorkEntryRow,
} from '@canopy/core-runtime/node/ledger/host-ports';
import type { LedgerLifecyclePersistence } from '@canopy/core-runtime/node/ledger/lifecycle';
import {
  createLedgerLifecyclePersistence,
  type LedgerPersistenceRawFileRead,
} from '@canopy/core-runtime/node/ledger/lifecycle-persistence';
import type { LedgerWorkspaceOwner } from '@canopy/core-runtime/node/ledger/sync-policy';
import {
  readLedgerWorkspaceOwner,
  type LedgerWorkspaceOwnershipRead,
} from '@canopy/core-runtime/node/ledger/workspace-owner';
import {
  ContainedPathRefusedError,
  isPathInside,
  readContainedFile,
  resolveContainedRealPath,
} from '@canopy/core-runtime/node/path-safety';
import { isErrnoException } from '@canopy/core-runtime/node/type-guards';
import type { W5FileRead } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import { readWorktreeRowIdentity } from '@canopy/core-runtime/node/w5/worktree-identity';
import { parseWorkEntriesFile } from '@canopy/core-runtime/node/work-entries/codec';
import type { LedgerContainer } from '@canopy/protocol/canopy-core';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  isBotProjectId,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { classifyPersistedWorkspaceOwner } from '@canopy/protocol/workspace-owner';
import { isArchivedContainerManifest } from './archive-reads-source';

export interface DaemonLedgerLocalReadsOptions {
  readonly dataRoot: string;
}

export interface DaemonLedgerLocalReads {
  readonly worktreeCreatedAt: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  readonly workEntries: (workspaceId: string) => Promise<{
    readonly entries: readonly LedgerHostWorkEntryRow[];
  }>;
  readonly lifecyclePersistence: LedgerLifecyclePersistence;
  readonly workspaceOwner: (
    container: LedgerContainer,
  ) => Promise<LedgerWorkspaceOwner>;
  readonly workNames: (
    container: LedgerContainer,
  ) => Promise<LedgerFeedScopeNames>;
}

class UndecidedWorkspaceRootError extends Error {
  constructor() {
    super('Workspace root could not be determined from the workspace index.');
    this.name = 'UndecidedWorkspaceRootError';
  }
}

function isMissingPath(error: unknown): boolean {
  return (
    isErrnoException(error) &&
    (error.code === 'ENOENT' || error.code === 'ENOTDIR')
  );
}

async function confinedTarget(
  dataRoot: string,
  candidatePath: string,
): Promise<{ readonly root: string; readonly target: string }> {
  if (!isPathInside(dataRoot, candidatePath)) {
    throw new ContainedPathRefusedError('outside-root');
  }
  const rel = relative(resolve(dataRoot), resolve(candidatePath));
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(dataRoot);
  } catch {
    throw new ContainedPathRefusedError('root-not-directory');
  }
  const target = rel.length === 0 ? canonicalRoot : join(canonicalRoot, rel);
  return { root: canonicalRoot, target };
}

async function readConfinedFileRetryOnce(
  dataRoot: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try {
      const { root, target } = await confinedTarget(dataRoot, filePath);
      return await readContainedFile(root, target);
    } catch (error) {
      if (
        attempt === 0 &&
        error instanceof ContainedPathRefusedError &&
        error.reason === 'symbolic-link'
      ) {
        continue;
      }
      throw error;
    }
  }
}

async function readConfinedW5File(
  dataRoot: string,
  filePath: string,
  signal?: AbortSignal,
): Promise<W5FileRead> {
  signal?.throwIfAborted();
  try {
    return {
      state: 'present',
      raw: await readConfinedFileRetryOnce(dataRoot, filePath, signal),
    };
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof Error && error.name === 'AbortError')
    ) {
      throw error;
    }
    if (isErrnoException(error) && error.code === 'ENOENT') {
      return { state: 'absent' };
    }
    const failure =
      error instanceof Error
        ? error
        : new Error('The W5 file could not be read.');
    return { state: 'unreadable', error: failure };
  }
}

export function createDaemonLedgerLocalReads({
  dataRoot,
}: DaemonLedgerLocalReadsOptions): DaemonLedgerLocalReads {
  const workspacesRoot = join(dataRoot, 'workspaces');
  const appWorkspacesRoot = join(dataRoot, 'app-workspaces');
  const w5Readers = createW5RecordImageReaders({
    root: () => workspacesRoot,
    store: {
      read: (filePath, signal) =>
        readConfinedW5File(dataRoot, filePath, signal),
    },
  });
  const workspaceIndexReader = w5Readers.index(() => undefined);
  const workspaceManifestReader = w5Readers.manifest();
  const worktreeListReader = w5Readers.worktrees((row) => row);

  const isAppManagedWorkspace = async (
    workspaceId: string,
  ): Promise<boolean> => {
    if (
      isBotProjectId(workspaceId) ||
      workspaceId === SHARED_CONTAINER_VIEWER_PROJECT_ID
    ) {
      return true;
    }
    if (
      workspaceId !== PLAN_EXPLORE_CHAT_PROJECT_ID &&
      workspaceId !== CODE_REVIEW_CHAT_PROJECT_ID &&
      workspaceId !== PIPELINE_EDITOR_PROJECT_ID
    ) {
      return false;
    }
    const index = await workspaceIndexReader.read().catch(() => {
      throw new UndecidedWorkspaceRootError();
    });
    if (index.entries.some((entry) => entry.id === workspaceId)) {
      return false;
    }
    if (index.authority === 'ok' || index.authority === 'absent') {
      return true;
    }
    throw new UndecidedWorkspaceRootError();
  };

  const chatWorkspaceRoot = async (workspaceId: string): Promise<string> =>
    join(
      (await isAppManagedWorkspace(workspaceId))
        ? appWorkspacesRoot
        : workspacesRoot,
      workspaceId,
    );

  const readWorkEntriesRaw = async (
    parentId: string,
  ): Promise<LedgerPersistenceRawFileRead> => {
    if (!isWorkspaceId(parentId)) return { state: 'unreadable' };
    try {
      const filePath = join(
        await chatWorkspaceRoot(parentId),
        'work-entries.json',
      );
      return {
        state: 'present',
        raw: await readConfinedFileRetryOnce(dataRoot, filePath),
      };
    } catch (error) {
      return isMissingPath(error)
        ? { state: 'absent' }
        : { state: 'unreadable' };
    }
  };

  const readArchivedContainerManifestRaw = async (
    parentId: string,
    containerId: string,
  ): Promise<LedgerPersistenceRawFileRead> => {
    if (!isValidId(parentId) || !isValidId(containerId)) {
      return { state: 'unreadable' };
    }
    let containerDir: string;
    try {
      containerDir = join(
        await chatWorkspaceRoot(parentId),
        'archived-containers',
        containerId,
      );
      const { root, target } = await confinedTarget(dataRoot, containerDir);
      const resolvedDir = await resolveContainedRealPath(root, target);
      const info = await lstat(resolvedDir);
      if (info.isSymbolicLink() || !info.isDirectory()) {
        return { state: 'unreadable' };
      }
    } catch (error) {
      return isMissingPath(error)
        ? { state: 'absent' }
        : { state: 'unreadable' };
    }
    try {
      const manifestPath = join(containerDir, 'container.json');
      return {
        state: 'present',
        raw: await readConfinedFileRetryOnce(dataRoot, manifestPath),
      };
    } catch {
      return { state: 'unreadable' };
    }
  };

  const worktreeCreatedAt = async (
    workspaceId: string,
    worktreeId: string,
  ): Promise<string | null> => {
    const read = await worktreeListReader.read(workspaceId);
    if (read.authority !== 'ok') return null;
    const found = read.worktrees.find((entry) => entry.uuid === worktreeId);
    return found?.createdAt ?? null;
  };

  const workEntries = async (
    workspaceId: string,
  ): Promise<{ readonly entries: readonly LedgerHostWorkEntryRow[] }> => {
    if (!isWorkspaceId(workspaceId)) {
      throw new IdentifierValidationError(
        'Invalid workspaceId: must be a valid workspace identifier',
      );
    }
    let raw: string;
    try {
      const filePath = join(
        await chatWorkspaceRoot(workspaceId),
        'work-entries.json',
      );
      raw = await readConfinedFileRetryOnce(dataRoot, filePath);
    } catch (error) {
      if (
        error instanceof UndecidedWorkspaceRootError ||
        (error instanceof ContainedPathRefusedError &&
          error.reason !== 'not-a-file')
      ) {
        throw error;
      }
      return { entries: [] };
    }
    try {
      const { entries } = parseWorkEntriesFile(raw);
      return {
        entries: entries.map(({ id, createdAt }) => ({ id, createdAt })),
      };
    } catch {
      return { entries: [] };
    }
  };

  const lifecyclePersistence = createLedgerLifecyclePersistence({
    readWorkspaceIndex: () => workspaceIndexReader.read(),
    readWorktreesUnlocked: async (workspaceId) => {
      if (!isWorkspaceId(workspaceId)) {
        return { worktrees: [], authority: 'unreadable' };
      }
      const read = await worktreeListReader.read(workspaceId);
      return read.authority === 'ok'
        ? {
            worktrees: read.worktrees,
            authority: read.complete ? 'ok' : 'partial',
          }
        : { worktrees: [], authority: read.authority };
    },
    readWorkEntriesRaw,
    parseWorkEntriesFile: (raw) => parseWorkEntriesFile(raw),
    readArchivedContainerManifestRaw,
    isArchivedContainerManifest: (value): value is ArchivedContainerManifest =>
      isArchivedContainerManifest(value),
  });

  const readWorkspaceOwnership = async (
    workspaceId: string,
  ): Promise<LedgerWorkspaceOwnershipRead> => {
    const manifest = await workspaceManifestReader.read(workspaceId);
    if (manifest.authority !== 'ok') {
      return { authority: manifest.authority };
    }
    const classified = classifyPersistedWorkspaceOwner(manifest.document.owner);
    if (classified.kind === 'malformed') {
      return { authority: 'unreadable' };
    }
    return {
      authority: 'ok',
      ...(classified.kind === 'organization'
        ? {
            owner: {
              organizationId: classified.owner.organizationId,
              projectId: classified.owner.projectId,
            },
          }
        : {}),
    };
  };

  const workspaceOwner = (
    container: LedgerContainer,
  ): Promise<LedgerWorkspaceOwner> =>
    readLedgerWorkspaceOwner(container, readWorkspaceOwnership);

  const readArchivedWorktreeForFeed = async (
    projectId: string,
    worktreeId: string,
  ): Promise<LedgerFeedArchivedWorktreeManifest | null> => {
    const rawRead = await readArchivedContainerManifestRaw(
      projectId,
      worktreeId,
    );
    if (rawRead.state !== 'present') return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawRead.raw);
    } catch {
      return null;
    }
    if (
      !isArchivedContainerManifest(parsed) ||
      parsed.projectId !== projectId ||
      parsed.id !== worktreeId
    ) {
      return null;
    }
    let normalizedOriginalWorktree:
      | { readonly displayName?: string; readonly branchName?: string }
      | undefined;
    if (parsed.originalWorktree !== undefined) {
      const row: Record<string, unknown> = Object.fromEntries(
        Object.entries(parsed.originalWorktree),
      );
      const version =
        'id' in row ? 1 : 'uuid' in row && 'displayName' in row ? 2 : null;
      if (version === null) return null;
      const identity = readWorktreeRowIdentity(projectId, version, row);
      if (identity === null) return null;
      normalizedOriginalWorktree = {
        displayName: identity.displayName,
        ...(typeof row.branchName === 'string'
          ? { branchName: row.branchName }
          : {}),
      };
    }
    return {
      kind: parsed.kind,
      id: parsed.id,
      projectId: parsed.projectId,
      ...(parsed.label !== undefined ? { label: parsed.label } : {}),
      ...(parsed.branchName !== undefined
        ? { branchName: parsed.branchName }
        : {}),
      ...(normalizedOriginalWorktree !== undefined
        ? { originalWorktree: normalizedOriginalWorktree }
        : {}),
    };
  };

  const workNames = (
    container: LedgerContainer,
  ): Promise<LedgerFeedScopeNames> =>
    readLedgerFeedWorkNames(container, {
      readWorkspaceName: async (projectId) => {
        const index = await workspaceIndexReader.read();
        return (
          index.entries.find((entry) => entry.id === projectId)?.name ?? null
        );
      },
      readWorkspaceWorktrees: async (projectId) => {
        const read = await worktreeListReader.read(projectId);
        return read.authority === 'ok' ? read.worktrees : [];
      },
      readArchivedWorktree: readArchivedWorktreeForFeed,
      readWorkEntries: async (projectId) => {
        const rawRead = await readWorkEntriesRaw(projectId);
        if (rawRead.state !== 'present') return null;
        return parseWorkEntriesFile(rawRead.raw);
      },
    });

  return {
    worktreeCreatedAt,
    workEntries,
    lifecyclePersistence,
    workspaceOwner,
    workNames,
  };
}
