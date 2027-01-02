import { z } from 'zod';
import { boundedRecord } from '../../bounded-record';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
} from '../../definitions';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  MCP_OAUTH_ENTRIES_MAX,
  MCP_OAUTH_VALUE_MAX,
  VaultMcpOAuthDeclaredConfigSchema,
  VaultMcpOAuthDeclaredDefinitionSchema,
  VaultMcpOAuthDeclaredSubjectSchema,
} from '../vault/execution-secret';

export const CORE_INTEGRATION_MCP_OAUTH_GRANT =
  'core.integration.mcpOAuth.credential.write';

export const CORE_INTEGRATION_MCP_OAUTH_PREFIX = 'core.integration.mcpOAuth.';

export const CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES = {
  configNotFound: 'core.integration.mcpOAuth.configNotFound',
  unsupportedTransport: 'core.integration.mcpOAuth.unsupportedTransport',
  accountHandled: 'core.integration.mcpOAuth.accountHandled',
  clientIdUnavailable: 'core.integration.mcpOAuth.clientIdUnavailable',
  configurationChanged: 'core.integration.mcpOAuth.configurationChanged',
  grantChanged: 'core.integration.mcpOAuth.grantChanged',
  cancelled: 'core.integration.mcpOAuth.cancelled',
  startExpired: 'core.integration.mcpOAuth.startExpired',
  verificationFailed: 'core.integration.mcpOAuth.verificationFailed',
  invalidCallbackPort: 'core.integration.mcpOAuth.invalidCallbackPort',
  remoteRefused: 'core.integration.mcpOAuth.remoteRefused',
  tokenStoreUnavailable: 'core.integration.mcpOAuth.tokenStoreUnavailable',
  serverSecretsUnavailable:
    'core.integration.mcpOAuth.serverSecretsUnavailable',
  snapshotRequired: 'core.integration.mcpOAuth.snapshotRequired',
} as const;

const C = CORE_INTEGRATION_MCP_OAUTH_ERROR_CODES;
const START_CODES = [
  C.configNotFound,
  C.unsupportedTransport,
  C.accountHandled,
  C.clientIdUnavailable,
  C.configurationChanged,
  C.grantChanged,
  C.cancelled,
  C.startExpired,
  C.verificationFailed,
  C.invalidCallbackPort,
  C.remoteRefused,
  C.tokenStoreUnavailable,
  C.serverSecretsUnavailable,
] as const;

const SAFE_ID_PATTERN = /^[a-f0-9-]+$/;
const SafeServerId = z.string().min(1).max(256).regex(SAFE_ID_PATTERN);
const SafeConfigId = z.string().min(1).max(512).regex(SAFE_ID_PATTERN);
const SubjectId = z.string().min(1).max(512);
const FlowId = z.string().regex(/^[A-Za-z0-9_-]{22}$/);
const TokenRevision = z.string().regex(/^(missing|[A-Za-z0-9_-]{1,128})$/);
const ConfigurationRevision = z.string().regex(/^[a-f0-9]{64}$/);
const DeadlineMs = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const RemoteSessionSchema = z.strictObject({
  session: z.string().min(1).max(128),
});
const ProxyPort = z.number().int().min(1).max(65_535);

export const CoreIntegrationMcpOAuthDeviceSubjectSchema = z.strictObject({
  kind: z.literal('device'),
  serverId: SafeServerId,
  configId: SafeConfigId,
});

export const CORE_INTEGRATION_MCP_OAUTH_ENVIRONMENT_MAX = 1_000;
const EnvironmentName = z.string().max(MCP_OAUTH_VALUE_MAX);
const PluginText = z.string().regex(/\S/).max(MCP_OAUTH_VALUE_MAX);

export const CoreIntegrationMcpOAuthPluginSubjectSchema = z.strictObject({
  kind: z.literal('plugin'),
  marketplaceId: PluginText,
  pluginName: PluginText,
  serverName: PluginText,
  provider: z.enum(['claude', 'codex']).optional(),
  environment: boundedRecord(
    z.record(
      EnvironmentName,
      z.string().max(MCP_OAUTH_VALUE_MAX).meta({ writeOnly: true }),
    ),
    CORE_INTEGRATION_MCP_OAUTH_ENVIRONMENT_MAX,
  ).optional(),
});

const CoreIntegrationMcpOAuthStartSubjectSchema = z.discriminatedUnion('kind', [
  CoreIntegrationMcpOAuthDeviceSubjectSchema,
  CoreIntegrationMcpOAuthPluginSubjectSchema,
  VaultMcpOAuthDeclaredSubjectSchema,
]);

export const CORE_INTEGRATION_MCP_OAUTH_PLUGIN_SUBJECT_REVISION = 2;
export const CORE_INTEGRATION_MCP_OAUTH_CALLBACK_LISTENER_REVISION = 3;
export const CORE_INTEGRATION_MCP_OAUTH_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.integration.mcpOAuth.signIn.start':
    CORE_INTEGRATION_MCP_OAUTH_CALLBACK_LISTENER_REVISION,
};
const StartRevision = z
  .union([
    z.literal(CORE_INTEGRATION_MCP_OAUTH_PLUGIN_SUBJECT_REVISION),
    z.literal(CORE_INTEGRATION_MCP_OAUTH_CALLBACK_LISTENER_REVISION),
  ])
  .optional();
const CallbackListener = z.literal('daemon').optional();

const PlainStartFields = {
  revision: StartRevision,
  callbackListener: CallbackListener,
  proxyPort: ProxyPort,
  force: z.boolean().optional(),
  remote: RemoteSessionSchema.optional(),
  rejectedOAuthTokenRevision: TokenRevision.optional(),
  startDeadlineMs: DeadlineMs.optional(),
};

export const CoreIntegrationMcpOAuthSignInStartParamsSchema = z.union([
  z.strictObject({
    subject: CoreIntegrationMcpOAuthStartSubjectSchema,
    ...PlainStartFields,
  }),
  z.strictObject({
    subject: CoreIntegrationMcpOAuthDeviceSubjectSchema,
    revision: StartRevision,
    callbackListener: CallbackListener,
    proxyPort: ProxyPort,
    force: z.literal(false).optional(),
    keyed: z.strictObject({
      configurationRevision: ConfigurationRevision,
    }),
    rejectedOAuthTokenRevision: TokenRevision.optional(),
    startDeadlineMs: DeadlineMs,
  }),
  z.strictObject({
    subject: VaultMcpOAuthDeclaredSubjectSchema,
    ...PlainStartFields,
    preCheck: z.literal(true),
  }),
]);

export const CoreIntegrationMcpOAuthEnvironmentRequiredSchema = z.strictObject({
  reason: z.literal('environment_required'),
  names: z
    .array(EnvironmentName)
    .min(1)
    .max(CORE_INTEGRATION_MCP_OAUTH_ENVIRONMENT_MAX),
});

export const CORE_INTEGRATION_MCP_OAUTH_URL_MAX = MCP_OAUTH_VALUE_MAX;

const ProbeRequirementSchema = z.enum(['oauth', 'none']);

const StartedServerFields = {
  probe: ProbeRequirementSchema.optional(),
  probeCacheKey: z.string().min(1).max(128).optional(),
  server: z
    .strictObject({ serverId: SubjectId, configId: SubjectId })
    .optional(),
};

export const CoreIntegrationMcpOAuthSignInStartResultSchema =
  z.discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('completed'),
      completion: z.enum(['already_authorized', 'no_auth_required']).optional(),
      ...StartedServerFields,
    }),
    z.strictObject({
      status: z.literal('started'),
      flowId: FlowId,
      authorizationUrl: z
        .string()
        .min(1)
        .max(CORE_INTEGRATION_MCP_OAUTH_URL_MAX),
      redirectUri: z.string().min(1).max(2048),
      callbackListener: CallbackListener,
      ...StartedServerFields,
    }),
  ]);

export const CoreIntegrationMcpOAuthSignInConfigurationCheckParamsSchema =
  z.strictObject({
    serverId: SafeServerId,
    configId: SafeConfigId,
    configurationRevision: ConfigurationRevision,
  });
export const CoreIntegrationMcpOAuthSignInConfigurationCheckResultSchema =
  z.strictObject({ current: z.boolean() });

export const CoreIntegrationMcpOAuthSignInCallbackWaitParamsSchema =
  z.strictObject({ flowId: FlowId });
export const CoreIntegrationMcpOAuthSignInCallbackWaitResultSchema =
  z.strictObject({ status: z.enum(['waiting', 'received', 'ended']) });

export const CoreIntegrationMcpOAuthSignInCompleteParamsSchema = z.strictObject(
  {
    flowId: FlowId,
    callback: z.union([
      z.strictObject({ held: z.literal(true) }),
      z.strictObject({
        code: z
          .string()
          .min(1)
          .max(MCP_OAUTH_VALUE_MAX)
          .meta({ writeOnly: true })
          .optional(),
        error: z.string().max(MCP_OAUTH_VALUE_MAX).optional(),
        errorDescription: z.string().max(MCP_OAUTH_VALUE_MAX).optional(),
        iss: z.string().max(MCP_OAUTH_VALUE_MAX).optional(),
      }),
    ]),
    via: RemoteSessionSchema.optional(),
  },
);

const CompletionStatusSchema = z.enum(['completed', 'failed', 'cancelled']);

export const CoreIntegrationMcpOAuthSignInCompleteResultSchema = z.strictObject(
  {
    success: z.boolean(),
    status: CompletionStatusSchema,
    message: z.string().max(4096),
    serverId: SubjectId.optional(),
    configId: SubjectId.optional(),
  },
);

export const CoreIntegrationMcpOAuthSignInCancelParamsSchema = z.strictObject({
  flowId: FlowId,
});
export const CoreIntegrationMcpOAuthSignInCancelResultSchema = z.strictObject({
  status: z.enum(['completed', 'failed', 'cancelled', 'unknown']),
});

const CLAUDE_CODE_SERVER_NAME_PATTERN = /^(?!-)[^\p{Cc}]+$/u;

export const CORE_INTEGRATION_MCP_OAUTH_CLAUDE_SETTINGS_REVISION = 2;
export const CoreIntegrationMcpOAuthClaudeCodeSignInRunParamsSchema =
  z.strictObject({
    revision: z
      .literal(CORE_INTEGRATION_MCP_OAUTH_CLAUDE_SETTINGS_REVISION)
      .optional(),
    signInId: z.uuid(),
    serverName: z
      .string()
      .min(1)
      .max(256)
      .regex(CLAUDE_CODE_SERVER_NAME_PATTERN),
    worktree: z
      .strictObject({
        workspaceId: z.string().min(1).max(512),
        worktreeId: z.string().min(1).max(512),
      })
      .optional(),
  });
export const CoreIntegrationMcpOAuthClaudeCodeSignInRunResultSchema =
  z.strictObject({
    status: z.enum([
      'signed_in',
      'failed',
      'expired',
      'cancelled',
      'busy',
      'settings_changed',
      'settings_unavailable',
    ]),
  });

export const CoreIntegrationMcpOAuthClaudeCodeSignInCancelParamsSchema =
  z.strictObject({ signInId: z.uuid() });
export const CoreIntegrationMcpOAuthClaudeCodeSignInCancelResultSchema =
  z.strictObject({ cancelled: z.boolean() });

export const CoreIntegrationMcpOAuthTokenClearParamsSchema = z.strictObject({
  serverId: SafeServerId,
  configId: SafeConfigId,
});
export const CoreIntegrationMcpOAuthTokenClearResultSchema = z.strictObject({
  cleared: z.boolean(),
});

export const CORE_INTEGRATION_MCP_OAUTH_ALIAS_SOURCES_MAX =
  MCP_OAUTH_ENTRIES_MAX;
const AliasId = z.string().min(1).max(MCP_OAUTH_VALUE_MAX);

export const CoreIntegrationMcpOAuthPluginAliasAdoptParamsSchema =
  z.strictObject({
    definition: VaultMcpOAuthDeclaredDefinitionSchema,
    config: VaultMcpOAuthDeclaredConfigSchema,
    sources: z
      .array(
        z.strictObject({
          serverId: AliasId,
          configId: AliasId,
          allowDiscoveredClient: z.boolean(),
        }),
      )
      .min(1)
      .max(CORE_INTEGRATION_MCP_OAUTH_ALIAS_SOURCES_MAX),
  });
export const CoreIntegrationMcpOAuthPluginAliasAdoptResultSchema =
  z.strictObject({});

const SecureStorageFailureSchema = z.strictObject({
  version: z.literal(1),
  code: z.enum([
    'SECURE_STORAGE_WRITE_REFUSED',
    'SECURE_STORAGE_READ_UNAVAILABLE',
    'SECURE_STORAGE_PROBE_FAILED',
    'SECURE_STORAGE_ENCRYPT_FAILED',
    'SECURE_STORAGE_DECRYPT_FAILED',
  ]),
  operation: z.enum(['read', 'write', 'probe']),
  state: z.enum(['secure', 'unknown', 'unavailable', 'locked']),
  backend: z.string().max(256).nullable(),
  retryable: z.boolean(),
});

export const CORE_INTEGRATION_MCP_OAUTH_STATUS_SUBJECTS_MAX = 512;

export const CoreIntegrationMcpOAuthStatusSubjectSchema = z.strictObject({
  serverId: SubjectId,
  configId: SubjectId,
  binding: z.strictObject({
    upstreamUrl: z.string().max(CORE_INTEGRATION_MCP_OAUTH_URL_MAX).nullable(),
    upstreamUrlError: z.string().max(1024).optional(),
    clientIdConfigured: z.boolean(),
    tokenUrlConfigured: z.boolean(),
  }),
});

export const CoreIntegrationMcpOAuthStatusReadParamsSchema = z.strictObject({
  subjects: z
    .array(CoreIntegrationMcpOAuthStatusSubjectSchema)
    .min(1)
    .max(CORE_INTEGRATION_MCP_OAUTH_STATUS_SUBJECTS_MAX),
});

export const CoreIntegrationMcpOAuthStatusFactsSchema = z.strictObject({
  hasStoredToken: z.boolean(),
  bindingMatches: z.boolean(),
  hasRefreshToken: z.boolean(),
  refreshConfigured: z.boolean(),
  expiresAt: z.string().max(64).optional(),
  lastError: z.string().max(4096).optional(),
  authErrorRevision: z.string().max(64).optional(),
  revision: TokenRevision,
  secureStorageFailure: SecureStorageFailureSchema.optional(),
  readError: z.string().max(1024).optional(),
});

export const CoreIntegrationMcpOAuthStatusReadResultSchema = z.strictObject({
  facts: z
    .array(CoreIntegrationMcpOAuthStatusFactsSchema)
    .max(CORE_INTEGRATION_MCP_OAUTH_STATUS_SUBJECTS_MAX),
});

export const CoreIntegrationMcpOAuthEventSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('changed'),
    serverId: SubjectId,
    configId: SubjectId,
    reason: z.enum([
      'saved',
      'refreshed',
      'cleared',
      'invalidated',
      'errored',
      'migrated',
      'regranted',
    ]),
    revision: TokenRevision,
  }),
  z.strictObject({ kind: z.literal('resync') }),
]);
export const CoreIntegrationMcpOAuthEventsParamsSchema = z.strictObject({
  cursor: CanopyStreamCursorSchema.nullable().optional(),
});

export type CoreIntegrationMcpOAuthSignInStartParams = z.output<
  typeof CoreIntegrationMcpOAuthSignInStartParamsSchema
>;
export type CoreIntegrationMcpOAuthSignInStartResult = z.output<
  typeof CoreIntegrationMcpOAuthSignInStartResultSchema
>;
export type CoreIntegrationMcpOAuthSignInCallbackWaitResult = z.output<
  typeof CoreIntegrationMcpOAuthSignInCallbackWaitResultSchema
>;
export type CoreIntegrationMcpOAuthSignInCompleteParams = z.output<
  typeof CoreIntegrationMcpOAuthSignInCompleteParamsSchema
>;
export type CoreIntegrationMcpOAuthSignInCompleteResult = z.output<
  typeof CoreIntegrationMcpOAuthSignInCompleteResultSchema
>;
export type CoreIntegrationMcpOAuthClaudeCodeSignInRunParams = z.output<
  typeof CoreIntegrationMcpOAuthClaudeCodeSignInRunParamsSchema
>;
export type CoreIntegrationMcpOAuthClaudeCodeSignInRunResult = z.output<
  typeof CoreIntegrationMcpOAuthClaudeCodeSignInRunResultSchema
>;
export type CoreIntegrationMcpOAuthStatusFacts = z.output<
  typeof CoreIntegrationMcpOAuthStatusFactsSchema
>;
export type CoreIntegrationMcpOAuthEvent = z.output<
  typeof CoreIntegrationMcpOAuthEventSchema
>;

const peerOnly = {
  plane: 'core',
  domain: 'integration',
  version: 1,
  placement: 'core-only',
  requiredGrants: [CORE_INTEGRATION_MCP_OAUTH_GRANT],
} as const;

export const CORE_INTEGRATION_MCP_OAUTH_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.mcpOAuth.signIn.configuration.check': defineCanopyQuery({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInConfigurationCheckParamsSchema,
      result: CoreIntegrationMcpOAuthSignInConfigurationCheckResultSchema,
      error: inherentOperationErrorSchema([C.serverSecretsUnavailable]),
      idempotency: 'inherent',
    }),
    'core.integration.mcpOAuth.signIn.callback.wait': defineCanopyQuery({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInCallbackWaitParamsSchema,
      result: CoreIntegrationMcpOAuthSignInCallbackWaitResultSchema,
      error: CanopyErrorPayloadSchema.omit({ code: true }).extend({
        retry: CanopyQueryRetryDirectiveSchema,
      }),
      idempotency: 'inherent',
    }),
    'core.integration.mcpOAuth.status.read': defineCanopyQuery({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthStatusReadParamsSchema,
      result: CoreIntegrationMcpOAuthStatusReadResultSchema,
      error: inherentOperationErrorSchema([C.tokenStoreUnavailable]),
      idempotency: 'inherent',
    }),
  });

export const CORE_INTEGRATION_MCP_OAUTH_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.mcpOAuth.signIn.start': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInStartParamsSchema,
      result: CoreIntegrationMcpOAuthSignInStartResultSchema,
      error: keyedOperationErrorSchema(START_CODES),
      idempotency: 'keyed',
      abandonedRetry: 'same_idempotency_key',
    }),
    'core.integration.mcpOAuth.signIn.complete': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInCompleteParamsSchema,
      result: CoreIntegrationMcpOAuthSignInCompleteResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum([C.remoteRefused]).optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
      idempotency: 'none',
    }),
    'core.integration.mcpOAuth.signIn.cancel': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthSignInCancelParamsSchema,
      result: CoreIntegrationMcpOAuthSignInCancelResultSchema,
      error: CanopyErrorPayloadSchema.omit({ code: true }).extend({
        retry: CanopyQueryRetryDirectiveSchema,
      }),
      idempotency: 'inherent',
    }),
    'core.integration.mcpOAuth.claudeCode.signIn.run': defineCanopyInstruction({
      ...peerOnly,
      version: 2,
      params: CoreIntegrationMcpOAuthClaudeCodeSignInRunParamsSchema,
      result: CoreIntegrationMcpOAuthClaudeCodeSignInRunResultSchema,
      error: CanopyErrorPayloadSchema.omit({ code: true }).extend({
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
      idempotency: 'none',
    }),
    'core.integration.mcpOAuth.claudeCode.signIn.cancel':
      defineCanopyInstruction({
        ...peerOnly,
        params: CoreIntegrationMcpOAuthClaudeCodeSignInCancelParamsSchema,
        result: CoreIntegrationMcpOAuthClaudeCodeSignInCancelResultSchema,
        error: CanopyErrorPayloadSchema.omit({ code: true }).extend({
          retry: CanopyQueryRetryDirectiveSchema,
        }),
        idempotency: 'inherent',
      }),
    'core.integration.mcpOAuth.token.clear': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthTokenClearParamsSchema,
      result: CoreIntegrationMcpOAuthTokenClearResultSchema,
      error: inherentOperationErrorSchema([
        C.tokenStoreUnavailable,
        CANOPY_OUTCOME_UNKNOWN_CODE,
      ]),
      idempotency: 'inherent',
    }),
    'core.integration.mcpOAuth.pluginAlias.adopt': defineCanopyInstruction({
      ...peerOnly,
      params: CoreIntegrationMcpOAuthPluginAliasAdoptParamsSchema,
      result: CoreIntegrationMcpOAuthPluginAliasAdoptResultSchema,
      error: inherentOperationErrorSchema([C.tokenStoreUnavailable]),
      idempotency: 'inherent',
    }),
  });

export const CORE_INTEGRATION_MCP_OAUTH_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.integration.mcpOAuth.events': defineCanopyStream({
      ...peerOnly,
      idempotency: 'inherent',
      params: CoreIntegrationMcpOAuthEventsParamsSchema,
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: CoreIntegrationMcpOAuthEventSchema,
      end: CanopyStreamEndSchema.extend({
        error: inherentOperationErrorSchema([
          C.tokenStoreUnavailable,
          C.snapshotRequired,
        ]).nullable(),
      }),
      error: inherentOperationErrorSchema([
        C.tokenStoreUnavailable,
        C.snapshotRequired,
      ]),
    }),
  });
