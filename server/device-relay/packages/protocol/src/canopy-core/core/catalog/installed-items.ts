import { z } from 'zod';
import {
  InstalledItemRefSchema,
  InstalledItemSnapshotSchema,
  InstalledItemStatusContextSchema,
  InstalledItemStatusSchema,
  InstalledItemTargetSchema,
} from '../../../installed-items';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import type { ChatTabPluginSelections } from '../../../plugins/selections';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  CANOPY_JSON_VALUE_SCHEMA_MARKER,
  CanopyErrorPayloadSchema,
  canopyJsonValueSchemaWithin,
} from '../../errors';
import { inherentOperationErrorSchema } from '../shared';
import { CatalogMcpServerDeleteScopeFenceSchema } from './mcp-server-schemas';
import { CATALOG_GRANTS } from './operations';
import { ORGANIZATION_LAYER_PEER_GRANT } from './organization-layer';

const id = z.string().min(1).max(2048);
const limit = 20_000;
const owner = SelectionRefOwnerSchema.optional();
const provider = z.strictObject({ marketplaceName: id.optional() });

const record = z.strictObject({
  ref: InstalledItemRefSchema,
  enabled: z.boolean(),
  removable: z.boolean(),
  reason: z.string().max(4096).optional(),
  listingName: id.optional(),
  claudeInstalled: z.boolean().optional(),
  claudeEnabled: z.boolean().optional(),
  codexInstalled: z.boolean().optional(),
  account: z
    .strictObject({
      serverKey: id,
      configId: id,
      kind: z.enum(['CURATED', 'CUSTOM']),
      status: z.enum([
        'PENDING',
        'CONNECTED',
        'REAUTH_REQUIRED',
        'DISCONNECTED',
      ]),
      isDefault: z.boolean().optional(),
    })
    .optional(),
});

const params = z.strictObject({
  context: InstalledItemStatusContextSchema.nullable(),
  records: z.array(record).max(limit),
  deviceServerIds: z.array(id).max(limit),
  marketplaces: z
    .array(
      z.strictObject({
        id,
        name: id.optional(),
        providerStatus: z
          .strictObject({
            claude: provider.optional(),
            codex: provider.optional(),
          })
          .optional(),
      }),
    )
    .max(limit),
  selections: z.strictObject({
    collectionIds: z.array(id).max(limit),
    pluginRefs: z
      .array(z.strictObject({ marketplaceId: id, pluginName: id, owner }))
      .max(limit),
    skillRefs: z
      .array(z.strictObject({ sourceId: id, skillName: id, owner }))
      .max(limit),
    mcpServerRefs: z
      .array(z.strictObject({ serverId: id, configId: id, owner }))
      .max(limit),
  }),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type InstalledItemStatusFacts = z.output<typeof params>;
export const CORE_CATALOG_INSTALLED_ITEM_QUERIES = defineCanopyQueryRegistry(
  'core',
  {
    'core.catalog.installedItems.listStatus': defineCanopyQuery({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: [CATALOG_GRANTS.read, ORGANIZATION_LAYER_PEER_GRANT],
      params,
      result: InstalledItemSnapshotSchema,
      error: inherentOperationErrorSchema([
        'core.catalog.installedItems.unavailable',
      ]),
    }),
  },
);

const parkedCodexPlugin = z.strictObject({
  key: z.string().min(1).max(4096),
  pluginId: id,
  pluginName: id,
  marketplacePath: z.string().max(4096).nullable(),
  remoteMarketplaceName: id.nullable(),
  version: id.optional(),
  state: z.enum(['parking', 'parked', 'restoring']),
  sourceDigest: id.optional(),
  marketplaceSourceDigest: id.optional(),
});
const selectionsJson = canopyJsonValueSchemaWithin(4 * 1024 * 1024);
const selections = z.custom<ChatTabPluginSelections>(
  (value) =>
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    selectionsJson.safeParse(value).success,
);
Object.defineProperty(selections, CANOPY_JSON_VALUE_SCHEMA_MARKER, {
  value: true,
});
const intent = z.strictObject({
  disabledInstalledItems: z.array(z.string().max(4096)).max(limit).optional(),
  globalPluginSelections: selections.optional(),
  parkedCodexPlugins: z.array(parkedCodexPlugin).max(limit).optional(),
});
export type InstalledItemStatusIntent = z.output<typeof intent>;

export const CORE_CATALOG_INSTALLED_ITEM_SET_STATUS_CODES = [
  'core.catalog.installedItems.unavailable',
  'core.catalog.installedItems.scopeChanged',
] as const;

export const CatalogInstalledItemSetStatusParamsSchema = z.strictObject({
  target: InstalledItemTargetSchema,
  status: InstalledItemStatusSchema,
  scopeFence: CatalogMcpServerDeleteScopeFenceSchema,
  expected: intent,
  next: intent,
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});
export type CatalogInstalledItemSetStatusParams = z.output<
  typeof CatalogInstalledItemSetStatusParamsSchema
>;
export const CatalogInstalledItemSetStatusResultSchema = z.union([
  z.strictObject({ outcome: z.literal('committed') }),
  z.strictObject({ outcome: z.literal('conflict'), current: intent }),
]);
export type CatalogInstalledItemSetStatusResult = z.output<
  typeof CatalogInstalledItemSetStatusResultSchema
>;

export const CORE_CATALOG_INSTALLED_ITEM_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.installedItems.setStatus': defineCanopyInstruction({
      plane: 'core',
      domain: 'catalog',
      version: 1,
      placement: 'core-only',
      idempotency: 'none',
      requiredGrants: [CATALOG_GRANTS.write, ORGANIZATION_LAYER_PEER_GRANT],
      params: CatalogInstalledItemSetStatusParamsSchema,
      result: CatalogInstalledItemSetStatusResultSchema,
      error: CanopyErrorPayloadSchema.extend({
        code: z.enum(CORE_CATALOG_INSTALLED_ITEM_SET_STATUS_CODES).optional(),
        retry: z.strictObject({ kind: z.literal('never') }),
      }),
    }),
  });
