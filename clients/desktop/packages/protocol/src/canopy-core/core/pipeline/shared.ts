import { z } from 'zod';
import {
  API_PIPELINE_TRIGGER_TYPES,
  PIPELINE_EXECUTION_SCOPES,
  CANOPY_ORGANIZATION_ROLES,
  PIPELINE_SHARE_SCOPES,
} from '../../../pipelines';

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
  CANOPY_NOT_ADMITTED_CODE,
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../../errors';
import { PipelineProjectShareLinkSetParamsSchema } from './projects';
import { inherentOperationErrorSchema } from '../shared';

export const CORE_PIPELINE_SHARED_READ_GRANT = {
  read: 'core.pipeline.shared.read',
} as const;

export const CORE_PIPELINE_SHARED_WRITE_GRANT = {
  write: 'core.pipeline.shared.write',
} as const;

const SHARED_PIPELINE_ERROR_CODES = [
  'core.pipeline.shared.notFound',
  'core.pipeline.shared.cloudUnavailable',
  'core.pipeline.shared.capabilityUnavailable',
  'core.pipeline.shared.invalidRequest',
  'core.pipeline.shared.hostUnattached',
  'core.pipeline.shared.failed',
  'core.pipeline.shared.accountMismatch',
] as const;

export const CORE_PIPELINE_SHARED_OPERATIONS = [
  'core.pipeline.shared.list',
  'core.pipeline.shared.get',
  'core.pipeline.shared.create',
  'core.pipeline.shared.update',
  'core.pipeline.shared.delete',
  'core.pipeline.shared.publishToPublic',
  'core.pipeline.shared.revokePublic',
  'core.pipeline.curated.list',
  'core.pipeline.installPin.resolve',
  'core.pipeline.installPin.verify',
] as const;

const IdSchema = z.string().min(1).max(512);
const RemoteIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const ShareScopeSchema = z.enum(PIPELINE_SHARE_SCOPES);
const DistributionModeSchema = z.enum(['package', 'definition_only']);
const generation = z.number().int().nonnegative();
export const SHARED_PIPELINE_MAX_YAML_BYTES = 10 * 1024 * 1024;
export const SHARED_PIPELINE_YAML_LIMIT_MESSAGE =
  'This workflow is over the 10MB limit. Reduce it to 10MB or smaller.';

export function sharedPipelineUtf8Bytes(value: string): number {
  let bytes = 0;
  for (let i = 0; i < value.length; i++) {
    const unit = value.charCodeAt(i);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (
      unit >= 0xd800 &&
      unit < 0xdc00 &&
      (value.charCodeAt(i + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

const RawPipelineSchema = z
  .string()
  .max(SHARED_PIPELINE_MAX_YAML_BYTES, SHARED_PIPELINE_YAML_LIMIT_MESSAGE)
  .refine(
    (value) => sharedPipelineUtf8Bytes(value) <= SHARED_PIPELINE_MAX_YAML_BYTES,
    SHARED_PIPELINE_YAML_LIMIT_MESSAGE,
  );
const EtagSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[!-~]+$/);
const QueryTextSchema = z.string().max(512);
const LimitSchema = z.number().int().min(1).max(1_000);

export const PipelineSharedListParamsSchema = z.strictObject({
  limit: LimitSchema.optional(),
  cursor: z.string().min(1).max(4_096).optional(),
  q: QueryTextSchema.optional(),
  triggerType: z.enum(API_PIPELINE_TRIGGER_TYPES).optional(),
  createdBy: QueryTextSchema.optional(),
  shareScope: z.enum(['private', 'organization']).optional(),
  organizationId: IdSchema.optional(),
  ifNoneMatch: EtagSchema.optional(),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineSharedListParams = z.output<
  typeof PipelineSharedListParamsSchema
>;

export const PipelineCuratedListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(2_048).optional(),
  q: z.string().max(256).optional(),
  category: z.string().max(64).optional(),
  triggerType: z.enum(API_PIPELINE_TRIGGER_TYPES).optional(),
  scope: z.enum(PIPELINE_EXECUTION_SCOPES).optional(),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineCuratedListParams = z.output<
  typeof PipelineCuratedListParamsSchema
>;

const NullableText = (max: number): z.ZodNullable<z.ZodString> =>
  z.string().max(max).nullable();

export const PipelineCuratedSummarySchema = z.strictObject({
  key: z.string().min(1).max(64),
  name: z.string().min(1).max(256),
  shortDescription: z.string().max(256),
  icon: z.string().max(128),
  version: z.string().max(64),
  triggerTypes: z.array(z.enum(API_PIPELINE_TRIGGER_TYPES)).min(1),
  scopes: z.array(z.enum(PIPELINE_EXECUTION_SCOPES)).min(1).max(3),
  jobCount: z.number().int().min(1).max(1_000),
  stepCount: z.number().int().min(1).max(10_000),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  contentSizeBytes: z
    .number()
    .int()
    .min(1)
    .max(1024 * 1024),
  categories: z.array(z.string().max(64)).max(20),
  popular: z.boolean(),
  sortOrder: z.number().int().min(-1_000_000).max(1_000_000),
  revision: z.number().int().min(1),
  authorName: NullableText(96),
  authorUrl: NullableText(512),
  docsUrl: NullableText(512),
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
});

export const PipelineCuratedListResultSchema = z.strictObject({
  version: z.literal(1),
  data: z.array(PipelineCuratedSummarySchema).max(100),
  nextCursor: z.string().max(2_048).nullable(),
});

export const PipelineSharedGetParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineSharedGetParams = z.output<
  typeof PipelineSharedGetParamsSchema
>;

const SharedWriteFields = {
  rawPipeline: RawPipelineSchema,
  shareScope: ShareScopeSchema.optional(),
  teamId: IdSchema.optional(),
  organizationId: IdSchema.optional(),
  distributionMode: DistributionModeSchema.optional(),
  committedPackageUploadId: IdSchema.optional(),
  credentialGeneration: generation,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};

export const PipelineSharedCreateParamsSchema = z.strictObject({
  ...SharedWriteFields,
  link: z
    .union([
      z.strictObject({ definitionId: IdSchema }),
      PipelineProjectShareLinkSetParamsSchema.pick({ filePath: true }),
    ])
    .optional(),
});
export type PipelineSharedCreateParams = z.output<
  typeof PipelineSharedCreateParamsSchema
>;

export const PipelineSharedUpdateParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  ...SharedWriteFields,
  expectedContentHash: z.string().min(1).max(512).optional(),
  revokePublicShare: z
    .strictObject({ externalId: IdSchema, updatedAt: z.string().max(64) })
    .optional(),
  preservePackage: z.boolean().optional(),
});
export type PipelineSharedUpdateParams = z.output<
  typeof PipelineSharedUpdateParamsSchema
>;

const RemoteIdActionParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  credentialGeneration: generation,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
});

export const PipelineSharedDeleteParamsSchema =
  RemoteIdActionParamsSchema.extend({
    clearLinks: z.enum(['afterDelete', 'ifMissing']).optional(),
  });
export type PipelineSharedDeleteParams = z.output<
  typeof PipelineSharedDeleteParamsSchema
>;
export const PipelineSharedPublishToPublicParamsSchema =
  RemoteIdActionParamsSchema;
export type PipelineSharedPublishToPublicParams = z.output<
  typeof PipelineSharedPublishToPublicParamsSchema
>;
export const PipelineSharedRevokePublicParamsSchema =
  RemoteIdActionParamsSchema;
export type PipelineSharedRevokePublicParams = z.output<
  typeof PipelineSharedRevokePublicParamsSchema
>;

const QueryErrorSchema = inherentOperationErrorSchema([
  ...SHARED_PIPELINE_ERROR_CODES,
  CANOPY_NOT_ADMITTED_CODE,
]);
const NonIdempotentRetryDirectiveSchema = z.discriminatedUnion('kind', [
  CanopyRetryDirectiveSchema.options[0],
  CanopyRetryDirectiveSchema.options[3],
]);
const InstructionErrorSchema: z.ZodType<CanopyErrorPayload> =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([...SHARED_PIPELINE_ERROR_CODES, CANOPY_NOT_ADMITTED_CODE])
      .optional(),
    retry: NonIdempotentRetryDirectiveSchema,
  });

const text = z.string();
const count = z.number().int().nonnegative();
const affectedSteps = z.array(z.object({ jobId: text, stepId: text }));
function knownValues<const Values extends readonly [string, ...string[]]>(
  values: Values,
): z.ZodType<Values[number][]> {
  const known = z.enum(values);
  return z
    .array(z.string())
    .transform((items) =>
      items.flatMap((item) => {
        const parsed = known.safeParse(item);
        return parsed.success ? [parsed.data] : [];
      }),
    )
    .pipe(z.array(known));
}
function knownKindRows<Row extends z.ZodObject>(
  row: Row,
): z.ZodType<z.output<Row>[]> {
  return z
    .array(row.extend({ kind: z.string() }))
    .transform((rows) =>
      rows.flatMap((value) => {
        const parsed = row.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      }),
    )
    .pipe(
      z.array(row) as unknown as z.ZodType<z.output<Row>[], z.output<Row>[]>,
    );
}
export const PipelinePackageSummarySchema = z.object({
  digest: text,
  version: z.literal(1),
  totalFiles: count,
  totalBytes: count,
  resources: knownKindRows(
    z.object({
      id: text,
      displayName: text,
      sourceLabel: text,
      fileCount: count,
      totalBytes: count,
      affectedSteps,
      executableFiles: z.array(text).optional(),
      kind: z.enum([
        'standalone_skill',
        'plugin_skill',
        'plugin_command',
        'plugin_agent',
        'pipeline_action',
        'child_pipeline',
        'automation_pipeline',
        'file_asset',
        'pipeline_definition',
        'automation_definition',
        'agent_definition',
        'hook_definition',
      ]),
    }),
  ),
  environmentRequirements: knownKindRows(
    z.object({
      id: text,
      kind: z.enum(['connector', 'mcp', 'model', 'command', 'runtime']),
      displayName: text,
      required: z.boolean(),
      affectedSteps,
      setupHint: text,
    }),
  ),
  publisherNotes: z
    .array(
      z.object({
        id: text,
        kind: z.literal('not_a_command'),
        label: text,
        affectedSteps,
      }),
    )
    .optional(),
});
const timestamps = { createdAt: text, updatedAt: text };
const distribution = {
  distributionMode: DistributionModeSchema.optional(),
  package: PipelinePackageSummarySchema.optional(),
};
const PublicShareSchema = z.object({
  externalId: IdSchema,
  pinnedContentHash: text,
  upToDate: z.boolean(),
  sharePath: text,
  ...timestamps,
  ...distribution,
});
const identity = { id: IdSchema, name: text };
const owner = { ...identity, slug: text.nullish() };
const OwnerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('user'), ...owner }),
  z.object({ type: z.literal('organization'), ...owner }),
  z.object({
    type: z.literal('team'),
    ...owner,
    organization: z.object({
      ...identity,
      ...timestamps,
      role: z.enum(CANOPY_ORGANIZATION_ROLES).optional(),
      logoUrl: text.nullish(),
      memberCount: count.optional(),
      automaticPersonalProjectConversionExcluded: z.boolean().optional(),
      allowExternalContainerSharing: z.boolean().optional(),
    }),
  }),
]);
const SummarySchema = z.object({
  ...identity,
  description: text,
  icon: text,
  version: text,
  triggerTypes: knownValues(API_PIPELINE_TRIGGER_TYPES),
  scopes: knownValues(PIPELINE_EXECUTION_SCOPES).optional(),
  createdBy: z.object(identity),
  shareScope: ShareScopeSchema.optional(),
  owner: OwnerSchema.optional(),
  ...timestamps,
  canUpdate: z.boolean(),
  canDelete: z.boolean(),
  publicShare: PublicShareSchema.nullish(),
  ...distribution,
});
export const PipelineSharedDetailSchema = SummarySchema.extend({
  rawPipeline: text,
  contentHash: text,
});
export type PipelineSharedDetail = z.output<typeof PipelineSharedDetailSchema>;
const ContentHashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const PackageDigestSchema = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[!-~]+$/);
export const PipelineSharedInstallPinSchema = z.strictObject({
  pipelineContentHash: ContentHashSchema,
  distributionMode: DistributionModeSchema,
  packageDigest: PackageDigestSchema.optional(),
});
export const PipelineSharedInstallPinResolveParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineSharedInstallPinResolveParams = z.output<
  typeof PipelineSharedInstallPinResolveParamsSchema
>;
const pinTarget = { name: text, owner: OwnerSchema.optional() };
export const PipelineSharedInstallPinResolveResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('pinned'),
      ...pinTarget,
      installPin: PipelineSharedInstallPinSchema,
      rawPipeline: text,
    }),
    z.strictObject({ status: z.literal('unpinnable'), ...pinTarget }),
  ],
);
export type PipelineSharedInstallPinResolveResult = z.output<
  typeof PipelineSharedInstallPinResolveResultSchema
>;
export const PipelineSharedInstallPinVerifyParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  installPin: PipelineSharedInstallPinSchema,
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type PipelineSharedInstallPinVerifyParams = z.output<
  typeof PipelineSharedInstallPinVerifyParamsSchema
>;
export const PipelineSharedInstallPinVerifyResultSchema = z.discriminatedUnion(
  'status',
  [
    z.strictObject({
      status: z.literal('verified'),
      ...pinTarget,
      installPin: PipelineSharedInstallPinSchema,
    }),
    z.strictObject({ status: z.literal('mismatch'), ...pinTarget }),
    z.strictObject({ status: z.literal('unverifiable'), ...pinTarget }),
    z.strictObject({ status: z.literal('packageMismatch'), ...pinTarget }),
  ],
);
export type PipelineSharedInstallPinVerifyResult = z.output<
  typeof PipelineSharedInstallPinVerifyResultSchema
>;
export const PipelineSharedListResultSchema = z.object({
  data: z.array(SummarySchema),
  nextCursor: text.nullable(),
});
export const PipelineSharedListReplySchema = z.discriminatedUnion('status', [
  PipelineSharedListResultSchema.extend({
    status: z.literal('fresh'),
    etag: EtagSchema.nullable(),
  }),
  z.strictObject({ status: z.literal('not-modified') }),
]);
export const PipelineSharedPublishToPublicResultSchema = z.object({
  publicShare: PublicShareSchema,
});

const NoContentResultSchema = z.null();

export const PIPELINE_SHARED_LINK_REVISION = 2;
const SHARED_PIPELINE_OPERATION_VERSION = 1;

function sharedQuery<Params extends z.ZodType, Result extends z.ZodType>(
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
    version: SHARED_PIPELINE_OPERATION_VERSION,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CORE_PIPELINE_SHARED_READ_GRANT.read],
    params,
    result,
    error: QueryErrorSchema,
  });
}

function sharedInstruction<Params extends z.ZodType, Result extends z.ZodType>(
  params: Params,
  result: Result,
): CanopyInstructionDefinition<
  'core',
  'pipeline',
  readonly [typeof CORE_PIPELINE_SHARED_WRITE_GRANT.write],
  Params,
  Result
> {
  return defineCanopyInstruction({
    plane: 'core',
    domain: 'pipeline',
    version: SHARED_PIPELINE_OPERATION_VERSION,
    placement: 'core-only',
    idempotency: 'none',
    requiredGrants: [CORE_PIPELINE_SHARED_WRITE_GRANT.write],
    params,
    result,
    error: InstructionErrorSchema,
  });
}

export const CORE_PIPELINE_SHARED_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.pipeline.shared.list': sharedQuery(
      PipelineSharedListParamsSchema,
      PipelineSharedListReplySchema,
    ),
    'core.pipeline.shared.get': sharedQuery(
      PipelineSharedGetParamsSchema,
      PipelineSharedDetailSchema,
    ),
    'core.pipeline.curated.list': sharedQuery(
      PipelineCuratedListParamsSchema,
      PipelineCuratedListResultSchema,
    ),
    'core.pipeline.installPin.resolve': sharedQuery(
      PipelineSharedInstallPinResolveParamsSchema,
      PipelineSharedInstallPinResolveResultSchema,
    ),
    'core.pipeline.installPin.verify': sharedQuery(
      PipelineSharedInstallPinVerifyParamsSchema,
      PipelineSharedInstallPinVerifyResultSchema,
    ),
  },
);

export const CORE_PIPELINE_SHARED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.pipeline.shared.create': sharedInstruction(
      PipelineSharedCreateParamsSchema,
      PipelineSharedDetailSchema,
    ),
    'core.pipeline.shared.update': sharedInstruction(
      PipelineSharedUpdateParamsSchema,
      PipelineSharedDetailSchema,
    ),
    'core.pipeline.shared.delete': sharedInstruction(
      PipelineSharedDeleteParamsSchema,
      NoContentResultSchema,
    ),
    'core.pipeline.shared.publishToPublic': sharedInstruction(
      PipelineSharedPublishToPublicParamsSchema,
      PipelineSharedPublishToPublicResultSchema,
    ),
    'core.pipeline.shared.revokePublic': sharedInstruction(
      PipelineSharedRevokePublicParamsSchema,
      NoContentResultSchema,
    ),
  });
