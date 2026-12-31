import { z } from 'zod';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import {
  CORE_ORG_PROJECT_FOLDER_MAX_REFUSED_REPOSITORIES,
  CORE_ORG_PROJECT_FOLDER_MAX_REPOSITORY_LABEL_LENGTH,
  CORE_ORG_PROJECT_FOLDER_REPOSITORY_LABEL_PATTERN,
} from './catalog';

export const CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS = {
  write: 'core.orgProject.memberMultiRepo.write',
} as const;

const id = z.string().min(1).max(512);

export const CoreOrgMemberMultiRepoRefusalReasonSchema = z.enum([
  'inside-repo',
  'linked-worktree',
  'multi-repo',
  'already-org-project',
  'overlaps-project',
  'app-data-folder',
  'no-access',
  'ambiguous',
  'unreadable',
  'outside-organization',
]);
export type CoreOrgMemberMultiRepoRefusalReason = z.output<
  typeof CoreOrgMemberMultiRepoRefusalReasonSchema
>;

export const CoreOrgProjectConversionErrorCodeSchema = z.enum([
  'disabled',
  'workspace-not-found',
  'workspace-unreadable',
  'unsupported-workspace',
  'not-personal',
  'project-unavailable',
  'project-already-bound',
  'repository-mismatch',
  'member-project-limit',
  'repository-unavailable',
  'busy',
  'offline',
  'conversion-failed',
  'previously-converted',
]);
export type CoreOrgProjectConversionErrorCode = z.output<
  typeof CoreOrgProjectConversionErrorCodeSchema
>;

export const CoreOrgProjectMemberMultiRepoCreateParamsSchema = z.strictObject({
  // The trusted peer binds local effects to one live request, never a renderer-supplied id.
  attemptId: z.uuid().optional(),
  organizationId: id,
  name: z.string().max(1024),
  privateMemory: z.boolean().optional(),
  folderPath: z.string().min(1).max(32768).optional(),
  localWorkspaceId: id.optional(),
  _meta: CanopyRequestMetadataSchema.optional(),
});
export type CoreOrgProjectMemberMultiRepoCreateParams = z.output<
  typeof CoreOrgProjectMemberMultiRepoCreateParamsSchema
>;

export const CoreOrgProjectMemberMultiRepoCreateResultSchema = z.union([
  z.strictObject({
    ok: z.literal(true),
    organizationProjectId: id,
    localWorkspaceId: id,
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.enum(['unavailable', 'create-failed', 'limit-reached']),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal('refused'),
    reason: CoreOrgMemberMultiRepoRefusalReasonSchema,
    repositories: z
      .array(
        z
          .string()
          .min(1)
          .max(CORE_ORG_PROJECT_FOLDER_MAX_REPOSITORY_LABEL_LENGTH)
          .regex(CORE_ORG_PROJECT_FOLDER_REPOSITORY_LABEL_PATTERN),
      )
      .max(CORE_ORG_PROJECT_FOLDER_MAX_REFUSED_REPOSITORIES)
      .optional(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal('setup-failed'),
    localWorkspaceId: id,
    conversionCode: CoreOrgProjectConversionErrorCodeSchema.optional(),
  }),
]);
export type CoreOrgProjectMemberMultiRepoCreateResult = z.output<
  typeof CoreOrgProjectMemberMultiRepoCreateResultSchema
>;

const CoreOrgProjectMemberMultiRepoErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.never().optional(),
    retry: z.strictObject({ kind: z.literal('never') }),
  });

export const CORE_ORG_PROJECT_MEMBER_MULTI_REPO_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.orgProject.memberMultiRepo.create': defineCanopyInstruction({
      plane: 'core',
      domain: 'orgProject',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CORE_ORG_PROJECT_MEMBER_MULTI_REPO_GRANTS.write],
      params: CoreOrgProjectMemberMultiRepoCreateParamsSchema,
      result: CoreOrgProjectMemberMultiRepoCreateResultSchema,
      error: CoreOrgProjectMemberMultiRepoErrorSchema,
    }),
  });
