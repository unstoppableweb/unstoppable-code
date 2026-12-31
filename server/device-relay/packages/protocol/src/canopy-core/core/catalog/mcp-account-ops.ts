import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  type CanopyInstructionDefinition,
  type CanopyQueryDefinition,
} from '../../definitions';
import { type CanopyErrorPayload } from '../../errors';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import { McpAccountReauthReportSchema } from './mcp-account-reauth';
import { CATALOG_GRANTS } from './operations';
import { CANOPY_JSON_ID_PATTERN } from '../../../canopy-json';
import { McpScopeAccountsListSchema } from '../integration/mcp-scope-accounts';
import {
  MCP_ACCOUNT_AUTHORIZATION_URL_MAX_CHARS,
  McpAccountCopyDeviceServerParamsSchema,
  McpAccountConnectParamsSchema,
  McpAccountConnectionSummarySchema,
} from '../integration/mcp-account';
import { isAccountMcpSignInPath } from '../../../mcp-servers';

export const MCP_ACCOUNT_REPLY_LIMITS = {
  connections: 1000,
  tools: 1000,
  idChars: 512,
  textChars: 1024,
  longTextChars: 16 * 1024,
} as const;

const ShortId = z.string().max(MCP_ACCOUNT_REPLY_LIMITS.idChars);
const Text = z.string().max(MCP_ACCOUNT_REPLY_LIMITS.textChars);
const LongText = z.string().max(MCP_ACCOUNT_REPLY_LIMITS.longTextChars);

const AccountMcpConnectionSchema = z.object({
  id: ShortId,
  serverKey: ShortId,
  configId: ShortId,
  displayName: Text,
  status: z.enum(['PENDING', 'CONNECTED', 'REAUTH_REQUIRED', 'DISCONNECTED']),
  routeId: ShortId,
  enabledTools: z
    .array(z.string().max(256))
    .max(MCP_ACCOUNT_REPLY_LIMITS.tools)
    .nullable(),
  kind: z.enum(['CURATED', 'CUSTOM']),
  authMode: z.enum(['OAUTH', 'BEARER', 'NONE']).optional(),
  lastError: LongText.nullable().optional(),
  upstreamHost: Text.optional(),
  hasExtraHeaders: z.boolean().optional(),
  enabled: z.boolean().optional(),
  label: Text.nullable().optional(),
  isDefault: z.boolean().optional(),
});

export function mcpAccountSignInError(
  status: unknown,
  lastError: unknown,
): string | null {
  return status === 'PENDING' &&
    typeof lastError === 'string' &&
    /^[a-z0-9_-]{1,64}$/i.test(lastError)
    ? lastError
    : null;
}

const AccountMcpConnectionSummarySchema = AccountMcpConnectionSchema.omit({
  routeId: true,
  enabledTools: true,
});

const AccountMcpUpstreamToolSchema = z.object({
  name: Text,
  title: Text.optional(),
  description: LongText.optional(),
  readOnly: z.boolean().optional(),
});

const ACCOUNT_ERROR_CODES = [
  'core.catalog.mcpAccount.connectionFailed',
  'core.catalog.mcpAccount.accountUnavailable',
  'core.catalog.mcpAccount.hostUnattached',
  'core.catalog.mcpAccount.notProvisioned',
  'core.catalog.mcpAccount.accountMismatch',
  'core.catalog.mcpAccount.capabilityUnavailable',
  'core.catalog.mcpAccount.daemonUnavailable',
  'core.catalog.mcpAccount.outcomeUnknown',
] as const;

const McpAccountConnectionIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(CANOPY_JSON_ID_PATTERN);

const McpAccountIdParamsSchema = z.strictObject({
  id: McpAccountConnectionIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION = 2;
export const MCP_ACCOUNT_COPY_SUMMARY_REVISION = 2;
export const CORE_CATALOG_MCP_ACCOUNT_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.mcpAccount.get': CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION,
  'core.catalog.mcpAccount.copyDeviceServer': MCP_ACCOUNT_COPY_SUMMARY_REVISION,
};

const McpAccountGetParamsSchema = McpAccountIdParamsSchema.extend({
  revision: z.literal(CORE_CATALOG_MCP_ACCOUNT_GET_SIGN_IN_REVISION).optional(),
});

const McpAccountRemoveParamsSchema = z.strictObject({
  id: McpAccountConnectionIdSchema,
  unlessConnected: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const McpAccountRemoveResultSchema = z.strictObject({ removed: z.boolean() });

const McpAccountToolsSetParamsSchema = z.strictObject({
  id: McpAccountConnectionIdSchema,
  tools: z.array(z.string().min(1).max(256)).max(1000).nullable(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const McpAccountToolsListUpstreamResultSchema = z.strictObject({
  tools: z
    .array(AccountMcpUpstreamToolSchema)
    .max(MCP_ACCOUNT_REPLY_LIMITS.tools),
});

const McpAccountReauthReportParamsSchema = McpAccountReauthReportSchema.extend({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const McpAccountListParamsSchema = z.strictObject({
  full: z.boolean().optional(),
  fresh: z.boolean().optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const AccountMcpConnectionListRowSchema =
  AccountMcpConnectionSummarySchema.extend({
    routeId: AccountMcpConnectionSchema.shape.routeId.optional(),
    enabledTools: AccountMcpConnectionSchema.shape.enabledTools.optional(),
  });

const { claims: ScopeClaims, storedClaims: StoredScopeClaims } =
  McpScopeAccountsListSchema.shape;

const McpAccountListResultSchema = z.strictObject({
  connections: z
    .array(AccountMcpConnectionListRowSchema)
    .max(MCP_ACCOUNT_REPLY_LIMITS.connections),
  scopeAccounts: McpScopeAccountsListSchema.extend({
    claims: ScopeClaims.max(MCP_ACCOUNT_REPLY_LIMITS.connections),
    storedClaims: StoredScopeClaims.unwrap()
      .max(MCP_ACCOUNT_REPLY_LIMITS.connections)
      .optional(),
  }).optional(),
  fetchedAt: z.number().int().nonnegative().optional(),
});
export type McpAccountListResult = z.output<typeof McpAccountListResultSchema>;

const ACCOUNT_ERROR = inherentOperationErrorSchema([...ACCOUNT_ERROR_CODES]);

export const CORE_CATALOG_MCP_ACCOUNT_COPY_CODES = [
  'core.catalog.mcpAccount.secretSlotRefused',
  'core.catalog.mcpAccount.invalidHeaders',
  'core.catalog.mcpAccount.oauthClientRequired',
  'core.catalog.mcpAccount.connectRefused',
  'core.catalog.mcpAccount.connectionLimitReached',
  'core.catalog.mcpAccount.busy',
] as const;

const McpAccountLoginSchema = z.strictObject({
  authorizationUrl: z
    .string()
    .max(MCP_ACCOUNT_AUTHORIZATION_URL_MAX_CHARS)
    .refine((value) => {
      try {
        return new URL(value).protocol === 'https:';
      } catch {
        return false;
      }
    }, 'Use an https URL.'),
  signInPath: z
    .string()
    .max(1024)
    .refine(isAccountMcpSignInPath, 'Use the cloud sign-in path.')
    .optional(),
});
const DaemonMcpAccountConnectResultSchema = z.union([
  z.strictObject({ connection: McpAccountConnectionSummarySchema }),
  McpAccountLoginSchema,
]);
const McpAccountCopyDeviceServerResultSchema = z.union([
  z.strictObject({ connection: AccountMcpConnectionSchema }),
  ...DaemonMcpAccountConnectResultSchema.options,
]);
export type McpAccountCopyDeviceServerResult = z.output<
  typeof McpAccountCopyDeviceServerResultSchema
>;

function accountQuery<Params extends z.ZodType, Result extends z.ZodType>(
  params: Params,
  result: Result,
  error: z.ZodType<CanopyErrorPayload> = ACCOUNT_ERROR,
  version = 1,
): CanopyQueryDefinition<
  'core',
  'catalog',
  readonly [typeof CATALOG_GRANTS.mcpAccountRead],
  Params,
  Result
> {
  return defineCanopyQuery({
    plane: 'core',
    domain: 'catalog',
    version,
    placement: 'core-only',
    idempotency: 'inherent',
    requiredGrants: [CATALOG_GRANTS.mcpAccountRead],
    params,
    result,
    error,
  });
}

function accountInstruction<Params extends z.ZodType, Result extends z.ZodType>(
  params: Params,
  result: Result,
  error: z.ZodType<CanopyErrorPayload> = ACCOUNT_ERROR,
  version = 1,
): CanopyInstructionDefinition<
  'core',
  'catalog',
  readonly [typeof CATALOG_GRANTS.mcpAccountWrite],
  Params,
  Result
> {
  return defineCanopyInstruction({
    plane: 'core',
    domain: 'catalog',
    version,
    placement: 'core-only',
    idempotency: 'none',
    requiredGrants: [CATALOG_GRANTS.mcpAccountWrite],
    params,
    result,
    error,
  });
}

export const CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.mcpAccount.get': accountQuery(
      McpAccountGetParamsSchema,
      AccountMcpConnectionSchema,
      inherentOperationErrorSchema([
        ...ACCOUNT_ERROR_CODES,
        'core.catalog.mcpAccount.notFound',
      ]),
    ),
    'core.catalog.mcpAccount.tools.listUpstream': accountQuery(
      McpAccountIdParamsSchema,
      McpAccountToolsListUpstreamResultSchema,
      inherentOperationErrorSchema([
        ...ACCOUNT_ERROR_CODES,
        'core.catalog.mcpAccount.reauthRequired',
      ]),
    ),
    'core.catalog.mcpAccount.list': accountQuery(
      McpAccountListParamsSchema,
      McpAccountListResultSchema,
      ACCOUNT_ERROR,
      2,
    ),
  });

const DaemonMcpAccountConnectParamsSchema =
  McpAccountConnectParamsSchema.safeExtend({
    oauthClient: McpAccountConnectParamsSchema.shape.oauthClient
      .unwrap()
      .extend({
        tokenEndpoint: McpAccountConnectParamsSchema.shape.endpointUrl,
      })
      .optional(),
  }).refine(
    ({
      fromDeviceServer,
      expectedAccountId,
      serverKey,
      endpointUrl,
      bearerToken,
      oauthClient,
    }) =>
      fromDeviceServer === undefined &&
      expectedAccountId === undefined &&
      (serverKey === undefined ||
        bearerToken === undefined ||
        endpointUrl !== undefined) &&
      (oauthClient?.clientSecret === undefined
        ? oauthClient?.tokenEndpoint === undefined
        : serverKey !== undefined &&
          endpointUrl !== undefined &&
          oauthClient.tokenEndpoint !== undefined),
  );
export type DaemonMcpAccountConnectParams = z.output<
  typeof DaemonMcpAccountConnectParamsSchema
>;

export type DaemonMcpAccountConnectResult = z.output<
  typeof DaemonMcpAccountConnectResultSchema
>;

export const CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.mcpAccount.connect': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.mcpAccountWrite],
      params: DaemonMcpAccountConnectParamsSchema,
      result: DaemonMcpAccountConnectResultSchema,
      error: keyedOperationErrorSchema([
        ...ACCOUNT_ERROR_CODES,
        ...CORE_CATALOG_MCP_ACCOUNT_COPY_CODES,
        'core.catalog.mcpAccount.invalidUrl',
        'core.catalog.mcpAccount.keyReused',
      ]),
    }),
    'core.catalog.mcpAccount.copyDeviceServer': accountInstruction(
      McpAccountCopyDeviceServerParamsSchema.extend({
        revision: z.literal(MCP_ACCOUNT_COPY_SUMMARY_REVISION).optional(),
      }),
      McpAccountCopyDeviceServerResultSchema,
      inherentOperationErrorSchema([
        ...ACCOUNT_ERROR_CODES,
        ...CORE_CATALOG_MCP_ACCOUNT_COPY_CODES,
      ]),
      2,
    ),
    'core.catalog.mcpAccount.remove': accountInstruction(
      McpAccountRemoveParamsSchema,
      McpAccountRemoveResultSchema,
    ),
    'core.catalog.mcpAccount.disconnect': accountInstruction(
      McpAccountIdParamsSchema,
      z.strictObject({}),
    ),
    'core.catalog.mcpAccount.setEnabled': accountInstruction(
      McpAccountIdParamsSchema.extend({ enabled: z.boolean() }),
      AccountMcpConnectionSchema,
      inherentOperationErrorSchema([
        ...ACCOUNT_ERROR_CODES,
        'core.catalog.mcpAccount.notFound',
      ]),
    ),
    'core.catalog.mcpAccount.reauth.report': accountInstruction(
      McpAccountReauthReportParamsSchema,
      z.strictObject({}),
    ),
    'core.catalog.mcpAccount.tools.set': accountInstruction(
      McpAccountToolsSetParamsSchema,
      AccountMcpConnectionSchema,
    ),
  });
