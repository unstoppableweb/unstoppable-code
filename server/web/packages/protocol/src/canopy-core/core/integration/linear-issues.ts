import { z } from 'zod';
import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH,
} from '../../../reference-previews';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  keyedOperationErrorSchema,
  inherentOperationErrorSchema,
} from '../shared';

/*
 * CAN-9905: Linear issue search (`settings:search-linear-issues`) served by
 * core-daemon over its owned Linear token family.
 * Only the launching desktop's proven peer receives the grant; ordinary
 * leased clients, unleased clients, and renderer windows never call this
 * operation directly.
 */

export const CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT =
  'core.integration.linear.issues.search' as const;

export const CoreIntegrationLinearIssueAttachmentSchema = z.strictObject({
  url: z.string().max(4_096),
  source: z.string().max(512).nullable().optional(),
  title: z.string().max(2_048).nullable().optional(),
});

export const CoreIntegrationLinearIssueSearchItemSchema = z.strictObject({
  id: z.string().min(1).max(64),
  identifier: z.string().min(1).max(64),
  title: z.string().max(16_384),
  description: z.string().max(1_048_576).nullable(),
  url: z.string().max(4_096),
  priority: z.number(),
  priorityLabel: z.string().max(256),
  branchName: z.string().max(1_024),
  attachments: z
    .array(CoreIntegrationLinearIssueAttachmentSchema)
    .max(50)
    .optional(),
  attachmentsComplete: z.boolean().optional(),
});

export const CoreIntegrationLinearIssuesSearchParamsSchema = z.strictObject({
  query: z.string().min(1).max(LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH),
  exactIdentifier: z.string().regex(LINEAR_ISSUE_IDENTIFIER_PATTERN).optional(),
  expectedEndpoint: z.string().url().max(2_048).optional(),
  requireGuardedEgress: z.boolean().optional(),
});

export const CoreIntegrationLinearIssuesSearchResultSchema = z.strictObject({
  issues: z.array(CoreIntegrationLinearIssueSearchItemSchema).max(20),
});

export const CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_ERROR_CODES = [
  'core.integration.notAuthenticated',
  'core.integration.linear.credentialStale',
  'core.integration.linear.unauthorized',
  'core.integration.linear.rateLimited',
  'core.integration.linear.unreachable',
] as const;

/*
 * CAN-10582: the verdict on the saved Linear token, checked on core-daemon
 * over the same mirror, grant, endpoint and egress guards as issue search, so
 * the renderer never holds the token. Candidate tokens keep
 * `core.integration.credential.validate`.
 */
export const CoreIntegrationLinearCredentialCheckParamsSchema = z.strictObject({
  expectedEndpoint: z.string().url().max(2_048).optional(),
  requireGuardedEgress: z.boolean().optional(),
});

/**
 * The Linear arm of `CoreIntegrationCredentialValidateResultSchema`, plus
 * `errorKind: 'absent'` when no key is saved, so "nothing saved" never reads
 * as an invalid key. Kept here: `operations.ts` re-exports this module, so
 * importing that schema would cycle.
 */
export const CoreIntegrationLinearCredentialCheckResultSchema =
  z.discriminatedUnion('valid', [
    z.strictObject({
      valid: z.literal(true),
      displayName: z.string().min(1).max(512).optional(),
    }),
    z.strictObject({
      valid: z.literal(false),
      errorKind: z.enum(['unauthorized', 'unreachable', 'invalid', 'absent']),
    }),
  ]);

/** Stale is an error, not a result, so the desktop seeds and retries. */
export const CORE_INTEGRATION_LINEAR_CREDENTIAL_CHECK_ERROR_CODES = [
  'core.integration.linear.credentialStale',
] as const;

/*
 * CAN-10593: whether core-daemon holds the saved Linear token, read through
 * the family's authority without the token. Main asks it once the token is
 * in owned custody (`settings:load-linear-token`, the connection state), so
 * a key the user cleared or never saved reads `absent`, and one the daemon
 * can't read reads `unreadable`. The same peer-only grant as issue search.
 */
export const CoreIntegrationLinearCredentialPresenceParamsSchema =
  z.strictObject({});

export const CoreIntegrationLinearCredentialPresenceResultSchema =
  z.strictObject({
    state: z.enum(['stored', 'absent', 'unreadable']),
    // Present only when the Linear kind's active row is owned custody, so
    // the desktop can tell the owned copy answered, not an older build's
    // mirror.
    custody: z.literal('owned').optional(),
  });

export type CoreIntegrationLinearCredentialPresenceParams = z.output<
  typeof CoreIntegrationLinearCredentialPresenceParamsSchema
>;
export type CoreIntegrationLinearCredentialPresenceResult = z.output<
  typeof CoreIntegrationLinearCredentialPresenceResultSchema
>;

export type CoreIntegrationLinearCredentialCheckParams = z.output<
  typeof CoreIntegrationLinearCredentialCheckParamsSchema
>;
export type CoreIntegrationLinearCredentialCheckResult = z.output<
  typeof CoreIntegrationLinearCredentialCheckResultSchema
>;
export type CoreIntegrationLinearCredentialCheckErrorCode =
  (typeof CORE_INTEGRATION_LINEAR_CREDENTIAL_CHECK_ERROR_CODES)[number];

export type CoreIntegrationLinearIssueAttachment = z.output<
  typeof CoreIntegrationLinearIssueAttachmentSchema
>;
export type CoreIntegrationLinearIssueSearchItem = z.output<
  typeof CoreIntegrationLinearIssueSearchItemSchema
>;
export type CoreIntegrationLinearIssuesSearchParams = z.output<
  typeof CoreIntegrationLinearIssuesSearchParamsSchema
>;
export type CoreIntegrationLinearIssuesSearchResult = z.output<
  typeof CoreIntegrationLinearIssuesSearchResultSchema
>;
export type CoreIntegrationLinearIssuesSearchErrorCode =
  (typeof CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_ERROR_CODES)[number];

export const CORE_INTEGRATION_LINEAR_ISSUES_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.linear.issues.search': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationLinearIssuesSearchParamsSchema,
      result: CoreIntegrationLinearIssuesSearchResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
    }),
    'core.integration.linear.credential.check': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationLinearCredentialCheckParamsSchema,
      result: CoreIntegrationLinearCredentialCheckResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_LINEAR_CREDENTIAL_CHECK_ERROR_CODES,
      ),
      idempotency: 'inherent',
      // The issue-search grant: the same launching-desktop peer, same token use.
      requiredGrants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
    }),
  });

/** CAN-10593: its own registry, so the search module's stays as it was. */
export const CORE_INTEGRATION_LINEAR_CREDENTIAL_PRESENCE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.linear.credential.presence': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationLinearCredentialPresenceParamsSchema,
      result: CoreIntegrationLinearCredentialPresenceResultSchema,
      // No domain code: an unreadable copy is a result, not an error.
      error: CanopyErrorPayloadSchema.extend({
        code: z.never().optional(),
        retry: CanopyQueryRetryDirectiveSchema,
      }),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_LINEAR_ISSUES_SEARCH_GRANT],
    }),
  });

/** Only the proven, windowless desktop peer can replace or clear the key. */
export const LINEAR_CREDENTIAL_WRITE_GRANT =
  'core.integration.linear.credential.write' as const;
export const CoreIntegrationLinearCredentialSaveParamsSchema = z.strictObject({
  // Empty after trimming means clear. A missing or malformed field never does.
  secret: z.string().max(16384).meta({ writeOnly: true }),
});
export const CoreIntegrationLinearCredentialSaveResultSchema = z.strictObject({
  configured: z.boolean(),
});
export const CORE_INTEGRATION_LINEAR_CREDENTIAL_SAVE_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.linear.credential.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationLinearCredentialSaveParamsSchema,
      result: CoreIntegrationLinearCredentialSaveResultSchema,
      error: keyedOperationErrorSchema([
        'core.integration.credential.storageUnavailable',
        'core.integration.credential.writeFailed',
        'core.integration.credential.removeFailed',
      ] as const),
      idempotency: 'keyed',
      requiredGrants: [LINEAR_CREDENTIAL_WRITE_GRANT],
    }),
  });
