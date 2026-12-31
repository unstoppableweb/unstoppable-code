import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type {
  CoreWorkspaceTaskGetResult,
  CoreWorkspaceTaskRevisions,
  CoreWorkspaceTaskUnavailableReason,
} from '@canopy/protocol/canopy-core';
import {
  CoreWorkspaceRecordsWorkspaceIdSchema,
  CoreWorkspaceSharedFolderTaskSchema,
  CoreWorkspaceWorktreeTaskSchema,
} from '@canopy/protocol/canopy-core/core';
import {
  classifyChatScopeProject,
  COWORK_HOME_WORKTREE_ID,
  isReservedProjectId,
  STANDALONE_CHAT_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import { isWorktreeUuid } from '@canopy/protocol/uuid';
import { CanopyOperationError } from '../../runtime/errors';
import { isRecord } from '../type-guards';
import { readNodeW5File } from '../w5/file-store';
import {
  w5IndexImagePath,
  w5ManifestImagePath,
  w5WorktreesImagePath,
} from '../w5/record-image-repositories';
import { worktreeRowUuid } from '../w5/worktree-identity';
import {
  worktreeCheckoutNameOfRow,
  worktreeStorageKeyOfRow,
} from '../w5/worktree-storage-keys';
import {
  parseWorkEntryRegistry,
  type WorkEntryRegistryRawRow,
} from '../work-entries/codec';
import { WORK_ENTRIES_FILE_NAME } from '../work-entries/registry-files';
import { readCoworkMigrationWorkspaceId } from './cowork-migration-lookup';
import { MIXED_PROJECTS } from './mixed-projects';
import {
  readWorkspaceIndex,
  readWorkspaceManifest,
  readWorktreeList,
  type WorkspaceFileRead,
  type WorkspaceWorktreeReadRow,
  type WorktreeListRead,
  type WorktreeListVersion,
} from './read-formats';
import {
  isStoredWorkspaceRepo,
  normalizeWorkspaceType,
} from './workspace-config-normalizer';

export type ProjectTaskAnswer = CoreWorkspaceTaskGetResult;

export interface ProjectTaskRequest {
  readonly projectId: string;
  readonly taskId: string;
}

export interface ProjectTaskFiles {
  readonly indexedType?: ReturnType<typeof normalizeWorkspaceType>;
  readonly manifest: WorkspaceFileRead;
  readonly worktrees: WorkspaceFileRead;
  readonly workEntries: WorkspaceFileRead;
}

export interface ProjectTaskOptions {
  readonly mixedProjects?: boolean;
}

interface Claim {
  readonly ids: readonly string[];
  readonly certain: boolean;
  readonly uuid?: string;
}

function unavailable(
  reason: CoreWorkspaceTaskUnavailableReason,
): ProjectTaskAnswer {
  return { answer: 'unavailable', reason };
}

function revisionOf(file: WorkspaceFileRead): string | null {
  return file.state === 'present'
    ? createHash('sha256').update(file.raw).digest('hex')
    : null;
}

function isProjectId(projectId: string): boolean {
  return (
    classifyChatScopeProject(projectId) === 'workspace' &&
    !isReservedProjectId(projectId) &&
    CoreWorkspaceRecordsWorkspaceIdSchema.safeParse(projectId).success
  );
}

function worktreeClaim(
  projectId: string,
  version: WorktreeListVersion,
  row: unknown,
): Claim {
  if (!isRecord(row)) return { ids: [], certain: false };
  const uuid =
    version === 1
      ? worktreeRowUuid(projectId, row)
      : isWorktreeUuid(row.uuid)
        ? row.uuid
        : undefined;
  const storageKey = version === 1 ? row.id : row.storageKey;
  return {
    ids: [uuid, storageKey].filter(
      (id): id is string => typeof id === 'string',
    ),
    certain:
      uuid !== undefined &&
      (row.uuid === undefined || isWorktreeUuid(row.uuid)) &&
      (typeof storageKey === 'string' ||
        (version === 2 && storageKey === undefined)),
    ...(uuid !== undefined && { uuid }),
  };
}

function worktreeClaims(
  projectId: string,
  list: WorktreeListRead,
): readonly Claim[] {
  if (list.authority !== 'ok' || !Array.isArray(list.document.worktrees))
    return [];
  const { version } = list;
  return list.document.worktrees.map((row: unknown) =>
    worktreeClaim(projectId, version, row),
  );
}

function readEntries(
  file: WorkspaceFileRead,
): readonly WorkEntryRegistryRawRow[] | null {
  if (file.state !== 'present') return file.state === 'absent' ? [] : null;
  try {
    return parseWorkEntryRegistry(file.raw).entries;
  } catch {
    return null;
  }
}

function homeAnswer(
  projectId: string,
  revisions: CoreWorkspaceTaskRevisions,
): ProjectTaskAnswer {
  return {
    answer: 'found',
    task: {
      kind: 'home',
      workspaceId: projectId,
      taskId: COWORK_HOME_WORKTREE_ID,
      storageKey: COWORK_HOME_WORKTREE_ID,
      ready: true,
    },
    revisions,
  };
}

function savedRepositoryIds(
  { repos }: Record<string, unknown>,
  { includedRepoIds: saved }: WorkspaceWorktreeReadRow,
): readonly string[] | null {
  if (!Array.isArray(repos) || !Array.isArray(saved)) return null;
  const known = new Set(
    repos.filter(isStoredWorkspaceRepo).map(({ id }) => id),
  );
  return saved.length > 0 &&
    new Set(saved).size === saved.length &&
    saved.every((id): id is string => typeof id === 'string' && known.has(id))
    ? saved
    : null;
}

function creationPhase(
  row: WorkspaceWorktreeReadRow,
): 'creating' | 'needs_repair' | null {
  const { creation, setupPhase } = row;
  if (creation !== undefined) {
    const state = isRecord(creation) ? creation.state : undefined;
    if (state === 'pending') return 'creating';
    if (state !== 'complete') return 'needs_repair';
  }
  if (setupPhase === 'git-pending')
    return row.healthIssue === undefined ? 'creating' : 'needs_repair';
  return row.splitRecoveryRequired === true ? 'needs_repair' : null;
}

function worktreeAnswer(
  projectId: string,
  row: WorkspaceWorktreeReadRow,
  repositoryIds: readonly string[] | null,
  revisions: CoreWorkspaceTaskRevisions,
): ProjectTaskAnswer {
  const phase = creationPhase(row);
  const checked = CoreWorkspaceWorktreeTaskSchema.safeParse({
    kind: 'worktree',
    workspaceId: projectId,
    taskId: row.uuid,
    createdAt: row.createdAt,
    storageKey: worktreeStorageKeyOfRow(row),
    checkoutName: worktreeCheckoutNameOfRow(row),
    repositoryIds,
    ready:
      phase === null &&
      row.healthIssue === undefined &&
      row.splitRecoveryRequired === undefined,
  });
  if (!checked.success)
    return unavailable(
      checked.error.issues.every(({ path }) => path[0] === 'repositoryIds')
        ? 'repositories_unknown'
        : 'worktrees_unreadable',
    );
  const { data: task } = checked;
  return phase === null
    ? { answer: 'found', task, revisions }
    : { answer: 'pending', phase, task, revisions };
}

export function answerProjectTask(
  { projectId, taskId }: ProjectTaskRequest,
  files: ProjectTaskFiles,
  { mixedProjects = MIXED_PROJECTS }: ProjectTaskOptions = {},
): ProjectTaskAnswer {
  if (!isProjectId(projectId)) return unavailable('not_a_project');
  const manifest = readWorkspaceManifest(files.manifest, { mixedProjects });
  if (manifest.authority === 'absent') return unavailable('project_missing');
  if (manifest.authority !== 'ok') return unavailable('project_unreadable');
  const { document } = manifest;
  const type = normalizeWorkspaceType(document);
  const mixed = document.version === 2;
  if (
    (files.indexedType !== undefined && files.indexedType !== type) ||
    (document.type !== undefined && document.type !== type) ||
    (mixed && type !== 'cowork')
  )
    return unavailable('project_unreadable');

  const isHome = type === 'cowork' && taskId === COWORK_HOME_WORKTREE_ID;
  const revisions: CoreWorkspaceTaskRevisions = {
    manifest: revisionOf(files.manifest) ?? '',
    worktrees: revisionOf(files.worktrees),
    workEntries: revisionOf(files.workEntries),
  };
  if (isHome && !mixed) return homeAnswer(projectId, revisions);

  const holdsWorktrees = type !== 'cowork' || mixed;
  const holdsEntries = type === 'cowork';
  const list = readWorktreeList(files.worktrees, projectId);
  const entries = readEntries(files.workEntries);
  if (holdsWorktrees && list.authority === 'unreadable')
    return unavailable('worktrees_unreadable');
  if (mixed && list.authority === 'absent')
    return unavailable('worktrees_missing');
  if (holdsEntries && entries === null)
    return unavailable('work_entries_unreadable');

  const listed = worktreeClaims(projectId, list);
  const rows = holdsWorktrees ? listed : [];
  const direct = rows.filter(({ ids }) => ids.includes(taskId));
  const claimed = new Set([taskId, ...direct.flatMap(({ ids }) => ids)]);
  const claimants = rows.filter(({ ids }) => ids.some((id) => claimed.has(id)));
  const claimingEntries = holdsEntries
    ? (entries ?? []).filter(({ id }) => claimed.has(id))
    : [];
  const claimsHome = type === 'cowork' && claimed.has(COWORK_HOME_WORKTREE_ID);
  if (claimants.length + claimingEntries.length > (claimsHome ? 0 : 1))
    return { answer: 'ambiguous', revisions };

  const [claimant] = claimants;
  if (claimant) {
    const row =
      list.authority === 'ok'
        ? list.worktrees.find(({ uuid }) => uuid === claimant.uuid)
        : undefined;
    if (
      !row ||
      !claimant.certain ||
      (row.workspaceId !== undefined && row.workspaceId !== projectId)
    )
      return unavailable('worktrees_unreadable');
    const repositoryIds = mixed ? savedRepositoryIds(document, row) : null;
    return mixed && repositoryIds === null
      ? unavailable('repositories_unknown')
      : worktreeAnswer(projectId, row, repositoryIds, revisions);
  }
  if (rows.some(({ certain }) => !certain))
    return unavailable('worktrees_unreadable');
  if (isHome) return homeAnswer(projectId, revisions);
  const [entry] = claimingEntries;
  if (entry) {
    const checked = CoreWorkspaceSharedFolderTaskSchema.safeParse({
      kind: 'shared_folder',
      workspaceId: projectId,
      taskId: entry.id,
      createdAt: entry.createdAt,
      storageKey: entry.id,
      ready: true,
    });
    return checked.success
      ? { answer: 'found', task: checked.data, revisions }
      : unavailable('work_entries_unreadable');
  }
  if (
    (!holdsWorktrees && listed.some(({ ids }) => ids.includes(taskId))) ||
    (!holdsEntries && entries?.some(({ id }) => id === taskId))
  )
    return unavailable('kind_not_allowed');
  return {
    answer: 'missing',
    listsNotFound: [
      ...(holdsWorktrees && list.authority === 'absent'
        ? (['worktrees'] as const)
        : []),
      ...(holdsEntries && files.workEntries.state === 'absent'
        ? (['work_entries'] as const)
        : []),
    ],
    revisions,
  };
}

export type ProjectTaskLookup = (
  request: ProjectTaskRequest,
  signal?: AbortSignal,
) => Promise<ProjectTaskAnswer>;

export interface ProjectTaskLookupOptions extends ProjectTaskOptions {
  readonly dataRoot: string;
}

export function createProjectTaskLookup({
  dataRoot,
  ...options
}: ProjectTaskLookupOptions): ProjectTaskLookup {
  const root = join(dataRoot, 'workspaces');
  return async (request, signal) => {
    const standalone = request.projectId === STANDALONE_CHAT_PROJECT_ID;
    let projectId = request.projectId;
    if (standalone) {
      signal?.throwIfAborted();
      try {
        projectId = await readCoworkMigrationWorkspaceId(
          dataRoot,
          request.taskId,
        );
      } catch (error) {
        signal?.throwIfAborted();
        if (
          error instanceof CanopyOperationError &&
          error.payload.kind === 'unavailable'
        )
          return unavailable('project_unreadable');
        throw error;
      }
      signal?.throwIfAborted();
    }
    if (!isProjectId(projectId)) return unavailable('not_a_project');
    const index = readWorkspaceIndex(
      await readNodeW5File(w5IndexImagePath(root), signal),
      () => undefined,
    );
    const matches = index.entries.filter(({ id }) => id === projectId);
    const [entry] = matches;
    if (
      index.authority === 'unreadable' ||
      index.unreadableEntries.some(({ id }) => id === projectId) ||
      matches.some(({ type }) => type !== entry?.type)
    )
      return unavailable('project_unreadable');
    if (!entry)
      return unavailable(
        index.authority === 'partial'
          ? 'project_unreadable'
          : 'project_missing',
      );
    if (standalone && entry.type !== 'cowork')
      return unavailable('kind_not_allowed');
    const manifest = await readNodeW5File(
      w5ManifestImagePath(root, projectId),
      signal,
    );
    const [worktrees, workEntries] = await Promise.all([
      readNodeW5File(w5WorktreesImagePath(root, projectId), signal),
      readNodeW5File(join(root, projectId, WORK_ENTRIES_FILE_NAME), signal),
    ]);
    return answerProjectTask(
      {
        projectId,
        taskId: standalone ? COWORK_HOME_WORKTREE_ID : request.taskId,
      },
      { indexedType: entry.type, manifest, worktrees, workEntries },
      options,
    );
  };
}
