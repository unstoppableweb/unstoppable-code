import { z } from 'zod';

import {
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
import { CanopyJsonValueSchema } from '../../errors';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  OperationKindSchema,
  OperationStatusSchema,
} from '../operation/schemas';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';
import {
  CatalogSnapshotGetErrorSchema,
  CatalogSnapshotGetParamsSchema,
  CatalogSnapshotGetResultSchema,
} from './snapshot';

export const CATALOG_GRANTS = {
  read: 'core.catalog.read',
  write: 'core.catalog.write',
  /**
   * Narrow write grant for the three daemon-served MCP account mutations
   * (`remove`, `disconnect`, `tools.set`). Kept apart from `core.catalog.write`
   * so the launching desktop's proven peer receives only those three writes on
   * the daemon, never broader catalog mutations (CAN-9911 S12).
   */
  mcpAccountWrite: 'core.catalog.mcpAccount.write',
  /**
   * Narrow read grant for the three daemon-served MCP account reads (`get`,
   * `list`, `tools.listUpstream`). They run under the daemon's cloud
   * credential, so only the launching desktop's proven non-window peer holds
   * it; `core.catalog.read` alone never reaches them (CAN-9911 S12).
   */
  mcpAccountRead: 'core.catalog.mcpAccount.read',
} as const;

const IdSchema = z.string().min(1).max(512);

const SELECTION_CODES = [
  'core.catalog.selection.invalidState',
  'core.catalog.selection.revisionConflict',
  'core.catalog.selection.notFound',
] as const;

export const CatalogSelectionGetParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  targetId: z.string().nullable().optional(),
});

export const CatalogSelectionGetResultSchema = z
  .object({
    /**
     * An opaque tag. A chat's changes whenever its selection, its capability
     * state counter or its workspace defaults' counter does; compare it for
     * equality only, never order by it.
     */
    revision: z.number().int().min(0),
    selectedItemIds: z.array(IdSchema),
    unavailableItemIds: z.array(IdSchema),
    /**
     * A chat's: the stamp of the project defaults `selectedItemIds` was
     * worked out from. A save naming it (`chat.patch_tab_settings`
     * `basedOnDefaultsRevision`) is refused once they changed (CAN-9977).
     */
    defaultsRevision: z.string().min(1).max(64).optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogSelectionGetErrorSchema =
  inherentOperationErrorSchema(SELECTION_CODES);

export const CatalogSelectionUpdateParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  /** The revision the caller read; any other refuses the write. */
  expectedRevision: z.number().int().min(0),
  selectedItemIds: z.array(IdSchema).max(1024),
  targetId: z.string().nullable().optional(),
  _meta: CanopyRequestMetadataSchema.extend({
    idempotencyKey: IdSchema,
  }),
});

/** The worker materialization a selection change scheduled. */
const CatalogMaterializationOperationSchema = z
  .object({
    operationId: IdSchema,
    kind: OperationKindSchema,
    status: OperationStatusSchema,
    authorityId: z.string().max(512).nullable().optional(),
    executionTargetId: z.string().max(512).nullable().optional(),
    runtimeDelegationId: z.string().max(512).nullable().optional(),
    parentOperationId: z.string().max(512).nullable().optional(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogSelectionUpdateResultSchema = z
  .object({
    revision: z.number().int().min(0),
    selectedItemIds: z.array(IdSchema),
    /** Null while no materialization is scheduled. */
    materializationOperation: CatalogMaterializationOperationSchema.nullable(),
  })
  .catchall(CanopyJsonValueSchema);

export const CatalogSelectionUpdateErrorSchema =
  keyedOperationErrorSchema(SELECTION_CODES);

/** The catalog write the web core serves (CAN-4161); outside the registries too. */
export const CORE_CATALOG_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.selection.update': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'keyed',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogSelectionUpdateParamsSchema,
      result: CatalogSelectionUpdateResultSchema,
      error: CatalogSelectionUpdateErrorSchema,
    }),
  });

/**
 * Catalog reads. Kept out of `CORE_QUERY_DEFINITIONS`: the desktop dispatcher
 * requires a handler for every definition there, and only the web core serves
 * these so far (CAN-4161).
 */
export const CORE_CATALOG_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.catalog.snapshot.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSnapshotGetParamsSchema,
      result: CatalogSnapshotGetResultSchema,
      error: CatalogSnapshotGetErrorSchema,
    }),
    'core.catalog.selection.get': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogSelectionGetParamsSchema,
      result: CatalogSelectionGetResultSchema,
      error: CatalogSelectionGetErrorSchema,
    }),
  },
);
