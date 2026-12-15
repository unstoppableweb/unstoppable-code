import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import type { BigIntStats } from 'node:fs';
import { lstat, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  FileDelegationStorage,
  type DelegationRecordVersionCounts,
} from '@canopy/desktop-shared/node/delegation/storage';
import {
  APP_ADVISOR_WORKTREE_ID,
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  normalizeActivitySectionOrder,
  type WorkspaceIndexSnapshot,
} from '../../lib/workspace-index-repository';
import { desktopW5FileStore } from '../../lib/w5-commit-log-file-store';
import {
  getAppManagedChatWorkspaceDir,
  getAppWorkspacesRootDir,
  getWorkspaceDir,
  getWorkspacesRootDir,
} from '../../lib/paths';
import { isSealedChatScopeId } from '../../lib/chat-scope-file-codec';
import {
  readWorkspaceWorktreesDetailed,
  readWorkspaceConfigDetailed,
  type WorktreeListAuthority,
} from '../../lib/workspace-persistence';
import { validateId } from '../../lib/validation';
import type { WorkspaceType } from '@canopy/desktop-shared/types';
import { parseWorkEntriesFile } from '../../lib/cowork-work-entries-file';
import { isE2eBuild } from '../../lib/e2e-gate';
import { logMainProcessInfo } from '../../lib/main-process-logging';
import {
  boundStartupStreamRepairCheckpointScopes,
  readStartupStreamRepairState,
  type StartupStreamRepairCheckpointState,
  writeStartupStreamRepairCheckpoint,
} from './startup-stream-repair-checkpoint';

export interface StartupStreamRepairScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly identity: string;
  readonly runsDirectory?: string;
  /**
   * The runs directory's exact dev and inode as discovery read them. The
   * repair pass must open this same directory, or the scope fails.
   */
  readonly expectedRunsDirectory?: {
    readonly dev: bigint;
    readonly ino: bigint;
  };
  readonly revalidateScope: () => boolean | Promise<boolean>;
}

export interface StartupStreamRepairCandidate {
  readonly scope: StartupStreamRepairScope;
  readonly runsDirectory?: string;
  /**
   * The runs directory's dev and inode as discovery read them. The count
   * must open this same directory, or the scope fails.
   */
  readonly expectedRunsDirectory?: {
    readonly dev: bigint;
    readonly ino: bigint;
  };
}

export interface StartupStreamRepairDiscovery {
  readonly scopes: readonly StartupStreamRepairScope[];
  readonly provisionalRecordCount: number;
  readonly failed: number;
  readonly complete: boolean;
  /**
   * Positive version 3 record counts per scope (`<projectId>/<worktreeId>`).
   */
  readonly streamRecordCounts: Readonly<Record<string, number>>;
}

export interface StartupStreamRepairSummary {
  readonly discovered: number;
  readonly repaired: number;
  readonly skipped: number;
  readonly failed: number;
  readonly durationMs: number;
}

export interface StartupStreamRepairScopeResult {
  readonly repaired: number;
  readonly failed: number;
  readonly skipped: boolean;
  /** Version 3 records that the repair read observed, when it completed. */
  readonly observedStreamRecords?: number;
}

interface ReadOnlyResult {
  readonly missing: boolean;
  readonly counts: Pick<DelegationRecordVersionCounts, 'v3'> &
    Partial<Pick<DelegationRecordVersionCounts, 'v1' | 'v2'>>;
  /** Records the scan could not read or validate; each fails its scope. */
  readonly damaged?: number;
}

interface DiscoveryScope extends StartupStreamRepairScope {
  readonly provisionalRecordCount: number;
}

interface JobDiscovery {
  readonly scopes: readonly StartupStreamRepairScope[];
  readonly failed: number;
  readonly complete: boolean;
  readonly streamRecordCounts?: Readonly<Record<string, number>>;
}

/** What the job writes with a checkpoint (checkpoint version 2). */
export interface StartupStreamRepairCheckpointDetails {
  readonly scopes: Readonly<Record<string, number>>;
  /** Keep this earlier cutoff instead of advancing it (the zero-count guard). */
  readonly keepCutoff?: number;
}

export interface StartupStreamRepairJobDependencies {
  readonly discover: () => Promise<JobDiscovery>;
  /**
   * ONE read of the last checkpoint per pass: its cutoff and, for version 2,
   * its per-scope record counts come from the same file.
   */
  readonly readRepairCheckpoint: (
    now: number,
  ) => Promise<StartupStreamRepairCheckpointState | undefined>;
  readonly writeCheckpoint: (
    passStartedAt: number,
    details?: StartupStreamRepairCheckpointDetails,
  ) => Promise<void>;
  readonly repairScope: (
    scope: StartupStreamRepairScope,
    cutoff: number | undefined,
  ) => Promise<StartupStreamRepairScopeResult>;
  readonly now: () => number;
  readonly logMainProcessInfo: (message: string, context?: unknown) => void;
  readonly isE2eBuild: () => boolean;
  readonly e2eOptedIn: () => boolean;
}

export interface StartupStreamRepairJob {
  start(): Promise<StartupStreamRepairSummary>;
  shutdown(): Promise<void>;
  result(): StartupStreamRepairSummary | undefined;
}

const APP_MANAGED_PROJECT_IDS: readonly string[] = [
  // Default Bot only: the only Bot until the Bot registry lists the rest.
  APP_ADVISOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
];

// These paths are permanently app-managed in paths.ts. The other reserved
// IDs can also be real indexed workspaces; in that case their index/manifest
// is authoritative and their canonical root is workspaces/<id>.
const PERMANENT_APP_MANAGED_PROJECT_IDS: readonly string[] = [
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
];

const workspaceIndex = createW5RecordImageReaders({
  root: getWorkspacesRootDir,
  store: desktopW5FileStore,
}).index(normalizeActivitySectionOrder);

function errnoCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null || !('code' in error))
    return undefined;
  return typeof error.code === 'string' ? error.code : undefined;
}

function isValidScopeId(value: string): boolean {
  try {
    validateId(value, 'delegation scope id');
    return true;
  } catch {
    return false;
  }
}

function shouldSkipSealedWorkflowScope(
  projectId: string,
  scopeId: string,
): boolean {
  // A sealed workflow assistant scope is never read here. A workflow
  // assistant can't start a managed delegation (the delegation gate refuses
  // its runtime), and run records aren't sealed: a phase that lets it
  // delegate seals them and repairs these scopes through the codec.
  return (
    projectId === PIPELINE_EDITOR_PROJECT_ID && isSealedChatScopeId(scopeId)
  );
}

/** Exact (bigint) dev and inode text; every revalidation compares this. */
function identityOf(info: BigIntStats): string {
  return `${String(info.dev)}:${String(info.ino)}`;
}

type DirectoryIdentityRead =
  | {
      readonly kind: 'present';
      readonly identity: string;
      /** Exact (unrounded) dev and inode, for the expected-directory check. */
      readonly dev: bigint;
      readonly ino: bigint;
    }
  | { readonly kind: 'missing' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'error' };

async function readDirectoryIdentity(
  directory: string,
): Promise<DirectoryIdentityRead> {
  try {
    const info = await lstat(directory, { bigint: true });
    return info.isDirectory()
      ? {
          kind: 'present',
          // The exact text of identityOf: the revalidation reads admit repair
          // writes, so they never compare rounded values.
          identity: identityOf(info),
          dev: info.dev,
          ino: info.ino,
        }
      : { kind: 'invalid' };
  } catch (error) {
    return errnoCode(error) === 'ENOENT'
      ? { kind: 'missing' }
      : { kind: 'error' };
  }
}

async function readWorkspaceIndex(): Promise<WorkspaceIndexSnapshot> {
  return workspaceIndex.read();
}

function hasWorkspace(
  index: WorkspaceIndexSnapshot,
  projectId: string,
): boolean {
  return (
    index.authority === 'ok' &&
    index.entries.some((entry) => entry.id === projectId)
  );
}

function indexedScopeDirectory(projectId: string, worktreeId: string): string {
  return path.join(
    getWorkspaceDir(projectId),
    'worktree-data',
    worktreeStorageKey(projectId, worktreeId),
  );
}

function appManagedScopeDirectory(
  projectId: string,
  worktreeId: string,
): string {
  return path.join(
    getAppManagedChatWorkspaceDir(projectId),
    'worktree-data',
    worktreeId,
  );
}

async function readWorkEntriesAt(
  filePath: string,
): Promise<Awaited<ReturnType<typeof parseWorkEntriesFile>>> {
  return parseWorkEntriesFile(await readFile(filePath, 'utf8'));
}

function worktreeAuthorityIsComplete(
  authority: WorktreeListAuthority,
): boolean {
  return authority === 'ok' || authority === 'absent';
}

async function revalidateIndexedScope(
  projectId: string,
  worktreeId: string,
  createdAt: string,
  workspaceType: WorkspaceType,
  scopeDirectory: string,
  scopeIdentity: string,
  runsDirectory: string,
  runsIdentity: string,
): Promise<boolean> {
  const index = await readWorkspaceIndex();
  if (!hasWorkspace(index, projectId)) return false;
  const manifest = await readWorkspaceConfigDetailed(projectId);
  if (manifest.authority !== 'ok' || manifest.config.type !== workspaceType)
    return false;
  const worktrees = await readWorkspaceWorktreesDetailed(projectId, {
    persistRemovalCleanup: false,
  });
  if (worktrees.authority !== 'ok') return false;
  const current = worktrees.worktrees.find(
    (entry) => entry.uuid === worktreeId,
  );
  if (!current || current.createdAt !== createdAt) return false;
  try {
    const [scopeInfo, runsInfo] = await Promise.all([
      lstat(scopeDirectory, { bigint: true }),
      lstat(runsDirectory, { bigint: true }),
    ]);
    return (
      scopeInfo.isDirectory() &&
      identityOf(scopeInfo) === scopeIdentity &&
      runsInfo.isDirectory() &&
      identityOf(runsInfo) === runsIdentity
    );
  } catch {
    return false;
  }
}

async function revalidateAppManagedScope(
  appWorkspaceDirectory: string,
  scopeDirectory: string,
  runsDirectory: string,
  workspaceIdentity: string,
  scopeIdentity: string,
  runsIdentity: string,
): Promise<boolean> {
  try {
    const [workspaceInfo, scopeInfo, runsInfo] = await Promise.all([
      lstat(appWorkspaceDirectory, { bigint: true }),
      lstat(scopeDirectory, { bigint: true }),
      lstat(runsDirectory, { bigint: true }),
    ]);
    return (
      workspaceInfo.isDirectory() &&
      identityOf(workspaceInfo) === workspaceIdentity &&
      scopeInfo.isDirectory() &&
      identityOf(scopeInfo) === scopeIdentity &&
      runsInfo.isDirectory() &&
      identityOf(runsInfo) === runsIdentity
    );
  } catch {
    return false;
  }
}

async function authoritativeWorkspaceTypes(
  index: WorkspaceIndexSnapshot,
  reportFailure: () => void,
): Promise<Map<string, WorkspaceType>> {
  const types = new Map<string, WorkspaceType>();
  for (const workspace of index.entries) {
    const projectId = workspace.id;
    if (!isValidScopeId(projectId)) {
      reportFailure();
      continue;
    }
    // The two hard-routed sentinels stay app-managed even if stale index rows
    // exist. Other reserved IDs use their canonical indexed workspace when
    // the index contains them.
    if (
      isBotProjectId(projectId) ||
      PERMANENT_APP_MANAGED_PROJECT_IDS.some((id) => id === projectId)
    )
      continue;
    try {
      const manifest = await readWorkspaceConfigDetailed(projectId);
      if (manifest.authority !== 'ok') {
        reportFailure();
        continue;
      }
      types.set(projectId, manifest.config.type);
    } catch {
      reportFailure();
    }
  }
  return types;
}

async function revalidateWorkEntryScope(
  projectId: string,
  worktreeId: string,
  createdAt: string,
  appManaged: boolean,
  appWorkspaceDirectory: string,
  appWorkspaceIdentity: string | undefined,
  scopeDirectory: string,
  scopeIdentity: string,
  runsDirectory: string,
  runsIdentity: string,
): Promise<boolean> {
  const registryPath = path.join(
    appManaged ? appWorkspaceDirectory : getWorkspaceDir(projectId),
    'work-entries.json',
  );
  if (!appManaged) {
    const index = await readWorkspaceIndex();
    if (!hasWorkspace(index, projectId)) return false;
    const manifest = await readWorkspaceConfigDetailed(projectId);
    if (manifest.authority !== 'ok' || manifest.config.type !== 'cowork')
      return false;
    const registry = await readWorkEntriesAt(registryPath);
    if (
      !registry.entries.some(
        (entry) => entry.id === worktreeId && entry.createdAt === createdAt,
      )
    )
      return false;
  } else {
    const registry = await readWorkEntriesAt(registryPath);
    if (
      !registry.entries.some(
        (entry) => entry.id === worktreeId && entry.createdAt === createdAt,
      )
    )
      return false;
  }
  try {
    const [workspaceInfo, scopeInfo, runsInfo] = await Promise.all([
      appManaged
        ? lstat(appWorkspaceDirectory, { bigint: true })
        : Promise.resolve(undefined),
      lstat(scopeDirectory, { bigint: true }),
      lstat(runsDirectory, { bigint: true }),
    ]);
    return (
      (!appManaged ||
        (workspaceInfo?.isDirectory() === true &&
          identityOf(workspaceInfo) === appWorkspaceIdentity)) &&
      scopeInfo.isDirectory() &&
      identityOf(scopeInfo) === scopeIdentity &&
      runsInfo.isDirectory() &&
      identityOf(runsInfo) === runsIdentity
    );
  } catch {
    return false;
  }
}

async function workEntryScopeCandidates(
  projectId: string,
  entries: Awaited<ReturnType<typeof parseWorkEntriesFile>>['entries'],
  appManaged: boolean,
  reportFailure: () => void,
): Promise<StartupStreamRepairCandidate[]> {
  const candidates: StartupStreamRepairCandidate[] = [];
  const appWorkspaceDirectory = getAppManagedChatWorkspaceDir(projectId);
  let appWorkspaceIdentity: string | undefined;
  if (appManaged) {
    const appWorkspace = await readDirectoryIdentity(appWorkspaceDirectory);
    if (appWorkspace.kind !== 'present') {
      if (appWorkspace.kind !== 'missing') reportFailure();
      return candidates;
    }
    appWorkspaceIdentity = appWorkspace.identity;
  }

  for (const entry of entries) {
    if (!isValidScopeId(entry.id)) {
      reportFailure();
      continue;
    }
    const scopeDirectory = appManaged
      ? appManagedScopeDirectory(projectId, entry.id)
      : indexedScopeDirectory(projectId, entry.id);
    const runsDirectory = path.join(scopeDirectory, 'delegation', 'runs');
    const [scopeRead, runsRead] = await Promise.all([
      readDirectoryIdentity(scopeDirectory),
      readDirectoryIdentity(runsDirectory),
    ]);
    if (scopeRead.kind === 'missing' || runsRead.kind === 'missing') continue;
    if (scopeRead.kind !== 'present' || runsRead.kind !== 'present') {
      reportFailure();
      continue;
    }
    const scopeIdentity = scopeRead.identity;
    const runsIdentity = runsRead.identity;
    const workspaceIdentity = appWorkspaceIdentity;
    candidates.push({
      runsDirectory,
      expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
      scope: {
        projectId,
        expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
        worktreeId: entry.id,
        identity: `${entry.createdAt}:${workspaceIdentity ?? 'workspace'}:${scopeIdentity}:${runsIdentity}`,
        runsDirectory,
        revalidateScope: (): Promise<boolean> =>
          revalidateWorkEntryScope(
            projectId,
            entry.id,
            entry.createdAt,
            appManaged,
            appWorkspaceDirectory,
            workspaceIdentity,
            scopeDirectory,
            scopeIdentity,
            runsDirectory,
            runsIdentity,
          ),
      },
    });
  }
  return candidates;
}

async function appAdvisorGlobalCandidate(
  reportFailure: () => void,
): Promise<StartupStreamRepairCandidate | undefined> {
  const projectId = APP_ADVISOR_PROJECT_ID;
  const worktreeId = APP_ADVISOR_WORKTREE_ID;
  const appWorkspaceDirectory = getAppManagedChatWorkspaceDir(projectId);
  const scopeDirectory = appManagedScopeDirectory(projectId, worktreeId);
  const runsDirectory = path.join(scopeDirectory, 'delegation', 'runs');
  const [workspaceRead, scopeRead, runsRead] = await Promise.all([
    readDirectoryIdentity(appWorkspaceDirectory),
    readDirectoryIdentity(scopeDirectory),
    readDirectoryIdentity(runsDirectory),
  ]);
  if (
    workspaceRead.kind === 'missing' ||
    scopeRead.kind === 'missing' ||
    runsRead.kind === 'missing'
  )
    return undefined;
  if (
    workspaceRead.kind !== 'present' ||
    scopeRead.kind !== 'present' ||
    runsRead.kind !== 'present'
  ) {
    reportFailure();
    return undefined;
  }
  const workspaceIdentity = workspaceRead.identity;
  const scopeIdentity = scopeRead.identity;
  const runsIdentity = runsRead.identity;
  return {
    runsDirectory,
    expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
    scope: {
      projectId,
      expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
      worktreeId,
      identity: `${workspaceIdentity}:${scopeIdentity}:${runsIdentity}`,
      runsDirectory,
      revalidateScope: (): Promise<boolean> =>
        revalidateAppManagedScope(
          appWorkspaceDirectory,
          scopeDirectory,
          runsDirectory,
          workspaceIdentity,
          scopeIdentity,
          runsIdentity,
        ),
    },
  };
}

async function revalidateCoworkHomeScope(
  projectId: string,
  scopeDirectory: string,
  scopeIdentity: string,
  runsDirectory: string,
  runsIdentity: string,
): Promise<boolean> {
  const index = await readWorkspaceIndex();
  if (!hasWorkspace(index, projectId)) return false;
  const manifest = await readWorkspaceConfigDetailed(projectId);
  if (manifest.authority !== 'ok' || manifest.config.type !== 'cowork')
    return false;
  try {
    const [scopeInfo, runsInfo] = await Promise.all([
      lstat(scopeDirectory, { bigint: true }),
      lstat(runsDirectory, { bigint: true }),
    ]);
    return (
      scopeInfo.isDirectory() &&
      identityOf(scopeInfo) === scopeIdentity &&
      runsInfo.isDirectory() &&
      identityOf(runsInfo) === runsIdentity
    );
  } catch {
    return false;
  }
}

async function coworkHomeCandidate(
  projectId: string,
  reportFailure: () => void,
): Promise<StartupStreamRepairCandidate | undefined> {
  const worktreeId = COWORK_HOME_WORKTREE_ID;
  const scopeDirectory = indexedScopeDirectory(projectId, worktreeId);
  const runsDirectory = path.join(scopeDirectory, 'delegation', 'runs');
  const [scopeRead, runsRead] = await Promise.all([
    readDirectoryIdentity(scopeDirectory),
    readDirectoryIdentity(runsDirectory),
  ]);
  if (scopeRead.kind === 'missing' || runsRead.kind === 'missing')
    return undefined;
  if (scopeRead.kind !== 'present' || runsRead.kind !== 'present') {
    reportFailure();
    return undefined;
  }
  const scopeIdentity = scopeRead.identity;
  const runsIdentity = runsRead.identity;
  return {
    runsDirectory,
    expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
    scope: {
      projectId,
      expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
      worktreeId,
      identity: `${worktreeId}:${scopeIdentity}:${runsIdentity}`,
      runsDirectory,
      revalidateScope: (): Promise<boolean> =>
        revalidateCoworkHomeScope(
          projectId,
          scopeDirectory,
          scopeIdentity,
          runsDirectory,
          runsIdentity,
        ),
    },
  };
}

async function indexedScopeCandidates(
  index: WorkspaceIndexSnapshot,
  authoritativeTypes: ReadonlyMap<string, WorkspaceType>,
  reportFailure: () => void,
): Promise<StartupStreamRepairCandidate[]> {
  const candidates: StartupStreamRepairCandidate[] = [];
  if (index.authority !== 'ok') return candidates;
  for (const workspace of index.entries) {
    const projectId = workspace.id;
    if (!isValidScopeId(projectId)) {
      reportFailure();
      continue;
    }
    if (
      isBotProjectId(projectId) ||
      PERMANENT_APP_MANAGED_PROJECT_IDS.some((id) => id === projectId)
    )
      continue;
    const workspaceType = authoritativeTypes.get(projectId);
    if (workspaceType === undefined) continue;
    if (workspaceType === 'cowork') {
      let entries: Awaited<ReturnType<typeof readWorkEntriesAt>>['entries'] =
        [];
      try {
        entries = (
          await readWorkEntriesAt(
            path.join(getWorkspaceDir(projectId), 'work-entries.json'),
          )
        ).entries;
      } catch (error) {
        // Like the Work Entry reader, a missing registry means no entries yet.
        if (errnoCode(error) !== 'ENOENT') reportFailure();
      }
      candidates.push(
        ...(await workEntryScopeCandidates(
          projectId,
          entries,
          false,
          reportFailure,
        )),
      );
      // Home chats have their own scope, which no Work Entry lists.
      if (!entries.some((entry) => entry.id === COWORK_HOME_WORKTREE_ID)) {
        const home = await coworkHomeCandidate(projectId, reportFailure);
        if (home) candidates.push(home);
      }
      continue;
    }
    let read: Awaited<ReturnType<typeof readWorkspaceWorktreesDetailed>>;
    try {
      read = await readWorkspaceWorktreesDetailed(projectId, {
        persistRemovalCleanup: false,
      });
    } catch {
      reportFailure();
      continue;
    }
    if (!worktreeAuthorityIsComplete(read.authority)) {
      reportFailure();
      continue;
    }
    for (const worktree of read.worktrees) {
      if (!isValidScopeId(worktree.uuid)) {
        reportFailure();
        continue;
      }
      const scopeDirectory = indexedScopeDirectory(projectId, worktree.uuid);
      const runsDirectory = path.join(scopeDirectory, 'delegation', 'runs');
      const [scopeRead, runsRead] = await Promise.all([
        readDirectoryIdentity(scopeDirectory),
        readDirectoryIdentity(runsDirectory),
      ]);
      if (scopeRead.kind === 'missing' || runsRead.kind === 'missing') continue;
      if (scopeRead.kind !== 'present' || runsRead.kind !== 'present') {
        reportFailure();
        continue;
      }
      const scopeIdentity = scopeRead.identity;
      const runsIdentity = runsRead.identity;
      const identity = `${worktree.createdAt}:${scopeIdentity}:${runsIdentity}`;
      candidates.push({
        runsDirectory,
        expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
        scope: {
          projectId,
          expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
          worktreeId: worktree.uuid,
          identity,
          runsDirectory,
          revalidateScope: (): Promise<boolean> =>
            revalidateIndexedScope(
              projectId,
              worktree.uuid,
              worktree.createdAt,
              workspaceType,
              scopeDirectory,
              scopeIdentity,
              runsDirectory,
              runsIdentity,
            ),
        },
      });
    }
  }
  return candidates;
}

async function appManagedScopeCandidates(
  indexedIds: ReadonlySet<string>,
  allowUnindexedReservedScopes: boolean,
  reportFailure: () => void,
): Promise<StartupStreamRepairCandidate[]> {
  const candidates: StartupStreamRepairCandidate[] = [];
  let projects: string[];
  try {
    const entries = await readdir(getAppWorkspacesRootDir(), {
      withFileTypes: true,
    });
    const existing = new Set<string>();
    for (const entry of entries) {
      if (APP_MANAGED_PROJECT_IDS.some((id) => id === entry.name)) {
        if (entry.isDirectory()) existing.add(entry.name);
        else reportFailure();
      }
    }
    projects = APP_MANAGED_PROJECT_IDS.filter(
      (id) =>
        existing.has(id) &&
        (isBotProjectId(id) ||
          PERMANENT_APP_MANAGED_PROJECT_IDS.some(
            (permanent) => permanent === id,
          ) ||
          (allowUnindexedReservedScopes && !indexedIds.has(id))),
    );
  } catch (error) {
    if (errnoCode(error) === 'ENOENT') return candidates;
    reportFailure();
    return candidates;
  }

  for (const projectId of projects) {
    const appWorkspaceDirectory = getAppManagedChatWorkspaceDir(projectId);
    const workspaceRead = await readDirectoryIdentity(appWorkspaceDirectory);
    if (workspaceRead.kind === 'missing') continue;
    if (workspaceRead.kind !== 'present') {
      reportFailure();
      continue;
    }
    const workspaceIdentity = workspaceRead.identity;

    if (isBotProjectId(projectId)) {
      try {
        const registry = await readWorkEntriesAt(
          path.join(appWorkspaceDirectory, 'work-entries.json'),
        );
        candidates.push(
          ...(await workEntryScopeCandidates(
            projectId,
            registry.entries,
            true,
            reportFailure,
          )),
        );
      } catch (error) {
        if (errnoCode(error) !== 'ENOENT') reportFailure();
      }
      // Default Bot only: the legacy global slot belongs to the Orchestrator.
      if (projectId === APP_ADVISOR_PROJECT_ID) {
        const global = await appAdvisorGlobalCandidate(reportFailure);
        if (global) candidates.push(global);
      }
      continue;
    }

    const worktreeDataRoot = path.join(appWorkspaceDirectory, 'worktree-data');
    try {
      const scopes = await readdir(worktreeDataRoot, { withFileTypes: true });
      for (const entry of scopes) {
        if (!entry.isDirectory()) {
          reportFailure();
          continue;
        }
        const worktreeId = entry.name;
        if (shouldSkipSealedWorkflowScope(projectId, worktreeId)) continue;
        if (!isValidScopeId(worktreeId)) {
          reportFailure();
          continue;
        }
        const scopeDirectory = appManagedScopeDirectory(projectId, worktreeId);
        const runsDirectory = path.join(scopeDirectory, 'delegation', 'runs');
        const [scopeRead, runsRead] = await Promise.all([
          readDirectoryIdentity(scopeDirectory),
          readDirectoryIdentity(runsDirectory),
        ]);
        if (scopeRead.kind === 'missing' || runsRead.kind === 'missing')
          continue;
        if (scopeRead.kind !== 'present' || runsRead.kind !== 'present') {
          reportFailure();
          continue;
        }
        const scopeIdentity = scopeRead.identity;
        const runsIdentity = runsRead.identity;
        candidates.push({
          runsDirectory,
          expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
          scope: {
            projectId,
            worktreeId,
            expectedRunsDirectory: { dev: runsRead.dev, ino: runsRead.ino },
            identity: `${workspaceIdentity}:${scopeIdentity}:${runsIdentity}`,
            runsDirectory,
            revalidateScope: (): Promise<boolean> =>
              revalidateAppManagedScope(
                appWorkspaceDirectory,
                scopeDirectory,
                runsDirectory,
                workspaceIdentity,
                scopeIdentity,
                runsIdentity,
              ),
          },
        });
      }
    } catch (error) {
      if (errnoCode(error) === 'ENOENT') continue;
      reportFailure();
      continue;
    }
  }
  return candidates;
}

export async function createStartupStreamRepairDiscovery(
  candidates: readonly StartupStreamRepairCandidate[],
  readOnly: (
    candidate: StartupStreamRepairCandidate,
  ) => Promise<ReadOnlyResult>,
): Promise<StartupStreamRepairDiscovery> {
  const scopes: DiscoveryScope[] = [];
  const streamRecordCounts: Record<string, number> = {};
  let failed = 0;
  for (const candidate of candidates) {
    try {
      const result = await readOnly(candidate);
      if (result.missing) continue;
      // A damaged record fails the scope (the pass stays incomplete), but its
      // healthy version 3 records are still repaired.
      if ((result.damaged ?? 0) > 0) failed += 1;
      const provisionalRecordCount = result.counts.v3;
      if (provisionalRecordCount > 0) {
        streamRecordCounts[
          `${candidate.scope.projectId}/${candidate.scope.worktreeId}`
        ] = provisionalRecordCount;
        scopes.push({ ...candidate.scope, provisionalRecordCount });
      }
    } catch {
      failed += 1;
    }
  }
  return {
    scopes,
    provisionalRecordCount: scopes.reduce(
      (count, scope) => count + scope.provisionalRecordCount,
      0,
    ),
    failed,
    complete: failed === 0,
    streamRecordCounts,
  };
}

export async function discoverStartupStreamRepairScopes(): Promise<JobDiscovery> {
  let failed = 0;
  let complete = true;
  const reportFailure = (): void => {
    failed += 1;
    complete = false;
  };
  let index: WorkspaceIndexSnapshot;
  try {
    index = await readWorkspaceIndex();
  } catch {
    index = { entries: [], authority: 'unreadable' };
  }
  if (index.authority === 'partial' || index.authority === 'unreadable')
    reportFailure();

  let types = new Map<string, WorkspaceType>();
  if (index.authority === 'ok')
    types = await authoritativeWorkspaceTypes(index, reportFailure);
  const indexedIds = new Set(
    index.authority === 'ok' ? index.entries.map((entry) => entry.id) : [],
  );
  const candidates = [
    ...(index.authority === 'ok'
      ? await indexedScopeCandidates(index, types, reportFailure)
      : []),
    ...(await appManagedScopeCandidates(
      indexedIds,
      index.authority === 'ok' || index.authority === 'absent',
      reportFailure,
    )),
  ];
  const discovery = await createStartupStreamRepairDiscovery(
    candidates,
    async (candidate): Promise<ReadOnlyResult> => {
      if (!candidate.runsDirectory) return { missing: true, counts: { v3: 0 } };
      // Version prefixes only: discovery needs no record bodies (CAN-7164).
      // The count must open the directory discovery identified.
      return new FileDelegationStorage(candidate.runsDirectory, {
        create: false,
        ...(candidate.expectedRunsDirectory
          ? { expectedDirectory: candidate.expectedRunsDirectory }
          : {}),
      }).countVersionsReadOnly();
    },
  );
  if (!discovery.complete) complete = false;
  failed += discovery.failed;
  return {
    scopes: discovery.scopes,
    failed,
    complete,
    streamRecordCounts: discovery.streamRecordCounts,
  };
}

export function createStartupStreamRepairJob(
  dependencies: StartupStreamRepairJobDependencies,
): StartupStreamRepairJob {
  let started: Promise<StartupStreamRepairSummary> | undefined;
  let stopped = false;
  let completion: Promise<void> | undefined;
  let summary: StartupStreamRepairSummary | undefined;

  const run = async (): Promise<StartupStreamRepairSummary> => {
    const passStartedAt = dependencies.now();
    let discovered = 0;
    let repaired = 0;
    let skipped = 0;
    let failed = 0;
    let complete = true;
    let scopes: readonly StartupStreamRepairScope[] = [];
    let streamRecordCounts: Readonly<Record<string, number>> | undefined;
    let cutoff: number | undefined;
    // The per-scope numbers of the last checkpoint (version 2 only): the
    // version 3 records that a pass audited and covered.
    let previous: Readonly<Record<string, number>> | undefined;
    // The version 3 records that each scope's repair read observed.
    const observedStream = new Map<string, number>();
    try {
      const discovery = await dependencies.discover();
      scopes = discovery.scopes;
      streamRecordCounts = discovery.streamRecordCounts;
      discovered = scopes.length;
      failed += discovery.failed;
      complete = discovery.complete && discovery.failed === 0;
    } catch {
      failed += 1;
      complete = false;
    }

    if (stopped) {
      skipped += scopes.length;
      complete = false;
    } else {
      try {
        const state = await dependencies.readRepairCheckpoint(passStartedAt);
        cutoff = state?.cutoff;
        previous = state?.scopes;
      } catch {
        // An unreadable checkpoint is a full-audit condition, not a failed pass.
        cutoff = undefined;
        previous = undefined;
      }
      for (let index = 0; index < scopes.length; index += 1) {
        const scope = scopes[index];
        if (!scope) continue;
        if (stopped) {
          skipped += scopes.length - index;
          complete = false;
          break;
        }
        // Per-scope coverage: with version 2 counts, the saved cutoff applies
        // only to a scope whose version 3 records the last checkpoint saved as
        // audited and covered. Omitted scopes and scopes saved as zero in a
        // previous checkpoint are audited in full. No v2 map: global cutoff.
        const key = `${scope.projectId}/${scope.worktreeId}`;
        const scopeCutoff =
          previous === undefined || (previous[key] ?? 0) > 0
            ? cutoff
            : undefined;
        try {
          const result = await dependencies.repairScope(scope, scopeCutoff);
          if (result.observedStreamRecords !== undefined)
            observedStream.set(key, result.observedStreamRecords);
          repaired += result.repaired;
          failed += result.failed;
          if (result.skipped) {
            skipped += 1;
            complete = false;
          }
          if (result.failed > 0) complete = false;
        } catch {
          failed += 1;
          complete = false;
        }
      }
    }

    if (complete && !stopped) {
      try {
        const discoveredStream = streamRecordCounts ?? {};
        // Compare against the whole scan before bounding saved coverage.
        // A real drop retains the cutoff. Dropped scopes are omitted so they
        // receive a full audit if they return.
        const streamDropped = Array.from(observedStream).some(
          ([key, records]): boolean => records < (discoveredStream[key] ?? 0),
        );
        const dropped =
          streamDropped ||
          (streamRecordCounts !== undefined &&
            previous !== undefined &&
            Object.entries(previous).some(
              ([key, records]): boolean =>
                records > 0 && (discoveredStream[key] ?? 0) === 0,
            ));
        const counts =
          streamRecordCounts === undefined
            ? undefined
            : boundStartupStreamRepairCheckpointScopes(
                Object.entries(streamRecordCounts).filter(
                  ([key, records]): boolean =>
                    records > 0 &&
                    (observedStream.get(key) ?? records) >= records,
                ),
              );
        if (!dropped)
          await dependencies.writeCheckpoint(
            passStartedAt,
            counts ? { scopes: counts } : undefined,
          );
        else if (cutoff !== undefined)
          await dependencies.writeCheckpoint(passStartedAt, {
            scopes: counts ?? {},
            keepCutoff: cutoff,
          });
      } catch {
        failed += 1;
      }
    }

    const endedAt = dependencies.now();
    const result: StartupStreamRepairSummary = {
      discovered,
      repaired,
      skipped,
      failed,
      durationMs: Math.max(0, endedAt - passStartedAt),
    };
    summary = result;
    dependencies.logMainProcessInfo('[delegation-startup-repair] completed', {
      discovered: result.discovered,
      repaired: result.repaired,
      skipped: result.skipped,
      failed: result.failed,
      durationMs: result.durationMs,
    });
    if (dependencies.isE2eBuild() && dependencies.e2eOptedIn())
      dependencies.logMainProcessInfo('[startup-stream-repair] E2E completion');
    return result;
  };

  return {
    start(): Promise<StartupStreamRepairSummary> {
      if (!started) {
        started = run();
        completion = started.then(
          () => undefined,
          () => undefined,
        );
      }
      return started;
    },
    async shutdown(): Promise<void> {
      stopped = true;
      if (completion) await completion;
    },
    result: (): StartupStreamRepairSummary | undefined => summary,
  };
}

let processJob: StartupStreamRepairJob | undefined;

function defaultJob(): StartupStreamRepairJob {
  processJob ??= createStartupStreamRepairJob({
    discover: discoverStartupStreamRepairScopes,
    readRepairCheckpoint: readStartupStreamRepairState,
    writeCheckpoint: writeStartupStreamRepairCheckpoint,
    repairScope: async (
      scope,
      cutoff,
    ): Promise<StartupStreamRepairScopeResult> => {
      const { repairStartupStreamScope } = await import('./service');
      return repairStartupStreamScope(scope, cutoff);
    },
    now: Date.now,
    logMainProcessInfo,
    isE2eBuild,
    e2eOptedIn: () => process.env.CANOPY_E2E_STARTUP_STREAM_REPAIR === '1',
  });
  return processJob;
}

export function startStartupStreamRepair(): Promise<StartupStreamRepairSummary> {
  return defaultJob().start();
}

export async function shutdownStartupStreamRepair(): Promise<void> {
  await processJob?.shutdown();
}

export function getStartupStreamRepairResult():
  | StartupStreamRepairSummary
  | undefined {
  return processJob?.result();
}
