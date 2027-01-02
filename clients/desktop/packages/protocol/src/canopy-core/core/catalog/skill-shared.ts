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
import { MAX_SHARED_SKILL_BYTES, SKILL_SHARE_SCOPES } from '../../../skills';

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
  shareScope: z.enum(['private', 'organization']).optional(),
  organizationId: IdSchema.optional(),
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

const RawSkillSchema = z
  .string()
  .max(MAX_SHARED_SKILL_BYTES)
  .refine(
    (value) => new TextEncoder().encode(value).length <= MAX_SHARED_SKILL_BYTES,
    { message: 'The skill is larger than 1 MiB.' },
  );
const SkillShareBodyFields = {
  rawSkill: RawSkillSchema,
  shareScope: z.enum(SKILL_SHARE_SCOPES).optional(),
  teamId: IdSchema.optional(),
  organizationId: IdSchema.optional(),
  capabilityPackage: z.unknown().optional(),
  committedPackageUploadId: IdSchema.optional(),
  expectedAudience: z
    .enum(['private', 'public_link', 'team', 'organization'])
    .optional(),
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};

export const CatalogSkillSharedCreateParamsSchema =
  z.strictObject(SkillShareBodyFields);
export type CatalogSkillSharedCreateParams = z.output<
  typeof CatalogSkillSharedCreateParamsSchema
>;

export const CatalogSkillSharedUpdateParamsSchema = z.strictObject({
  skillId: SkillIdSchema,
  ...SkillShareBodyFields,
  preservePackage: z.literal(true).optional(),
  expectedContentHash: IdSchema.optional(),
  revokePublicShare: z
    .looseObject({ externalId: IdSchema, updatedAt: IdSchema })
    .optional(),
  expectedCurrentPackageDigest: IdSchema.nullable().optional(),
});
export type CatalogSkillSharedUpdateParams = z.output<
  typeof CatalogSkillSharedUpdateParamsSchema
>;

const OwnerSchema = z.looseObject({
  type: z.enum(['system', 'user', 'team', 'organization']),
  id: IdSchema.optional(),
});

export const CatalogSkillSharedSummarySchema = z.looseObject({
  id: IdSchema,
  owner: OwnerSchema,
});

export const CatalogSkillSharedDetailSchema =
  CatalogSkillSharedSummarySchema.extend({
    name: z.string(),
    description: z.string(),
    contentHash: z.string().min(1).max(512),
    shareScope: z.enum(SKILL_SHARE_SCOPES),
    createdBy: z.looseObject({
      id: IdSchema,
      name: z.string().nullable(),
      email: z.string().nullable(),
    }),
    createdAt: z.string().min(1).max(64),
    updatedAt: z.string().min(1).max(64),
    canUpdate: z.boolean(),
    canDelete: z.boolean(),
    publicShare: z.looseObject({}).nullable(),
    rawSkill: z.string(),
  });

export const CatalogSkillSharedPageSchema = z.looseObject({
  skills: z.array(CatalogSkillSharedSummarySchema),
  nextCursor: z.string().min(1).max(4096).nullable().optional(),
});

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
    'core.catalog.skill.shared.delete': instruction(
      CatalogSkillSharedActionParamsSchema,
      z.null(),
    ),
    'core.catalog.skill.shared.create': instruction(
      CatalogSkillSharedCreateParamsSchema,
      CatalogSkillSharedDetailSchema,
    ),
    'core.catalog.skill.shared.update': instruction(
      CatalogSkillSharedUpdateParamsSchema,
      CatalogSkillSharedDetailSchema,
    ),
  });

export const CORE_CATALOG_SKILL_SHARED_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS),
];
