import { MAX_ARCHIVE_RETENTION_DAYS } from '@canopy/protocol/archive-retention';
import { MUTATION_FENCE_RESERVED_WORKSPACE_IDS } from '@canopy/protocol/canopy-core';
import {
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from '../boundary-operation';
import type { W5Resource } from '../commit-log/commit-log';
import { W5FileWriteRefusedError } from '../commit-log-file-store';
import { fingerprintW5File } from '../commit-log/fingerprint';
import { createW5CompositionLocks } from '../composition-operation';
import { createW5SingleDecisionOperation } from '../single-decision-operation';
import type { W5StorageTarget } from '../storage-target';
import type { W5WorktreeListReadRow } from '../worktree-list-repository';
import {
  decodeW5WorktreeUpdateOutcome,
  type W5WorktreeOutcome,
  type W5WorktreeUpdateOutcome,
} from '../worktree-outcome';
import {
  admitWorktreeMetadataPatch,
  applyWorktreeMetadataPatch,
  moveVisibleWorktree,
  reorderWorktreesById,
  WorktreeUpdateRefusedError,
  type WorktreeMetadataPatch,
  type WorktreeMetadataRow,
} from '../../worktree/update-policy';
import type {
  W5WorkspaceCommandHost,
  W5WorkspaceManifestEditor,
} from './ports';
import type { W5WorktreeSidebarGroups } from '../../sidebar-groups/w5-worktree-reconcile';

export type W5WorktreeSettingsRow = W5WorktreeListReadRow &
  WorktreeMetadataRow & {
    hidden?: boolean;
    setupPhase?: unknown;
    lastTouchedAt?: string;
    seenPipelineExecutionIds?: string[];
  };

export const W5_WORKTREE_SETTINGS_ROW_FIELDS: ReadonlySet<string> = new Set([
  'label',
  'labelSource',
  'labelProvisional',
  'hidden',
  'pinned',
  'branchGroupingOverride',
  'branchGroupingParentWorktreeId',
  'trackedBaseBranch',
  'trackedRepoBaseBranches',
  'lastTouchedAt',
  'seenPipelineExecutionIds',
]);

export type W5WorktreeSettingsRefusal =
  | 'read-only-scope'
  | 'invalid-patch'
  | 'invalid-request'
  | 'not-found'
  | 'worktrees-unavailable'
  | 'configuration-unavailable'
  | 'unsupported-for-cowork'
  | 'revision-pending'
  | 'revision-unverified';

export class W5WorktreeSettingsRefusedError extends Error {
  constructor(
    readonly reason: W5WorktreeSettingsRefusal,
    message: string,
  ) {
    super(message);
    this.name = 'W5WorktreeSettingsRefusedError';
  }
}

function refuse(reason: W5WorktreeSettingsRefusal, message: string): never {
  throw new W5WorktreeSettingsRefusedError(reason, message);
}

export interface W5WorktreeSettingsListRead {
  authority: 'ok' | 'partial' | 'absent' | 'unreadable';
  message?: string;
  raw?: string;
}

export interface W5WorktreeSettingsListEditor {
  edit(
    workspaceId: string,
    update: (
      rows: W5WorktreeSettingsRow[],
      read: W5WorktreeSettingsListRead,
    ) => W5WorktreeSettingsRow[] | Promise<W5WorktreeSettingsRow[]>,
  ): Promise<void>;
}

export type W5WorktreeSettingsSource =
  | 'worktree-metadata'
  | 'workspace_settings';

export interface W5WorktreeSettingsCommandHost extends W5WorkspaceCommandHost<W5WorktreeSettingsSource> {
  worktrees: W5WorktreeSettingsListEditor;
  manifest: W5WorkspaceManifestEditor;
  storage: { manifest: W5StorageTarget; list: W5StorageTarget };
  isWritableScope: (workspaceId: string) => boolean;
  readOnlyScopeMessage: string;
  now?: () => Date;
  admitRowRevision: (
    workspaceId: string,
    worktreeId: string,
  ) => Promise<string | null>;
  sidebarGroups?: W5WorktreeSidebarGroups;
}

export interface W5WorktreeUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  worktreeId: string;
  patch: WorktreeMetadataPatch;
  expectedCreatedAt?: string;
  worktreeOrder?: readonly string[];
  admitRow?: (row: W5WorktreeSettingsRow) => void;
}

export interface W5WorktreeUpdateResult {
  outcome: W5WorktreeUpdateOutcome;
  live: W5WorktreeSettingsRow | undefined;
}

export interface W5WorktreeMoveRequest extends W5BoundaryOptions {
  workspaceId: string;
  activeWorktreeId: string;
  overWorktreeId: string;
}

export interface W5RetentionPatch {
  archiveRetentionDays: number | null;
  autoArchiveDays?: number | null;
  autoArchiveDeleteBranch?: boolean;
}

export interface W5RetentionUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  patch: W5RetentionPatch;
}

export interface W5RetentionUpdateOutcome {
  workspaceId: string;
  activityBaselineRecorded: boolean;
}

export interface W5WorktreePipelineResultsMarkSeenRequest extends W5BoundaryOptions {
  workspaceId: string;
  worktreeId: string;
  expectedCreatedAt: string;
  seen: readonly string[];
  unseen: readonly string[];
}

export interface W5WorktreePipelineResultsMarkSeenOutcome {
  newlySeen: string[];
}

export interface W5WorktreeSettingsCommands {
  updateWorktree(
    request: W5WorktreeUpdateRequest,
  ): Promise<W5WorktreeUpdateResult>;
  moveWorktree(request: W5WorktreeMoveRequest): Promise<void>;
  markPipelineResultsSeen(
    request: W5WorktreePipelineResultsMarkSeenRequest,
  ): Promise<W5WorktreePipelineResultsMarkSeenOutcome>;
  updateRetention(
    request: W5RetentionUpdateRequest,
  ): Promise<W5RetentionUpdateOutcome>;
}

const WORKTREES_UNAVAILABLE_MESSAGE =
  "Couldn't change this worktree because its worktree list couldn't be read. Try again.";
const PREFERENCES_UNAVAILABLE_MESSAGE =
  "Couldn't change this worktree's branch grouping because your preferences couldn't be read. Try again.";
const WORKSPACE_LISTS_UNAVAILABLE_MESSAGE =
  "Couldn't change this project's retention because its worktree list couldn't be read. Try again.";

export function w5WorktreeSettingsOutcomeRow(
  row: W5WorktreeSettingsRow,
): W5WorktreeOutcome {
  return {
    id: row.uuid,
    displayName: row.displayName,
    ...(row.storageKey === undefined ? {} : { storageKey: row.storageKey }),
    branchName: row.branchName,
    createdAt: row.createdAt,
    ...(row.label === undefined ? {} : { label: row.label }),
    ...(row.hidden === undefined ? {} : { hidden: row.hidden }),
    ...(row.pinned === undefined ? {} : { pinned: row.pinned }),
    ...(row.branchGroupingOverride === undefined
      ? {}
      : { branchGroupingOverride: row.branchGroupingOverride }),
    ...(row.branchGroupingParentWorktreeId === undefined
      ? {}
      : { branchGroupingParentWorktreeId: row.branchGroupingParentWorktreeId }),
    ...(row.trackedBaseBranch === undefined
      ? {}
      : { trackedBaseBranch: row.trackedBaseBranch }),
    ...(row.trackedRepoBaseBranches === undefined
      ? {}
      : { trackedRepoBaseBranches: row.trackedRepoBaseBranches }),
    ...((row.setupPhase === 'git-pending' ||
      row.setupPhase === 'git-ready') && { setupPhase: row.setupPhase }),
    ...(Array.isArray(row.includedRepoIds) && {
      includedRepoIds: row.includedRepoIds.filter(
        (id): id is string => typeof id === 'string',
      ),
    }),
  };
}

function isDayCount(value: unknown, minimum: number): boolean {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= MAX_ARCHIVE_RETENTION_DAYS
  );
}

function admitRetentionPatch(patch: W5RetentionPatch): W5RetentionPatch {
  const { archiveRetentionDays, autoArchiveDays } = patch;
  if (archiveRetentionDays !== null && !isDayCount(archiveRetentionDays, 0))
    refuse(
      'invalid-patch',
      `Archive retention must be null or an integer from 0 to ${MAX_ARCHIVE_RETENTION_DAYS}`,
    );
  if (
    autoArchiveDays !== undefined &&
    autoArchiveDays !== null &&
    !isDayCount(autoArchiveDays, 1)
  )
    refuse(
      'invalid-patch',
      `Auto Delete inactivity must be null or an integer from 1 to ${MAX_ARCHIVE_RETENTION_DAYS}`,
    );
  const deleteBranch: unknown = patch.autoArchiveDeleteBranch;
  if (deleteBranch !== undefined && typeof deleteBranch !== 'boolean')
    refuse('invalid-patch', 'Auto Delete branch deletion must be a boolean');
  return {
    archiveRetentionDays,
    ...(autoArchiveDays !== undefined && { autoArchiveDays }),
    ...(patch.autoArchiveDeleteBranch !== undefined && {
      autoArchiveDeleteBranch: patch.autoArchiveDeleteBranch,
    }),
  };
}

function autoDeleteEnabled(autoArchiveDays: unknown): boolean {
  return isDayCount(autoArchiveDays, 1);
}

function advanceWatermark(
  row: W5WorktreeSettingsRow,
  touchedAt: string,
): W5WorktreeSettingsRow {
  return Date.parse(row.lastTouchedAt ?? '') >= Date.parse(touchedAt)
    ? row
    : { ...row, lastTouchedAt: touchedAt };
}

function decodeRetentionOutcome(value: unknown): W5RetentionUpdateOutcome {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('workspaceId' in value) ||
    !('activityBaselineRecorded' in value) ||
    typeof value.workspaceId !== 'string' ||
    typeof value.activityBaselineRecorded !== 'boolean'
  )
    throw new Error('The saved retention outcome is malformed.');
  return {
    workspaceId: value.workspaceId,
    activityBaselineRecorded: value.activityBaselineRecorded,
  };
}

function pipelineExecutionIds(ids: readonly unknown[] | undefined): string[] {
  return (ids ?? []).filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );
}

export function markWorktreePipelineResultsSeen(
  worktree: W5WorktreeSettingsRow,
  change: { seen: readonly string[]; unseen: readonly string[] },
): { worktree: W5WorktreeSettingsRow; newlySeen: string[] } {
  const current = pipelineExecutionIds(worktree.seenPipelineExecutionIds);
  const unseen = new Set(change.unseen);
  const kept = current.filter((id) => !unseen.has(id));
  const keptSet = new Set(kept);
  const newlySeen: string[] = [];
  for (const id of pipelineExecutionIds(change.seen)) {
    if (keptSet.has(id)) continue;
    keptSet.add(id);
    newlySeen.push(id);
  }
  const next = [...kept, ...newlySeen];
  const unchanged =
    next.length === current.length &&
    next.every((id, index) => id === current[index]) &&
    (next.length > 0 || worktree.seenPipelineExecutionIds === undefined);
  if (unchanged) return { worktree, newlySeen };
  const updated: W5WorktreeSettingsRow = { ...worktree };
  if (next.length > 0) updated.seenPipelineExecutionIds = next;
  else delete updated.seenPipelineExecutionIds;
  return { worktree: updated, newlySeen };
}

function decodePipelineResultsMarkSeenOutcome(
  value: unknown,
): W5WorktreePipelineResultsMarkSeenOutcome {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('newlySeen' in value) ||
    !Array.isArray(value.newlySeen) ||
    !value.newlySeen.every(
      (id): id is string => typeof id === 'string' && id.length > 0,
    )
  )
    throw new Error('The saved pipeline results seen outcome is malformed.');
  return { newlySeen: [...value.newlySeen] };
}

function isRefusal(error: unknown): boolean {
  return error instanceof W5WorktreeSettingsRefusedError;
}

export function createW5WorktreeSettingsCommands(
  host: W5WorktreeSettingsCommandHost,
): W5WorktreeSettingsCommands {
  const run = createW5SingleDecisionOperation<W5WorktreeSettingsSource>(
    host.decision,
    isRefusal,
  );
  const locks = createW5CompositionLocks(host.paths);
  const now = host.now ?? ((): Date => new Date());

  function admitScope(workspaceId: string): void {
    host.validateId(workspaceId, 'workspaceId');
    if (!host.isWritableScope(workspaceId))
      refuse('read-only-scope', host.readOnlyScopeMessage);
  }

  function listUnavailable(
    read: W5WorktreeSettingsListRead | undefined,
    fallback: string,
  ): boolean {
    if (read?.authority === 'unreadable' || read?.authority === 'partial')
      refuse('worktrees-unavailable', read.message ?? fallback);
    return false;
  }

  function listDecision(): W5WorktreeSettingsListEditor & {
    committed: <T>(value: T) => Promise<T>;
    failed: (error: unknown) => Promise<never>;
  } {
    let release:
      | Awaited<ReturnType<W5WorktreeSidebarGroups['hold']>>
      | undefined;
    let afterWrite: (() => Promise<void>) | undefined;
    return {
      edit(workspaceId, update) {
        return host.worktrees.edit(workspaceId, async (rows, read) => {
          const next = await update(rows, read);
          const groups = host.sidebarGroups;
          if (!groups || next === rows || !groups.affectsGroups(rows, next))
            return next;
          if (read.authority !== 'ok')
            refuse(
              'worktrees-unavailable',
              read.message ?? WORKTREES_UNAVAILABLE_MESSAGE,
            );
          release = await groups.hold(workspaceId);
          const reconciled = await groups.reconcile(
            workspaceId,
            rows,
            next,
            () =>
              refuse(
                'configuration-unavailable',
                PREFERENCES_UNAVAILABLE_MESSAGE,
              ),
          );
          afterWrite = reconciled.afterWrite;
          return reconciled.rows;
        });
      },
      async committed(value) {
        await release?.(afterWrite);
        return value;
      },
      async failed(error) {
        await release?.();
        throw error;
      },
    };
  }

  async function updateWorktree(
    request: W5WorktreeUpdateRequest,
  ): Promise<W5WorktreeUpdateResult> {
    const {
      workspaceId,
      worktreeId,
      expectedRevision,
      expectedCreatedAt,
      worktreeOrder,
    } = request;
    admitScope(workspaceId);
    host.validateId(worktreeId, 'worktreeId');
    worktreeOrder?.forEach((id, index) =>
      host.validateId(id, `worktreeOrder[${index}]`),
    );
    let patch: WorktreeMetadataPatch;
    try {
      patch = admitWorktreeMetadataPatch(request.patch);
    } catch (error) {
      if (error instanceof WorktreeUpdateRefusedError)
        refuse('invalid-patch', error.message);
      throw error;
    }
    const resource: W5Resource = { kind: 'worktree', workspaceId, worktreeId };
    let live: W5WorktreeSettingsRow | undefined;
    const list = listDecision();
    const outcome = await run(
      {
        operation: 'core.worktree.update',
        source: 'worktree-metadata',
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({
          workspaceId,
          worktreeId,
          ...(expectedCreatedAt !== undefined && { expectedCreatedAt }),
          ...(worktreeOrder !== undefined && { worktreeOrder }),
          patch,
        }),
        storage: [host.storage.list],
      },
      () => Promise.resolve(),
      decodeW5WorktreeUpdateOutcome,
      (_admitted, options, save) =>
        host.withCommit(
          {
            ...options,
            locks: locks({ lists: [workspaceId] }),
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
          },
          async () => {
            const verified = await host.admitRowRevision(
              workspaceId,
              worktreeId,
            );
            await host.checkExpectedRevision(resource, expectedRevision);
            const decided: {
              row?: W5WorktreeSettingsRow;
              changed: boolean;
              read?: W5WorktreeSettingsListRead;
            } = { changed: false };
            await list.edit(workspaceId, (rows, read) => {
              decided.read = read;
              if (fingerprintW5File(read.raw ?? null) !== verified)
                throw new W5FileWriteRefusedError(
                  host.paths.worktreeList(workspaceId),
                );
              if (expectedCreatedAt !== undefined && read.authority !== 'ok')
                refuse(
                  'worktrees-unavailable',
                  read.message ?? WORKTREES_UNAVAILABLE_MESSAGE,
                );
              const index = rows.findIndex((row) => row.uuid === worktreeId);
              const target = rows[index];
              if (
                !target ||
                (expectedCreatedAt !== undefined &&
                  target.createdAt !== expectedCreatedAt)
              )
                return rows;
              const next = applyWorktreeMetadataPatch(target, patch);
              decided.row = next;
              decided.changed = next !== target;
              request.admitRow?.(next);
              const patched = decided.changed
                ? rows.map((row, position) => (position === index ? next : row))
                : rows;
              return reorderWorktreesById(patched, worktreeOrder);
            });
            const { row } = decided;
            if (!row) {
              listUnavailable(decided.read, WORKTREES_UNAVAILABLE_MESSAGE);
              refuse(
                'not-found',
                `Worktree ${worktreeId} not found in project ${workspaceId}`,
              );
            }
            live = row;
            return save({
              worktree: w5WorktreeSettingsOutcomeRow(row),
              changed: decided.changed,
            });
          },
        ),
    ).then(list.committed, list.failed);
    return { outcome, live };
  }

  async function moveWorktree(request: W5WorktreeMoveRequest): Promise<void> {
    const { workspaceId, activeWorktreeId, overWorktreeId, expectedRevision } =
      request;
    admitScope(workspaceId);
    host.validateId(activeWorktreeId, 'activeWorktreeId');
    host.validateId(overWorktreeId, 'overWorktreeId');
    const resource: W5Resource = { kind: 'worktrees', workspaceId };
    const list = listDecision();
    await run(
      {
        operation: 'core.worktree.reorder',
        source: 'worktree-metadata',
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({ workspaceId, activeWorktreeId, overWorktreeId }),
        storage: [host.storage.list],
      },
      () => Promise.resolve(),
      (): void => undefined,
      (_admitted, options, save) =>
        host.withCommit(
          {
            ...options,
            locks: locks({ lists: [workspaceId] }),
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
          },
          async () => {
            await host.checkExpectedRevision(resource, expectedRevision);
            let found = false;
            let listRead: W5WorktreeSettingsListRead | undefined;
            await list.edit(workspaceId, (rows, read) => {
              listRead = read;
              const moved = moveVisibleWorktree(
                rows,
                activeWorktreeId,
                overWorktreeId,
              );
              found = moved.found;
              return moved.worktrees;
            });
            if (!found) {
              listUnavailable(listRead, WORKTREES_UNAVAILABLE_MESSAGE);
              refuse('not-found', 'Worktree to reorder was not found.');
            }
            save(undefined);
          },
        ),
    ).then(list.committed, list.failed);
  }

  async function updateRetention(
    request: W5RetentionUpdateRequest,
  ): Promise<W5RetentionUpdateOutcome> {
    const { workspaceId, expectedRevision } = request;
    host.validateId(workspaceId, 'workspaceId');
    const patch = admitRetentionPatch(request.patch);
    const resource: W5Resource = { kind: 'workspace', workspaceId };
    return run(
      {
        operation: 'core.workspace.retention.update',
        source: 'workspace_settings',
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({ workspaceId, patch }),
        storage: [host.storage.manifest, host.storage.list],
      },
      () => Promise.resolve(),
      decodeRetentionOutcome,
      (_admitted, options, save) =>
        host.withCommit(
          {
            ...options,
            fenceLockedFiles: true,
            locks: locks({ manifests: [workspaceId], lists: [workspaceId] }),
            expectedRevisions: w5ExpectedRevision(resource, expectedRevision),
          },
          async () => {
            await host.checkExpectedRevision(resource, expectedRevision);
            const edited = await host.manifest.edit(
              workspaceId,
              async (view, read) => {
                if (read.authority === 'absent')
                  refuse('not-found', `Project ${workspaceId} not found.`);
                if (view.type === 'cowork')
                  refuse(
                    'unsupported-for-cowork',
                    'Cowork retention is managed through cowork settings',
                  );
                const wasEnabled = autoDeleteEnabled(view.autoArchiveDays);
                const nextAutoArchiveDays =
                  patch.autoArchiveDays !== undefined
                    ? patch.autoArchiveDays
                    : view.autoArchiveDays;
                const activityBaselineRecorded =
                  !wasEnabled && autoDeleteEnabled(nextAutoArchiveDays);
                if (activityBaselineRecorded) {
                  const touchedAt = now().toISOString();
                  await host.worktrees.edit(workspaceId, (rows, listRead) => {
                    if (
                      listRead.authority === 'unreadable' ||
                      listRead.authority === 'partial'
                    )
                      refuse(
                        'configuration-unavailable',
                        listRead.message ?? WORKSPACE_LISTS_UNAVAILABLE_MESSAGE,
                      );
                    const next = rows.map((row) =>
                      advanceWatermark(row, touchedAt),
                    );
                    return next.some((row, index) => row !== rows[index])
                      ? next
                      : rows;
                  });
                }
                return {
                  result: { workspaceId, activityBaselineRecorded },
                  change: {
                    archiveRetentionDays: patch.archiveRetentionDays,
                    ...(patch.autoArchiveDays !== undefined && {
                      autoArchiveDays: patch.autoArchiveDays,
                    }),
                    ...(patch.autoArchiveDeleteBranch !== undefined && {
                      autoArchiveDeleteBranch: patch.autoArchiveDeleteBranch,
                    }),
                  },
                };
              },
            );
            if (edited.status === 'unreadable')
              refuse('configuration-unavailable', edited.message);
            return save(edited.result);
          },
        ),
    );
  }

  async function markPipelineResultsSeen(
    request: W5WorktreePipelineResultsMarkSeenRequest,
  ): Promise<W5WorktreePipelineResultsMarkSeenOutcome> {
    const { workspaceId, worktreeId, expectedCreatedAt } = request;
    admitScope(workspaceId);
    if (MUTATION_FENCE_RESERVED_WORKSPACE_IDS.has(workspaceId))
      refuse('read-only-scope', host.readOnlyScopeMessage);
    host.validateId(worktreeId, 'worktreeId');
    if (!expectedCreatedAt)
      refuse('invalid-request', 'Invalid sidebar pipeline results change');
    const seen = pipelineExecutionIds(request.seen);
    const unseen = pipelineExecutionIds(request.unseen);
    return run(
      {
        operation: 'core.worktree.pipelineResults.markSeen',
        source: 'worktree-metadata',
        idempotencyKey: request.idempotencyKey,
        parameters: () => ({
          workspaceId,
          worktreeId,
          expectedCreatedAt,
          seen,
          unseen,
        }),
        storage: [host.storage.list],
      },
      () => Promise.resolve(),
      decodePipelineResultsMarkSeenOutcome,
      (_admitted, options, save) =>
        host.withCommit(
          {
            ...options,
            locks: locks({ lists: [workspaceId] }),
          },
          async () => {
            let outcome: W5WorktreePipelineResultsMarkSeenOutcome = {
              newlySeen: [],
            };
            await host.worktrees.edit(workspaceId, (rows, read) => {
              if (read.authority !== 'ok')
                refuse(
                  'worktrees-unavailable',
                  read.message ?? WORKTREES_UNAVAILABLE_MESSAGE,
                );
              const index = rows.findIndex((row) => row.uuid === worktreeId);
              const target = rows[index];
              if (!target || target.createdAt !== expectedCreatedAt)
                refuse(
                  'not-found',
                  `Worktree ${worktreeId} not found in project ${workspaceId}`,
                );
              const applied = markWorktreePipelineResultsSeen(target, {
                seen,
                unseen,
              });
              outcome = { newlySeen: applied.newlySeen };
              return applied.worktree === target
                ? rows
                : rows.map((row, position) =>
                    position === index ? applied.worktree : row,
                  );
            });
            return save(outcome);
          },
        ),
    );
  }

  return {
    updateWorktree,
    moveWorktree,
    markPipelineResultsSeen,
    updateRetention,
  };
}
