import { z } from 'zod';
import { CANOPY_ORGANIZATION_ROLES } from '../../../pipelines';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  type CanopyQueryDefinition,
} from '../../definitions';
import { CANOPY_NOT_ADMITTED_CODE } from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import { CORE_PIPELINE_SHARED_READ_GRANT } from './shared';

/*
 * CAN-9910: the rest of the workflow sharing reads on the core-daemon, under
 * the daemon's Cloud account (CAN-6997 custody), beside the shared workflow
 * ops: the share dialogs' organization and team pickers, and whether the
 * hosted web core serves cloud runs to this account (the Run dialog's
 * "Run on: Cloud"). Same grant and refusal codes as core.pipeline.shared.*,
 * so the desktop reads them through the same admission.
 */

export const CORE_PIPELINE_SHARE_TARGET_OPERATIONS = [
  'core.pipeline.shared.organizations.list',
  'core.pipeline.shared.teams.list',
  'core.pipeline.cloudRuns.availability.get',
] as const;

const SHARE_TARGET_ERROR_CODES = [
  'core.pipeline.shared.cloudUnavailable',
  'core.pipeline.shared.capabilityUnavailable',
  'core.pipeline.shared.invalidRequest',
  'core.pipeline.shared.notFound',
  'core.pipeline.shared.hostUnattached',
  'core.pipeline.shared.failed',
  'core.pipeline.shared.accountMismatch',
] as const;

const generation = z.number().int().nonnegative();
const text = z.string();
const IdSchema = z.string().min(1).max(512);
const QueryTextSchema = z.string().max(512);
const LimitSchema = z.number().int().min(1).max(1_000);
/**
 * How long each Cloud attempt may take before the daemon retries it: a share
 * dialog waits less than the daemon's own 15 s (CAN-9628). The caller ends
 * the whole read by cancelling the call.
 */
const AttemptTimeoutSchema = z.number().int().min(1).max(15_000);

/** One organization as the hosted organizations list serializes it. */
export const PipelineShareOrganizationSchema = z.object({
  id: IdSchema,
  name: text,
  automaticPersonalProjectConversionExcluded: z.boolean().optional(),
  role: z.enum(CANOPY_ORGANIZATION_ROLES).optional(),
  logoUrl: text.nullish(),
  allowExternalContainerSharing: z.boolean().optional(),
  createdAt: text,
  updatedAt: text,
  memberCount: z.number().int().nonnegative().optional(),
});

/** One team, with its organization, as the hosted teams list serializes it. */
export const PipelineShareTeamSchema = z.object({
  id: IdSchema,
  name: text,
  organization: PipelineShareOrganizationSchema,
  createdAt: text,
  updatedAt: text,
  memberCount: z.number().int().nonnegative().optional(),
});

export const PipelineSharedOrganizationsListParamsSchema = z.strictObject({
  q: QueryTextSchema.optional(),
  limit: LimitSchema.optional(),
  attemptTimeoutMs: AttemptTimeoutSchema.optional(),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineSharedOrganizationsListParams = z.output<
  typeof PipelineSharedOrganizationsListParamsSchema
>;

export const PipelineSharedTeamsListParamsSchema = z.strictObject({
  /** Exact public team ID; the cloud filters before the list limit. */
  id: IdSchema.optional(),
  q: QueryTextSchema.optional(),
  limit: LimitSchema.optional(),
  attemptTimeoutMs: AttemptTimeoutSchema.optional(),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineSharedTeamsListParams = z.output<
  typeof PipelineSharedTeamsListParamsSchema
>;

export const PipelineSharedOrganizationsListResultSchema = z.object({
  data: z.array(PipelineShareOrganizationSchema),
});
export const PipelineSharedTeamsListResultSchema = z.object({
  data: z.array(PipelineShareTeamSchema),
});

export const PipelineCloudRunsAvailabilityParamsSchema = z.strictObject({
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineCloudRunsAvailabilityParams = z.output<
  typeof PipelineCloudRunsAvailabilityParamsSchema
>;

/**
 * Whether the hosted web core serves every cloud run operation to the
 * daemon's Cloud account. Fails closed: false when it cannot tell.
 */
export const PipelineCloudRunsAvailabilityResultSchema = z.strictObject({
  pipelineCloudRuns: z.boolean(),
});
export type PipelineCloudRunsAvailabilityResult = z.output<
  typeof PipelineCloudRunsAvailabilityResultSchema
>;

const QueryErrorSchema = inherentOperationErrorSchema([
  ...SHARE_TARGET_ERROR_CODES,
  CANOPY_NOT_ADMITTED_CODE,
]);

function shareTargetQuery<Params extends z.ZodType, Result extends z.ZodType>(
  params: Params,
  result: Result,
): CanopyQueryDefinition<
  'core',
  'pipeline',
  readonly [typeof CORE_PIPELINE_SHARED_READ_GRANT.read],
  Params,
  Result
> {
  return defineCanopyQuery({
    plane: 'core',
    domain: 'pipeline',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_PIPELINE_SHARED_READ_GRANT.read],
    params,
    result,
    error: QueryErrorSchema,
  });
}

export const CORE_PIPELINE_SHARE_TARGET_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.pipeline.shared.organizations.list': shareTargetQuery(
      PipelineSharedOrganizationsListParamsSchema,
      PipelineSharedOrganizationsListResultSchema,
    ),
    'core.pipeline.shared.teams.list': shareTargetQuery(
      PipelineSharedTeamsListParamsSchema,
      PipelineSharedTeamsListResultSchema,
    ),
    'core.pipeline.cloudRuns.availability.get': shareTargetQuery(
      PipelineCloudRunsAvailabilityParamsSchema,
      PipelineCloudRunsAvailabilityResultSchema,
    ),
  });
