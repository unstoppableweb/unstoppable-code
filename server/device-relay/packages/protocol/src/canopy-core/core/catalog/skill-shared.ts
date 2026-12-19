import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  type CanopyInstructionDefinition,
  type CanopyQueryDefinition,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';

// Hosted shared-skill reads, public links (CAN-9911 S2) and deletes
// (CAN-10540) under the core's cloud account; both grants go only to the
// launching desktop's proven peer.
// Main keeps every authorization decision. Nothing writes the `skills` store.
export const CORE_CATALOG_SKILL_SHARED_READ_GRANT =
  'core.catalog.skill.shared.read' as const;
export const CORE_CATALOG_SKILL_SHARED_WRITE_GRANT =
  'core.catalog.skill.shared.write' as const;

export const CATALOG_SKILL_SHARED_ERROR_CODES = [
  'core.catalog.skill.shared.notFound',
  'core.catalog.skill.shared.cloudUnavailable',
  'core.catalog.skill.shared.capabilityUnavailable',
  'core.catalog.skill.shared.invalidRequest',
  'core.catalog.skill.shared.hostUnattached',
  'core.catalog.skill.shared.failed',
  'core.catalog.skill.shared.accountMismatch',
] as const;

const IdSchema = z.string().min(1).max(512);
// One path segment, like a shared Collection's id.
const SkillIdSchema = IdSchema.regex(/^[A-Za-z0-9-]+$/);
const EntityTagSchema = z
  .string()
  .max(512)
  .regex(/^[!-~](?:[ -~]*[!-~])?$/);

export const CatalogSkillSharedListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(1000).optional(),
  cursor: z.string().min(1).max(4096).optional(),
  query: z.string().max(512).optional(),
  createdBy: z.enum(['me', 'anyone']).optional(),
  /** One resource lane: the personal lane is `private`. */
  shareScope: z.enum(['private', 'organization']).optional(),
  organizationId: IdSchema.optional(),
  /** The lane's cached ETag, sent as If-None-Match. */
  ifNoneMatch: EntityTagSchema.optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogSkillSharedListParams = z.output<
  typeof CatalogSkillSharedListParamsSchema
>;

export const CatalogSkillSharedGetParamsSchema = z.strictObject({
  skillId: SkillIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CatalogSkillSharedActionParamsSchema = z.strictObject({
  skillId: SkillIdSchema,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

// The cloud owns the share's shape: the core checks identity and owner and
// passes the rest through, so main answers what its in-process client would.
const OwnerSchema = z.looseObject({
  type: z.enum(['system', 'user', 'team', 'organization']),
  id: IdSchema.optional(),
});

export const CatalogSkillSharedSummarySchema = z.looseObject({
  id: IdSchema,
  owner: OwnerSchema,
});

/** One page as the cloud answers it (`ListSharedSkillsResponse`). */
export const CatalogSkillSharedPageSchema = z.looseObject({
  skills: z.array(CatalogSkillSharedSummarySchema),
  nextCursor: z.string().min(1).max(4096).nullable().optional(),
});

/** list: the cloud's page verbatim, or a 304 for the lane's cached ETag. */
export const CatalogSkillSharedListResultSchema = z.union([
  z.strictObject({
    page: CatalogSkillSharedPageSchema,
    etag: EntityTagSchema.nullable(),
  }),
  z.strictObject({ notModified: z.literal(true) }),
]);
export type CatalogSkillSharedListResult = z.output<
  typeof CatalogSkillSharedListResultSchema
>;

export const CatalogSkillSharedPublishResultSchema = z.strictObject({
  publicShare: z.looseObject({
    externalId: IdSchema,
    sharePath: z.string().min(1).max(2048),
  }),
});

const instructionError: z.ZodType<CanopyErrorPayload> =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(CATALOG_SKILL_SHARED_ERROR_CODES).optional(),
    retry: z.discriminatedUnion('kind', [
      CanopyRetryDirectiveSchema.options[0],
      CanopyRetryDirectiveSchema.options[3],
    ]),
  });

const query = <P extends z.ZodType, R extends z.ZodType>(
  params: P,
  result: R,
): CanopyQueryDefinition<
  'core',
  'catalog',
  readonly [typeof CORE_CATALOG_SKILL_SHARED_READ_GRANT],
  P,
  R
> =>
  defineCanopyQuery({
    plane: 'core',
    domain: 'catalog',
    version: 1,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_CATALOG_SKILL_SHARED_READ_GRANT],
    params,
    result,
    error: inherentOperationErrorSchema(CATALOG_SKILL_SHARED_ERROR_CODES),
  });

// A lost reply is never replayed: the hosted write may have landed.
const instruction = <P extends z.ZodType, R extends z.ZodType>(
  params: P,
  result: R,
): CanopyInstructionDefinition<
  'core',
  'catalog',
  readonly [typeof CORE_CATALOG_SKILL_SHARED_WRITE_GRANT],
  P,
  R
> =>
  defineCanopyInstruction({
    plane: 'core',
    domain: 'catalog',
    version: 1,
    placement: 'core-only',
    idempotency: 'none',
    requiredGrants: [CORE_CATALOG_SKILL_SHARED_WRITE_GRANT],
    params,
    result,
    error: instructionError,
  });

export const CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.skill.shared.list': query(
      CatalogSkillSharedListParamsSchema,
      CatalogSkillSharedListResultSchema,
    ),
    'core.catalog.skill.shared.get': query(
      CatalogSkillSharedGetParamsSchema,
      CatalogSkillSharedSummarySchema,
    ),
  });

export const CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.skill.shared.publishToPublic': instruction(
      CatalogSkillSharedActionParamsSchema,
      CatalogSkillSharedPublishResultSchema,
    ),
    'core.catalog.skill.shared.revokePublic': instruction(
      CatalogSkillSharedActionParamsSchema,
      z.null(),
    ),
    // CAN-10540: the hosted delete; main clears its installed copies' links.
    'core.catalog.skill.shared.delete': instruction(
      CatalogSkillSharedActionParamsSchema,
      z.null(),
    ),
  });

/** Every operation this slice adds, for routing and lease binding. */
export const CORE_CATALOG_SKILL_SHARED_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS),
];
