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

/** Removal discovery and inspection, served by core-daemon (CAN-9911 T15a). */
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
      // Revision 2 only: the daemon's per-inspection commitment. The daemon
      // keeps it for one-use revalidation by force (CAN-10223); main strips it
      // before projecting the result.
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

/** One error contract for force and its confirm step: never replayed. */
const forcedRemovalErrorSchema = CanopyErrorPayloadSchema.extend({
  code: z.literal('core.catalog.mcpServer.removalUnavailable').optional(),
  retry: z.strictObject({ kind: z.literal('never') }),
});

/**
 * `details` of a `removalUnavailable` refusal because the core holds
 * preference saves (CAN-9911). In `details`, not a code of its own: a client
 * from an earlier build answers an undeclared code as `internal`.
 */
export function mcpRemovalSavesHeldDetails(cause: McpRemovalSavesHeldCause): {
  reason: typeof CONFIG_DOCUMENT_WRITES_HELD_REASON;
  cause: McpRemovalSavesHeldCause;
} {
  return { reason: CONFIG_DOCUMENT_WRITES_HELD_REASON, cause };
}

/**
 * Why `payload` says saves are held, or undefined for any other refusal. A
 * cause this build doesn't know reads as `starting`, which claims the least.
 */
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
      // An inspection token is single-use. Resume only with the durable recovery
      // id (or inspect again after a lost reply), never blind transport replay.
      idempotency: 'none',
      requiredGrants: [MCP_REMOVAL_GRANT],
      params: ForceMcpRemovalRequestSchema.safeExtend({
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: ForceMcpRemovalResultSchema,
      error: forcedRemovalErrorSchema,
    }),
  });

/**
 * Served only by core-daemon, never by a desktop dispatcher or an interface
 * principal (CAN-10223): the confirm step of `removal.force` after the
 * credential owner cleared the server's sign-ins. It folds back into force
 * once the daemon holds the MCP OAuth tokens (CAN-10239).
 */
export const CORE_CATALOG_MCP_REMOVAL_DAEMON_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.mcpServer.removal.confirmCredentials':
      defineCanopyInstruction({
        plane: 'core',
        domain: 'catalog',
        version: 1,
        placement: 'core-only',
        // Idempotent on the durable receipt, but a lost reply is resumed by
        // the caller with the same recovery id, never by transport replay.
        idempotency: 'none',
        requiredGrants: [MCP_REMOVAL_GRANT],
        params: ConfirmMcpRemovalCredentialsRequestSchema.safeExtend({
          _meta: CanopyQueryRequestMetadataSchema.optional(),
        }),
        result: ForceMcpRemovalResultSchema,
        error: forcedRemovalErrorSchema,
      }),
  });
