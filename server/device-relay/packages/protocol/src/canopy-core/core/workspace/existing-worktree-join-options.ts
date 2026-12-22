import { z } from 'zod';
import { defineCanopyQuery } from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';

const CanopyIdentifierSchema = z.string().min(1).max(512);

export const CoreWorkspaceExistingWorktreeJoinBusyReasonSchema = z.enum([
  'active-chat',
  'running-pipeline',
  'setup-pending',
  'health-issue',
]);

export const CoreWorkspaceExistingWorktreeJoinRepoOverlapSchema =
  z.strictObject({
    repoName: z.string().min(1).max(512),
    sourceHasChanges: z.boolean(),
    targetHasChanges: z.boolean(),
    sourceBranch: z.string().min(1).max(512),
    targetBranch: z.string().min(1).max(512),
  });

export const CoreWorkspaceExistingWorktreeJoinCandidateSchema = z.strictObject({
  workspaceId: CanopyIdentifierSchema,
  worktreeId: CanopyIdentifierSchema,
  branchName: z.string().max(512),
  busyReason: CoreWorkspaceExistingWorktreeJoinBusyReasonSchema.optional(),
  repoOverlaps: z.array(CoreWorkspaceExistingWorktreeJoinRepoOverlapSchema),
  addsNewRepo: z.boolean(),
});

/**
 * Portable wire projection of a workspace group of candidate worktrees for an
 * existing-worktree join (CAN-9912). Host filesystem paths (`repoPath`) never
 * cross the wire; desktop projects single-repo `repoPath` locally.
 */
export const CoreWorkspaceExistingWorktreeJoinGroupSchema = z.strictObject({
  workspaceId: CanopyIdentifierSchema,
  workspaceName: z.string().min(1).max(512),
  color: z.string().max(128),
  isMultiRepo: z.boolean(),
  repoCount: z.number().int().min(0),
  temporary: z.boolean(),
  candidates: z.array(CoreWorkspaceExistingWorktreeJoinCandidateSchema),
});

export const CoreWorkspaceExistingWorktreeJoinOptionsListParamsSchema =
  z.strictObject({
    sourceWorkspaceId: CanopyIdentifierSchema,
    sourceWorktreeId: CanopyIdentifierSchema,
  });

export const CoreWorkspaceExistingWorktreeJoinOptionsListResultSchema =
  z.strictObject({
    groups: z.array(CoreWorkspaceExistingWorktreeJoinGroupSchema),
  });

export const CoreWorkspaceExistingWorktreeJoinOptionsErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        'core.workspace.invalidState',
        'core.workspace.notFound',
        'core.workspace.worktreeNotFound',
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export type CoreWorkspaceExistingWorktreeJoinBusyReason = z.infer<
  typeof CoreWorkspaceExistingWorktreeJoinBusyReasonSchema
>;
export type CoreWorkspaceExistingWorktreeJoinRepoOverlap = z.infer<
  typeof CoreWorkspaceExistingWorktreeJoinRepoOverlapSchema
>;
export type CoreWorkspaceExistingWorktreeJoinCandidate = z.infer<
  typeof CoreWorkspaceExistingWorktreeJoinCandidateSchema
>;
export type CoreWorkspaceExistingWorktreeJoinGroup = z.infer<
  typeof CoreWorkspaceExistingWorktreeJoinGroupSchema
>;
export type CoreWorkspaceExistingWorktreeJoinOptionsListParams = z.infer<
  typeof CoreWorkspaceExistingWorktreeJoinOptionsListParamsSchema
>;
export type CoreWorkspaceExistingWorktreeJoinOptionsListResult = z.infer<
  typeof CoreWorkspaceExistingWorktreeJoinOptionsListResultSchema
>;

export const CORE_WORKSPACE_EXISTING_WORKTREE_JOIN_OPTIONS_QUERY_DEFINITIONS = {
  'core.workspace.existingWorktreeJoinOptions.list': defineCanopyQuery({
    plane: 'core',
    domain: 'workspace',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: ['core.workspace.read'],
    params: CoreWorkspaceExistingWorktreeJoinOptionsListParamsSchema,
    result: CoreWorkspaceExistingWorktreeJoinOptionsListResultSchema,
    error: CoreWorkspaceExistingWorktreeJoinOptionsErrorSchema,
  }),
} as const;
