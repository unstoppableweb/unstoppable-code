import { z } from 'zod';

import { CanopyRequestMetadataSchema } from '../../common';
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
  MCP_SCOPE_CLAIM_EXCLUSIONS_MAX,
  McpScopeFillSchema,
} from './mcp-scope-accounts';
import { CORE_INTEGRATION_GRANTS } from './operations';

const { claimId: UuidSchema, scopeKey: ScopeKeySchema } =
  McpScopeFillSchema.shape;

export { MCP_SCOPE_CLAIM_EXCLUSIONS_MAX } from './mcp-scope-accounts';

export const McpAccountClaimScopeParamsSchema = z
  .strictObject({
    connectionId: UuidSchema,
    scopeKey: ScopeKeySchema,
    claimId: UuidSchema,
    expectedClaimId: UuidSchema.nullable(),
    excludedProjectIds: z
      .array(UuidSchema)
      .max(MCP_SCOPE_CLAIM_EXCLUSIONS_MAX)
      .optional(),
    _meta: CanopyRequestMetadataSchema.extend({
      idempotencyKey: z.string().min(1).max(512),
    }),
  })
  .refine((params) => params.claimId !== params.expectedClaimId, {
    message: 'Use a new claim id.',
  });
export type McpAccountClaimScopeParams = z.output<
  typeof McpAccountClaimScopeParamsSchema
>;

export const McpAccountClaimScopeResultSchema = z.strictObject({
  connectionId: UuidSchema,
  scopeKey: ScopeKeySchema,
  claimId: UuidSchema,
});

export const McpAccountReleaseScopeParamsSchema = z.strictObject({
  serverKey: z.string().min(1).max(256),
  scopeKey: ScopeKeySchema,
  claimId: UuidSchema,
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: z.string().min(1).max(512),
  }),
});
export type McpAccountReleaseScopeParams = z.output<
  typeof McpAccountReleaseScopeParamsSchema
>;

export const McpAccountReleaseScopeResultSchema = z.strictObject({
  serverKey: z.string(),
  scopeKey: ScopeKeySchema,
  claimId: UuidSchema,
});

export const CORE_INTEGRATION_MCP_ACCOUNT_CLAIM_SCOPE_CODES = [
  'core.integration.mcpAccount.notFound',
  'core.integration.mcpAccount.accountUnusable',
  'core.integration.mcpAccount.scopeUnavailable',
  'core.integration.mcpAccount.projectNotInScope',
  'core.integration.mcpAccount.scopeChanged',
] as const;

export const CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.integration.mcpAccount.claimScope': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: McpAccountClaimScopeParamsSchema,
      result: McpAccountClaimScopeResultSchema,
      error: keyedOperationErrorSchema(
        CORE_INTEGRATION_MCP_ACCOUNT_CLAIM_SCOPE_CODES,
      ),
    }),
    'core.integration.mcpAccount.releaseScope': defineCanopyInstruction({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CORE_INTEGRATION_GRANTS.write],
      params: McpAccountReleaseScopeParamsSchema,
      result: McpAccountReleaseScopeResultSchema,
      error: keyedOperationErrorSchema([
        'core.integration.mcpAccount.scopeChanged',
      ]),
    }),
  });

export const McpAccountScopeProjectsParamsSchema = z.strictObject({
  serverKey: z.string().min(1).max(256),
  scopeKey: ScopeKeySchema,
});

export const McpAccountScopeProjectsResultSchema = z.strictObject({
  claim: z
    .strictObject({
      claimId: UuidSchema,
      scopeKey: ScopeKeySchema,
      serverKey: z.string(),
      connectionId: UuidSchema,
      configId: z.string(),
      usable: z.boolean(),
    })
    .nullable(),
  liveConnectionIds: z.array(UuidSchema),
  projects: z.array(
    z.strictObject({
      projectId: UuidSchema,
      storedFill: McpScopeFillSchema.nullable(),
      sharedChat: z.boolean(),
    }),
  ),
});
export type McpAccountScopeProjectsResult = z.output<
  typeof McpAccountScopeProjectsResultSchema
>;

export const CORE_INTEGRATION_MCP_SCOPE_ACCOUNT_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.integration.mcpAccount.scopeProjects': defineCanopyQuery({
      plane: 'core',
      domain: 'integration',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CORE_INTEGRATION_GRANTS.read],
      params: McpAccountScopeProjectsParamsSchema,
      result: McpAccountScopeProjectsResultSchema,
      error: inherentOperationErrorSchema([
        'core.integration.mcpAccount.scopeUnavailable',
      ]),
    }),
  });
