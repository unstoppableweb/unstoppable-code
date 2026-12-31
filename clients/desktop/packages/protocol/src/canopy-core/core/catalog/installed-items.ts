import { z } from 'zod';
import {
  InstalledItemRefSchema,
  InstalledItemSnapshotSchema,
  InstalledItemStatusContextSchema,
} from '../../../installed-items';
import { SelectionRefOwnerSchema } from '../../../plugins/selection-ref-owner';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';
import { ORGANIZATION_LAYER_PEER_GRANT } from './organization-layer';

const id = z.string().min(1).max(2048);
const limit = 20_000;
const owner = SelectionRefOwnerSchema.optional();
const provider = z.strictObject({ marketplaceName: id.optional() });

// Observations only. No provider paths, connection credentials, selected
// flags, computed statuses or recovery receipts are accepted from the peer.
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
  // The union can exceed the limit of one workspace's selections.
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
