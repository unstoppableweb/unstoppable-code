import { readFile } from 'node:fs/promises';
import type * as path from 'node:path';
import { AppErrorErrnoSchema } from '@canopy/protocol/app-errors';
import type { CanopyWorkspaceScope } from '@canopy/protocol/canopy-core';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
  WORKSPACE_ROOT_REPO_NAME,
} from '@canopy/protocol/ui-labels';
import {
  classifyPersistedWorkspaceOwner,
  normalizeUuid,
} from '@canopy/protocol/workspace-owner';
import { CanopyOperationError } from '../../runtime/errors';
import { isErrnoException } from '../w5/maintenance-guards';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
  readWorktreeList,
  type WorkspaceFileRead,
  type WorkspaceIndexReadEntry,
} from '../workspace/read-formats';
import {
  worktreeCheckoutNameOfRow,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import {
  buildCoworkRootCatalog,
  buildMultiRepoRootCatalog,
  buildSingleRepoRootCatalog,
  readRootVisibility,
  resolveCoworkWorkspaceRootName,
  type AttachmentsRootSource,
  type FilesystemRootCatalog,
  type NamedRootPath,
} from './root-catalog';
import { isUnreadablePathError } from './unreadable-path-error';
import { worktreeCheckoutRootOfManifest } from '../workspace/worktree-checkout-location';

export interface FilesystemScopeDependencies {
  dataRoot: string;
  authorityId: string;
  targetId: string;
  organizationId?: string;
  paths: Pick<
    typeof path,
    'join' | 'resolve' | 'isAbsolute' | 'sep' | 'basename'
  >;
  coworkManagedDirName: string;
  readFile?(this: void, absolutePath: string): Promise<WorkspaceFileRead>;
  rootIdentity(this: void, absolutePath: string): Promise<string>;
  rootVisibility?(this: void, absolutePath: string): Promise<boolean>;
}

export type FilesystemReadOperation =
  | 'roots'
  | 'directory'
  | 'file'
  | 'documentBytes'
  | 'search'
  | 'link';

export type WorktreeCheckoutState = 'pending' | 'failed' | 'ready';

export interface FilesystemScopeCatalog extends FilesystemRootCatalog {
  containerCreatedAt: string | null;
  checkout: WorktreeCheckoutState;
  attachmentSource: AttachmentsRootSource;
}

function checkoutStateOf(
  row: Readonly<Record<string, unknown>>,
): WorktreeCheckoutState {
  if (row.setupPhase !== 'git-pending') return 'ready';
  return record(row.creation) && row.creation.state === 'recovery-required'
    ? 'failed'
    : 'pending';
}

export function filesystemScopeError(
  operation: FilesystemReadOperation,
  reason:
    | 'invalidState'
    | 'notFound'
    | 'revisionConflict'
    | 'snapshotUnavailable',
  cause?: unknown,
): CanopyOperationError {
  const errno =
    isErrnoException(cause) && AppErrorErrnoSchema.safeParse(cause.code).success
      ? cause.code
      : undefined;
  return new CanopyOperationError(
    {
      kind:
        reason === 'notFound'
          ? 'not_found'
          : reason === 'revisionConflict'
            ? 'conflict'
            : 'failed_precondition',
      code: `worker.filesystem.${operation}.${reason}`,
      message:
        reason === 'revisionConflict'
          ? 'Filesystem roots changed. Refresh the roots and retry.'
          : reason === 'notFound'
            ? 'The selected filesystem scope no longer exists.'
            : reason === 'snapshotUnavailable'
              ? 'The workspace records or roots for this filesystem scope could not be read.'
              : 'The selected filesystem scope cannot be resolved from trusted workspace records.',
      ...(errno !== undefined && { details: { errno } }),
      retry:
        reason === 'revisionConflict'
          ? { kind: 'after_refresh', resource: 'filesystem-roots' }
          : { kind: 'never' },
    },
    cause,
  );
}

export function isFilesystemSnapshotUnavailable(
  error: unknown,
): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code?.startsWith('worker.filesystem.') === true &&
    error.payload.code.endsWith('.snapshotUnavailable')
  );
}

export function filesystemSnapshotFailure(
  error: CanopyOperationError,
): CanopyOperationError {
  const { kind, message, details, retry } = error.payload;
  return new CanopyOperationError(
    { kind, message, ...(details !== undefined && { details }), retry },
    error.runtimeCause,
  );
}

async function readScopeFile(absolutePath: string): Promise<WorkspaceFileRead> {
  try {
    return { state: 'present', raw: await readFile(absolutePath, 'utf8') };
  } catch (error) {
    if (isUnreadablePathError(error)) throw error;
    return {
      state:
        typeof error === 'object' &&
        error !== null &&
        Reflect.get(error, 'code') === 'ENOENT'
          ? 'absent'
          : 'unreadable',
    };
  }
}

function scopeFileReader(
  dependencies: Pick<FilesystemScopeDependencies, 'readFile'>,
  operation: FilesystemReadOperation,
): (absolutePath: string) => Promise<WorkspaceFileRead> {
  const read = dependencies.readFile ?? readScopeFile;
  return async (absolutePath) => {
    try {
      return await read(absolutePath);
    } catch (error) {
      if (isUnreadablePathError(error))
        throw filesystemScopeError(operation, 'snapshotUnavailable', error);
      throw error;
    }
  };
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function safeId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 512 &&
    /^[a-z0-9][a-z0-9-]*$/.test(value)
  );
}

export const COWORK_MANAGED_DIR_NAME_PATTERN = /^\.[a-z0-9-]+$/;

type ScopeFailure = (reason?: 'invalidState' | 'notFound') => never;

function persistedOrganizationId(
  config: Record<string, unknown>,
  fail: ScopeFailure,
): string | undefined {
  const owner = classifyPersistedWorkspaceOwner(config.owner);
  if (owner.kind === 'malformed') return fail();
  return owner.kind === 'organization' ? owner.owner.organizationId : undefined;
}

export function readFilesystemWorkspaceIndexEntry(
  workspaceId: string,
  input: WorkspaceFileRead,
  operation: FilesystemReadOperation = 'roots',
): WorkspaceIndexReadEntry<string> {
  const fail = (
    reason: 'invalidState' | 'notFound' = 'invalidState',
  ): never => {
    throw filesystemScopeError(operation, reason);
  };
  if (!safeId(workspaceId)) fail();
  const index = readWorkspaceIndex(input, () => undefined);
  if (index.authority === 'unreadable') fail();
  const matches = index.entries.filter((entry) => entry.id === workspaceId);
  if (
    index.unreadableEntries.some(
      (entry) => typeof entry.id !== 'string' || entry.id === workspaceId,
    )
  )
    fail();
  if (matches.length === 0) fail('notFound');
  if (matches.length !== 1) fail();
  return matches[0] ?? fail();
}

async function readSelectedManifest(
  scope: CanopyWorkspaceScope,
  dependencies: Omit<FilesystemScopeDependencies, 'organizationId'>,
  fail: ScopeFailure,
  operation: FilesystemReadOperation,
): Promise<{
  workspaceId: string;
  name: string;
  type: unknown;
  base: string;
  config: Record<string, unknown>;
}> {
  const { paths, dataRoot } = dependencies;
  if (
    !paths.isAbsolute(dataRoot) ||
    !safeId(scope.workspaceId) ||
    (scope.worktreeId !== undefined && !safeId(scope.worktreeId)) ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== dependencies.authorityId) ||
    (scope.targetId !== undefined &&
      scope.targetId !== dependencies.targetId) ||
    (scope.organizationId !== undefined &&
      normalizeUuid(scope.organizationId) === null)
  )
    fail();
  const workspaceId = scope.workspaceId;
  if (!workspaceId) return fail();
  const read = scopeFileReader(dependencies, operation);
  const selected = readFilesystemWorkspaceIndexEntry(
    workspaceId,
    await read(paths.join(dataRoot, 'workspaces', 'index.json')),
    operation,
  );
  const base = paths.join(dataRoot, 'workspaces', workspaceId);
  const manifest = readWorkspaceManifest(
    await read(paths.join(base, 'workspace.json')),
  );
  if (manifest.authority === 'absent') return fail('notFound');
  if (manifest.authority !== 'ok') return fail();
  const config = manifest.document;
  const type =
    config.type === undefined
      ? typeof config.repoPath === 'string'
        ? 'single-repo'
        : 'multi-repo'
      : config.type;
  if (type !== selected.type) fail();
  for (const key of ['workspaceId', 'authorityId', 'targetId'] as const) {
    const expected = key === 'workspaceId' ? workspaceId : dependencies[key];
    if (config[key] !== undefined && config[key] !== expected) fail();
  }
  return { workspaceId, name: selected.name, type, base, config };
}

export async function resolveFilesystemScopeOwner(
  scope: CanopyWorkspaceScope,
  dependencies: Omit<FilesystemScopeDependencies, 'organizationId'>,
  operation: FilesystemReadOperation = 'roots',
): Promise<string | undefined> {
  const fail: ScopeFailure = (reason = 'invalidState') => {
    throw filesystemScopeError(operation, reason);
  };
  const { config } = await readSelectedManifest(
    scope,
    dependencies,
    fail,
    operation,
  );
  const organizationId = persistedOrganizationId(config, fail);
  if (
    scope.organizationId !== undefined &&
    normalizeUuid(scope.organizationId) !== organizationId
  )
    fail();
  return organizationId;
}

export const RECORDED_WORKTREE_LIST_UNREADABLE = Symbol(
  'recorded worktree list unreadable',
);

export const RECORDED_WORKTREE_LIST_ABSENT = Symbol(
  'recorded worktree list absent',
);

export async function readRecordedWorktreeIds(
  workspaceId: string,
  dependencies: FilesystemScopeDependencies,
): Promise<
  | readonly string[]
  | null
  | typeof RECORDED_WORKTREE_LIST_ABSENT
  | typeof RECORDED_WORKTREE_LIST_UNREADABLE
> {
  const fail: ScopeFailure = (reason = 'invalidState') => {
    throw filesystemScopeError('roots', reason);
  };
  try {
    const { type, base, config } = await readSelectedManifest(
      { workspaceId },
      dependencies,
      fail,
      'roots',
    );
    if (
      type === 'cowork' ||
      persistedOrganizationId(config, fail) !== dependencies.organizationId
    )
      return null;
    const list = readWorktreeList(
      await scopeFileReader(
        dependencies,
        'roots',
      )(dependencies.paths.join(base, 'worktrees.json')),
      workspaceId,
    );
    if (list.authority === 'absent') return RECORDED_WORKTREE_LIST_ABSENT;
    if (
      list.authority === 'unreadable' ||
      (list.authority === 'ok' &&
        (!list.complete || list.unreadableRowIds.length > 0))
    )
      return RECORDED_WORKTREE_LIST_UNREADABLE;
    if (
      list.authority !== 'ok' ||
      list.worktrees.some(
        (row) =>
          row.workspaceId !== undefined && row.workspaceId !== workspaceId,
      )
    )
      return null;
    return list.worktrees.map((row) => row.uuid);
  } catch {
    return null;
  }
}

export async function readRecordedWorkEntryIds(
  workspaceId: string,
  dependencies: FilesystemScopeDependencies,
): Promise<readonly string[] | null> {
  const fail: ScopeFailure = (reason = 'invalidState') => {
    throw filesystemScopeError('roots', reason);
  };
  try {
    const { type, base, config } = await readSelectedManifest(
      { workspaceId },
      dependencies,
      fail,
      'roots',
    );
    if (
      type !== 'cowork' ||
      persistedOrganizationId(config, fail) !== dependencies.organizationId
    )
      return null;
    const entries = await scopeFileReader(
      dependencies,
      'roots',
    )(dependencies.paths.join(base, 'work-entries.json'));
    if (entries.state !== 'present') return null;
    const document: unknown = JSON.parse(entries.raw);
    if (
      !record(document) ||
      document.version !== 1 ||
      !Array.isArray(document.entries)
    )
      return null;
    const ids: string[] = [];
    for (const row of document.entries) {
      if (!record(row) || typeof row.id !== 'string') return null;
      ids.push(row.id);
    }
    return ids;
  } catch {
    return null;
  }
}

export async function readProjectSourceRoots(
  scope: Pick<CanopyWorkspaceScope, 'workspaceId'>,
  dependencies: FilesystemScopeDependencies,
  operation: FilesystemReadOperation = 'roots',
): Promise<readonly string[] | null> {
  const fail: ScopeFailure = (reason = 'invalidState') => {
    throw filesystemScopeError(operation, reason);
  };
  const { paths } = dependencies;
  const { type, config } = await readSelectedManifest(
    { workspaceId: scope.workspaceId },
    dependencies,
    fail,
    operation,
  );
  if (persistedOrganizationId(config, fail) !== dependencies.organizationId)
    fail();
  if (type === 'cowork') return null;
  const folder = (value: unknown): string =>
    typeof value === 'string' &&
    paths.isAbsolute(value) &&
    !value.includes('\0')
      ? paths.resolve(value)
      : fail();
  if (type === 'single-repo') return [folder(config.repoPath)];
  if (
    type !== 'multi-repo' ||
    (config.repos !== undefined && !Array.isArray(config.repos))
  )
    return fail();
  const repos: readonly unknown[] = Array.isArray(config.repos)
    ? config.repos
    : [];
  return [
    ...(config.sourceRepoPath === undefined || config.sourceRepoPath === ''
      ? []
      : [folder(config.sourceRepoPath)]),
    ...repos.map((repo) => (record(repo) ? folder(repo.repoPath) : fail())),
  ];
}

export async function readFilesystemScope(
  scope: CanopyWorkspaceScope,
  dependencies: FilesystemScopeDependencies,
  operation: FilesystemReadOperation = 'roots',
): Promise<FilesystemScopeCatalog> {
  const fail: ScopeFailure = (reason = 'invalidState') => {
    throw filesystemScopeError(operation, reason);
  };
  const { paths } = dependencies;
  if (
    scope.organizationId !== undefined &&
    normalizeUuid(scope.organizationId) !== dependencies.organizationId
  )
    fail();
  const { workspaceId, name, type, base, config } = await readSelectedManifest(
    scope,
    dependencies,
    fail,
    operation,
  );
  if (persistedOrganizationId(config, fail) !== dependencies.organizationId)
    fail();
  const read = scopeFileReader(dependencies, operation);
  const attachments = async (
    absolutePath: string,
  ): Promise<{ absolutePath: string; visible: boolean }> => ({
    absolutePath,
    visible: await (dependencies.rootVisibility ?? readRootVisibility)(
      absolutePath,
    ),
  });
  const absolute = (value: unknown): string =>
    typeof value === 'string' &&
    paths.isAbsolute(value) &&
    !value.includes('\0')
      ? paths.resolve(value)
      : fail();
  let catalog: FilesystemRootCatalog;
  let attachmentSource: AttachmentsRootSource;
  let containerCreatedAt: string | null = null;
  let checkout: WorktreeCheckoutState = 'ready';
  if (type === 'cowork') {
    const worktreeId = scope.worktreeId ?? 'home';
    const entries = await read(paths.join(base, 'work-entries.json'));
    if (entries.state === 'absent') {
      if (worktreeId !== 'home') fail('notFound');
    } else {
      if (entries.state !== 'present') return fail();
      let document: unknown;
      try {
        document = JSON.parse(entries.raw);
      } catch {
        return fail();
      }
      if (
        !record(document) ||
        document.version !== 1 ||
        !Array.isArray(document.entries)
      )
        return fail();
      const rows = document.entries.filter(
        (row: unknown) => record(row) && row.id === worktreeId,
      );
      if (
        document.entries.some(
          (row: unknown) => !record(row) || typeof row.id !== 'string',
        )
      )
        fail();
      if (worktreeId === 'home') {
        if (rows.length !== 0) fail();
      } else {
        if (rows.length === 0) fail('notFound');
        const selectedEntry: unknown = rows[0];
        if (
          rows.length !== 1 ||
          !record(selectedEntry) ||
          typeof selectedEntry.createdAt !== 'string' ||
          (selectedEntry.title !== undefined &&
            typeof selectedEntry.title !== 'string')
        )
          return fail();
        containerCreatedAt = selectedEntry.createdAt;
      }
    }
    const home =
      config.externalPath === undefined && config.folderPath === undefined
        ? paths.join(base, 'home')
        : absolute(config.externalPath ?? config.folderPath);
    if (
      !COWORK_MANAGED_DIR_NAME_PATTERN.test(dependencies.coworkManagedDirName)
    )
      fail();
    const managed = paths.join(home, dependencies.coworkManagedDirName);
    attachmentSource = await attachments(paths.join(managed, 'attachments'));
    catalog = buildCoworkRootCatalog({
      workspace: {
        id: COWORK_WORKSPACE_FILE_ROOT_ID,
        name: resolveCoworkWorkspaceRootName(
          name,
          paths.basename(home) || home,
        ),
        absolutePath: home,
      },
      notesPath: paths.join(managed, 'notes'),
      promptsPath: paths.join(managed, 'prompts'),
      attachments: attachmentSource,
    });
  } else {
    if (!scope.worktreeId) return fail();
    const list = readWorktreeList(
      await read(paths.join(base, 'worktrees.json')),
      workspaceId,
    );
    if (list.authority === 'absent') fail('notFound');
    if (list.authority !== 'ok') return fail();
    if (list.unreadableRowIds.includes(scope.worktreeId)) fail();
    const rows = list.worktrees.filter((row) => row.uuid === scope.worktreeId);
    if (rows.length === 0) fail(list.complete ? 'notFound' : 'invalidState');
    if (rows.length !== 1) fail();
    const selected = rows[0] ?? fail();
    containerCreatedAt = selected.createdAt;
    checkout = checkoutStateOf(selected);
    if (
      selected.workspaceId !== undefined &&
      selected.workspaceId !== workspaceId
    )
      fail();
    const home = paths.join(
      base,
      worktreeCheckoutRootOfManifest(config),
      worktreeCheckoutNameOfRow(selected),
    );
    attachmentSource = await attachments(
      paths.join(base, 'attachments', worktreeStorageKeyOfRow(selected)),
    );
    if (type === 'single-repo') {
      catalog = buildSingleRepoRootCatalog({
        repo: { id: workspaceId, name: workspaceId, absolutePath: home },
        attachments: attachmentSource,
      });
    } else {
      if (config.repos !== undefined && !Array.isArray(config.repos))
        return fail();
      const repos: NamedRootPath[] = [];
      const rawRepos = Array.isArray(config.repos) ? config.repos : [];
      for (const repo of rawRepos) {
        if (
          !record(repo) ||
          !safeId(repo.id) ||
          typeof repo.name !== 'string' ||
          typeof repo.repoPath !== 'string'
        )
          return fail();
        repos.push({
          id: repo.id,
          name: repo.name,
          absolutePath: paths.join(home, 'repos', repo.id),
        });
      }
      catalog = buildMultiRepoRootCatalog({
        workspaceRoot: {
          id: WORKSPACE_ROOT_REPO_ID,
          name: WORKSPACE_ROOT_REPO_NAME,
          absolutePath: home,
          gitAware:
            typeof config.sourceRepoPath === 'string' &&
            Boolean(config.sourceRepoPath),
        },
        reposDir: paths.join(home, 'repos'),
        repos,
        attachments: attachmentSource,
      });
    }
  }
  if (scope.repoId !== undefined && !catalog.byId.has(scope.repoId))
    fail('notFound');
  return { ...catalog, containerCreatedAt, checkout, attachmentSource };
}
