import {
  CoreWorkspacePluginsUpdateResultSchema,
  CoreWorktreeCommandResultSchema,
  type CanopyWorkspaceScope,
  type CoreWorkspacePluginsUpdateResult,
  type CoreWorktreeCommandResult,
} from '@canopy/protocol/canopy-core';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type {
  CoreWorkspaceGuardedCall,
  CoreWorkspaceGuardedHost,
  CoreWorkspaceHostPluginsChange,
  CoreWorktreeMetadataPatch,
} from '@canopy/core-runtime/node/workspace/guarded-commands';
import {
  CoreGuardedRefusedError,
  type CoreGuardedRefusal,
} from '@canopy/core-runtime/node/workspace/guarded-wire-errors';
import type { WorktreeData } from '@canopy/desktop-shared/types';
import { fingerprintW5File } from '@canopy/core-runtime/node/w5/commit-log/fingerprint';
import {
  projectWorktree,
  readWorktreeRevisionEvidence,
} from '../canopy-runtime/core-workspace-adapter';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  runWorkspaceMetadataProjection,
  takeWorkspaceMetadataProjection,
  WorkspaceMetadataProjectionAnswered,
} from '../canopy-runtime/workspace-metadata-dispatch';
import { updateCoworkWorkspaceSettings } from './cowork-workspace-crud';
import { CoworkWorkspaceRecordRefusedError } from './cowork-workspace-records';
import { w5RecordReadPaths } from './paths';
import { readAllSidebarItems } from './sidebar-items';
import { W5FileWriteRefusedError } from './w5-commit-log-file-store';
import { currentW5CommitScope } from './w5-commit-scope';
import type { W5WireDecisionCall } from './w5-single-decision-operation';
import { admitWorkspace } from './workspace-metadata-host';
import { readWorkspaceConfig } from './workspace-persistence';
import {
  updateWorkspacePlugins,
  WorkspacePluginsRefusedError,
  type WorkspacePluginsUpdateOutcome,
  type WorkspacePluginsUserChange,
} from './workspace-plugin-defaults';
import {
  moveWorktree,
  updateWorktree,
  worktreeDataFromW5Outcome,
  WorktreeUpdateRefusedError,
} from './worktree-update';

const SCOPE_UNAVAILABLE_MESSAGE = 'The selected worktree scope is unavailable.';
const WORKTREE_NOT_FOUND_MESSAGE = 'Worktree not found.';
const REVISION_UNVERIFIED_MESSAGE =
  "This worktree's revision can't be verified, so nothing was changed.";

function wireCall<Outcome>(
  call: CoreWorkspaceGuardedCall,
  options: Omit<W5WireDecisionCall<Outcome>, 'principalId'> = {},
): W5WireDecisionCall<Outcome> {
  return { principalId: call.caller.principalId, ...options };
}

function coreRefusal(error: unknown): CoreGuardedRefusal | undefined {
  if (error instanceof WorktreeUpdateRefusedError) return error.reason;
  if (error instanceof WorkspacePluginsRefusedError)
    return error.reason === 'invalid-change' ? 'invalid-request' : error.reason;
  if (
    error instanceof CoworkWorkspaceRecordRefusedError &&
    error.reason !== 'identity-changed'
  )
    return error.reason;
  return undefined;
}

async function wireRefusals<T>(command: () => Promise<T>): Promise<T> {
  try {
    return await command();
  } catch (error) {
    const reason = coreRefusal(error);
    if (reason !== undefined && error instanceof Error)
      throw new CoreGuardedRefusedError(reason, error.message, error);
    throw error;
  }
}

function resultUnavailable(
  message = "This worktree's details can't be returned here, so nothing was changed.",
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: { reason: 'result-unavailable' },
    retry: { kind: 'never' },
  });
}

function pluginsResult(
  outcome: WorkspacePluginsUpdateOutcome,
): CoreWorkspacePluginsUpdateResult {
  const result = CoreWorkspacePluginsUpdateResultSchema.safeParse(outcome);
  if (!result.success)
    throw resultUnavailable(
      "These default plugins can't be returned here, so nothing was changed.",
    );
  return result.data;
}

function pluginsChange(
  change: CoreWorkspaceHostPluginsChange,
): WorkspacePluginsUserChange {
  switch (change.kind) {
    case 'setDefaults':
      return {
        kind: 'setDefaults',
        defaultPluginSelections: change.defaultPluginSelections,
      };
    case 'selectRecommended':
      return {
        kind: 'selectRecommended',
        selections: change.selections,
        optOutKeys: change.optOutKeys,
        clearOptOutKeys: change.clearOptOutKeys,
      };
    case 'addMcpAccount':
      return {
        kind: 'addMcpAccount',
        ref: change.ref,
        replaceConfigIds: change.replaceConfigIds,
        onlyIfNoneSelected: change.onlyIfNoneSelected,
        ...(change.expectedOwner === undefined
          ? {}
          : { expectedOwner: change.expectedOwner }),
      };
  }
}

function worktreeResult(
  workspaceId: string,
  worktree: WorktreeData,
): CoreWorktreeCommandResult {
  const result = CoreWorktreeCommandResultSchema.safeParse(
    projectWorktree(workspaceId, worktree),
  );
  if (!result.success) throw resultUnavailable();
  return result.data;
}

function checkWorktreeScope(
  worktreeId: string,
  scope: CanopyWorkspaceScope | undefined,
): void {
  if (!scope) return;
  if (
    scope.targetId !== undefined ||
    (scope.authorityId !== undefined &&
      scope.authorityId !== LOCAL_DESKTOP_AUTHORITY_ID) ||
    scope.chatId !== undefined ||
    scope.operationId !== undefined ||
    scope.executionId !== undefined ||
    scope.repoId !== undefined
  )
    throw new CoreGuardedRefusedError(
      'scope-unavailable',
      SCOPE_UNAVAILABLE_MESSAGE,
    );
  if (scope.worktreeId !== undefined && scope.worktreeId !== worktreeId)
    throw new CoreGuardedRefusedError('not-found', WORKTREE_NOT_FOUND_MESSAGE);
}

async function resolveWorktreeWorkspace(
  worktreeId: string,
  organizationId: string | undefined,
): Promise<string> {
  const sidebar = await readAllSidebarItems({ persistRemovalCleanup: false });
  let match: string | undefined;
  for (const item of sidebar.items) {
    if (
      item.type === 'cowork' ||
      (organizationId !== undefined &&
        item.owner?.organizationId !== organizationId)
    )
      continue;
    if (!item.worktrees.some((worktree) => worktree.uuid === worktreeId))
      continue;
    if (match !== undefined)
      throw new CoreGuardedRefusedError(
        'ambiguous-worktree',
        'Workspace scope required for ambiguous worktree ID.',
      );
    match = item.id;
  }
  if (match === undefined)
    throw new CoreGuardedRefusedError('not-found', WORKTREE_NOT_FOUND_MESSAGE);
  return match;
}

async function admitScopedWorkspace(
  workspaceId: string,
  organizationId: string | undefined,
): Promise<void> {
  await admitWorkspace(workspaceId, 'not-found');
  if (organizationId === undefined) return;
  const config = await readWorkspaceConfig(workspaceId);
  if (config.owner?.organizationId !== organizationId)
    throw new CoreGuardedRefusedError('not-found', WORKTREE_NOT_FOUND_MESSAGE);
}

async function admitRevisionProvenance(
  workspaceId: string,
  worktreeId: string,
): Promise<string | null> {
  const evidence = await readWorktreeRevisionEvidence(workspaceId, worktreeId);
  if (evidence === null)
    throw new CoreGuardedRefusedError('not-found', WORKTREE_NOT_FOUND_MESSAGE);
  const { eligibility, listFingerprint } = evidence;
  if (
    listFingerprint !== undefined &&
    (eligibility.status === 'eligible' || eligibility.reason === 'no-revision')
  )
    return listFingerprint;
  throw new CoreGuardedRefusedError(
    eligibility.status === 'unverified' && eligibility.reason === 'pending'
      ? 'revision-pending'
      : 'revision-unverified',
    REVISION_UNVERIFIED_MESSAGE,
  );
}

function admitVerifiedList(
  workspaceId: string,
  fingerprint: string | null,
): void {
  const scope = currentW5CommitScope();
  if (!scope) return;
  const path = w5RecordReadPaths.worktrees(workspaceId);
  const preimage = scope.files.get(path) ?? scope.observed.get(path);
  if (preimage && fingerprintW5File(preimage.previousRaw) !== fingerprint)
    throw new W5FileWriteRefusedError(path);
}

function desktopWorktreePatch(
  patch: CoreWorktreeMetadataPatch,
): Parameters<typeof updateWorktree>[0]['patch'] {
  const {
    label,
    hidden,
    pinned,
    branchGroupingOverride,
    trackedBaseBranch,
    trackedRepoBaseBranches,
  } = patch;
  return {
    ...(label !== undefined && { label }),
    ...(hidden !== undefined && { hidden }),
    ...(pinned !== undefined && { pinned }),
    ...(branchGroupingOverride !== undefined && { branchGroupingOverride }),
    ...(trackedBaseBranch !== undefined && { trackedBaseBranch }),
    ...(trackedRepoBaseBranches !== undefined && { trackedRepoBaseBranches }),
  };
}

function revisioned(expectedRevision: number | undefined): {
  expectedRevision?: number;
} {
  return expectedRevision === undefined ? {} : { expectedRevision };
}

export type DesktopWorkspaceGuardedHost = Omit<
  CoreWorkspaceGuardedHost,
  'updateHooks' | 'updateRetention' | 'setWorktreeHooksPaused'
>;

export const desktopWorkspaceGuardedHost: DesktopWorkspaceGuardedHost = {
  async updatePlugins(input, call) {
    const projection = takeWorkspaceMetadataProjection(
      'core.workspace.plugins.update',
    );
    if (projection) {
      const outcome = await runWorkspaceMetadataProjection(projection);
      return {
        workspaceId: outcome.workspaceId,
        written: outcome.written,
        ...(outcome.skipped === undefined ? {} : { skipped: outcome.skipped }),
      };
    }
    return pluginsResult(
      await wireRefusals(() =>
        updateWorkspacePlugins(
          {
            workspaceId: input.workspaceId,
            ...revisioned(input.expectedRevision),
            change: pluginsChange(input.change),
            source: 'workspace_settings',
            idempotencyKey: call.idempotencyKey,
          },
          wireCall(call, {
            admitAddress: () => admitWorkspace(input.workspaceId, 'not-found'),
            admitOutcome: (outcome) => {
              pluginsResult(outcome);
            },
          }),
        ),
      ),
    );
  },
  async updateCoworkSettings(input, call) {
    const projection = takeWorkspaceMetadataProjection(
      'core.workspace.cowork.update',
    );
    const outcome = projection
      ? await runWorkspaceMetadataProjection(projection)
      : await wireRefusals(() =>
          updateCoworkWorkspaceSettings(
            {
              projectId: input.workspaceId,
              ...revisioned(input.expectedRevision),
              ...input.settings,
              idempotencyKey: call.idempotencyKey,
            },
            wireCall(call, {
              admitAddress: () =>
                admitWorkspace(input.workspaceId, 'not-found'),
            }),
          ),
        );
    return { workspaceId: outcome.workspaceId };
  },
  async updateWorktree(input, call) {
    const projection = takeWorkspaceMetadataProjection('core.worktree.update');
    if (projection) {
      await runWorkspaceMetadataProjection(projection);
      throw new WorkspaceMetadataProjectionAnswered();
    }
    const { scope, worktreeId } = input;
    checkWorktreeScope(worktreeId, scope);
    const scoped = scope?.workspaceId;
    const workspaceId =
      scoped ??
      (await resolveWorktreeWorkspace(worktreeId, scope?.organizationId));
    let verifiedList: string | null | undefined;
    const { worktree } = await wireRefusals(() =>
      updateWorktree(
        {
          workspaceId,
          worktreeId,
          expectedRevision: input.expectedRevision,
          patch: desktopWorktreePatch(input.patch),
          ...(input.expectedCreatedAt !== undefined && {
            expectedCreatedAt: input.expectedCreatedAt,
          }),
          ...(input.worktreeOrder !== undefined && {
            worktreeOrder: [...input.worktreeOrder],
          }),
          idempotencyKey: call.idempotencyKey,
        },
        wireCall(call, {
          admitAddress: async (): Promise<void> => {
            verifiedList = undefined;
            if (scoped !== undefined)
              await admitScopedWorkspace(scoped, scope?.organizationId);
            verifiedList = await admitRevisionProvenance(
              workspaceId,
              worktreeId,
            );
          },
          admitOutcome: (outcome) => {
            if (verifiedList !== undefined)
              admitVerifiedList(workspaceId, verifiedList);
            worktreeResult(
              workspaceId,
              worktreeDataFromW5Outcome(workspaceId, outcome.worktree),
            );
          },
        }),
      ),
    );
    return worktreeResult(workspaceId, worktree);
  },
  async reorderWorktree(input, call) {
    const projection = takeWorkspaceMetadataProjection('core.worktree.reorder');
    if (projection) {
      await runWorkspaceMetadataProjection(projection);
      return;
    }
    await wireRefusals(() =>
      moveWorktree(
        {
          workspaceId: input.workspaceId,
          activeWorktreeId: input.activeWorktreeId,
          overWorktreeId: input.overWorktreeId,
          ...revisioned(input.expectedRevision),
          idempotencyKey: call.idempotencyKey,
        },
        wireCall(call, {
          admitAddress: () => admitWorkspace(input.workspaceId, 'not-found'),
        }),
      ),
    );
  },
};
