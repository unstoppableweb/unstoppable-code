import { z } from 'zod';
import {
  McpRemovalCandidatesRequestSchema,
  McpRemovalCandidatesResultSchema,
  ForceMcpRemovalRequestSchema,
  ForceMcpRemovalResultSchema,
  InspectMcpRemovalRequestSchema,
  InspectMcpRemovalResultSchema,
} from '../../../mcp-removal';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { CanopyErrorPayloadSchema } from '../../errors';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

/** Deliberately stronger than catalog.write: ordinary deletion cannot escalate. */
export const MCP_REMOVAL_GRANT = 'core.catalog.mcpServer.forceRemove' as const;

/**
 * Minor schema revision 2 of `core.catalog.mcpServer.removal.inspect`
 * (protocol rule 5): a caller that sends `revision: 2` may receive `statePin`.
 * Without it the result is the exact version-1 shape. Main sends it only to a
 * daemon that advertises the revision.
 */
export const CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION = 2;
export const CORE_CATALOG_MCP_REMOVAL_SCHEMA_REVISIONS: Readonly<
  Record<string, number>
> = {
  'core.catalog.mcpServer.removal.inspect':
    CORE_CATALOG_MCP_REMOVAL_INSPECT_PIN_REVISION,
};

/** Only queries run on the daemon. Force still requires the desktop OAuth owner. */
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
      // Revision 2 only: the daemon's per-inspection commitment. Main retains
      // it for one-use revalidation and strips it before projecting the result.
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

export const CORE_CATALOG_MCP_REMOVAL_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.removal.force': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      // An inspection token is single-use. Resume only with the durable recovery
      // id (or inspect again after a lost reply), never blind transport replay.
      idempotency: 'none',
      requiredGrants: [MCP_REMOVAL_GRANT],
      params: ForceMcpRemovalRequestSchema.safeExtend({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: ForceMcpRemovalResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.literal('core.catalog.mcpServer.removalUnavailable').optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
  });
