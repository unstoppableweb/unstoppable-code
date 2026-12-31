import { z } from 'zod';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';

const IdSchema = z.string().min(1).max(512);
const UuidSchema = z.uuid();
const PinnedRevisionSchema = z
  .string()
  .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const DateTimeSchema = z.iso.datetime({ offset: true });

const NamedSchema = z.strictObject({
  id: IdSchema,
  name: z.string().nullable(),
});

export const CatalogMarketplaceOwnerSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('system') }),
  NamedSchema.extend({ type: z.literal('user') }),
  NamedSchema.extend({ type: z.literal('team'), organization: NamedSchema }),
  NamedSchema.extend({ type: z.literal('organization') }),
]);

export const CatalogMarketplaceSourceSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('github'),
    owner: z.string().min(1),
    repo: z.string().min(1),
    ref: z.string().nullable(),
    skill: z.string().nullable(),
  }),
  z.strictObject({ type: z.literal('url'), url: z.string().min(1) }),
  z.strictObject({ type: z.literal('desktop'), deviceLabel: z.string() }),
  z.strictObject({ type: z.literal('other') }),
]);

export const CatalogMarketplacePluginSchema = z.strictObject({
  pluginKey: z.string().min(1),
  name: z.string(),
  description: z.string(),
  version: z.string().nullable(),
  author: z.string().nullable(),
  categories: z.array(z.string()),
  syncError: z.string().nullable(),
  hooksStripped: z.boolean(),
  mcpOnly: z.boolean(),
  sourceUrl: z.string().nullable(),
  license: z.string().nullable(),
});

export const CatalogMarketplaceSchema = z.strictObject({
  marketplaceId: IdSchema,
  displayName: z.string(),
  owner: CatalogMarketplaceOwnerSchema,
  source: CatalogMarketplaceSourceSchema,
  pinnedRevision: z.string().nullable(),
  syncStatus: z.enum(['pending', 'synced', 'error']),
  lastSyncAt: DateTimeSchema.nullable(),
  lastSyncError: z.string().nullable(),
  plugins: z.array(CatalogMarketplacePluginSchema),
  actions: z.strictObject({ update: z.boolean(), remove: z.boolean() }),
});
export type CatalogMarketplace = z.output<typeof CatalogMarketplaceSchema>;

const DiffSchema = z.strictObject({
  added: z.array(z.string()),
  removed: z.array(z.string()),
  changed: z.array(z.string()),
});

export const CatalogMarketplaceSyncPluginSchema = z.strictObject({
  pluginKey: z.string().min(1),
  name: z.string(),
  description: z.string(),
  syncError: z.string().nullable(),
  hooksStripped: z.boolean(),
  mcpOnly: z.boolean(),
  sourceUrl: z.string().nullable(),
  license: z.string().nullable(),
  securityAudit: z
    .strictObject({
      level: z.enum(['safe', 'low', 'medium', 'high', 'critical', 'unknown']),
      socketAlerts: z.number().int().min(0).nullable(),
    })
    .nullable()
    .optional(),
});

export const CatalogMarketplaceSyncSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.enum(['preview', 'applied', 'revision-mismatch']),
    applied: z.boolean(),
    revision: z.string().min(1),
    diff: DiffSchema,
    plugins: z.array(CatalogMarketplaceSyncPluginSchema),
    syncGeneration: z.number().int().min(0),
  }),
  z.strictObject({
    status: z.literal('failed'),
    syncError: z.string(),
    syncGeneration: z.number().int().min(0),
  }),
]);
export type CatalogMarketplaceSync = z.output<
  typeof CatalogMarketplaceSyncSchema
>;

export const CatalogMarketplaceListParamsSchema = z.strictObject({
  scope: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('personal') }),
      z.strictObject({
        kind: z.literal('organization'),
        organizationId: UuidSchema,
      }),
    ])
    .optional(),
});

export const CatalogMarketplaceListResultSchema = z.strictObject({
  marketplaces: z.array(CatalogMarketplaceSchema),
});

export const CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION = 2;

export const CatalogMarketplaceSyncParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  mode: z.enum(['preview', 'apply']),
  expectedRevision: PinnedRevisionSchema.nullable(),
  revision: z.literal(CORE_CATALOG_MARKETPLACE_SYNC_SCHEMA_REVISION).optional(),
});

export const CatalogMarketplaceDeleteParamsSchema = z.strictObject({
  marketplaceId: IdSchema,
  staged: z.boolean(),
  expectedSyncGeneration: z.number().int().min(0).nullable(),
});

export const CatalogMarketplaceAddParamsSchema = z.strictObject({
  source: z.string().min(1).max(2048),
});

export const CatalogMarketplaceAddResultSchema = z.strictObject({
  created: z.boolean(),
  marketplace: CatalogMarketplaceSchema.nullable(),
  sync: CatalogMarketplaceSyncSchema,
});

export const CatalogMarketplaceDeleteResultSchema = z.strictObject({
  marketplaceId: IdSchema,
  deleted: z.boolean(),
});

export const CORE_CATALOG_MARKETPLACE_CODES = {
  list: ['core.catalog.marketplaceInvalid'],
  add: [
    'core.catalog.marketplaceInvalid',
    'core.catalog.marketplaceNotFound',
    'core.catalog.marketplaceSyncFailed',
  ],
  sync: [
    'core.catalog.marketplaceNotFound',
    'core.catalog.marketplaceForbidden',
    'core.catalog.marketplaceSyncFailed',
  ],
  delete: [
    'core.catalog.marketplaceNotFound',
    'core.catalog.marketplaceForbidden',
  ],
} as const;

export const CORE_CATALOG_MARKETPLACE_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.catalog.marketplace.list': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read],
      params: CatalogMarketplaceListParamsSchema,
      result: CatalogMarketplaceListResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MARKETPLACE_CODES.list),
    }),
  });

export const CORE_CATALOG_MARKETPLACE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.marketplace.sync': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMarketplaceSyncParamsSchema,
      result: CatalogMarketplaceSyncSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MARKETPLACE_CODES.sync),
    }),
    'core.catalog.marketplace.add': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMarketplaceAddParamsSchema,
      result: CatalogMarketplaceAddResultSchema,
      error: inherentOperationErrorSchema(CORE_CATALOG_MARKETPLACE_CODES.add),
    }),
    'core.catalog.marketplace.delete': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.write],
      params: CatalogMarketplaceDeleteParamsSchema,
      result: CatalogMarketplaceDeleteResultSchema,
      error: inherentOperationErrorSchema(
        CORE_CATALOG_MARKETPLACE_CODES.delete,
      ),
    }),
  });
