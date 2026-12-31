import { z } from 'zod';

import { CanopyWorkspaceScopeSchema } from '../../common';
import type { CanopyAccountSnapshot } from '../../../canopy-server/account-snapshot';
import {
  CanopyJsonValueSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CloudAccountStatusSchema } from './cloud-account';
import {
  LINEAR_ISSUE_TITLE_MAX_CODE_POINTS,
  LINEAR_STATUS_TYPES,
  LINEAR_WORKSPACE_SLUG_PATTERN,
} from '../../../reference-previews';

export const CORE_INTEGRATION_GRANTS = {
  read: 'core.integration.read',
  star: 'core.integration.star',
  write: 'core.integration.write',
} as const;

const OpaqueIdSchema = z
  .string()
  .min(1)
  .max(512)
  .describe('Stable opaque identifier.');

/** Fixed ids of the two GitHub connections the desktop host serves. */
export const GITHUB_INTEGRATION_ID = 'github';
export const GITHUB_CLI_INTEGRATION_ID = 'github-cli';
/** The machine's one Linear connection, shared by every Canopy account. */
export const LINEAR_INTEGRATION_ID = 'linear';

/** Where Canopy's own GitHub credential comes from; never the credential. */
export const GITHUB_TOKEN_SOURCES = ['pat', 'gh-cli', 'none'] as const;

export const GITHUB_STORED_CREDENTIAL_STATES = [
  'present',
  'absent',
  'storage-unavailable',
  'unreadable',
] as const;

/** `kind: 'github'`: Canopy's GitHub credential, as configured. */
export const GitHubCredentialStatusSchema = z.strictObject({
  tokenSource: z.enum(GITHUB_TOKEN_SOURCES),
  storedCredential: z.enum(GITHUB_STORED_CREDENTIAL_STATES),
});

export const GITHUB_CLI_TOKEN_SOURCE_KINDS = [
  'keyring',
  'config-file',
  'environment',
  'other',
] as const;

export const GITHUB_CLI_ENVIRONMENT_VARIABLES = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const;

export const GITHUB_CLI_UNAVAILABLE_REASONS = [
  'not_installed',
  'unparseable_output',
] as const;

/** `kind: 'github-cli'`: the GitHub CLI's own github.com account. */
export const GitHubCliStatusSchema = z.strictObject({
  login: z.string().min(1).max(256).nullable(),
  tokenSourceKind: z.enum(GITHUB_CLI_TOKEN_SOURCE_KINDS).nullable(),
  environmentVariable: z.enum(GITHUB_CLI_ENVIRONMENT_VARIABLES).nullable(),
  hasCredentialStoreLogin: z.boolean(),
  unavailableReason: z.enum(GITHUB_CLI_UNAVAILABLE_REASONS).nullable(),
});

/** `kind: 'linear'`: whether a Linear API token is stored; no part of it. */
export const LinearCredentialStatusSchema = z.strictObject({
  storedCredential: z.boolean(),
});

// Open for version 1, as the catalog row declares: kinds add their own
// members. The GitHub members are declared so they are validated.
export const CoreIntegrationSchema = z
  .object({
    integrationId: OpaqueIdSchema,
    kind: z.string().min(1).max(128),
    accountLabel: z.string().max(256),
    state: z.enum(['disconnected', 'connecting', 'connected', 'error']),
    capabilities: z.array(z.string()),
    revision: z.number().int().min(0),
    githubCredential: GitHubCredentialStatusSchema.optional(),
    githubCli: GitHubCliStatusSchema.optional(),
    cloudAccount: CloudAccountStatusSchema.optional(),
    linearCredential: LinearCredentialStatusSchema.optional(),
  })
  .catchall(CanopyJsonValueSchema);

export type CoreIntegration = z.output<typeof CoreIntegrationSchema>;

export const CoreIntegrationGetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  integrationId: OpaqueIdSchema,
});

export const CoreIntegrationListParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema.optional(),
  pageSize: z.number().int().min(1).max(500).default(100).optional(),
  cursor: z.string().min(1).max(2048).optional(),
});

export const CoreIntegrationListResultSchema = z
  .object({
    items: z.array(CoreIntegrationSchema).max(500),
    nextCursor: z.string().max(2048).nullable(),
  })
  .catchall(CanopyJsonValueSchema);

export const CORE_INTEGRATION_RESOURCE_KINDS = [
  'repository',
  'organization',
  'project',
  'issue',
  'workflow',
  'team',
] as const;

export const CoreIntegrationResourceListParamsSchema = z.strictObject({
  integrationId: OpaqueIdSchema,
  kinds: z
    .array(z.enum(CORE_INTEGRATION_RESOURCE_KINDS))
    .max(CORE_INTEGRATION_RESOURCE_KINDS.length),
  query: z.string().max(1024).nullable(),
  cursor: OpaqueIdSchema.nullable(),
  limit: z.number().int().min(1).max(200),
});

export const CoreIntegrationResourceSchema = z.strictObject({
  integrationId: OpaqueIdSchema,
  resourceId: OpaqueIdSchema,
  kind: z.enum(CORE_INTEGRATION_RESOURCE_KINDS),
  name: z.string().max(512),
  locator: z.string().max(4096),
  capabilities: z.array(z.string().max(128)),
  updatedAt: z.iso
    .datetime({ offset: true })
    .describe('RFC 3339 timestamp with an offset.'),
});

export const CoreIntegrationResourceListResultSchema = z.strictObject({
  resources: z.array(CoreIntegrationResourceSchema),
  nextCursor: OpaqueIdSchema.nullable(),
});

export const CoreIntegrationResourceGetParamsSchema = z.strictObject({
  integrationId: OpaqueIdSchema,
  resourceId: OpaqueIdSchema,
  workspaceSlug: z
    .string()
    .regex(LINEAR_WORKSPACE_SLUG_PATTERN)
    .optional()
    .describe(
      'Linear: the workspace a link names; an issue from another workspace is resource.notFound.',
    ),
});

/**
 * A Linear issue's preview fields the base resource has no member for:
 * `resourceId` is the identifier, `name` the title, `locator` the issue URL.
 * Bounds are UTF-16 lengths, twice the preview's code-point caps.
 */
export const LinearIssueResourceSchema = z.strictObject({
  description: z.string().max(560).nullable(),
  status: z.string().max(400).nullable(),
  statusType: z.enum(LINEAR_STATUS_TYPES).nullable(),
  assignee: z.string().max(400).nullable(),
  assigneeAvatarUrl: z
    .string()
    .max(2048)
    .regex(/^https:\/\//)
    .nullable(),
  project: z.string().max(400).nullable(),
});

export const CoreIntegrationResourceGetResultSchema =
  CoreIntegrationResourceSchema.extend({
    name: z.string().max(LINEAR_ISSUE_TITLE_MAX_CODE_POINTS * 2),
    linearIssue: LinearIssueResourceSchema.optional(),
    credentialScope: z
      .string()
      .min(1)
      .max(128)
      .optional()
      .describe(
        'Opaque scope of the credential that served this read, captured with it.',
      ),
  });

export const CORE_INTEGRATION_GET_ERROR_CODES = [
  'core.integration.notFound',
] as const;

export const CORE_INTEGRATION_LIST_ERROR_CODES = [
  'core.integration.list.invalidCursor',
] as const;

export const CORE_INTEGRATION_RESOURCE_LIST_ERROR_CODES = [
  'core.integration.notFound',
  'core.integration.notAuthenticated',
  'core.integration.resource.kindUnsupported',
  'core.integration.resource.queryUnsupported',
  'core.integration.resource.invalidCursor',
] as const;

export const CORE_INTEGRATION_RESOURCE_GET_ERROR_CODES = [
  'core.integration.notFound',
  'core.integration.notAuthenticated',
  'core.integration.resource.notFound',
] as const;

export type CoreIntegrationGetParams = z.output<
  typeof CoreIntegrationGetParamsSchema
>;
export type CoreIntegrationListParams = z.output<
  typeof CoreIntegrationListParamsSchema
>;
export type CoreIntegrationListResult = z.output<
  typeof CoreIntegrationListResultSchema
>;
export type CoreIntegrationGitHubCredential = z.output<
  typeof GitHubCredentialStatusSchema
>;
export type CoreIntegrationGitHubCli = z.output<typeof GitHubCliStatusSchema>;
export type CoreIntegrationResourceListParams = z.output<
  typeof CoreIntegrationResourceListParamsSchema
>;
export type CoreIntegrationResourceListResult = z.output<
  typeof CoreIntegrationResourceListResultSchema
>;
export type CoreIntegrationResourceGetParams = z.output<
  typeof CoreIntegrationResourceGetParamsSchema
>;
export type CoreIntegrationResourceGetResult = z.output<
  typeof CoreIntegrationResourceGetResultSchema
>;
export type CoreIntegrationLinearCredential = z.output<
  typeof LinearCredentialStatusSchema
>;

/*
 * CAN-9912 L6: the GitHub CLI's own github.com account as core-daemon's
 * bundled `gh auth status --json hosts` reports it, for
 * `settings:github-cli-status`. The command and its arguments are fixed, so a
 * caller cannot choose what runs; the raw token source never crosses.
 */
export const CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT =
  'core.integration.githubCli.status.read' as const;

/*
 * CAN-9907 L0: desktop-only grant for core-daemon's four `core.integration.*`
 * reads (`get`, `list`, `resource.list`, `resource.get`). Every daemon token
 * holder keeps `core.integration.read`, so core-daemon requires this grant and
 * issues it only to the launching desktop's proven peer (`peer && window === null`).
 */
export const CORE_INTEGRATION_CONNECTIONS_PEER_GRANT =
  'core.integration.connections.read' as const;

/** The token variables the CLI reads for github.com, in its own precedence. */
export const GITHUB_CLI_GITHUB_COM_TOKEN_VARIABLES = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
] as const;

/** The longest GH_CONFIG_DIR the status read carries. */
export const GITHUB_CLI_CONFIG_DIRECTORY_MAX_LENGTH = 4096;

const GitHubCliEnvironmentTokenSchema = z
  .string()
  .min(1)
  .max(16384)
  .meta({ writeOnly: true })
  .describe('Secret input; never echoed, logged or returned.');

/**
 * `environmentTokens`: the github.com token variables the desktop itself was
 * started with. The daemon's launch environment drops them, so the desktop
 * hands them to this one status run, as the CLI read them in process. The
 * daemon passes them only to that `gh` process and keeps nothing.
 */
export const CoreIntegrationGitHubCliStatusReadParamsSchema = z.strictObject({
  environmentTokens: z
    .strictObject({
      GH_TOKEN: GitHubCliEnvironmentTokenSchema.optional(),
      GITHUB_TOKEN: GitHubCliEnvironmentTokenSchema.optional(),
    })
    .optional(),
  /**
   * The desktop's own GH_CONFIG_DIR, the profile its sign-in terminal and
   * token lookup use (Audit #434: this status read only, not the star). An
   * absolute POSIX or Windows path; the daemon sets it for this one run.
   */
  configDirectory: z
    .string()
    .min(1)
    .max(GITHUB_CLI_CONFIG_DIRECTORY_MAX_LENGTH)
    .regex(/^(?:\/|[A-Za-z]:[\\/]|\\\\)[^\0]*$/)
    .meta({ writeOnly: true })
    .describe('Absolute GH_CONFIG_DIR path; never echoed, logged or returned.')
    .optional(),
});

export type CoreIntegrationGitHubCliStatusReadParams = z.output<
  typeof CoreIntegrationGitHubCliStatusReadParamsSchema
>;

/** `connected` exactly when the CLI reports an active github.com account. */
export const CoreIntegrationGitHubCliStatusReadResultSchema = z.strictObject({
  state: z.enum(['connected', 'disconnected', 'error']),
  githubCli: GitHubCliStatusSchema,
});

/**
 * A missing, failing or unparseable CLI is a result, not an error; only a
 * host fault before `gh` reports anything is `readFailed`.
 */
export const CORE_INTEGRATION_GITHUB_CLI_STATUS_READ_ERROR_CODES = [
  'core.integration.githubCli.status.readFailed',
] as const;

export type CoreIntegrationGitHubCliStatusReadResult = z.output<
  typeof CoreIntegrationGitHubCliStatusReadResultSchema
>;

/**
 * GitHub connection status and the repositories Canopy's credential reaches,
 * served by core-daemon (CAN-4109, CAN-9907 L0).
 */
export const CORE_INTEGRATION_QUERIES = defineCanopyQueryRegistry('core', {
  'core.integration.get': defineCanopyQuery({
    plane: 'core',
    domain: 'integration',
    version: 1,
    placement: 'core-only',
    params: CoreIntegrationGetParamsSchema,
    result: CoreIntegrationSchema,
    error: inherentOperationErrorSchema(CORE_INTEGRATION_GET_ERROR_CODES),
    idempotency: 'inherent',
    requiredGrants: ['core.integration.read'],
  }),
  'core.integration.list': defineCanopyQuery({
    plane: 'core',
    domain: 'integration',
    version: 1,
    placement: 'core-only',
    params: CoreIntegrationListParamsSchema,
    result: CoreIntegrationListResultSchema,
    error: inherentOperationErrorSchema(CORE_INTEGRATION_LIST_ERROR_CODES),
    idempotency: 'inherent',
    requiredGrants: ['core.integration.read'],
  }),
  'core.integration.resource.list': defineCanopyQuery({
    plane: 'core',
    domain: 'integration',
    version: 1,
    placement: 'core-only',
    params: CoreIntegrationResourceListParamsSchema,
    result: CoreIntegrationResourceListResultSchema,
    error: inherentOperationErrorSchema(
      CORE_INTEGRATION_RESOURCE_LIST_ERROR_CODES,
    ),
    idempotency: 'inherent',
    requiredGrants: ['core.integration.read'],
  }),
  // Linear issues only (CAN-4178), served by core-daemon (CAN-9907 L0).
  'core.integration.resource.get': defineCanopyQuery({
    plane: 'core',
    domain: 'integration',
    version: 1,
    placement: 'core-only',
    params: CoreIntegrationResourceGetParamsSchema,
    result: CoreIntegrationResourceGetResultSchema,
    error: inherentOperationErrorSchema(
      CORE_INTEGRATION_RESOURCE_GET_ERROR_CODES,
    ),
    idempotency: 'inherent',
    requiredGrants: ['core.integration.read'],
  }),
  // CAN-9912 L6: served by core-daemon alone, to the launching desktop's
  // proven peer (its own grant); the desktop dispatcher never serves it.
  'core.integration.githubCli.status.read': defineCanopyQuery({
    plane: 'core',
    domain: 'integration',
    version: 1,
    placement: 'core-only',
    params: CoreIntegrationGitHubCliStatusReadParamsSchema,
    result: CoreIntegrationGitHubCliStatusReadResultSchema,
    error: inherentOperationErrorSchema(
      CORE_INTEGRATION_GITHUB_CLI_STATUS_READ_ERROR_CODES,
    ),
    idempotency: 'inherent',
    requiredGrants: [CORE_INTEGRATION_GITHUB_CLI_STATUS_GRANT],
  }),
});

/**
 * No params: the core resolves the product's own source repository from its
 * bundled brand, so a caller cannot star an arbitrary repository.
 */
export const CoreIntegrationSourceRepositoryStarParamsSchema = z.strictObject(
  {},
);

export const CoreIntegrationSourceRepositoryStarResultSchema = z.strictObject({
  repository: z.strictObject({
    owner: z.string().min(1).max(256),
    repo: z.string().min(1).max(256),
  }),
});

export const CORE_INTEGRATION_SOURCE_REPOSITORY_STAR_ERROR_CODES = [
  'core.integration.sourceRepository.unavailable',
  'core.integration.githubCli.notInstalled',
  'core.integration.notAuthenticated',
  'core.integration.sourceRepository.star.failed',
] as const;

export type CoreIntegrationSourceRepositoryStarParams = z.output<
  typeof CoreIntegrationSourceRepositoryStarParamsSchema
>;
export type CoreIntegrationSourceRepositoryStarResult = z.output<
  typeof CoreIntegrationSourceRepositoryStarResultSchema
>;
export type CoreIntegrationSourceRepositoryStarErrorCode =
  (typeof CORE_INTEGRATION_SOURCE_REPOSITORY_STAR_ERROR_CODES)[number];

/** The capabilities a Cloud deployment must advertise for the desktop to use it. */
export const REQUIRED_CANOPY_CLOUD_CAPABILITIES = [
  'pipelines-crud-v1',
  'account-v1',
  'organizations-v1',
  'teams-v1',
] as const;

const CREDENTIAL_SECRET_MAX_LENGTH = 16384;

const CandidateSecretSchema = z
  .string()
  .min(1)
  .max(CREDENTIAL_SECRET_MAX_LENGTH)
  .meta({ writeOnly: true })
  .describe('Secret input; never echoed, logged or returned.');

// No minimum and no https pattern: the gateway checks its account policy
// before it reads either, and answers a blank key or a bad URL as `invalid`.
const GatewaySecretSchema = z
  .string()
  .max(CREDENTIAL_SECRET_MAX_LENGTH)
  .meta({ writeOnly: true })
  .describe('Secret input; never echoed, logged or returned.');

export const CoreIntegrationCredentialValidateParamsSchema =
  z.discriminatedUnion('credentialKind', [
    z.strictObject({
      credentialKind: z.literal('linear.apiToken'),
      secret: CandidateSecretSchema,
    }),
    z.strictObject({
      credentialKind: z.literal('canopyCloud.apiKey'),
      secret: CandidateSecretSchema.optional().describe(
        'Candidate key; without it the host probes the stored key.',
      ),
      includeCloudStatus: z
        .literal(true)
        .optional()
        .describe(
          'Asks for `cloudStatus` (CAN-9905); a caller that omits it never receives the field.',
        ),
    }),
    z.strictObject({
      credentialKind: z.literal('modelGateway.apiKey'),
      organizationId: OpaqueIdSchema,
      baseUrl: z.string().max(2048),
      secret: GatewaySecretSchema,
      provisionalDeviceOrganizationId: z
        .uuid()
        .optional()
        .describe(
          'Desktop peer device id before the first local gateway write. A saved device id takes precedence.',
        ),
      gatewayId: OpaqueIdSchema.optional().describe(
        "The gateway in the owner's list; omitted means the default. Two gateways can share a URL.",
      ),
    }),
  ]);

export const CORE_INTEGRATION_CREDENTIAL_VALIDATION_ERROR_KINDS = [
  'unauthorized',
  'unreachable',
  'invalid',
] as const;

/** Bounds one Cloud status as JSON, the custody limit for an account entry. */
export const CANOPY_CLOUD_CREDENTIAL_STATUS_MAX_BYTES = 900_000;
const CloudStatusJsonSchema = canopyJsonValueSchemaWithin(
  CANOPY_CLOUD_CREDENTIAL_STATUS_MAX_BYTES,
);
// Only the whole status is bounded; accepted accounts are carried as is.
const CloudStatusRowsSchema = z.array(CloudStatusJsonSchema);
const CloudStatusStringsSchema = z.array(z.string());

/**
 * `CanopyAccountSnapshot` minus `capabilities` (carried on failures too); rows
 * are bounded JSON as in the custody entry; `satisfies` keeps the keys equal.
 */
const CanopyAccountSnapshotShape = {
  personalOrganizationId: z.string().nullable(),
  organizations: CloudStatusRowsSchema,
  organizationsRefreshed: z.boolean(),
  teams: CloudStatusRowsSchema,
  enforcedSettings: CloudStatusRowsSchema,
  telemetryEnforcementUnavailable: z.literal(true).optional(),
  modelGatewayEnforcementUnavailable: z.boolean(),
  orgBillingStates: CloudStatusRowsSchema.optional(),
  memorySearchOrganizationExternalId: z.string().optional(),
  memorySearchOrganizationExternalIds: CloudStatusStringsSchema.optional(),
  personalModelGateway: CloudStatusJsonSchema.optional(),
  personalModelGateways: CloudStatusRowsSchema.optional(),
  personalModelGatewayEnforcementUnavailable: z.literal(true).optional(),
  personalModelGatewayConfig: CloudStatusJsonSchema.optional(),
  organizationModelGatewayConfigs: CloudStatusRowsSchema.optional(),
} satisfies Record<
  Exclude<keyof CanopyAccountSnapshot, 'capabilities'>,
  z.ZodType
>;

/**
 * Revision 2 of core.integration.credential.validate (CAN-9905): a failed
 * keyed Cloud request answers with fixed text, never the server's own, which
 * could echo the key in a spelling redaction misses. A desktop sends a
 * candidate Cloud key only to a host that advertises it.
 */
export const CORE_INTEGRATION_CREDENTIAL_VALIDATE_SCHEMA_REVISION = 2;

/**
 * A CANDIDATE Cloud key's status beyond the verdict, so it maps back losslessly
 * to the legacy Settings status (CAN-8608 shared contract). Never the key
 * (redacted where echoed). Set by a remote host only when the caller passed
 * `includeCloudStatus` and within the bound; Linear/gateway verdicts never.
 */
export const CanopyCloudCredentialStatusSchema = z
  .strictObject({
    /** The account response's effective capabilities, else the advertised. */
    capabilities: CloudStatusStringsSchema,
    /** The response's `account` as sent; null unless authenticated. */
    account: CloudStatusJsonSchema.nullable(),
    /** Present exactly when the key authenticated. */
    snapshot: z.strictObject(CanopyAccountSnapshotShape).optional(),
    /** 401 only: the credential was deleted, expired or never valid. */
    credentialRejected: z.literal(true).optional(),
    /** The legacy status text (fixed on any failed keyed request), or missing capabilities. */
    error: z.string().nullable(),
  })
  .refine(
    (status) => CloudStatusJsonSchema.safeParse(status).success,
    'The Cloud status exceeds its size limit.',
  );

/**
 * A failed probe is a result, not an error: `valid` false with its kind. Only
 * the Cloud kind sets `missingCapabilities`, for an authenticated key whose
 * deployment lacks some of them, and `cloudStatus`.
 */
export const CoreIntegrationCredentialValidateResultSchema =
  z.discriminatedUnion('valid', [
    z.strictObject({
      valid: z.literal(true),
      displayName: z.string().min(1).max(512).optional(),
      missingCapabilities: z
        .array(z.enum(REQUIRED_CANOPY_CLOUD_CAPABILITIES))
        .min(1)
        .max(REQUIRED_CANOPY_CLOUD_CAPABILITIES.length)
        .optional(),
      cloudStatus: CanopyCloudCredentialStatusSchema.optional(),
    }),
    z.strictObject({
      valid: z.literal(false),
      errorKind: z.enum(CORE_INTEGRATION_CREDENTIAL_VALIDATION_ERROR_KINDS),
      cloudStatus: CanopyCloudCredentialStatusSchema.optional(),
    }),
  ]);

export const CORE_INTEGRATION_CREDENTIAL_VALIDATE_ERROR_CODES = [
  'core.integration.credential.providerUnreachable',
  'core.integration.credential.storageUnavailable',
  'core.integration.credential.outsideAccountPolicy',
] as const;

export type CoreIntegrationCredentialValidateErrorCode =
  (typeof CORE_INTEGRATION_CREDENTIAL_VALIDATE_ERROR_CODES)[number];
export type CoreIntegrationCredentialValidateParams = z.output<
  typeof CoreIntegrationCredentialValidateParamsSchema
>;
export type CanopyCloudCredentialStatus = z.output<
  typeof CanopyCloudCredentialStatusSchema
>;
export type CoreIntegrationCredentialValidateResult = z.output<
  typeof CoreIntegrationCredentialValidateResultSchema
>;

/**
 * Stars the brand's source repository with the GitHub CLI's own github.com
 * account. Starring is a PUT, so a repeat is inherently idempotent.
 */
export const CORE_INTEGRATION_INSTRUCTIONS = defineCanopyInstructionRegistry(
  'core',
  {
    'core.integration.sourceRepository.star': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationSourceRepositoryStarParamsSchema,
      result: CoreIntegrationSourceRepositoryStarResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_SOURCE_REPOSITORY_STAR_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: ['core.integration.star'],
    }),
    // Probes a candidate token and stores nothing. Defined, not served: the
    // desktop serves it from CAN-4178 L3.
    'core.integration.credential.validate': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      params: CoreIntegrationCredentialValidateParamsSchema,
      result: CoreIntegrationCredentialValidateResultSchema,
      error: inherentOperationErrorSchema(
        CORE_INTEGRATION_CREDENTIAL_VALIDATE_ERROR_CODES,
      ),
      idempotency: 'inherent',
      requiredGrants: ['core.integration.write'],
    }),
  },
);

export * from './linear-issues';
