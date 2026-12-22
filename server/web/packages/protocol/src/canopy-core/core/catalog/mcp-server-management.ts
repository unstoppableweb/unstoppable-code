import { z } from 'zod';
import {
  ACCOUNT_MCP_LABEL_MAX_LENGTH,
  isAccountMcpSignInPath,
} from '../../../mcp-servers';
import { boundedRecord } from '../../bounded-record';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  MCP_SCOPE_CLAIM_EXCLUSIONS_MAX,
  McpScopeFillSchema,
} from '../integration/mcp-scope-accounts';
import { CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS } from './mcp-account-ops';
import { CoreWorkspaceRecordsWorkspaceIdSchema as projectId } from '../workspaceRecords/registry';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

const meta = { _meta: CanopyQueryRequestMetadataSchema.optional() };

const id = z.string().min(1).max(256);

const https = z
  .string()
  .max(4096)
  .url()
  .refine((value) => {
    const url = URL.parse(value);
    return url?.protocol === 'https:' && !url.username && !url.password;
  });
const secret = z.string().min(1).max(16384).meta({ writeOnly: true });
const headers = boundedRecord(
  z.record(
    z.string().min(1).max(256),
    z.string().max(16384).meta({ writeOnly: true }),
  ),
  64,
);
const label = z.string().trim().min(1).max(ACCOUNT_MCP_LABEL_MAX_LENGTH);
const displayName = z.string().trim().min(1).max(120);

export const McpServerAccountStartSchema = z
  .strictObject({
    serverKey: id.optional(),
    customUrl: https.optional(),
    endpointUrl: https.optional(),
    displayName: displayName.optional(),
    configId: z.string().regex(/^[a-zA-Z0-9._-]{1,128}$/),
    headers: headers.optional(),
    bearerToken: secret.optional(),
    oauthClient: z
      .strictObject({
        clientId: z.string().trim().min(1).max(4096),
        clientSecret: secret.optional(),
      })
      .optional(),
    label: label.optional(),
    ...meta,
  })
  .refine(
    (value) =>
      Boolean(value.serverKey) !== Boolean(value.customUrl) &&
      !(value.bearerToken && value.oauthClient) &&
      (value.serverKey
        ? !value.displayName && !value.headers
        : !value.endpointUrl),
  );
export const McpServerAccountEditSchema = z
  .strictObject({
    displayName: displayName.optional(),
    customUrl: https.optional(),
    headers: headers.optional(),
    bearerToken: secret.nullable().optional(),
    enabled: z.boolean().optional(),
    label: label.nullable().optional(),
    isDefault: z.literal(true).optional(),
  })
  .refine((value) => Object.values(value).some((v) => v !== undefined));
export const McpServerAccountUpdateSchema = z.strictObject({
  id: id.regex(/^[a-zA-Z0-9_-]+$/),
  change: McpServerAccountEditSchema,
  ...meta,
});
const connection = CORE_CATALOG_MCP_ACCOUNT_QUERY_DEFINITIONS[
  'core.catalog.mcpAccount.get'
].result.omit({ lastError: true });
const refused = z.strictObject({
  error: z.strictObject({
    code: z.enum([
      'account-changed',
      'invalid-url',
      'invalid-headers',
      'edit-unavailable',
      'connection-limit-reached',
      'connect-refused',
      'oauth-client-required',
    ]),
    header: z.string().min(1).max(256).optional(),
    serverCode: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,128}$/)
      .optional(),
    desktopSignIn: z.boolean().optional(),
    clientSetup: z
      .strictObject({
        redirectUri: z.string().max(4096),
        issuer: z.string().max(4096),
        clientSecretRequired: z.boolean(),
        clientSecretAccepted: z.boolean(),
        docsUrl: z.string().max(4096).optional(),
        registrationRefused: z.boolean().optional(),
      })
      .optional(),
  }),
});
export const McpServerAccountUpdateResultSchema = z.union([
  z.strictObject({ connection }),
  refused,
]);
export const McpServerAccountStartResultSchema = z.union([
  McpServerAccountUpdateResultSchema,
  z.strictObject({
    authorizationUrl: z
      .string()
      .max(8192)
      .refine((value) => {
        const url = URL.parse(value);
        return url?.protocol === 'https:' && !url.username && !url.password;
      }),
    signInPath: z.string().max(1024).refine(isAccountMcpSignInPath).optional(),
  }),
]);
export type McpServerAccountStart = z.output<
  typeof McpServerAccountStartSchema
>;
export type McpServerAccountUpdate = z.output<
  typeof McpServerAccountUpdateSchema
>;
export type McpServerAccountStartResult = z.output<
  typeof McpServerAccountStartResultSchema
>;
export type McpServerAccountUpdateResult = z.output<
  typeof McpServerAccountUpdateResultSchema
>;

const { scopeKey } = McpScopeFillSchema.shape;
const scope = { serverKey: id, scopeKey, ...meta };
export const McpServerScopeReadSchema = z.strictObject({
  ...scope,
  projectIds: z.array(projectId).max(20000),
});
export const McpServerScopeResultSchema = z.strictObject({
  projects: z
    .array(
      z.strictObject({
        projectId,
        storedFill: McpScopeFillSchema.optional(),
        otherChoice: z.boolean(),
        organization: z
          .strictObject({
            organizationId: id,
            projectId: id,
            instanceId: id,
            bindingGeneration: z.number().int().nonnegative(),
          })
          .optional(),
        unreadable: z.boolean().optional(),
      }),
    )
    .max(20000),
});

export type McpServerScopeRead = z.output<typeof McpServerScopeReadSchema>;
export type McpServerScopeResult = z.output<typeof McpServerScopeResultSchema>;
const exclusion = z.strictObject({
  ...scope,
  projectIds: z.array(projectId).min(1).max(MCP_SCOPE_CLAIM_EXCLUSIONS_MAX),
  claimId: McpScopeFillSchema.shape.claimId,
});
const stamps = z.strictObject({
  projects: z
    .array(
      z.strictObject({
        projectId,
        previous: McpScopeFillSchema.optional(),
        stamp: McpScopeFillSchema,
      }),
    )
    .max(MCP_SCOPE_CLAIM_EXCLUSIONS_MAX),
});
export type McpScopeExclusion = z.output<typeof exclusion>;
export type McpScopeExclusionResult = z.output<typeof stamps>;

// Only probe facts cross the peer session. No target URLs, headers, token
// revisions, document handles or callback addresses are accepted here.
const login = z.strictObject({
  probe: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('required') }),
    z.strictObject({ kind: z.literal('failed') }),
    z.strictObject({
      kind: z.literal('verified'),
      usedAuthorization: z.boolean(),
    }),
    z.strictObject({
      kind: z.literal('open'),
      needsAuth: z.boolean(),
      hasStoredToken: z.boolean(),
    }),
  ]),
  ...meta,
});
const loginResult = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('failed') }),
  z.strictObject({
    status: z.literal('completed'),
    completion: z.enum(['already_authorized', 'no_auth_required']).optional(),
  }),
  z.strictObject({
    status: z.literal('authorize'),
    state: z.string().regex(/^[A-Za-z0-9_-]{22}$/),
  }),
]);
export type McpOAuthLogin = z.output<typeof login>;
export type McpOAuthLoginResult = z.output<typeof loginResult>;

const error = inherentOperationErrorSchema([
  'core.catalog.mcpServer.managementRefused',
]);
export const CORE_MCP_MANAGEMENT_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.catalog.mcpServer.scopeProjects.exclusions': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.mcpAccountRead],
      params: exclusion,
      result: stamps,
      error,
    }),
    'core.catalog.mcpServer.scopeProjects.read': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.mcpAccountRead],
      params: McpServerScopeReadSchema,
      result: McpServerScopeResultSchema,
      error,
    }),
  },
);
export const CORE_MCP_MANAGEMENT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.oauthLogin.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_GRANTS.write],
      params: login,
      result: loginResult,
      error,
    }),
    'core.catalog.mcpServer.account.start': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_GRANTS.mcpAccountWrite],
      params: McpServerAccountStartSchema,
      result: McpServerAccountStartResultSchema,
      error,
    }),
    'core.catalog.mcpServer.account.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_GRANTS.mcpAccountWrite],
      params: McpServerAccountUpdateSchema,
      result: McpServerAccountUpdateResultSchema,
      error,
    }),
  });
