import { CatalogProjectSetupItemSchema } from './capability-setup';
import { z } from 'zod';
import { CanopyQueryRequestMetadataSchema } from '../../common';
import {
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CATALOG_GRANTS } from './operations';
import { InvocableInventorySelectionsSchema } from './invocable-inventory';
import { CANOPY_JSON_ID_PATTERN } from '../../../canopy-json';

// The daemon grants this marker only to the launching desktop peer. Both
// the manifest and handler must deny ordinary same-user connections.
export const ORGANIZATION_LAYER_PEER_GRANT =
  'core.catalog.recommendedConnectors.peer' as const;

const InstalledItemSchema = z.union([
  z.strictObject({
    key: z.string().max(4096),
    name: z.string().max(4096),
    source: z.enum(['organization', 'project']),
    status: z.literal('installed'),
    skillRef: z
      .strictObject({
        sourceId: z.string().max(4096),
        skillName: z.string().max(4096),
      })
      .optional(),
    pluginRef: z
      .strictObject({
        marketplaceId: z.string().max(4096),
        pluginName: z.string().max(4096),
      })
      .optional(),
    agentRef: z
      .strictObject({
        agentId: z.string().max(4096),
        createdByOrganization: z.boolean(),
      })
      .optional(),
    // Added in phase 10b.
    pipelineRef: z.strictObject({ remoteId: z.string().max(4096) }).optional(),
    contentHash: z.string().optional(),
  }),
  z.strictObject({
    key: z.string().max(4096),
    name: z.string().max(4096),
    source: z.enum(['organization', 'project']),
    status: z.enum(['failed', 'unsupported']),
  }),
]);

const SharedConnectionSchema = z.strictObject({
  key: z.string().min(1).max(4096),
  connectionId: z.string().min(1).max(4096),
  name: z.string().max(4096),
  source: z.enum(['organization', 'project']),
  serverKey: z.string().min(1).max(4096),
  configId: z.string().min(1).max(4096),
  identityKind: z.enum(['user', 'bot']),
  status: z.enum(['pending', 'connected', 'needsSignIn', 'disconnected']),
});

export const OrganizationReceiptsSchema = z.strictObject({
  version: z.literal(1),
  snapshots: z
    .array(
      z.strictObject({
        scope: z.strictObject({
          organizationId: z.string().min(1).max(4096),
          projectId: z.string().min(1).nullable(),
        }),
        accountId: z.string().min(1).max(4096),
        setupRevision: z.number().int().nullable(),
        defaultsRevision: z.number().int(),
        fetchedAt: z.number(),
        items: z.array(InstalledItemSchema).max(4096),
        // Added in phase 10b; written only when the project switched one off.
        switchedOffPipelines: z.array(z.string().min(1)).max(16384).optional(),
        // Added with shared connections (CAN-6246); written only when the
        // project has some, so a file without them still reads in an older app.
        connections: z.array(SharedConnectionSchema).max(4096).optional(),
      }),
    )
    .max(16384),
  // Added in phase 10a; written only while a removal is due, so a file
  // without one still reads in an older app.
  pendingAgentRemovals: z.array(z.string().min(1)).max(16384).optional(),
});

export type OrganizationReceipts = z.output<typeof OrganizationReceiptsSchema>;
const id = z.string().min(1).max(512);
const workspaceId = id.regex(CANOPY_JSON_ID_PATTERN);
const scope = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('personal') }),
  z.strictObject({
    kind: z.literal('org-workspace'),
    organizationId: id.optional(),
  }),
  z.strictObject({
    kind: z.literal('org-project'),
    organizationId: id,
    orgProjectId: id,
  }),
]);
export type CatalogConnectorScope = z.output<typeof scope>;
const read = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  idempotency: 'inherent',
  requiredGrants: [CATALOG_GRANTS.read, ORGANIZATION_LAYER_PEER_GRANT],
  error: inherentOperationErrorSchema([
    'core.catalog.organizationLayer.unavailable',
  ]),
} as const;
const _meta = CanopyQueryRequestMetadataSchema.optional();
const revision = z.string().uuid();
const selections = InvocableInventorySelectionsSchema;
const setup = z.union([
  z.strictObject({
    kind: z.literal('ok'),
    entries: z.array(CatalogProjectSetupItemSchema),
    setupRevision: z.number().int().nullable(),
    defaultsRevision: z.number().int(),
    switchedOffPipelines: z.array(id),
    connections: z.array(SharedConnectionSchema),
  }),
  z.strictObject({ kind: z.literal('refused') }),
]);
export type OrganizationSetupRead = z.output<typeof setup>;
export const CORE_CATALOG_ORGANIZATION_LAYER_QUERIES =
  defineCanopyQueryRegistry('core', {
    'core.catalog.organizationLayer.fetch': defineCanopyQuery({
      ...read,
      params: z.strictObject({
        organizationId: id,
        projectId: id.nullable(),
        _meta,
      }),
      result: setup,
    }),
    'core.catalog.organizationLayer.receipts': defineCanopyQuery({
      ...read,
      params: z.strictObject({
        _meta,
        forWorkspace: z.strictObject({ workspaceId, scope }).optional(),
      }),
      result: z.strictObject({
        revision,
        receipts: OrganizationReceiptsSchema,
      }),
    }),
    'core.catalog.connectorScope.get': defineCanopyQuery({
      ...read,
      params: z.strictObject({ workspaceId, _meta }),
      result: scope,
    }),
    'core.catalog.organizationLayer.overlay': defineCanopyQuery({
      ...read,
      params: z.strictObject({ workspaceId, scope, global: selections, _meta }),
      result: z
        .strictObject({
          selections,
          allowed: z
            .strictObject({ organizationId: id, selections })
            .optional(),
        })
        .nullable(),
    }),
  });
export const CORE_CATALOG_ORGANIZATION_LAYER_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.organizationLayer.publish': defineCanopyInstruction({
      ...read,
      requiredGrants: [CATALOG_GRANTS.write, ORGANIZATION_LAYER_PEER_GRANT],
      idempotency: 'none',
      params: z.strictObject({
        revision,
        receipts: OrganizationReceiptsSchema,
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({ revision }),
    }),
  });
