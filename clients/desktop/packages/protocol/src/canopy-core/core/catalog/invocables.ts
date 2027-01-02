import { z } from 'zod';

import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../../errors';
import { CoreWorkspacePluginSelectionsSchema } from '../workspace/guarded-commands';
import { CoreCloudRecordSchema } from '../workspace/reads';
import { CATALOG_GRANTS } from './operations';

const id = z.string().min(1).max(512);

const modelDefinitionId = id.optional();

export const CatalogInvocablesListParamsSchema = z.union([
  z.strictObject({ chatId: id, modelDefinitionId }),
  z.strictObject({
    workspaceId: id,
    modelDefinitionId,
    pluginSelections: CoreWorkspacePluginSelectionsSchema.optional(),
  }),
]);

const CatalogInvocableEnableRefSchema = z.union([
  z.strictObject({ sourceId: id, skillName: id }),
  z.strictObject({ marketplaceId: id, pluginName: id }),
]);

export const CatalogInvocableRowSchema = z.object({
  name: z.string().min(1),
  pluginName: z.string().optional(),
  memberName: z.string().optional(),
  description: z.string(),
  insertText: z.string(),
  unavailableReason: z.string().optional(),
  enableRef: CatalogInvocableEnableRefSchema.optional(),
});

export const CatalogInvocablesListResultSchema = z.object({
  rows: z.array(CatalogInvocableRowSchema),
  defaultPluginSelections: CoreCloudRecordSchema.nullable().optional(),
});

export const CatalogInvocablesListErrorSchema = CanopyErrorPayloadSchema.extend(
  {
    code: z.never().optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  },
);

export const CORE_CATALOG_INVOCABLE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.invocables.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogInvocablesListParamsSchema,
      result: CatalogInvocablesListResultSchema,
      error: CatalogInvocablesListErrorSchema,
    }),
  });

export type CatalogInvocablesListParams = z.infer<
  typeof CatalogInvocablesListParamsSchema
>;
export type CatalogInvocableRow = z.infer<typeof CatalogInvocableRowSchema>;
