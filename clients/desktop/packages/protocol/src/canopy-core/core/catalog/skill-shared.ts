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

// Hosted shared-skill reads, public links (CAN-9911 S2), deletes, creates and
// updates (CAN-10540) under the core's cloud account; both grants go only to
// the launching desktop's proven peer.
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

// CAN-10540: a create's or update's body fields, as main built them after its
// checks (`sharedSkillCreateBody` / `sharedSkillUpdateBody`). Main's local
// authorization inputs (the source skill and its checked hash) never cross.
// The cloud hashes `rawSkill` verbatim: at most 1 MiB of UTF-8.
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
  /** A pipeline package ref; the cloud validates it. */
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
  /** The public link's version the caller saw; the cloud checks it. */
  revokePublicShare: z
    .looseObject({ externalId: IdSchema, updatedAt: IdSchema })
    .optional(),
  /** null: the caller saw no package. */
  expectedCurrentPackageDigest: IdSchema.nullable().optional(),
});
export type CatalogSkillSharedUpdateParams = z.output<
  typeof CatalogSkillSharedUpdateParamsSchema
>;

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

/**
 * A create's or update's answer: the share's detail, with every field of
 * `SharedSkillDetail` required, since main returns it to the share dialog and
 * links its local skill from it (and checks the CAN-7037 audience).
 */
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
    // The cloud's stored SKILL.md, verbatim.
    rawSkill: z.string(),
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
    // CAN-10540: the hosted create and update; main checks before the send
    // and links its local skill after the answer.
    'core.catalog.skill.shared.create': instruction(
      CatalogSkillSharedCreateParamsSchema,
      CatalogSkillSharedDetailSchema,
    ),
    'core.catalog.skill.shared.update': instruction(
      CatalogSkillSharedUpdateParamsSchema,
      CatalogSkillSharedDetailSchema,
    ),
  });

/** Every operation this slice adds, for routing and lease binding. */
export const CORE_CATALOG_SKILL_SHARED_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_CATALOG_SKILL_SHARED_QUERY_DEFINITIONS),
  ...Object.keys(CORE_CATALOG_SKILL_SHARED_INSTRUCTION_DEFINITIONS),
];
