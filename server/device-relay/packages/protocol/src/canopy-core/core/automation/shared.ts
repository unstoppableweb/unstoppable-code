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
  actionType: z.enum([
    'app_advisor_prompt',
    'standalone_prompt',
    'worktree_prompt',
    'worktree_pipeline',
  ]),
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
