import { z } from 'zod';
import { readWorktreeRowIdentity } from '@canopy/core-runtime/node/w5/worktree-identity';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import {
  decodeW5WorktreeUpdateOutcome,
  type W5WorktreeOutcome,
  type W5WorktreeUpdateOutcome,
} from '@canopy/core-runtime/node/w5/worktree-outcome';
import { w5RecordReadPaths } from './paths';
import { withW5Commit } from './w5-commit-log-file-store';
import {
  checkW5ExpectedRevision,
  w5ExpectedRevision,
  type W5BoundaryOptions,
} from './w5-boundary-operation';
import {
  createW5SingleDecisionOperation,
  wireW5Decode,
  withW5DecisionOnlyRetry,
  type W5WireDecisionCall,
} from './w5-single-decision-operation';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import {
  admitWorktreeMetadataPatch,
  applyWorktreeMetadataPatch,
  moveVisibleWorktree,
  WorktreeUpdateRefusedError,
  type WorktreeMetadataPatch,
  type WorktreeUpdateRefusal,
} from '@canopy/core-runtime/node/worktree/update-policy';
import { isWritableScope, READ_ONLY_SCOPE_ERROR } from './read-only-scope';
import { validateId } from './validation';
import {
  reorderWorktreesById,
  updateWorkspaceWorktrees,
  WorktreeRegistryUnreadableError,
} from './workspace-persistence';

export {
  WorktreeUpdateRefusedError,
  type WorktreeBranchGroupingOverride,
  type WorktreeMetadataPatch,
  type WorktreeUpdateRefusal,
} from '@canopy/core-runtime/node/worktree/update-policy';

export interface WorktreeUpdateRequest extends W5BoundaryOptions {
  workspaceId: string;
  worktreeId: string;
  expectedCreatedAt?: string;
  patch: WorktreeMetadataPatch;
  worktreeOrder?: readonly string[];
}

export interface WorktreeUpdateOutcome {
  worktree: WorktreeData;
  changed: boolean;
}

export function w5WorktreeOutcomeFromRow(row: WorktreeData): W5WorktreeOutcome {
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
    ...(row.includedRepoIds === undefined
      ? {}
      : { includedRepoIds: row.includedRepoIds }),
    ...(row.setupPhase === undefined ? {} : { setupPhase: row.setupPhase }),
  };
}

export function worktreeDataFromW5Outcome(
  workspaceId: string,
  outcome: W5WorktreeOutcome,
): WorktreeData {
  const { id, displayName, storageKey, ...rest } = outcome;
  if (displayName !== undefined) {
    return {
      ...rest,
      uuid: id,
      displayName,
      ...(storageKey === undefined ? {} : { storageKey }),
    };
  }
  const listed = worktreeIdForSavedReference(workspaceId, id);
  const identity = readWorktreeRowIdentity(workspaceId, 1, {
    id,
    createdAt: outcome.createdAt,
    ...(listed === id ? {} : { uuid: listed }),
  });
  if (identity === null)
    throw new Error(
      'Could not resolve the worktree identity in a saved outcome.',
    );
  return { ...rest, ...identity };
}

export function returnedWorktreeRow(
  workspaceId: string,
  saved: W5WorktreeOutcome,
  live: WorktreeData | undefined,
  idempotencyKey: string | undefined,
): WorktreeData {
  return idempotencyKey === undefined && live !== undefined
    ? live
    : worktreeDataFromW5Outcome(workspaceId, saved);
}

export const worktreeMoveRequestSchema = z.strictObject({
  workspaceId: z.string(),
  activeWorktreeId: z.string(),
  overWorktreeId: z.string(),
  expectedRevision: z.number().optional(),
  idempotencyKey: z.string().optional(),
});

export type WorktreeMoveRequest = z.infer<typeof worktreeMoveRequestSchema>;

const worktreeUpdateRequestSchema = z.strictObject({
  workspaceId: z.string(),
  worktreeId: z.string(),
  expectedCreatedAt: z.string().optional(),
  patch: z.unknown(),
  worktreeOrder: z.array(z.string()).optional(),
  expectedRevision: z.number().optional(),
  idempotencyKey: z.string().optional(),
} satisfies Record<keyof WorktreeUpdateRequest, z.ZodType>);

const isWorktreeUpdateRefusal = (error: unknown): boolean =>
  error instanceof WorktreeUpdateRefusedError;

const runWorktreeMetadataCommand = withW5DecisionOnlyRetry(
  createW5SingleDecisionOperation<'worktree-metadata'>(isWorktreeUpdateRefusal),
);

function worktreeMetadataRunner(
  wire: W5WireDecisionCall<never> | undefined,
): typeof runWorktreeMetadataCommand {
  return wire
    ? withW5DecisionOnlyRetry(
        createW5SingleDecisionOperation<'worktree-metadata'>(
          isWorktreeUpdateRefusal,
          wire,
        ),
      )
    : runWorktreeMetadataCommand;
}

function refuse(reason: WorktreeUpdateRefusal, message: string): never {
  throw new WorktreeUpdateRefusedError(reason, message);
}

function admitScope(workspaceId: string): void {
  validateId(workspaceId, 'workspaceId');
  if (!isWritableScope(workspaceId)) {
    refuse('read-only-scope', READ_ONLY_SCOPE_ERROR);
  }
}

export async function updateWorktree(
  request: WorktreeUpdateRequest,
  wire?: W5WireDecisionCall<W5WorktreeUpdateOutcome>,
): Promise<WorktreeUpdateOutcome> {
  const { workspaceId, worktreeId } = request;
  admitScope(workspaceId);
  validateId(worktreeId, 'worktreeId');
  if (!worktreeUpdateRequestSchema.safeParse(request).success)
    refuse('invalid-patch', 'Invalid worktree update request');
  request.worktreeOrder?.forEach((id, index) =>
    validateId(id, `worktreeOrder[${index}]`),
  );
  const admittedPatch = admitWorktreeMetadataPatch(request.patch);

  const { expectedRevision, idempotencyKey, ...parameters } = request;
  let live: WorktreeData | undefined;
  const outcome = await worktreeMetadataRunner(wire)(
    {
      operation: 'core.worktree.update',
      source: 'worktree-metadata',
      idempotencyKey,
      parameters: () => ({ ...parameters, patch: admittedPatch }),
    },
    () => Promise.resolve(admittedPatch),
    wireW5Decode(decodeW5WorktreeUpdateOutcome, wire),
    (patch, options, save) => {
      async function stageWorktreeUpdate(): Promise<W5WorktreeUpdateOutcome> {
        await checkW5ExpectedRevision(
          { kind: 'worktree', workspaceId, worktreeId },
          expectedRevision,
        );
        const result: { worktree?: WorktreeData; changed: boolean } = {
          changed: false,
        };
        await updateWorkspaceWorktrees(
          workspaceId,
          (worktrees) => {
            const index = worktrees.findIndex(
              (worktree) => worktree.uuid === worktreeId,
            );
            const target = worktrees[index];
            if (
              !target ||
              (request.expectedCreatedAt !== undefined &&
                target.createdAt !== request.expectedCreatedAt)
            )
              refuse(
                'not-found',
                `Worktree ${worktreeId} not found in project ${workspaceId}`,
              );
            const next = applyWorktreeMetadataPatch(target, patch);
            result.worktree = next;
            result.changed = next !== target;
            const patched = result.changed
              ? worktrees.map((worktree, position) =>
                  position === index ? next : worktree,
                )
              : worktrees;
            return reorderWorktreesById(patched, request.worktreeOrder);
          },
          request.expectedCreatedAt === undefined
            ? undefined
            : { requireAuthoritativeRead: true, requireExistingRead: true },
        );
        const { worktree } = result;
        if (!worktree) {
          refuse(
            'not-found',
            `Worktree ${worktreeId} not found in project ${workspaceId}`,
          );
        }
        live = worktree;
        return save({
          worktree: w5WorktreeOutcomeFromRow(worktree),
          changed: result.changed,
        });
      }
      return withW5Commit(
        {
          ...options,
          locks: [
            { kind: 'list', path: w5RecordReadPaths.worktrees(workspaceId) },
          ],
          expectedRevisions: w5ExpectedRevision(
            { kind: 'worktree', workspaceId, worktreeId },
            expectedRevision,
          ),
        },
        stageWorktreeUpdate,
      );
    },
  );
  return {
    ...outcome,
    worktree: returnedWorktreeRow(
      workspaceId,
      outcome.worktree,
      live,
      idempotencyKey,
    ),
  };
}

export async function moveWorktree(
  request: WorktreeMoveRequest,
  wire?: W5WireDecisionCall<void>,
): Promise<void> {
  const { workspaceId, activeWorktreeId, overWorktreeId } = request;
  admitScope(workspaceId);
  validateId(activeWorktreeId, 'activeWorktreeId');
  validateId(overWorktreeId, 'overWorktreeId');
  const admitted = worktreeMoveRequestSchema.safeParse(request);
  if (!admitted.success)
    refuse('invalid-patch', 'Invalid worktree reorder request');

  const { expectedRevision, idempotencyKey, ...parameters } = admitted.data;
  return worktreeMetadataRunner(wire)(
    {
      operation: 'core.worktree.reorder',
      source: 'worktree-metadata',
      idempotencyKey,
      parameters: () => parameters,
    },
    () => Promise.resolve(),
    (): void => undefined,
    (_admitted, options, save) => {
      async function stageWorktreeMove(): Promise<void> {
        await checkW5ExpectedRevision(
          { kind: 'worktrees', workspaceId },
          expectedRevision,
        );
        let found = false;
        await updateWorkspaceWorktrees(workspaceId, (worktrees) => {
          const moved = moveVisibleWorktree(
            worktrees,
            activeWorktreeId,
            overWorktreeId,
          );
          found = moved.found;
          return moved.worktrees;
        });
        if (!found) refuse('not-found', 'Worktree to reorder was not found.');
        save(undefined);
      }
      return withW5Commit(
        {
          ...options,
          locks: [
            { kind: 'list', path: w5RecordReadPaths.worktrees(workspaceId) },
          ],
          expectedRevisions: w5ExpectedRevision(
            { kind: 'worktrees', workspaceId },
            expectedRevision,
          ),
        },
        stageWorktreeMove,
      );
    },
  );
}

export interface WorktreeGroupMembershipReorderRequest {
  source: 'sidebar_item_groups';
  workspaceId: string;
  decide: (rows: readonly WorktreeData[]) => Promise<{
    order: readonly string[];
    commitMembership: () => Promise<void>;
    ungroupItemIds?: readonly string[];
  }>;
}

export async function reorderWorktreeGroupMembership(
  request: WorktreeGroupMembershipReorderRequest,
): Promise<void> {
  validateId(request.workspaceId, 'workspaceId');
  if (request.source !== 'sidebar_item_groups')
    refuse('invalid-patch', 'Unknown sidebar group source');
  try {
    await updateWorkspaceWorktrees(
      request.workspaceId,
      async (rows) => {
        const { order, commitMembership, ungroupItemIds } =
          await request.decide(rows);
        order.forEach((id) => validateId(id, 'worktreeId'));
        const rowIds = new Set(rows.map((row) => row.uuid));
        if (
          order.length !== rows.length ||
          new Set(order).size !== rows.length ||
          order.some((id) => !rowIds.has(id))
        ) {
          throw new WorktreeUpdateRefusedError(
            'invalid-patch',
            'Sidebar order contains an unknown item',
          );
        }
        await commitMembership();
        const ungrouped = new Set(ungroupItemIds);
        return reorderWorktreesById(rows, order).map((row) =>
          ungrouped.has(row.uuid)
            ? { ...row, branchGroupingOverride: 'ungroup' as const }
            : row,
        );
      },
      {
        groupMutation: true,
        requireAuthoritativeRead: true,
        requireExistingRead: true,
      },
    );
  } catch (error) {
    if (error instanceof WorktreeRegistryUnreadableError)
      refuse('worktrees-unavailable', error.message);
    throw error;
  }
}
