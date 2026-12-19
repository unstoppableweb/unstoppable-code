import { z } from 'zod';
import {
  LINEAR_ISSUE_IDENTIFIER_PATTERN,
  LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH,
} from '../../../reference-previews';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';

/*
 * CAN-9905: Linear issue search (`settings:search-linear-issues`) served by
 * core-daemon over its mirrored Linear token family (`linear-token`).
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
  });
