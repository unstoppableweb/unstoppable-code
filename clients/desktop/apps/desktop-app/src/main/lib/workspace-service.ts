import { CloneCancelledError } from '../services/clone-jobs';
import { w5CompositionLocks } from './w5-composition-operation';
import { commitW5BoundaryStep } from './w5-composition-operation';
import type { W5CommitOptions } from './w5-commit-scope';
import {
  commitWorkspaceCreation,
  recordWorkspaceCreationRepository,
  withLocalWorkspaceCreation,
  reserveWorkspaceCreation,
  pendingWorkspaceCreationIds,
  pendingWorkspaceCreationPaths,
  workspaceCreationPathOccupied,
  markWorkspaceCreationEffectsStarted,
} from './w5-workspace-creation-commit';
import {
  CompositionRecordRefusedError,
  createTemporaryCompositionRecords,
  indexTemporaryCompositionWorkspace,
  cleanupCompositionDestination,
} from './workspace-composition-records';
import { normalizeWorkspaceOwner } from '@canopy/execution-engine/lib/workspace-owner';
import type { MultiRepoSetupRepository } from './org-project-setup-journal';
import { isRetiredTemporaryWorkspace } from '@canopy/desktop-shared/lib/workspace-visibility';
import type { WorkspaceOwnerBinding } from '@canopy/desktop-shared/types';
import { mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  type AddWorkspaceFromFolderCheck,
  type CheckAddWorkspaceFromFolderRequest,
  type MultiRepoSidebarItem,
  type SidebarItem,
  type SingleRepoSidebarItem,
  type WorkspaceConfigFile,
  type WorkspaceImportFromRepoResponse,
} from '@canopy/desktop-shared/types';
import { PROJECT_COLORS } from '@canopy/desktop-shared/constants/project-colors';
import { getDefaultWorkspaceClaudeMd } from '@canopy/desktop-shared/constants/workspace-templates';
import { assertImportFolderExists } from '@canopy/desktop-shared/node/lib/import-folder';
import { getGitCommonDir, getRemoteUrl, isGitRepo } from './git';
import {
  cloneRepositoryThroughWorker,
  initializeRepositoryThroughWorker,
} from '../canopy-runtime/worker-git-repository-creation-dispatch';
import {
  getDataDir,
  getDefaultReposDir,
  getWorkspaceClaudeMdPath,
  getWorkspaceDir,
} from './paths';
import { validateId } from './validation';
import {
  redactRemoteUrlCredentials,
  type GitCloneProgressUpdate,
} from './git-clone-progress';
import { readAllSidebarItems, readWorkspaceIndexEntry } from './sidebar-items';
import {
  applyWorkspaceAdditionDecision,
  applyWorkspaceCreationDecision,
} from './workspace-creation-decision-port';
import type { DesktopWorkspaceCreateTypes } from '@canopy/desktop-shared/node/worktree-record-decisions';
import {
  acquireKeyedLock,
  cloneRemoteWorkspace,
  commitNewWorkspace,
  importManifestWorkspace,
  refuseWorkspaceCreation,
  stageWorkspaceAddition,
  type TrackedRepositoryRemote,
  type WorkspaceImportPorts,
  type WorkspaceRootRemote,
} from '@canopy/core-runtime/node/workspace/create-orchestration';
import { getSidebarItemsPreserveWorkspaceIds } from './sidebar-items-preservation';
import { slugify } from './string-utils';
import {
  allocateSafeWorkspaceId,
  safeWorkspaceIdBase,
} from '@canopy/core-runtime/node/identifiers';
import { pathExists } from './fs-utils';
import { logMainProcessWarn } from './main-process-logging';
import { PROJECT_W5_STORAGE, withStorageAdmission } from './w5-storage';
import { isPathInside } from './path-safety';
import {
  hasManifestRepos,
  readCanopyJson,
  writeCanopyJson,
} from './canopy-json';
import { normalizeRemoteUrl, remoteUrlsMatch } from './repo-url-matcher';
import { reserveUniqueDestination } from './unique-destination';
import {
  readAttachedRepositories,
  readWorkspaceConfig,
  WorkspaceConfigUnreadableError,
  type AttachedRepository,
} from './workspace-persistence';
import { prepareNewWorkspaceSourceRepo } from './workspace-source-control';
import { recordWorkspaceCrudTelemetry } from './desktop-telemetry';
import {
  createBoundWorkspaceOnDaemon,
  isBoundCreateIdentityInUse,
} from './daemon-workspace-bound-create-route';
import { ensureAgentsMdSymlink } from './instruction-files';
import { createWorkspaceClaudeMd } from './workspace-claude-md';
import { scaffoldWorkspaceInstructions } from '@canopy/core-runtime/node/workspace/workspace-instructions';
import { createExternalCoworkWorkspace } from './cowork-workspace-crud';
import { readCoworkMigrationMap } from './cowork-migration-map';
import {
  ownsWorkspaceMutation,
  serializeWorkspaceMutation,
} from './chat-project-operation-queue';
import { sanitizeWorkspaceSourceRepoName } from '@canopy/desktop-shared/node/lib/workspace-source-repo';
import { settleAll } from '@canopy/desktop-shared/node/lib/detached-work';

const splitDestinationWorkspaceLocks = new Map<string, Promise<void>>();
let splitDestinationWorkspaceCreationLock: Promise<void> | undefined;

const untrackedClonesStop = new AbortController();

export function stopUntrackedWorkspaceClones(): void {
  untrackedClonesStop.abort();
}

async function withSplitDestinationWorkspaceLock<T>(
  identityKey: string,
  operation: () => Promise<T>,
): Promise<T> {
  const release = await acquireKeyedLock(
    splitDestinationWorkspaceLocks,
    identityKey,
  );
  try {
    return await operation();
  } finally {
    release();
  }
}

export async function withSplitDestinationWorkspaceCreationLock<T>(
  operation: () => Promise<T>,
): Promise<T> {
  const previous = splitDestinationWorkspaceCreationLock;
  let release: (() => void) | undefined;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  splitDestinationWorkspaceCreationLock = current;
  await previous;
  try {
    return await operation();
  } finally {
    release?.();
    if (splitDestinationWorkspaceCreationLock === current) {
      splitDestinationWorkspaceCreationLock = undefined;
    }
  }
}

function getNextSidebarColor(itemCount: number): string {
  return PROJECT_COLORS[itemCount % PROJECT_COLORS.length];
}

const createPorts: WorkspaceImportPorts<
  DesktopWorkspaceCreateTypes,
  AddWorkspaceFromRemoteProgress
> = {
  serialize: (operation, cancellation) =>
    serializeWorkspaceMutation(operation, cancellation),
  ownsSerialization: () => ownsWorkspaceMutation(),
  plan: {
    readItems: async () => (await readAllSidebarItems()).items,
    singleRepoItem: ({ id, name, repoPath, order }) => ({
      type: 'single-repo',
      id,
      name,
      repoPath,
      color: getNextSidebarColor(order),
      worktrees: [],
      collapsed: false,
      order,
    }),
    multiRepoItem: ({ id, name, repos, sourceRepoPath, order }) => ({
      type: 'multi-repo',
      id,
      name,
      color: getNextSidebarColor(order),
      repos,
      worktrees: [],
      collapsed: false,
      order,
      sourceRepoPath,
      scripts: undefined,
    }),
    manifestRepositories: (members) =>
      members.map(({ id, name, repoPath, manifestUrl }) => ({
        id,
        name,
        repoPath,
        source: 'manifest',
        manifestUrl,
      })),
    availableWorkspaceId: (name, taken) =>
      buildAvailableWorkspaceId(name, taken),
    trackingWorkspaceName: async (items, repoPath) =>
      findTrackedWorkspaceForRepoPath(items, repoPath)?.name ??
      (await findAttachedRepository(items, repoPath))?.projectName,
    attachedWorkspaceName: async (items, repoPath) =>
      (await findAttachedRepository(items, repoPath))?.projectName,
    manifestSourceWorkspaceName: async (items, repoPath) =>
      items.find(
        (item) =>
          item.type === 'multi-repo' && item.sourceRepoPath === repoPath,
      )?.name ?? (await findAttachedRepository(items, repoPath))?.projectName,
    repositoryRemotes: (items) => resolveExistingRepoBindings(items),
    workspaceRootRemotes: (items) => resolveExistingWorkspaceBindings(items),
  },
  reservation: {
    commit: (publish, workspaceIds) =>
      commitWorkspaceCreation(publish, workspaceIds),
    markEffectsStarted: () => markWorkspaceCreationEffectsStarted(),
    reserveLocal: (workspaceId, ownedPaths, work) =>
      withLocalWorkspaceCreation(
        workspaceId,
        [getWorkspaceDir(workspaceId), ...ownedPaths],
        work,
      ),
    reserve: (workspaceId, ownedPaths, options) =>
      reserveWorkspaceCreation(
        workspaceId,
        [getWorkspaceDir(workspaceId), ...ownedPaths],
        options,
      ),
    recordRepository: (repository) =>
      recordWorkspaceCreationRepository(repository),
  },
  decisions: { applyWorkspaceAdditionDecision, applyWorkspaceCreationDecision },
  git: {
    clone: async (url, destination, progress) => {
      await (progress
        ? cloneRepositoryThroughWorker({
            kind: 'live-progress',
            url,
            destination,
            signal: progress.signal,
            onProgress: progress.onProgress,
          })
        : cloneRepositoryThroughWorker({
            kind: 'clone',
            url,
            destination,
            signal: untrackedClonesStop.signal,
          }));
    },
    cancelled: () => new CloneCancelledError(),
    normalizeRemote: (url) => normalizeRemoteUrl(url),
    sameRemote: (left, right) => remoteUrlsMatch(left, right),
    redactCredentials: (url) => redactRemoteUrlCredentials(url),
  },
  files: {
    readManifestMembers: async (repoPath) => {
      const manifest = await readCanopyJson(repoPath);
      return hasManifestRepos(manifest) ? (manifest.repos ?? []) : undefined;
    },
    managedReposDirectory: () => getDefaultReposDir(),
    uniqueDestination: (directory, preferredName) =>
      ensureUniqueDestination(directory, preferredName),
    createDestination: async (parentDirectory, destination) => {
      await mkdir(parentDirectory, { recursive: true });
      await mkdir(destination);
    },
    ensureSingleRepoManifest: (repoPath) =>
      ensureSingleRepoCanopyJson(repoPath),
  },
};

function personalCreationPorts(privateMemory: boolean): typeof createPorts {
  if (!privateMemory) return createPorts;
  return {
    ...createPorts,
    decisions: {
      ...createPorts.decisions,
      applyWorkspaceCreationDecision: (decision, beforeEffects) =>
        applyWorkspaceCreationDecision(decision, beforeEffects, true),
    },
  };
}

function isVisibleWorkspaceItem(item: SidebarItem): boolean {
  return !isRetiredTemporaryWorkspace(item);
}

async function readExistingSidebarItems(options?: {
  includeEmptyTemporary?: boolean;
  persistRemovalCleanup?: false;
}): Promise<SidebarItem[]> {
  const { items } =
    options?.persistRemovalCleanup === false
      ? await readAllSidebarItems({ persistRemovalCleanup: false })
      : await readAllSidebarItems();
  return options?.includeEmptyTemporary === true
    ? items
    : items.filter(isVisibleWorkspaceItem);
}

const heldWorkspaceIds = new Set<string>();
const workspaceIdentityHolders = new Set<() => Promise<readonly string[]>>();

export function registerWorkspaceIdentityHolder(
  holder: () => Promise<readonly string[]>,
): () => void {
  workspaceIdentityHolders.add(holder);
  return (): void => {
    workspaceIdentityHolders.delete(holder);
  };
}

export interface WorkspaceIdentityHold {
  readonly workspaceId: string;
  release(this: void): void;
}

export function holdAvailableWorkspaceId(
  workspaceName: string,
): Promise<WorkspaceIdentityHold> {
  return serializeWorkspaceMutation(async () => {
    const items = await readExistingSidebarItems({
      includeEmptyTemporary: true,
    });
    const workspaceId = await buildAvailableWorkspaceId(workspaceName, items);
    heldWorkspaceIds.add(workspaceId);
    return {
      workspaceId,
      release: (): void => {
        heldWorkspaceIds.delete(workspaceId);
      },
    };
  });
}

async function heldWorkspaceIdentities(): Promise<string[]> {
  const listed = await settleAll(
    [...workspaceIdentityHolders].map((holder) => holder()),
  );
  return [...heldWorkspaceIds, ...listed.flat()];
}

async function buildAvailableWorkspaceId(
  workspaceName: string,
  existingItems: ReadonlyArray<Pick<SidebarItem, 'id'>>,
): Promise<string> {
  const reservedItems = [
    ...existingItems,
    ...(await pendingWorkspaceCreationIds()).map((id) => ({ id })),
    ...(await heldWorkspaceIdentities()).map((id) => ({ id })),
    ...Object.keys((await readCoworkMigrationMap()).idMap).map((id) => ({
      id,
    })),
  ];
  while (true) {
    const candidate = buildWorkspaceId(workspaceName, reservedItems);
    const [indexEntry, directoryExists] = await settleAll([
      readWorkspaceIndexEntry(candidate),
      workspaceCreationPathOccupied(getWorkspaceDir(candidate)),
    ]);
    if (!indexEntry && !directoryExists) {
      return candidate;
    }
    reservedItems.push({ id: candidate });
  }
}

async function ensureUniqueDestination(
  baseDir: string,
  preferredName: string,
): Promise<string> {
  let candidate = join(baseDir, preferredName);
  let suffix = 2;
  const pendingPaths = new Set(await pendingWorkspaceCreationPaths());

  while (
    candidate === resolve(baseDir) ||
    pendingPaths.has(candidate) ||
    (await workspaceCreationPathOccupied(candidate))
  ) {
    candidate = join(baseDir, `${preferredName}-${suffix}`);
    suffix += 1;
  }

  return candidate;
}

export function buildWorkspaceId(
  workspaceName: string,
  existingItems: ReadonlyArray<Pick<SidebarItem, 'id'>>,
): string {
  const existingIds = new Set(existingItems.map((item) => item.id));
  const workspaceId = allocateSafeWorkspaceId(workspaceName, existingIds);
  validateId(workspaceId, 'project id');
  return workspaceId;
}

export function deriveTemporaryWorkspaceName(
  repos: readonly { readonly name: string }[],
): string {
  if (repos.length === 0) {
    return 'Temporary project';
  }
  if (repos.length === 1) {
    return repos[0].name;
  }
  if (repos.length === 2) {
    return `${repos[0].name} & ${repos[1].name}`;
  }
  const head = repos
    .slice(0, repos.length - 1)
    .map((repo) => repo.name)
    .join(', ');
  return `${head} & ${repos[repos.length - 1].name}`;
}

export function createTemporaryMultiRepoWorkspace(
  ...args: Parameters<typeof createAdmittedTemporaryWorkspace>
): Promise<MultiRepoSidebarItem> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    createAdmittedTemporaryWorkspace(...args),
  );
}

async function createAdmittedTemporaryWorkspace(
  repos: WorkspaceConfigFile['repos'],
  options?: {
    repoIdentityKeys?: string[];
    sourceWorkspaceIds?: string[];
    commit?: W5CommitOptions;
  },
): Promise<MultiRepoSidebarItem> {
  return serializeWorkspaceMutation(async () => {
    const items = await readExistingSidebarItems({
      includeEmptyTemporary: true,
    });
    const name = deriveTemporaryWorkspaceName(repos);
    const id = await buildAvailableWorkspaceId(name, items);
    const wsDir = getWorkspaceDir(id);
    markWorkspaceCreationEffectsStarted();
    await mkdir(wsDir, { recursive: true });

    const workspace: MultiRepoSidebarItem = {
      type: 'multi-repo',
      id,
      name,
      color: getNextSidebarColor(items.length),
      repos,
      worktrees: [],
      collapsed: false,
      order: items.length,
      temporary: true,
      alwaysShow: false,
      ...(options?.sourceWorkspaceIds
        ? { temporarySourceWorkspaceIds: options.sourceWorkspaceIds }
        : {}),
      ...(options?.repoIdentityKeys
        ? { temporaryRepoIdentityKeys: options.repoIdentityKeys }
        : {}),
    };

    let seeded = false;
    try {
      await commitW5BoundaryStep(
        options?.commit,
        options?.commit
          ? w5CompositionLocks({ manifests: [id], lists: [id] })
          : [],
        () =>
          createTemporaryCompositionRecords({
            source: 'temporary_workspace_create',
            workspace,
          }),
      );
      seeded = true;
      await scaffoldWorkspaceInstructions(
        { content: getDefaultWorkspaceClaudeMd(name), agentsMdAlias: true },
        {
          writeClaudeMd: (content) => createWorkspaceClaudeMd(id, content),
          ensureAgentsMdAlias: () => ensureAgentsMdSymlink(wsDir),
        },
      );
      await commitW5BoundaryStep(
        options?.commit,
        options?.commit ? w5CompositionLocks({ index: true }) : [],
        () =>
          indexTemporaryCompositionWorkspace({
            source: 'temporary_workspace_create',
            workspace,
          }),
      );
      await readAllSidebarItems();
      return workspace;
    } catch (error) {
      if (seeded || !(error instanceof CompositionRecordRefusedError)) {
        await cleanupCompositionDestination({
          source: 'temporary_workspace_create',
          workspaceId: id,
        });
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
  });
}

async function stageAddedWorkspace(
  persisted: SidebarItem,
  previousItems: SidebarItem[],
  preserveWorkspaceIds: string[],
  scoped: boolean,
): Promise<SidebarItem> {
  const written = await stageWorkspaceAddition(createPorts.decisions, {
    item: persisted,
    previousItems,
    preserveWorkspaceIds,
    scoped,
  });
  const added = written.items.find((item) => item.id === persisted.id);
  if (!added) throw new WorkspaceConfigUnreadableError();
  return added;
}

async function persistAddedWorkspace(
  item: SidebarItem,
  commit?: W5CommitOptions,
): Promise<SidebarItem> {
  return serializeWorkspaceMutation(async () => {
    const sidebarItems = await readAllSidebarItems();
    const persisted = { ...item, order: sidebarItems.items.length };
    return commitW5BoundaryStep(
      commit,
      commit
        ? w5CompositionLocks({
            index: true,
            manifests: [item.id],
            lists: [item.id],
          })
        : [],
      () =>
        stageAddedWorkspace(
          persisted,
          sidebarItems.items,
          getSidebarItemsPreserveWorkspaceIds(sidebarItems),
          !!commit,
        ),
    );
  });
}

async function resolveExistingWorkspaceBindings(
  items: SidebarItem[],
): Promise<WorkspaceRootRemote[]> {
  const repoPaths = items.flatMap((item) => {
    if (item.type === 'single-repo') return [item.repoPath];
    if (item.type === 'cowork' || !item.sourceRepoPath) return [];
    return [item.sourceRepoPath];
  });
  const attached = await readAttachedRepositories(items);

  return settleAll(
    [...repoPaths, ...attached.map(({ repoPath }) => repoPath)].map(
      async (repoPath) => ({
        repoPath,
        remoteUrl: await getRemoteUrl(repoPath),
      }),
    ),
  );
}

async function resolveExistingRepoBindings(
  items: SidebarItem[],
): Promise<TrackedRepositoryRemote[]> {
  const candidates = items.flatMap((item) => {
    if (item.type === 'single-repo') {
      return [{ repoName: item.name, repoPath: item.repoPath }];
    }

    if (item.type === 'cowork') {
      return [];
    }

    return item.repos.map((repo) => ({
      repoName: repo.name,
      repoPath: repo.repoPath,
    }));
  });
  const attached = (await readAttachedRepositories(items)).map(
    ({ name, repoPath }) => ({ repoName: name, repoPath }),
  );

  return settleAll(
    [...candidates, ...attached].map(async (candidate) => ({
      repoName: candidate.repoName,
      repoPath: candidate.repoPath,
      remoteUrl: await getRemoteUrl(candidate.repoPath),
    })),
  );
}

export async function ensureSingleRepoCanopyJson(
  repoPath: string,
): Promise<void> {
  const existing = await readCanopyJson(repoPath);
  if (existing === null) {
    markWorkspaceCreationEffectsStarted();
    await writeCanopyJson(repoPath, { version: 1 });
    return;
  }

  if (Object.prototype.hasOwnProperty.call(existing, 'repos')) {
    throw new Error(
      'Single-repo projects must not contain a "repos" field in canopy.json',
    );
  }
}

export async function listWorkspaceItems(options?: {
  includeEmptyTemporary?: boolean;
  persistRemovalCleanup?: false;
}): Promise<SidebarItem[]> {
  return readExistingSidebarItems(options);
}

async function resolveRealPath(candidatePath: string): Promise<string> {
  return realpath(candidatePath).catch(() => resolve(candidatePath));
}

function collectWorkspaceRootPaths(items: SidebarItem[]): string[] {
  const rootPaths: string[] = [];

  for (const item of items) {
    if (item.type === 'single-repo') {
      rootPaths.push(item.repoPath);
      continue;
    }

    if (item.type === 'multi-repo') {
      if (item.sourceRepoPath) {
        rootPaths.push(item.sourceRepoPath);
      }
      for (const repo of item.repos) {
        rootPaths.push(repo.repoPath);
      }
      continue;
    }

    if (item.externalPath) {
      rootPaths.push(item.externalPath);
    }
  }

  return rootPaths;
}

export async function assertFolderIsImportable(
  resolvedFolderPath: string,
  items: SidebarItem[],
  options: {
    readonly allowInsideDataDir?: boolean;
    readonly ignoreAttachedRepositories?: boolean;
  } = {},
): Promise<void> {
  const resolvedDataDir = await resolveRealPath(getDataDir());
  if (
    options.allowInsideDataDir !== true &&
    (resolvedFolderPath === resolvedDataDir ||
      isPathInside(resolvedDataDir, resolvedFolderPath))
  ) {
    refuseWorkspaceCreation(
      'not-importable',
      `Cannot add a folder inside the app data directory: ${resolvedFolderPath}`,
    );
  }

  if (
    options.allowInsideDataDir !== true &&
    isPathInside(resolvedFolderPath, resolvedDataDir)
  ) {
    refuseWorkspaceCreation(
      'not-importable',
      `Cannot add a folder that contains the app data directory: ${resolvedFolderPath}`,
    );
  }

  const attached =
    options.ignoreAttachedRepositories === true
      ? []
      : await readAttachedRepositories(items);
  const existingRootPaths = await settleAll(
    [
      ...collectWorkspaceRootPaths(items),
      ...attached.map(({ repoPath }) => repoPath),
    ].map((rootPath) => resolveRealPath(rootPath)),
  );

  for (const existingRootPath of existingRootPaths) {
    if (resolvedFolderPath === existingRootPath) {
      refuseWorkspaceCreation(
        'already-tracked',
        `This folder is already tracked as a project: ${resolvedFolderPath}`,
      );
    }

    if (isPathInside(existingRootPath, resolvedFolderPath)) {
      refuseWorkspaceCreation(
        'not-importable',
        `Cannot add a folder nested inside an existing project: ${resolvedFolderPath}`,
      );
    }

    if (isPathInside(resolvedFolderPath, existingRootPath)) {
      refuseWorkspaceCreation(
        'not-importable',
        `Cannot add a folder that contains an existing project: ${resolvedFolderPath}`,
      );
    }
  }
}

function findTrackedWorkspaceForRepoPath(
  items: readonly SidebarItem[],
  repoPath: string,
): SidebarItem | undefined {
  return items.find(
    (item) =>
      (item.type === 'single-repo' && item.repoPath === repoPath) ||
      (item.type === 'multi-repo' && item.sourceRepoPath === repoPath),
  );
}

async function findTrackedWorkspacesForFolder(
  items: readonly SidebarItem[],
  repoPath: string,
): Promise<SidebarItem[]> {
  const folder = await resolveRealPath(repoPath);
  const matches = await settleAll(
    items.map(async (item) => {
      const tracked =
        item.type === 'single-repo'
          ? item.repoPath
          : item.type === 'multi-repo'
            ? item.sourceRepoPath
            : undefined;
      if (tracked === undefined) return undefined;
      return tracked === repoPath || (await resolveRealPath(tracked)) === folder
        ? item
        : undefined;
    }),
  );
  return matches.filter((item): item is SidebarItem => item !== undefined);
}

async function findAttachedRepository(
  items: readonly SidebarItem[],
  repoPath: string,
): Promise<AttachedRepository | undefined> {
  const folder = await resolveRealPath(repoPath);
  for (const attached of await readAttachedRepositories(items))
    if ((await resolveRealPath(attached.repoPath)) === folder) return attached;
  return undefined;
}

export async function checkAddWorkspaceFromFolder(
  request: CheckAddWorkspaceFromFolderRequest,
): Promise<AddWorkspaceFromFolderCheck> {
  const repoPath = request?.repoPath;
  if (typeof repoPath !== 'string' || !isAbsolute(repoPath)) {
    throw new Error('repoPath must be an absolute path');
  }
  if (!(await isGitRepo(repoPath))) {
    return { status: 'not-tracked' };
  }
  const items = await readExistingSidebarItems({ includeEmptyTemporary: true });
  const [duplicate, conflict] = await findTrackedWorkspacesForFolder(
    items,
    repoPath,
  );
  if (!duplicate) {
    return { status: 'not-tracked' };
  }
  if (conflict) {
    throw new Error('Repository has conflicting tracked workspace bindings');
  }
  const owner = duplicate.owner;
  return {
    status: 'already-tracked',
    workspaceId: duplicate.id,
    owner: owner
      ? {
          type: owner.type,
          organizationId: owner.organizationId,
          projectId: owner.projectId,
          instanceId: owner.instanceId,
          bindingGeneration: owner.bindingGeneration,
        }
      : null,
  };
}

export function importWorkspaceFromRepoPath(
  ...args: Parameters<typeof importAdmittedWorkspaceFromRepoPath>
): Promise<SidebarItem> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    importAdmittedWorkspaceFromRepoPath(...args),
  );
}

async function importAdmittedWorkspaceFromRepoPath(
  repoPath: string,
): Promise<SidebarItem> {
  if (!isAbsolute(repoPath)) {
    refuseWorkspaceCreation(
      'invalid-path',
      'repoPath must be an absolute path',
    );
  }

  await assertImportFolderExists(repoPath);
  const isRepo = await isGitRepo(repoPath);
  if (!isRepo) {
    const resolvedFolderPath = await resolveRealPath(repoPath);
    return serializeWorkspaceMutation(async () => {
      const items = await readExistingSidebarItems({
        includeEmptyTemporary: true,
      });
      await assertFolderIsImportable(resolvedFolderPath, items);
      return createExternalCoworkWorkspace(resolvedFolderPath);
    });
  }

  const manifest = await readCanopyJson(repoPath);
  if (hasManifestRepos(manifest)) {
    return (await importManifestWorkspace(createPorts, repoPath)).workspace;
  }

  return commitNewWorkspace(
    createPorts,
    async (items) => {
      await assertRepositoryNotTracked(items, repoPath);
      const name = basename(repoPath);
      return createPorts.plan.singleRepoItem({
        id: await buildAvailableWorkspaceId(name, items),
        name,
        repoPath,
        order: items.length,
      });
    },
    { effects: () => ensureSingleRepoCanopyJson(repoPath) },
  );
}

async function assertRepositoryNotTracked(
  items: readonly SidebarItem[],
  repoPath: string,
): Promise<void> {
  const [tracking] = await findTrackedWorkspacesForFolder(items, repoPath);
  if (tracking !== undefined) {
    refuseWorkspaceCreation(
      'already-tracked',
      `This repository is already tracked as project "${tracking.name}"`,
    );
  }
  const attached = await findAttachedRepository(items, repoPath);
  if (attached !== undefined) {
    refuseWorkspaceCreation(
      'already-tracked',
      `This repository is already attached to project "${attached.projectName}"`,
    );
  }
}

export interface AddWorkspaceFromRemoteProgress {
  signal: AbortSignal;
  onDestination: (
    path: string,
    releaseRemovedDestination: () => Promise<void>,
  ) => void;
  onProgress: (update: GitCloneProgressUpdate) => void;
  onCloned: () => void;
}

export function addWorkspaceFromRemote(
  ...args: Parameters<typeof addAdmittedWorkspaceFromRemote>
): Promise<SidebarItem> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    addAdmittedWorkspaceFromRemote(...args),
  );
}

function addAdmittedWorkspaceFromRemote(
  remoteUrl: string,
  destinationDir: string,
  progress?: AddWorkspaceFromRemoteProgress,
  privateMemory = false,
): Promise<SidebarItem> {
  return cloneRemoteWorkspace(
    personalCreationPorts(privateMemory),
    remoteUrl,
    destinationDir,
    progress,
  );
}

export function registerSingleRepoWorkspaceWithoutManifest(
  ...args: Parameters<typeof registerAdmittedSingleRepoWorkspace>
): Promise<SingleRepoSidebarItem> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    registerAdmittedSingleRepoWorkspace(...args),
  );
}

async function registerAdmittedSingleRepoWorkspace(
  repoPath: string,
  preferredName?: string,
): Promise<SingleRepoSidebarItem> {
  if (!isAbsolute(repoPath)) {
    refuseWorkspaceCreation(
      'invalid-path',
      'repoPath must be an absolute path',
    );
  }
  const manifest = await readCanopyJson(repoPath);
  if (hasManifestRepos(manifest)) {
    refuseWorkspaceCreation(
      'not-importable',
      'This repository declares a multi-repo project; add it from the sidebar instead',
    );
  }
  return withSplitDestinationWorkspaceCreationLock(async () => {
    if (!(await isGitRepo(repoPath))) {
      refuseWorkspaceCreation(
        'not-a-repository',
        'This folder is no longer a git repository',
      );
    }
    return commitNewWorkspace(
      createPorts,
      async (items) => {
        await assertRepositoryNotTracked(items, repoPath);
        await assertFolderIsImportable(await resolveRealPath(repoPath), items);
        const name = preferredName?.trim() || basename(repoPath);
        return createPorts.plan.singleRepoItem({
          id: await buildAvailableWorkspaceId(name, items),
          name,
          repoPath,
          order: items.length,
        });
      },
      {},
    );
  });
}

export class WorkspaceIdentityInUseError extends Error {
  constructor() {
    super('Workspace identity is already in use');
    this.name = 'WorkspaceIdentityInUseError';
  }
}

export async function findOrCreateSingleRepoWorkspaceForRepo(
  repoPath: string,
  preferredName?: string,
  options?: {
    splitDestinationLeaseHeld?: boolean;
    localWorkspaceId?: string;
    commit?: W5CommitOptions;
  },
): Promise<{ workspace: SingleRepoSidebarItem; created: boolean }> {
  if (!isAbsolute(repoPath)) {
    throw new Error('repoPath must be an absolute path');
  }
  if (options?.localWorkspaceId)
    validateId(options.localWorkspaceId, 'workspace id');
  const identityKey = await getGitCommonDir(repoPath);
  const findOrCreate = async (): Promise<{
    workspace: SingleRepoSidebarItem;
    created: boolean;
  }> => {
    return withSplitDestinationWorkspaceCreationLock(async () => {
      const items = await readExistingSidebarItems({
        includeEmptyTemporary: true,
      });
      for (const item of items) {
        if (item.type !== 'single-repo') {
          continue;
        }
        const itemIdentity = await getGitCommonDir(item.repoPath).catch(
          () => null,
        );
        if (itemIdentity === identityKey) {
          return { workspace: item, created: false };
        }
      }

      await ensureSingleRepoCanopyJson(repoPath);
      const name = preferredName?.trim() || basename(repoPath);
      const workspaceId =
        options?.localWorkspaceId ??
        (await buildAvailableWorkspaceId(name, items));
      if (items.some((item) => item.id === workspaceId))
        throw new WorkspaceIdentityInUseError();
      if (
        options?.localWorkspaceId &&
        (await readWorkspaceIndexEntry(workspaceId)) !== null
      )
        throw new WorkspaceIdentityInUseError();
      if (
        options?.localWorkspaceId &&
        (await pathExists(getWorkspaceDir(workspaceId)))
      )
        throw new WorkspaceIdentityInUseError();
      const workspace = createPorts.plan.singleRepoItem({
        id: workspaceId,
        name,
        repoPath,
        order: items.length,
      });
      const persisted = await persistAddedWorkspace(workspace, options?.commit);
      if (persisted.type !== 'single-repo') {
        throw new Error(
          'Destination project was persisted with an unexpected type',
        );
      }
      return { workspace: persisted, created: true };
    });
  };
  const admitted = (): ReturnType<typeof findOrCreate> =>
    withStorageAdmission(PROJECT_W5_STORAGE, findOrCreate);
  return options?.splitDestinationLeaseHeld
    ? admitted()
    : withSplitDestinationWorkspaceLock(identityKey, admitted);
}

function boundCreateRefusal(error: unknown): unknown {
  if (!isBoundCreateIdentityInUse(error)) return error;
  return error instanceof Error &&
    error.message === BOUND_BINDING_MISMATCH_MESSAGE
    ? new Error(BOUND_BINDING_MISMATCH_MESSAGE)
    : new WorkspaceIdentityInUseError();
}

const BOUND_BINDING_MISMATCH_MESSAGE =
  'Existing workspace has a different organization binding';

export async function createBoundSingleRepoWorkspace(input: {
  repoPath: string;
  preferredName?: string;
  owner: WorkspaceOwnerBinding;
  localWorkspaceId: string;
}): Promise<{ workspaceId: string; created: boolean }> {
  if (!isAbsolute(input.repoPath))
    throw new Error('repoPath must be an absolute path');
  const owner = normalizeWorkspaceOwner(input.owner);
  if (!owner) throw new Error('Invalid organization workspace binding');
  validateId(input.localWorkspaceId, 'workspace id');
  const identityKey = await getGitCommonDir(input.repoPath);
  return withSplitDestinationWorkspaceLock(identityKey, () =>
    withSplitDestinationWorkspaceCreationLock(async () => {
      const created = await createBoundWorkspaceOnDaemon({
        localWorkspaceId: input.localWorkspaceId,
        owner,
        variant: {
          kind: 'single_repo',
          repoPath: input.repoPath,
          ...(input.preferredName !== undefined && {
            preferredName: input.preferredName,
          }),
        },
      }).catch((error: unknown) => {
        throw boundCreateRefusal(error);
      });
      await readAllSidebarItems();
      return { workspaceId: created.workspaceId, created: created.created };
    }),
  );
}

export async function createBoundMultiRepoSetupWorkspace(input: {
  path: string;
  localWorkspaceId: string;
  owner: WorkspaceOwnerBinding;
  name: string;
  repositories: MultiRepoSetupRepository[];
}): Promise<{ workspaceId: string; created: boolean }> {
  const owner = normalizeWorkspaceOwner(input.owner);
  if (
    !owner ||
    !isAbsolute(input.path) ||
    input.repositories.length < 1 ||
    input.repositories.some((entry) => !entry.validated)
  )
    throw new Error('Invalid bound multi-repo setup');
  validateId(input.localWorkspaceId, 'workspace id');
  return withSplitDestinationWorkspaceCreationLock(async () => {
    const created = await createBoundWorkspaceOnDaemon({
      localWorkspaceId: input.localWorkspaceId,
      owner,
      variant: {
        kind: 'multi_repo',
        path: input.path,
        name: input.name,
        repositories: input.repositories.map((entry) => ({
          relativePath: entry.relativePath,
          repository: {
            host: entry.repository.host,
            owner: entry.repository.owner,
            name: entry.repository.name,
          },
        })),
      },
    }).catch((error: unknown) => {
      throw boundCreateRefusal(error);
    });
    if (created.created) {
      recordWorkspaceCrudTelemetry({
        action: 'create',
        workspaceId: created.workspaceId,
        source: 'org-shared-multi-repo-setup',
      });
    }
    if (!(await pathExists(getWorkspaceClaudeMdPath(created.workspaceId)))) {
      await scaffoldWorkspaceInstructions(
        {
          content: getDefaultWorkspaceClaudeMd(input.name),
          agentsMdAlias: false,
        },
        {
          writeClaudeMd: (content) =>
            createWorkspaceClaudeMd(created.workspaceId, content),
          ensureAgentsMdAlias: () =>
            ensureAgentsMdSymlink(getWorkspaceDir(created.workspaceId)),
        },
      ).catch((error: unknown) => {
        logMainProcessWarn(
          '[workspace-service] Default CLAUDE.md scaffold failed for a bound setup workspace',
          error,
        );
      });
    }
    await readAllSidebarItems();
    return { workspaceId: created.workspaceId, created: created.created };
  });
}

export async function acquireSplitDestinationWorkspaceLeases(
  repoPaths: string[],
): Promise<() => void> {
  for (const repoPath of repoPaths) {
    if (!isAbsolute(repoPath)) {
      throw new Error('repoPath must be an absolute path');
    }
  }
  const identityKeys = Array.from(
    new Set(await settleAll(repoPaths.map((path) => getGitCommonDir(path)))),
  ).sort();
  const releases: Array<() => void> = [];
  try {
    for (const identityKey of identityKeys) {
      releases.push(
        await acquireKeyedLock(splitDestinationWorkspaceLocks, identityKey),
      );
    }
  } catch (error) {
    for (const release of releases.reverse()) {
      release();
    }
    throw error;
  }
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    for (const release of releases.reverse()) {
      release();
    }
  };
}

export function createNewSingleRepoWorkspace(
  ...args: Parameters<typeof createAdmittedSingleRepoWorkspace>
): Promise<SidebarItem> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    createAdmittedSingleRepoWorkspace(...args),
  );
}

async function createAdmittedSingleRepoWorkspace(
  name: string,
): Promise<SidebarItem> {
  const normalizedName = name.trim();
  if (!normalizedName)
    refuseWorkspaceCreation('name-required', 'Project name is required');
  return commitNewWorkspace(
    createPorts,
    async (items) =>
      createPorts.plan.singleRepoItem({
        id: await buildAvailableWorkspaceId(normalizedName, items),
        name: normalizedName,
        repoPath: await ensureUniqueDestination(
          getDefaultReposDir(),
          safeWorkspaceIdBase(normalizedName),
        ),
        order: items.length,
      }),
    {
      ownedPaths: (item) =>
        item.type === 'single-repo' ? [item.repoPath] : [],
      effects: async (item) => {
        if (item.type !== 'single-repo')
          throw new Error('Unexpected workspace type');
        markWorkspaceCreationEffectsStarted();
        await mkdir(getDefaultReposDir(), { recursive: true });
        await mkdir(item.repoPath);
        await initializeRepositoryThroughWorker({
          kind: 'seeded',
          directory: item.repoPath,
          name: normalizedName,
        });
        await ensureSingleRepoCanopyJson(item.repoPath);
      },
    },
  );
}

export async function initNewLocalRepoFolder(name: string): Promise<string> {
  const normalizedName = name.trim();
  if (!normalizedName) {
    refuseWorkspaceCreation('name-required', 'Project name is required');
  }
  const destinationRoot = getDefaultReposDir();
  markWorkspaceCreationEffectsStarted();
  await mkdir(destinationRoot, { recursive: true });
  const destinationPath = await reserveUniqueDestination(
    destinationRoot,
    slugify(normalizedName) || 'workspace',
  );
  await initializeRepositoryThroughWorker({
    kind: 'seeded',
    directory: destinationPath,
    name: normalizedName,
  });
  await ensureSingleRepoCanopyJson(destinationPath);
  return destinationPath;
}

async function prepareNewMultiRepoWorkspace(
  id: string,
  normalizedName: string,
  plannedSourceRepoPath: string,
): Promise<string> {
  const wsDir = getWorkspaceDir(id);
  markWorkspaceCreationEffectsStarted();
  await mkdir(dirname(wsDir), { recursive: true });
  await mkdir(wsDir);
  const config: WorkspaceConfigFile = {
    version: 1,
    type: 'multi-repo',
    repos: [],
  };
  await scaffoldWorkspaceInstructions(
    {
      content: getDefaultWorkspaceClaudeMd(normalizedName),
      agentsMdAlias: false,
    },
    {
      writeClaudeMd: (content) => createWorkspaceClaudeMd(id, content),
      ensureAgentsMdAlias: () => ensureAgentsMdSymlink(wsDir),
    },
  );
  return prepareNewWorkspaceSourceRepo(
    id,
    normalizedName,
    config,
    plannedSourceRepoPath,
  );
}

export function createAndPersistNewMultiRepoWorkspace(
  ...args: Parameters<typeof createAndPersistAdmittedMultiRepoWorkspace>
): Promise<MultiRepoSidebarItem> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    createAndPersistAdmittedMultiRepoWorkspace(...args),
  );
}

async function createAndPersistAdmittedMultiRepoWorkspace(
  name: string,
  privateMemory = false,
): Promise<MultiRepoSidebarItem> {
  const normalizedName = name.trim();
  if (!normalizedName) {
    refuseWorkspaceCreation('name-required', 'Project name is required');
  }
  return commitNewWorkspace(
    personalCreationPorts(privateMemory),
    async (items) => {
      const id = await buildAvailableWorkspaceId(normalizedName, items);
      const sourceRepoPath = await ensureUniqueDestination(
        getDefaultReposDir(),
        sanitizeWorkspaceSourceRepoName(normalizedName),
      );
      return createPorts.plan.multiRepoItem({
        id,
        name: normalizedName,
        repos: [],
        sourceRepoPath,
        order: items.length,
      });
    },
    {
      ownedPaths: (item) => (item.sourceRepoPath ? [item.sourceRepoPath] : []),
      effects: async (item) => {
        if (!item.sourceRepoPath)
          throw new Error('Missing planned source repository');
        await recordWorkspaceCreationRepository({
          id: 'source',
          role: 'source',
          owned: true,
          path: item.sourceRepoPath,
          action: 'initialize',
          status: 'started',
        });
        item.sourceRepoPath = await prepareNewMultiRepoWorkspace(
          item.id,
          normalizedName,
          item.sourceRepoPath,
        );
        await recordWorkspaceCreationRepository({
          id: 'source',
          role: 'source',
          owned: true,
          path: item.sourceRepoPath,
          action: 'initialize',
          status: 'completed',
        });
      },
    },
  );
}

export function importMultiRepoWorkspaceManifestFromRepo(
  ...args: Parameters<typeof importAdmittedWorkspaceManifest>
): Promise<WorkspaceImportFromRepoResponse> {
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    importAdmittedWorkspaceManifest(...args),
  );
}

async function importAdmittedWorkspaceManifest(
  repoPath: string,
): Promise<WorkspaceImportFromRepoResponse> {
  if (!repoPath || !isAbsolute(repoPath)) {
    refuseWorkspaceCreation(
      'invalid-path',
      'repoPath must be an absolute path',
    );
  }

  const isRepo = await isGitRepo(repoPath);
  if (!isRepo) {
    refuseWorkspaceCreation(
      'not-a-repository',
      `Not a git repository: ${repoPath}`,
    );
  }

  return importManifestWorkspace(createPorts, repoPath);
}

export async function registerCloudProjectMultiRepoWorkspace(input: {
  path: string;
  localWorkspaceId: string;
  name: string;
  repositories: WorkspaceConfigFile['repos'];
  suppressedRepoIds: string[];
}): Promise<MultiRepoSidebarItem> {
  if (
    !isAbsolute(input.path) ||
    input.repositories.some((repo) => !isAbsolute(repo.repoPath))
  )
    throw new Error('Invalid cloud project setup');
  validateId(input.localWorkspaceId, 'workspace id');
  for (const repo of input.repositories) validateId(repo.id, 'repository id');
  return withStorageAdmission(PROJECT_W5_STORAGE, () =>
    withSplitDestinationWorkspaceCreationLock(async () => {
      const items = await readExistingSidebarItems({
        includeEmptyTemporary: true,
      });
      const current = items.find((item) => item.id === input.localWorkspaceId);
      if (current) {
        if (
          current.type !== 'multi-repo' ||
          current.sourceRepoPath !== input.path ||
          current.owner !== undefined
        )
          throw new WorkspaceIdentityInUseError();
        return current;
      }
      if (await readWorkspaceIndexEntry(input.localWorkspaceId))
        throw new WorkspaceIdentityInUseError();
      if (await pathExists(getWorkspaceDir(input.localWorkspaceId))) {
        const orphan = await readWorkspaceConfig(input.localWorkspaceId);
        if (
          !orphan ||
          orphan.type !== 'multi-repo' ||
          orphan.sourceRepoPath !== input.path ||
          orphan.owner !== undefined
        )
          throw new WorkspaceIdentityInUseError();
      }
      return commitNewWorkspace(
        createPorts,
        (live): Promise<MultiRepoSidebarItem> =>
          Promise.resolve({
            ...createPorts.plan.multiRepoItem({
              id: input.localWorkspaceId,
              name: input.name,
              repos: input.repositories,
              sourceRepoPath: input.path,
              order: live.length,
            }),
            ...(input.suppressedRepoIds.length > 0
              ? { suppressedRepoIds: input.suppressedRepoIds }
              : {}),
          }),
        {
          effects: async () => {
            await mkdir(getWorkspaceDir(input.localWorkspaceId), {
              recursive: true,
            });
            await scaffoldWorkspaceInstructions(
              {
                content: getDefaultWorkspaceClaudeMd(input.name),
                agentsMdAlias: false,
              },
              {
                writeClaudeMd: (content) =>
                  createWorkspaceClaudeMd(input.localWorkspaceId, content),
                ensureAgentsMdAlias: () =>
                  ensureAgentsMdSymlink(
                    getWorkspaceDir(input.localWorkspaceId),
                  ),
              },
            );
          },
        },
      );
    }),
  );
}
