import { z } from 'zod';
import {
  LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH,
  LINEAR_ISSUE_TITLE_MAX_CODE_POINTS,
  LINEAR_STATUS_TYPES,
} from '../../../reference-previews';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  ISSUE_TRACKER_CONNECTIONS_MAX,
  IssueTrackerConnectionSchema,
  IssueTrackerProviderIdSchema,
  type IssueTrackerConnection,
} from './issue-tracker-provider-id';
import { CoreIntegrationLinearIssueAttachmentSchema } from './linear-issues';

export * from './issue-tracker-provider-id';
export {
  LINEAR_ISSUE_TRACKER,
  type IssueTrackerLink,
  type IssueTrackerProviderDescriptor,
} from './issue-tracker-descriptor';
export * from './jira-issue-tracker';
export * from './jira-connections-document';

export const CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT =
  'core.integration.issueTracker.read' as const;

export const ISSUE_TRACKER_KEY_PREFIX_PATTERN = /^[A-Z][A-Z0-9_]{0,31}$/;
export const ISSUE_TRACKER_SEARCH_QUERY_MAX_LENGTH =
  LINEAR_ISSUE_SEARCH_QUERY_MAX_LENGTH;
export const ISSUE_TRACKER_SEARCH_RESULTS_MAX = 20;
export const ISSUE_TRACKER_KEY_PREFIXES_MAX = 5_000;

export const IssueTrackerProjectIdSchema = z
  .string()
  .min(1)
  .max(512)
  .describe('The project the lookup is made for.');

const IssueTrackerScopeSchema = z.string().min(1).max(128);

export const IssueTrackerInEffectSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('automatic') }),
  z.strictObject({
    kind: z.literal('provider'),
    providerId: IssueTrackerProviderIdSchema,
    site: IssueTrackerConnectionSchema.shape.site.optional(),
  }),
]);

export const IssueTrackerIssueSearchItemSchema = z.strictObject({
  id: z.string().min(1).max(64),
  identifier: z.string().min(1).max(64),
  title: z.string().max(16_384),
  description: z.string().max(1_048_576).nullable(),
  url: z.string().max(4_096),
  priority: z
    .number()
    .optional()
    .describe('Present when the provider ranks issues by priority.'),
  priorityLabel: z.string().max(256).optional(),
  branchName: z
    .string()
    .max(1_024)
    .optional()
    .describe('Present when the provider suggests a branch name.'),
  attachments: z
    .array(CoreIntegrationLinearIssueAttachmentSchema)
    .max(50)
    .optional(),
  attachmentsComplete: z.boolean().optional(),
  movedFrom: z
    .string()
    .min(1)
    .max(64)
    .optional()
    .describe(
      'The identifier the search named, when the issue has since moved to another one.',
    ),
});

const TrackerChoiceOfferedSchema = z
  .boolean()
  .optional()
  .describe(
    "Whether this person can choose between issue trackers. Without it the organization's choice is not read, and a project's saved choice other than Linear counts as automatic.",
  );

export const CoreIntegrationIssueTrackerIssuesSearchParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
    projectId: IssueTrackerProjectIdSchema.optional(),
    query: z.string().min(1).max(ISSUE_TRACKER_SEARCH_QUERY_MAX_LENGTH),
    exactIdentifier: z.string().min(1).max(64).optional(),
    expectedEndpoint: z.string().url().max(2_048).optional(),
    requireGuardedEgress: z.boolean().optional(),
    trackerChoiceOffered: TrackerChoiceOfferedSchema,
  });

export const CoreIntegrationIssueTrackerIssuesSearchResultSchema =
  z.strictObject({
    issues: z
      .array(IssueTrackerIssueSearchItemSchema)
      .max(ISSUE_TRACKER_SEARCH_RESULTS_MAX),
    excluded: z
      .boolean()
      .describe(
        "True when the project's tracker in effect is another provider, so this one was not consulted.",
      ),
  });

export const IssueTrackerIssueSchema = z.strictObject({
  identifier: z.string().min(1).max(64),
  title: z
    .string()
    .min(1)
    .max(LINEAR_ISSUE_TITLE_MAX_CODE_POINTS * 2),
  url: z.string().max(2_048),
  description: z.string().max(560).nullable(),
  status: z.string().max(400).nullable(),
  statusType: z.enum(LINEAR_STATUS_TYPES).nullable(),
  assignee: z.string().max(400).nullable(),
  assigneeAvatarUrl: z
    .string()
    .max(2_048)
    .regex(/^https:\/\//)
    .nullable(),
  project: z.string().max(400).nullable(),
  updatedAt: z.string().max(64),
});

export const CoreIntegrationIssueTrackerIssueReadParamsSchema = z.strictObject({
  providerId: IssueTrackerProviderIdSchema,
  identifier: z.string().min(1).max(64),
  site: z
    .string()
    .min(1)
    .max(256)
    .optional()
    .describe(
      'The workspace or site a link names; an issue from another one is unavailable.',
    ),
  requireGuardedEgress: z.boolean().optional(),
});

export const CoreIntegrationIssueTrackerInEffectGetParamsSchema =
  z.strictObject({
    projectId: IssueTrackerProjectIdSchema,
    trackerChoiceOffered: TrackerChoiceOfferedSchema,
  });

export const CoreIntegrationIssueTrackerInEffectGetResultSchema =
  z.strictObject({ inEffect: IssueTrackerInEffectSchema });

const RetryAfterMsSchema = z.number().min(0).nullable();

export const CoreIntegrationIssueTrackerIssueReadResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ok'),
      scope: IssueTrackerScopeSchema,
      issue: IssueTrackerIssueSchema,
    }),
    z.strictObject({ status: z.literal('disconnected') }),
    z.strictObject({
      status: z.literal('unavailable'),
      scope: IssueTrackerScopeSchema,
    }),
    z.strictObject({
      status: z.literal('rate-limited'),
      retryAfterMs: RetryAfterMsSchema,
    }),
    z.strictObject({ status: z.literal('failed') }),
  ]);

export const CoreIntegrationIssueTrackerKeyPrefixesListParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
    projectId: IssueTrackerProjectIdSchema.optional(),
    requireGuardedEgress: z.boolean().optional(),
    trackerChoiceOffered: TrackerChoiceOfferedSchema,
  });

export const CoreIntegrationIssueTrackerKeyPrefixesListResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('ok'),
      scope: IssueTrackerScopeSchema,
      keys: z
        .array(z.string().regex(ISSUE_TRACKER_KEY_PREFIX_PATTERN))
        .max(ISSUE_TRACKER_KEY_PREFIXES_MAX),
      fetchedAt: z.number().int().min(0),
    }),
    z.strictObject({ status: z.literal('disconnected') }),
    z.strictObject({
      status: z.literal('rate-limited'),
      scope: IssueTrackerScopeSchema,
      retryAfterMs: RetryAfterMsSchema,
    }),
    z.strictObject({
      status: z.literal('failed'),
      scope: IssueTrackerScopeSchema,
    }),
    z.strictObject({ status: z.literal('excluded') }),
  ]);

export const CoreIntegrationIssueTrackerCredentialCheckParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
    expectedEndpoint: z.string().url().max(2_048).optional(),
    requireGuardedEgress: z.boolean().optional(),
  });

export const CoreIntegrationIssueTrackerCredentialCheckResultSchema =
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

export const CoreIntegrationIssueTrackerCredentialPresenceParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
  });

export const CoreIntegrationIssueTrackerCredentialPresenceResultSchema =
  z.strictObject({
    state: z.enum(['stored', 'absent', 'unreadable']),
    custody: z.literal('owned').optional(),
    connections: z
      .array(IssueTrackerConnectionSchema)
      .max(ISSUE_TRACKER_CONNECTIONS_MAX),
  });

export const CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES = {
  notAuthenticated: 'core.integration.notAuthenticated',
  credentialStale: 'core.integration.issueTracker.credentialStale',
  unauthorized: 'core.integration.issueTracker.unauthorized',
  rateLimited: 'core.integration.issueTracker.rateLimited',
  unreachable: 'core.integration.issueTracker.unreachable',
} as const;

export const CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE =
  'core.integration.issueTracker.providerUnknown' as const;

export const CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_UNAVAILABLE_CODE =
  'core.integration.issueTracker.inEffectUnavailable' as const;

export const CORE_INTEGRATION_ISSUE_TRACKER_ISSUES_SEARCH_ERROR_CODES = [
  CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE,
  CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_UNAVAILABLE_CODE,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.notAuthenticated,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.credentialStale,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.unauthorized,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.rateLimited,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.unreachable,
] as const;

export const CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_CHECK_ERROR_CODES = [
  CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.credentialStale,
] as const;

export const CORE_INTEGRATION_ISSUE_TRACKER_READ_ERROR_CODES = [
  CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE,
] as const;

export const CORE_INTEGRATION_ISSUE_TRACKER_KEY_PREFIXES_ERROR_CODES = [
  CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE,
  CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_UNAVAILABLE_CODE,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.credentialStale,
  CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES.unreachable,
] as const;

export const CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_GET_ERROR_CODES = [
  CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_UNAVAILABLE_CODE,
] as const;

export type IssueTrackerInEffect = z.output<typeof IssueTrackerInEffectSchema>;

export function issueTrackerInEffect(choice: {
  readonly project: IssueTrackerConnection | null;
  readonly organization: IssueTrackerConnection | null;
}): IssueTrackerInEffect {
  const chosen = choice.project ?? choice.organization;
  return chosen === null
    ? { kind: 'automatic' }
    : { kind: 'provider', providerId: chosen.providerId, site: chosen.site };
}
export type IssueTrackerIssueSearchItem = z.output<
  typeof IssueTrackerIssueSearchItemSchema
>;
export type IssueTrackerIssue = z.output<typeof IssueTrackerIssueSchema>;
export type CoreIntegrationIssueTrackerIssuesSearchParams = z.output<
  typeof CoreIntegrationIssueTrackerIssuesSearchParamsSchema
>;
export type CoreIntegrationIssueTrackerIssuesSearchResult = z.output<
  typeof CoreIntegrationIssueTrackerIssuesSearchResultSchema
>;
export type CoreIntegrationIssueTrackerInEffectGetResult = z.output<
  typeof CoreIntegrationIssueTrackerInEffectGetResultSchema
>;
export type CoreIntegrationIssueTrackerIssueReadParams = z.output<
  typeof CoreIntegrationIssueTrackerIssueReadParamsSchema
>;
export type CoreIntegrationIssueTrackerIssueReadResult = z.output<
  typeof CoreIntegrationIssueTrackerIssueReadResultSchema
>;
export type CoreIntegrationIssueTrackerKeyPrefixesListParams = z.output<
  typeof CoreIntegrationIssueTrackerKeyPrefixesListParamsSchema
>;
export type CoreIntegrationIssueTrackerKeyPrefixesListResult = z.output<
  typeof CoreIntegrationIssueTrackerKeyPrefixesListResultSchema
>;
export type CoreIntegrationIssueTrackerCredentialCheckParams = z.output<
  typeof CoreIntegrationIssueTrackerCredentialCheckParamsSchema
>;
export type CoreIntegrationIssueTrackerCredentialCheckResult = z.output<
  typeof CoreIntegrationIssueTrackerCredentialCheckResultSchema
>;
export type CoreIntegrationIssueTrackerCredentialPresenceParams = z.output<
  typeof CoreIntegrationIssueTrackerCredentialPresenceParamsSchema
>;
export type CoreIntegrationIssueTrackerCredentialPresenceResult = z.output<
  typeof CoreIntegrationIssueTrackerCredentialPresenceResultSchema
>;
export type IssueTrackerFailureKind =
  keyof typeof CORE_INTEGRATION_ISSUE_TRACKER_FAILURE_CODES;

export const CORE_INTEGRATION_ISSUE_TRACKER_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.issueTracker.issues.search': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerIssuesSearchParamsSchema,
      result: CoreIntegrationIssueTrackerIssuesSearchResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_ISSUES_SEARCH_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
    }),
    'core.integration.issueTracker.inEffect.get': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerInEffectGetParamsSchema,
      result: CoreIntegrationIssueTrackerInEffectGetResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_IN_EFFECT_GET_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
    }),
    'core.integration.issueTracker.issue.read': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerIssueReadParamsSchema,
      result: CoreIntegrationIssueTrackerIssueReadResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_READ_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
    }),
    'core.integration.issueTracker.keyPrefixes.list': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerKeyPrefixesListParamsSchema,
      result: CoreIntegrationIssueTrackerKeyPrefixesListResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_KEY_PREFIXES_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
    }),
    'core.integration.issueTracker.credential.check': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerCredentialCheckParamsSchema,
      result: CoreIntegrationIssueTrackerCredentialCheckResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_CHECK_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
    }),
    'core.integration.issueTracker.credential.presence': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerCredentialPresenceParamsSchema,
      result: CoreIntegrationIssueTrackerCredentialPresenceResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_READ_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
    }),
  });

export const CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT =
  'core.integration.issueTracker.credential.write' as const;

export const CoreIntegrationIssueTrackerCredentialSaveParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
    secret: z.string().max(16384).meta({ writeOnly: true }),
  });

export const CoreIntegrationIssueTrackerCredentialSaveResultSchema =
  z.strictObject({
    configured: z.boolean(),
  });

export const CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_ERROR_CODES = [
  CORE_INTEGRATION_ISSUE_TRACKER_PROVIDER_UNKNOWN_CODE,
  'core.integration.credential.storageUnavailable',
  'core.integration.credential.writeFailed',
  'core.integration.credential.removeFailed',
] as const;

export type CoreIntegrationIssueTrackerCredentialSaveParams = z.output<
  typeof CoreIntegrationIssueTrackerCredentialSaveParamsSchema
>;
export type CoreIntegrationIssueTrackerCredentialSaveResult = z.output<
  typeof CoreIntegrationIssueTrackerCredentialSaveResultSchema
>;

export const CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.issueTracker.credential.save': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerCredentialSaveParamsSchema,
      result: CoreIntegrationIssueTrackerCredentialSaveResultSchema,
      error: keyedOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_ERROR_CODES,
      ),
      idempotency: 'keyed',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT],
    }),
  });

export const ISSUE_TRACKER_CONNECTION_SITE_INPUT_MAX_LENGTH = 2_048;

export const IssueTrackerSiteConnectionSchema = z.strictObject({
  site: z.string().min(1).max(256),
  linkHost: z
    .string()
    .min(1)
    .max(256)
    .nullable()
    .describe('The custom domain the site shows its links on, if it has one.'),
  account: z
    .string()
    .min(1)
    .max(512)
    .describe('The account the saved credential belongs to.'),
  state: z
    .enum(['connected', 'reconnect', 'unreachable'])
    .describe(
      '`reconnect` when the site refused the saved credential; `unreachable` when it could not be asked.',
    ),
});

export const CoreIntegrationIssueTrackerConnectionsListParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
    requireGuardedEgress: z.boolean().optional(),
  });

export const CoreIntegrationIssueTrackerConnectionsListResultSchema =
  z.strictObject({
    state: z
      .enum(['stored', 'absent', 'unreadable', 'unavailable'])
      .describe(
        '`unreadable` when the saved value is damaged and can only be removed; `unavailable` when credential storage could not be read now.',
      ),
    connections: z
      .array(IssueTrackerSiteConnectionSchema)
      .max(ISSUE_TRACKER_CONNECTIONS_MAX),
  });

export const ISSUE_TRACKER_CONNECT_REFUSALS = [
  'invalid-site',
  'invalid-account',
  'invalid-secret',
  'site-not-found',
  'unauthorized',
  'forbidden',
  'rate-limited',
  'unreachable',
  'too-many-sites',
] as const;

export const CoreIntegrationIssueTrackerConnectionConnectParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
    site: z
      .string()
      .min(1)
      .max(ISSUE_TRACKER_CONNECTION_SITE_INPUT_MAX_LENGTH)
      .describe('The site as the person typed it, or a link to it.'),
    account: z.string().min(1).max(512),
    secret: z.string().min(1).max(16_384).meta({ writeOnly: true }),
    requireGuardedEgress: z.boolean().optional(),
  });

export const CoreIntegrationIssueTrackerConnectionConnectResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('connected'),
      site: z.string().min(1).max(256),
    }),
    z.strictObject({
      status: z.literal('refused'),
      reason: z.enum(ISSUE_TRACKER_CONNECT_REFUSALS),
    }),
  ]);

export const CoreIntegrationIssueTrackerConnectionDisconnectParamsSchema =
  z.strictObject({
    providerId: IssueTrackerProviderIdSchema,
    site: z
      .string()
      .min(1)
      .max(256)
      .nullable()
      .describe(
        'The site to disconnect. null removes every saved connection, even when they cannot be read.',
      ),
  });

export const CoreIntegrationIssueTrackerConnectionDisconnectResultSchema =
  z.strictObject({
    remaining: z.number().int().min(0).max(ISSUE_TRACKER_CONNECTIONS_MAX),
  });

export type IssueTrackerSiteConnection = z.output<
  typeof IssueTrackerSiteConnectionSchema
>;
export type IssueTrackerConnectRefusal =
  (typeof ISSUE_TRACKER_CONNECT_REFUSALS)[number];
export type CoreIntegrationIssueTrackerConnectionsListParams = z.output<
  typeof CoreIntegrationIssueTrackerConnectionsListParamsSchema
>;
export type CoreIntegrationIssueTrackerConnectionsListResult = z.output<
  typeof CoreIntegrationIssueTrackerConnectionsListResultSchema
>;
export type CoreIntegrationIssueTrackerConnectionConnectParams = z.output<
  typeof CoreIntegrationIssueTrackerConnectionConnectParamsSchema
>;
export type CoreIntegrationIssueTrackerConnectionConnectResult = z.output<
  typeof CoreIntegrationIssueTrackerConnectionConnectResultSchema
>;
export type CoreIntegrationIssueTrackerConnectionDisconnectParams = z.output<
  typeof CoreIntegrationIssueTrackerConnectionDisconnectParamsSchema
>;
export type CoreIntegrationIssueTrackerConnectionDisconnectResult = z.output<
  typeof CoreIntegrationIssueTrackerConnectionDisconnectResultSchema
>;

export const CORE_INTEGRATION_ISSUE_TRACKER_CONNECTION_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.issueTracker.connections.list': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationIssueTrackerConnectionsListParamsSchema,
      result: CoreIntegrationIssueTrackerConnectionsListResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_ISSUE_TRACKER_READ_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_READ_GRANT],
    }),
  });

export const CORE_INTEGRATION_ISSUE_TRACKER_CONNECTION_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.issueTracker.connection.connect': defineCanopyInstruction(
      {
        plane: 'core',
        domain: 'integration',
        version: 1,
        placement: 'core-only',
        params: CoreIntegrationIssueTrackerConnectionConnectParamsSchema,
        result: CoreIntegrationIssueTrackerConnectionConnectResultSchema,
        error: keyedOperationErrorSchema(
          CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_ERROR_CODES,
        ),
        idempotency: 'keyed',
        requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT],
      },
    ),
    'core.integration.issueTracker.connection.disconnect':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'integration',
        version: 1,
        placement: 'core-only',
        params: CoreIntegrationIssueTrackerConnectionDisconnectParamsSchema,
        result: CoreIntegrationIssueTrackerConnectionDisconnectResultSchema,
        error: keyedOperationErrorSchema(
          CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_SAVE_ERROR_CODES,
        ),
        idempotency: 'keyed',
        requiredGrants: [CORE_INTEGRATION_ISSUE_TRACKER_CREDENTIAL_WRITE_GRANT],
      }),
  });
