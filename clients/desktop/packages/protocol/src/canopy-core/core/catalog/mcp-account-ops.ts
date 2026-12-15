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
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';
import { CANOPY_JSON_ID_PATTERN } from '../../../canopy-json';

/**
 * Reply bounds (CAN-9911 S12): every daemon answer is capped on the wire so a
 * cloud reply the daemon passes on can never grow main's memory without limit.
 * Tool names follow `tools.set`'s own cap; a reply past a bound fails its
 * schema instead of reaching the renderer.
 */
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

/** Summary omits routeId and enabledTools (non-secret metadata). */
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

/** Error codes for account connection operations. */
const ACCOUNT_ERROR_CODES = [
  'core.catalog.mcpAccount.connectionFailed',
  'core.catalog.mcpAccount.accountUnavailable',
  // Pre-effect daemon declines (CAN-9911 S12): nothing reached the cloud, so
  // Electron main may run the operation in process.
  'core.catalog.mcpAccount.hostUnattached',
  'core.catalog.mcpAccount.notProvisioned',
  'core.catalog.mcpAccount.accountMismatch',
  // The cloud lacks mcp-connections-v1; no connections request was sent.
  'core.catalog.mcpAccount.capabilityUnavailable',
  // The daemon session ended after a write may have been sent; never replayed.
  'core.catalog.mcpAccount.daemonUnavailable',
  // A write reached the cloud but its result is unknown (lost reply, timeout,
  // gateway timeout, unreadable acknowledgement): never a failure or success,
  // and never retried blindly.
  'core.catalog.mcpAccount.outcomeUnknown',
] as const;

/**
 * MCP account connection id matching the core id alphabet
 * (`CANOPY_JSON_ID_PATTERN` / `validateId`). Rejects path dot segments
 * (`.`, `..`), slashes, percent-encoded traversal, and control characters
 * before the daemon interpolates `id` into cloud REST URLs.
 */
const McpAccountConnectionIdSchema = z
  .string()
  .min(1)
  .max(512)
  .regex(CANOPY_JSON_ID_PATTERN);

/** Params for the id-only ops (get, disconnect, tools.listUpstream). */
const McpAccountIdParamsSchema = z.strictObject({
  id: McpAccountConnectionIdSchema,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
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

const McpAccountListParamsSchema = z.strictObject({
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

const McpAccountListResultSchema = z.strictObject({
  connections: z
    .array(AccountMcpConnectionSummarySchema)
    .max(MCP_ACCOUNT_REPLY_LIMITS.connections),
});

const ACCOUNT_ERROR = inherentOperationErrorSchema([...ACCOUNT_ERROR_CODES]);

function accountQuery<Params extends z.ZodType, Result extends z.ZodType>(
  params: Params,
  result: Result,
  error: z.ZodType<CanopyErrorPayload> = ACCOUNT_ERROR,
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
    version: 1,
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
    version: 1,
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
      McpAccountIdParamsSchema,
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
    ),
  });

/**
 * The three daemon-served writes. Credential-bearing `start` and `update`,
 * account-bound `await`, and MCP reference rewriting are not core operations:
 * they stay Electron main IPC paths over its cloud credential context and
 * config writers (CAN-9911 S12).
 */
export const CORE_CATALOG_MCP_ACCOUNT_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpAccount.remove': accountInstruction(
      McpAccountRemoveParamsSchema,
      McpAccountRemoveResultSchema,
    ),
    'core.catalog.mcpAccount.disconnect': accountInstruction(
      McpAccountIdParamsSchema,
      z.strictObject({}),
    ),
    'core.catalog.mcpAccount.tools.set': accountInstruction(
      McpAccountToolsSetParamsSchema,
      AccountMcpConnectionSchema,
    ),
  });
