import { z } from 'zod';
import {
  ConfirmMcpRemovalCredentialsRequestSchema,
  McpRemovalCandidatesRequestSchema,
  McpRemovalCandidatesResultSchema,
  ForceMcpRemovalRequestSchema,
  ForceMcpRemovalResultSchema,
  InspectMcpRemovalRequestSchema,
  InspectMcpRemovalResultSchema,
  McpRemovalSavesHeldCauseSchema,
  type McpRemovalSavesHeldCause,
} from '../../../mcp-removal';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  type CanopyErrorPayload,
} from '../../errors';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { CONFIG_DOCUMENT_WRITES_HELD_REASON } from '../config/document';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

export const MCP_REMOVAL_GRANT = 'core.catalog.mcpServer.forceRemove' as const;

export const CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION = 2;
export const CORE_CATALOG_MCP_REMOVAL_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.mcpServer.removal.inspect':
    CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION,
};

export const CORE_CATALOG_MCP_REMOVAL_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.mcpServer.removal.candidates': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: McpRemovalCandidatesRequestSchema.extend({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: McpRemovalCandidatesResultSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.mcpServer.inspectionUnavailable',
      ]),
    }),
    'core.catalog.mcpServer.removal.inspect': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: InspectMcpRemovalRequestSchema.extend({
        revision: z
          .literal(CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION)
          .optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: InspectMcpRemovalResultSchema.extend({
        statePin: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      }),
      error: inherentOperationErrorSchema([
        'core.catalog.mcpServer.inspectionUnavailable',
      ]),
    }),
  });

const forcedRemovalErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.literal('core.catalog.mcpServer.removalUnavailable').optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

export function mcpRemovalSavesHeldDetails(cause: McpRemovalSavesHeldCause): {
  reason: typeof CONFIG_DOCUMENT_WRITES_HELD_REASON;
  cause: McpRemovalSavesHeldCause;
} {
  return { reason: CONFIG_DOCUMENT_WRITES_HELD_REASON, cause };
}

export function readMcpRemovalSavesHeld(
  payload: CanopyErrorPayload,
): McpRemovalSavesHeldCause | undefined {
  const { code, details } = payload;
  if (
    code !== 'core.catalog.mcpServer.removalUnavailable' ||
    typeof details !== 'object' ||
    details === null ||
    Array.isArray(details) ||
    Reflect.get(details, 'reason') !== CONFIG_DOCUMENT_WRITES_HELD_REASON
  )
    return undefined;
  const cause = McpRemovalSavesHeldCauseSchema.safeParse(
    Reflect.get(details, 'cause'),
  );
  return cause.success ? cause.data : 'starting';
}

export const CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.removal.force': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [MCP_REMOVAL_GRANT],
      params: ForceMcpRemovalRequestSchema.safeExtend({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: ForceMcpRemovalResultSchema,
      error: forcedRemovalErrorSchema,
    }),
  });

export const CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.removal.confirmCredentials':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'catalog',
        version: 1,
        placement: 'core-only',
        idempotency: 'none',
        requiredGrants: [MCP_REMOVAL_GRANT],
        params: ConfirmMcpRemovalCredentialsRequestSchema.safeExtend({
          _meta: CanopyQueryRequestMetadataSchema.optional(),
        }),
        result: ForceMcpRemovalResultSchema,
        error: forcedRemovalErrorSchema,
      }),
  });
