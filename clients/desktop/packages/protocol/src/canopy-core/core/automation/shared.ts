import { z } from 'zod';

import {
  AUTOMATION_SHARE_SCOPES,
  MAX_SHARED_AUTOMATION_BYTES,
  MAX_SHARED_AUTOMATION_PIPELINE_PLUGIN_PINS,
  isSharedAutomationDocument,
  validatePipelinePluginPins,
  validateSharedAutomationDocument,
} from '../../../automations';
import {
  isCuratedAutomationDetail,
  isCuratedAutomationSummary,
} from '../../../automation-catalog';
import { isCuratedCatalogKey } from '../../../plugin-catalog';
import { isPipelinePackageDigest } from '../../../pipelines/package';
import { serializedByteLength } from '../../../agents';
import { PipelinePackageReadinessRequirementSchema } from '../pipeline/packages';
import { PipelinePackageSummarySchema } from '../pipeline/shared';
import {
  CanopyQueryRequestMetadataSchema,
  CanopyUnkeyedInstructionRequestMetadataSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CanopyErrorPayloadSchema,
  CanopyRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../../errors';
import { CoreAgentSharingPinnedPluginRefSchema } from '../agentSharing/operations';
import { inherentOperationErrorSchema } from '../shared';

/*
 * CAN-9910: shared automation cloud reads, writes and public links on the
 * core-daemon, the same shape as the shared workflow ops. Each op is one
 * signed cloud request under the daemon's cloud account; the organization
 * guard (resource context) and the lane pages stay in Electron main.
 */

/** Given, like the write grant, only to the launching desktop's proven peer. */
export const CORE_AUTOMATION_SHARED_READ_GRANT = {
  read: 'core.automation.shared.read',
} as const;

export const CORE_AUTOMATION_SHARED_WRITE_GRANT = {
  write: 'core.automation.shared.write',
} as const;

const SHARED_AUTOMATION_ERROR_CODES = [
  'core.automation.shared.notFound',
  'core.automation.shared.cloudUnavailable',
  'core.automation.shared.capabilityUnavailable',
  'core.automation.shared.invalidRequest',
  'core.automation.shared.hostUnattached',
  'core.automation.shared.failed',
  /** The daemon's cloud account is not `_meta.expectedCloudAccountId`. */
  'core.automation.shared.accountMismatch',
] as const;

export const CORE_AUTOMATION_SHARED_OPERATIONS = [
  'core.automation.shared.list',
  'core.automation.shared.get',
  'core.automation.shared.create',
  'core.automation.shared.update',
  'core.automation.shared.delete',
  'core.automation.shared.publishToPublic',
  'core.automation.shared.revokePublic',
  // CAN-9910: the curated catalog, read under the same cloud account lease.
  'core.automation.curated.list',
  'core.automation.curated.get',
  // CAN-10571: the curated Bot template catalog, read the same way.
  'core.automation.curated.botTemplates.list',
  // CAN-9910: shared, curated, and public automation capability package readiness.
  'core.automation.shared.packageReadiness.get',
  // CAN-9910 W623: the schedules a shared workflow save would affect.
  'core.automation.shared.saveImpact',
] as const;

// One URL path segment: never a separator, `.` or `..`.
const RemoteIdSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const generation = z.number().int().nonnegative();
const QueryTextSchema = z.string().max(512);
// A validator the desktop's lane cache sends back (visible ASCII).
const EtagSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[!-~]+$/);

export const AutomationSharedListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(1_000).optional(),
  cursor: z.string().min(1).max(4_096).optional(),
  q: QueryTextSchema.optional(),
  createdBy: z.enum(['me', 'anyone']).optional(),
  // One resource lane: personal (`private`) or one organization.
  shareScope: z.enum(['private', 'organization']).optional(),
  organizationId: z.string().min(1).max(512).optional(),
  ifNoneMatch: EtagSchema.optional(),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type AutomationSharedListParams = z.output<
  typeof AutomationSharedListParamsSchema
>;

const RemoteIdActionFields = {
  remoteId: RemoteIdSchema,
  credentialGeneration: generation,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};
export const AutomationSharedGetParamsSchema = z.strictObject({
  ...RemoteIdActionFields,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

/**
 * CAN-9910 W623: the schedules a save of shared workflow `remoteId` would
 * affect, read from the daemon's committed automations and each linked
 * share under the daemon's cloud account (`pipelines:shared-update-impact`).
 */
export const AutomationSharedSaveImpactParamsSchema = z.strictObject({
  ...RemoteIdActionFields,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type AutomationSharedSaveImpactParams = z.output<
  typeof AutomationSharedSaveImpactParamsSchema
>;
/**
 * `installed`: a schedule pinned to the shared workflow; `shared`: a schedule
 * shared from this device whose share runs it (or whose share could not be
 * read, which can't prove it unaffected). A schedule the selected workspace
 * context can't see is one `hidden-<kind>` row named `Another workflow`.
 */
export const AutomationSharedSaveImpactResultSchema = z.strictObject({
  automations: z
    .array(
      z.strictObject({
        id: z.string().min(1).max(512),
        name: z.string().max(4_096),
        kind: z.enum(['shared', 'installed']),
      }),
    )
    .max(10_000),
});
export type AutomationSharedSaveImpactResult = z.output<
  typeof AutomationSharedSaveImpactResultSchema
>;

// The portable document already has a versioned validator and byte budget.
// Validate the exact JSON main reviewed, including any pinned plugin revisions.
const AutomationJsonSchema = z
  .string()
  .max(MAX_SHARED_AUTOMATION_BYTES)
  .refine((value) => {
    try {
      return validateSharedAutomationDocument(JSON.parse(value), {
        keepPluginPins: true,
      }).ok;
    } catch {
      return false;
    }
  });
const ContentHashSchema = z.string().regex(/^[0-9a-f]{64}$/);
const SharedWriteFields = {
  automationJson: AutomationJsonSchema,
  pipelinePluginPins: z
    .array(CoreAgentSharingPinnedPluginRefSchema)
    .max(MAX_SHARED_AUTOMATION_PIPELINE_PLUGIN_PINS)
    .refine((pins) => validatePipelinePluginPins(pins).ok)
    .optional(),
  shareScope: z.enum(AUTOMATION_SHARE_SCOPES).optional(),
  teamId: RemoteIdSchema.optional(),
  organizationId: RemoteIdSchema.optional(),
  committedPackageUploadId: RemoteIdSchema.optional(),
  credentialGeneration: generation,
  _meta: CanopyUnkeyedInstructionRequestMetadataSchema.optional(),
};
export const AutomationSharedCreateParamsSchema = z.strictObject({
  ...SharedWriteFields,
  savedFrom: z
    .strictObject({ remoteId: RemoteIdSchema, contentHash: ContentHashSchema })
    .optional(),
});
export type AutomationSharedCreateParams = z.output<
  typeof AutomationSharedCreateParamsSchema
>;
export const AutomationSharedUpdateParamsSchema = z.strictObject({
  remoteId: RemoteIdSchema,
  ...SharedWriteFields,
  expectedContentHash: ContentHashSchema.optional(),
  revokePublicShare: z
    .strictObject({
      externalId: RemoteIdSchema,
      updatedAt: z.string().max(64),
    })
    .optional(),
});
export type AutomationSharedUpdateParams = z.output<
  typeof AutomationSharedUpdateParamsSchema
>;
export const AutomationSharedDeleteParamsSchema =
  z.strictObject(RemoteIdActionFields);

export const AutomationSharedPublishToPublicParamsSchema = z.strictObject({
  ...RemoteIdActionFields,
  /** The reviewed content hash, sent as `If-Match`. */
  expectedContentHash: ContentHashSchema.optional(),
});
export type AutomationSharedPublishToPublicParams = z.output<
  typeof AutomationSharedPublishToPublicParamsSchema
>;
export const AutomationSharedRevokePublicParamsSchema =
  z.strictObject(RemoteIdActionFields);
export type AutomationSharedRevokePublicParams = z.output<
  typeof AutomationSharedRevokePublicParamsSchema
>;

const ACTION_TYPES = [
  'app_advisor_prompt',
  'standalone_prompt',
  'worktree_prompt',
  'worktree_pipeline',
] as const;

/**
 * CAN-9910: the curated workflow catalog (`/api/v1/curated-automations`),
 * one signed read each. Electron main keeps the page cache, the credential
 * check and the content hash check; the daemon keeps no pages.
 */
export const AutomationCuratedListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(2_048).optional(),
  q: z.string().max(256).optional(),
  category: z.string().max(64).optional(),
  actionType: z.enum(ACTION_TYPES).optional(),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type AutomationCuratedListParams = z.output<
  typeof AutomationCuratedListParamsSchema
>;
export const AutomationCuratedGetParamsSchema = z.strictObject({
  key: z.string().min(1).max(64).refine(isCuratedCatalogKey),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
const CuratedKeySchema = z.string().min(1).max(64).refine(isCuratedCatalogKey);

const PackageDigestSchema = z
  .string()
  .max(128)
  .refine(isPipelinePackageDigest, 'Invalid pipeline package digest');

export const AutomationSharedPackageReadinessGetParamsSchema =
  z.discriminatedUnion('source', [
    z.strictObject({
      source: z.literal('shared'),
      remoteId: RemoteIdSchema,
      expectedPackageDigest: PackageDigestSchema,
      credentialGeneration: generation,
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      source: z.literal('curated'),
      remoteId: CuratedKeySchema,
      expectedPackageDigest: PackageDigestSchema,
      credentialGeneration: generation,
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
    z.strictObject({
      source: z.literal('public'),
      remoteId: RemoteIdSchema,
      expectedPackageDigest: PackageDigestSchema,
      _meta: CanopyQueryRequestMetadataSchema.optional(),
    }),
  ]);
export type AutomationSharedPackageReadinessGetParams = z.output<
  typeof AutomationSharedPackageReadinessGetParamsSchema
>;

const AUTOMATION_PACKAGE_RESOURCE_KINDS = [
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
] as const;

export const AutomationSharedPackageIncludedResourceSchema = z.strictObject({
  id: z.string().min(1),
  displayName: z.string().min(1),
  kind: z.enum(AUTOMATION_PACKAGE_RESOURCE_KINDS),
  executableFiles: z.array(z.string().min(1)).optional(),
});

export const AutomationSharedPackageReadinessGetResultSchema = z.strictObject({
  status: z.enum(['ready', 'setup_required', 'invalid']),
  requirements: z.array(PipelinePackageReadinessRequirementSchema),
  includedResources: z
    .array(AutomationSharedPackageIncludedResourceSchema)
    .optional(),
});
export type AutomationSharedPackageReadinessGetResult = z.output<
  typeof AutomationSharedPackageReadinessGetResultSchema
>;
const CuratedNullableText = (max: number): z.ZodNullable<z.ZodString> =>
  z.string().max(max).nullable();
// A catalog row's bounded metadata, as main's `isCuratedAutomationSummary`
// reads it. Unknown keys are dropped: they never cross to the desktop.
const curatedSummary = {
  key: CuratedKeySchema,
  name: z.string().min(1).max(200),
  shortDescription: z.string().max(256),
  icon: z.string().max(128),
  triggerKind: z.literal('cron'),
  cronExpression: z.string().min(1).max(256),
  actionType: z.enum(ACTION_TYPES),
  pipelineSource: z.enum(['bundled', 'inline', 'curated']).nullable(),
  referencedCuratedPipelineKey: CuratedKeySchema.nullable(),
  pluginCount: z.number().int().min(0).max(10_000),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  contentSizeBytes: z.number().int().min(1).max(MAX_SHARED_AUTOMATION_BYTES),
  categories: z.array(z.string().max(64)).max(20),
  popular: z.boolean(),
  sortOrder: z.number().int().min(-1_000_000).max(1_000_000),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  authorName: CuratedNullableText(96),
  authorUrl: CuratedNullableText(512),
  docsUrl: CuratedNullableText(512),
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
};
// The checks the shape can't state (trimmed names, parseable dates) stay
// main's own validator, so the daemon refuses exactly what main refused.
export const AutomationCuratedSummarySchema = z
  .object(curatedSummary)
  .refine(isCuratedAutomationSummary);
/** One catalog page; one invalid row refuses the page, as main did. */
export const AutomationCuratedListResultSchema = z.object({
  version: z.literal(1),
  data: z.array(AutomationCuratedSummarySchema).max(100),
  nextCursor: z.string().max(2_048).nullable(),
});
/**
 * One entry with its document. The document crosses unchanged, because main
 * verifies its size and SHA-256 content hash over the exact bytes it reads.
 */
export const AutomationCuratedDetailSchema = z
  .object({
    ...curatedSummary,
    // Bounded as sent, not as normalized: main accepts no document larger
    // than its content size, which is itself within this budget.
    automation: z
      .looseObject({})
      .refine(isSharedAutomationDocument)
      .refine(
        (document) =>
          serializedByteLength(document) <= MAX_SHARED_AUTOMATION_BYTES,
      ),
    // Structurally checked and projected as the shared pipeline detail reads
    // it; its size is bounded by the daemon's response cap, since the hosted
    // summary repeats affected steps per resource and has no smaller limit.
    package: PipelinePackageSummarySchema.optional(),
  })
  .refine(isCuratedAutomationDetail);

/**
 * CAN-10571: the curated Bot template catalog
 * (`/api/v1/curated-bot-templates`), one signed read under the same lease
 * as the workflow catalog. Main keeps the page cache and checks each
 * entry's content and hash (CAN-10551 R11), dropping only an entry that
 * fails, so the content crosses as sent, bounded but not validated here.
 */
export const AutomationCuratedBotTemplatesListParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(100).optional(),
  credentialGeneration: generation,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type AutomationCuratedBotTemplatesListParams = z.output<
  typeof AutomationCuratedBotTemplatesListParamsSchema
>;
const BotTemplateRowSchema = z.object({
  key: CuratedKeySchema,
  // Twice the catalog's 8 KiB content cap: main refuses anything over it.
  content: z
    .looseObject({})
    .refine((content) => serializedByteLength(content) <= 16 * 1024),
  contentHash: z.string().regex(/^[a-f0-9]{64}$/),
  contentVersion: z.number().int().min(1).max(1_000_000),
  popular: z.boolean(),
  sortOrder: z.number().int().min(-1_000_000).max(1_000_000),
  revision: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  createdAt: z.string().max(40),
  updatedAt: z.string().max(40),
});
export const AutomationCuratedBotTemplatesListResultSchema = z.object({
  version: z.literal(1),
  data: z.array(BotTemplateRowSchema).max(100),
  nextCursor: z.string().max(2_048).nullable(),
});

// Project the hosted wire contract: unknown keys never cross to the desktop.
// Kinds stay open text: web adds them without a desktop release, and the
// direct client never validated them.
const text = z.string();
const nullableText = text.nullable();
const PublicShareSchema = z.object({
  externalId: text,
  pinnedContentHash: text,
  upToDate: z.boolean(),
  sharePath: text,
  createdAt: text,
  updatedAt: text,
});
const owner = { id: text, name: nullableText, slug: nullableText.optional() };
const OwnerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('system') }),
  z.object({ type: z.literal('user'), ...owner }),
  z.object({ type: z.literal('organization'), ...owner }),
  z.object({
    type: z.literal('team'),
    ...owner,
    organization: z.object({ id: text, name: nullableText }),
  }),
]);
const SummarySchema = z.object({
  id: text,
  name: text,
  description: text,
  triggerKind: text,
  actionType: text,
  contentHash: text,
  shareScope: z.enum(AUTOMATION_SHARE_SCOPES),
  owner: OwnerSchema,
  createdAt: text,
  updatedAt: text,
  createdBy: z.object({ id: text, name: nullableText, email: nullableText }),
  canUpdate: z.boolean(),
  canDelete: z.boolean(),
  savedFrom: z.object({ automationId: text, contentHash: text }).optional(),
  publicShare: PublicShareSchema.nullish(),
});
// A detail is for installation or publication. Unlike the list, it needs
// a document and kinds this desktop can use. The normal reader gets no pins
// beside the document (the opt-in pin reader has its own request).
export const AutomationSharedDetailSchema = SummarySchema.extend({
  triggerKind: z.enum(['cron', 'one_time']),
  actionType: z.enum(ACTION_TYPES),
  automation: z.looseObject({}).refine(isSharedAutomationDocument),
});

/** One hosted list page, as the cloud serializes it. */
export const AutomationSharedListResultSchema = z.object({
  automations: z.array(SummarySchema),
  nextCursor: text.nullish(),
});
/** A fresh page with its ETag, or `not-modified` for a matching validator. */
export const AutomationSharedListReplySchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('fresh'),
    automations: z.array(SummarySchema),
    nextCursor: text.nullable(),
    etag: EtagSchema.nullable(),
  }),
  z.strictObject({ status: z.literal('not-modified') }),
]);
export const AutomationSharedPublishToPublicResultSchema = z.object({
  publicShare: PublicShareSchema,
});

// A call refused before admission says so in the runtime's code: a read
// retries on a fresh lease, a write is known unsent.
const QueryErrorSchema = inherentOperationErrorSchema([
  ...SHARED_AUTOMATION_ERROR_CODES,
  CANOPY_NOT_ADMITTED_CODE,
]);
const InstructionErrorSchema: z.ZodType<CanopyErrorPayload> =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([...SHARED_AUTOMATION_ERROR_CODES, CANOPY_NOT_ADMITTED_CODE])
      .optional(),
    retry: z.discriminatedUnion('kind', [
      CanopyRetryDirectiveSchema.options[0],
      CanopyRetryDirectiveSchema.options[3],
    ]),
  });

const instruction = {
  plane: 'core',
  domain: 'automation',
  version: 1,
  placement: 'core-only',
  idempotency: 'none',
  requiredGrants: [CORE_AUTOMATION_SHARED_WRITE_GRANT.write],
  error: InstructionErrorSchema,
} as const;

const query = {
  plane: 'core',
  domain: 'automation',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [CORE_AUTOMATION_SHARED_READ_GRANT.read],
  error: QueryErrorSchema,
} as const;

export const CORE_AUTOMATION_SHARED_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.automation.shared.list': defineCanopyQuery({
      ...query,
      params: AutomationSharedListParamsSchema,
      result: AutomationSharedListReplySchema,
    }),
    'core.automation.shared.get': defineCanopyQuery({
      ...query,
      params: AutomationSharedGetParamsSchema,
      result: AutomationSharedDetailSchema,
    }),
    'core.automation.curated.list': defineCanopyQuery({
      ...query,
      params: AutomationCuratedListParamsSchema,
      result: AutomationCuratedListResultSchema,
    }),
    'core.automation.curated.get': defineCanopyQuery({
      ...query,
      params: AutomationCuratedGetParamsSchema,
      result: AutomationCuratedDetailSchema,
    }),
    'core.automation.curated.botTemplates.list': defineCanopyQuery({
      ...query,
      params: AutomationCuratedBotTemplatesListParamsSchema,
      result: AutomationCuratedBotTemplatesListResultSchema,
    }),
    'core.automation.shared.packageReadiness.get': defineCanopyQuery({
      ...query,
      params: AutomationSharedPackageReadinessGetParamsSchema,
      result: AutomationSharedPackageReadinessGetResultSchema,
    }),
    'core.automation.shared.saveImpact': defineCanopyQuery({
      ...query,
      params: AutomationSharedSaveImpactParamsSchema,
      result: AutomationSharedSaveImpactResultSchema,
    }),
  });

export const CORE_AUTOMATION_SHARED_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.automation.shared.create': defineCanopyInstruction({
      ...instruction,
      params: AutomationSharedCreateParamsSchema,
      result: AutomationSharedDetailSchema,
    }),
    'core.automation.shared.update': defineCanopyInstruction({
      ...instruction,
      params: AutomationSharedUpdateParamsSchema,
      result: AutomationSharedDetailSchema,
    }),
    'core.automation.shared.delete': defineCanopyInstruction({
      ...instruction,
      params: AutomationSharedDeleteParamsSchema,
      result: z.null(),
    }),
    'core.automation.shared.publishToPublic': defineCanopyInstruction({
      ...instruction,
      params: AutomationSharedPublishToPublicParamsSchema,
      result: AutomationSharedPublishToPublicResultSchema,
    }),
    // The cloud answers 204; the daemon reports null.
    'core.automation.shared.revokePublic': defineCanopyInstruction({
      ...instruction,
      params: AutomationSharedRevokePublicParamsSchema,
      result: z.null(),
    }),
  });
