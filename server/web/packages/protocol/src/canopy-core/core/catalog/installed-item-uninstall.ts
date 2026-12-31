import { z } from 'zod';
import {
  InstalledItemMutationResultSchema,
  InstalledItemRefSchema,
  InstalledItemSnapshotSchema,
  InstalledItemStatusContextSchema,
  InstalledItemTargetSchema,
  UninstallInstalledItemRequestSchema,
} from '../../../installed-items';
import {
  ForceMcpRemovalResultSchema,
  McpRemovalSourceIdentitySchema,
} from '../../../mcp-removal';
import { CanopyRequestMetadataSchema } from '../../common';
import {
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { inherentOperationErrorSchema } from '../shared';
import { CatalogMcpServerDeleteProjectOwnerSchema } from './mcp-server-schemas';

export const INSTALLED_ITEM_HOST_GRANT =
  'core.catalog.installedItems.host' as const;

export const InstalledItemUninstallInitiatorSchema = z.enum([
  'window',
  'remote_control',
  'agent',
  'main',
]);
export type InstalledItemUninstallInitiator = z.output<
  typeof InstalledItemUninstallInitiatorSchema
>;

export const CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_CODES = [
  'core.catalog.installedItems.unavailable',
  'core.catalog.installedItems.hostRequestFailed',
  'core.catalog.installedItems.callbackRefused',
] as const;

const id = z.string().min(1).max(2048);
const requestId = z.uuid();
const scope = InstalledItemStatusContextSchema.nullable();
const pluginRef = InstalledItemRefSchema.options[0];

export const InstalledItemHostFenceSchema = z.strictObject({
  admissionId: requestId,
  scope,
});
export type InstalledItemHostFence = z.output<
  typeof InstalledItemHostFenceSchema
>;

const fence = InstalledItemHostFenceSchema;

export const InstalledItemUninstallAdmissionSchema = z.strictObject({
  admissionId: requestId,
  accountId: z.string().min(1).max(512).nullable(),
  scope,
  strictRevision: z.boolean(),
  recheck: z.boolean(),
});
export type InstalledItemUninstallAdmission = z.output<
  typeof InstalledItemUninstallAdmissionSchema
>;

export const InstalledItemHostMarketplaceSchema = z.strictObject({
  id,
  name: id.optional(),
  providerStatus: z.strictObject({
    claude: z.strictObject({ marketplaceName: id.optional() }),
    codex: z.strictObject({ marketplaceName: id.optional() }),
  }),
});

export const InstalledItemHostRecordSchema = z.strictObject({
  ref: InstalledItemRefSchema,
  selectionRef: z.strictObject({ serverId: id, configId: id }).optional(),
  listingName: id.optional(),
  accountConnection: z
    .strictObject({
      id,
      serverKey: id,
      configId: id,
      displayName: z.string().max(4096),
      status: z.enum([
        'PENDING',
        'CONNECTED',
        'REAUTH_REQUIRED',
        'DISCONNECTED',
      ]),
      routeId: z.string().max(2048),
      enabledTools: z.array(z.string().max(2048)).max(4096).nullable(),
      kind: z.enum(['CURATED', 'CUSTOM']),
      enabled: z.boolean().optional(),
      isDefault: z.boolean().optional(),
    })
    .optional(),
  enabled: z.boolean(),
  removable: z.boolean(),
  reason: z.string().max(4096).optional(),
  claudeIds: z.array(id).max(64).optional(),
  claudeEnabled: z.boolean().optional(),
  codex: z
    .strictObject({
      pluginId: id,
      sourceDigest: id.optional(),
      marketplaceSourceDigest: id.optional(),
      pluginName: id,
      marketplacePath: z.string().max(4096).nullable().optional(),
      remoteMarketplaceName: id.nullable().optional(),
      version: id.optional(),
    })
    .optional(),
  codexEnabled: z.boolean().optional(),
});
export type InstalledItemHostRecord = z.output<
  typeof InstalledItemHostRecordSchema
>;

export const InstalledItemHostInventorySchema = z.strictObject({
  records: z.array(InstalledItemHostRecordSchema).max(20_000),
  marketplaces: z.array(InstalledItemHostMarketplaceSchema).max(20_000),
  deviceServerIds: z.array(id).max(20_000),
});

export const InstalledItemHostRequestBodySchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('inventoryRead'),
    read: z.discriminatedUnion('mode', [
      z.strictObject({
        mode: z.literal('list'),
        pluginTarget: InstalledItemRefSchema.optional(),
        scope: scope.optional(),
      }),
      z.strictObject({ mode: z.literal('pluginRefs') }),
      z.strictObject({ mode: z.literal('installConflict'), pluginName: id }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('skillRemove'),
    ref: InstalledItemRefSchema.options[1],
    scope: scope.optional(),
    fence: fence.optional(),
  }),
  z.strictObject({
    kind: z.literal('accountMcpRemove'),
    connectionId: id,
    fence: fence.optional(),
  }),
  z.strictObject({
    kind: z.literal('codexPluginUninstall'),
    target: pluginRef,
    pruneRefs: z.array(pluginRef).max(16),
    fence: fence.optional(),
  }),
  z.strictObject({
    kind: z.literal('deviceMcpUninstall'),
    serverId: id,
    expectedSource: McpRemovalSourceIdentitySchema.optional(),
    recordRecovery: z.boolean(),
    projectOwner: CatalogMcpServerDeleteProjectOwnerSchema.optional(),
    fence: fence.optional(),
  }),
  z.strictObject({
    kind: z.literal('selectionPrune'),
    ref: InstalledItemRefSchema,
    strictWorkspaceDiscovery: z.boolean(),
    fence: fence.optional(),
  }),
  z.strictObject({
    kind: z.literal('deviceMcpRecovery'),
    recovery: z.discriminatedUnion('mode', [
      z.strictObject({
        mode: z.literal('resume'),
        serverId: id,
        recoveryId: z.uuid(),
      }),
      z.strictObject({
        mode: z.literal('reconcileForced'),
        serverId: id,
        recoveryId: z.uuid(),
      }),
      z.strictObject({
        mode: z.literal('reconcileAbsent'),
        serverId: id,
        projectOwner: CatalogMcpServerDeleteProjectOwnerSchema.optional(),
      }),
      z.strictObject({ mode: z.literal('confirmAbsent'), serverId: id }),
    ]),
    fence: fence.optional(),
  }),
  z.strictObject({
    kind: z.literal('companionState'),
    state: z.discriminatedUnion('mode', [
      z.strictObject({
        mode: z.literal('begin'),
        item: InstalledItemRefSchema,
      }),
      z.strictObject({
        mode: z.literal('admit'),
        snapshotId: requestId,
        parent: InstalledItemRefSchema,
        copy: pluginRef,
      }),
      z.strictObject({
        mode: z.literal('rollbackAdmit'),
        snapshotId: requestId,
        copy: pluginRef,
      }),
      z.strictObject({
        mode: z.literal('forgotten'),
        item: InstalledItemRefSchema,
        repliedAt: z.number().int().nonnegative(),
      }),
      z.strictObject({
        mode: z.literal('end'),
        snapshotId: requestId,
        item: InstalledItemRefSchema,
      }),
    ]),
  }),
  z.strictObject({
    kind: z.literal('collectionEffect'),
    effect: z.discriminatedUnion('mode', [
      z.strictObject({
        mode: z.literal('remove'),
        collectionId: id,
        scope: scope.optional(),
      }),
      z.strictObject({
        mode: z.literal('pruneMembers'),
        ref: InstalledItemRefSchema,
        scope: scope.optional(),
      }),
      z.strictObject({
        mode: z.literal('assertAbsent'),
        collectionId: id,
        scope: scope.optional(),
      }),
    ]),
    fence: fence.optional(),
  }),
  z.strictObject({
    kind: z.literal('admissionCheck'),
    admissionId: requestId,
  }),
]);
export type InstalledItemHostRequestBody = z.output<
  typeof InstalledItemHostRequestBodySchema
>;

export const InstalledItemHostRequestSchema = z.strictObject({
  requestId,
  initiator: InstalledItemUninstallInitiatorSchema,
  request: InstalledItemHostRequestBodySchema,
});
export type InstalledItemHostRequest = z.output<
  typeof InstalledItemHostRequestSchema
>;

export const InstalledItemHostFailureSchema = z.strictObject({
  name: z
    .string()
    .regex(/^[A-Za-z_$][\w$]{0,63}$/)
    .optional(),
  code: z
    .string()
    .regex(/^E[A-Z0-9_]{1,39}$/)
    .optional(),
  message: z.string().max(4096),
  serverUnlinked: z.literal(true).optional(),
  changedNothing: z.literal(true).optional(),
  outage: z.string().min(1).max(4096).optional(),
});
export type InstalledItemHostFailure = z.output<
  typeof InstalledItemHostFailureSchema
>;

export const INSTALLED_ITEM_HOST_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024;

export const InstalledItemHostResponseSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    valueJson: z.string().max(INSTALLED_ITEM_HOST_PAYLOAD_MAX_BYTES),
  }),
  z.strictObject({
    ok: z.literal(false),
    failure: InstalledItemHostFailureSchema,
  }),
]);
export type InstalledItemHostResponse = z.output<
  typeof InstalledItemHostResponseSchema
>;

export const InstalledItemHostCallbackSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('recordRecovery'),
    source: McpRemovalSourceIdentitySchema,
  }),
  z.strictObject({ kind: z.literal('reconcile') }),
]);
export type InstalledItemHostCallback = z.output<
  typeof InstalledItemHostCallbackSchema
>;

export const InstalledItemUninstallCommittedSchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('committed'),
      removed: InstalledItemMutationResultSchema.shape.removed,
      errors: InstalledItemMutationResultSchema.shape.errors,
      target: InstalledItemTargetSchema,
      requestedScope: scope.optional(),
      fallback: InstalledItemSnapshotSchema.optional(),
    }),
    z.strictObject({
      kind: z.literal('refused'),
      target: InstalledItemTargetSchema,
      message: z.string().max(4096),
    }),
  ],
);
export type InstalledItemUninstallCommitted = z.output<
  typeof InstalledItemUninstallCommittedSchema
>;

const host = {
  plane: 'core',
  domain: 'catalog',
  version: 1,
  placement: 'core-only',
  requiredGrants: [INSTALLED_ITEM_HOST_GRANT],
  error: inherentOperationErrorSchema(
    CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_CODES,
  ),
} as const;
const _meta = CanopyRequestMetadataSchema.optional();

export const CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_INSTRUCTIONS =
  defineCanopyInstructionRegistry('core', {
    'core.catalog.installedItems.uninstall': defineCanopyInstruction({
      ...host,
      idempotency: 'inherent',
      params: z.strictObject({
        request: UninstallInstalledItemRequestSchema,
        initiator: InstalledItemUninstallInitiatorSchema,
        admission: InstalledItemUninstallAdmissionSchema.optional(),
        projectOwner: CatalogMcpServerDeleteProjectOwnerSchema.optional(),
        rollbackSnapshotId: requestId.optional(),
        _meta,
      }),
      result: InstalledItemUninstallCommittedSchema,
    }),
    'core.catalog.installedItems.finishDeviceMcpRemoval':
      defineCanopyInstruction({
        ...host,
        idempotency: 'inherent',
        params: z.strictObject({
          serverId: id,
          recoveryId: z.uuid(),
          context: InstalledItemStatusContextSchema.optional(),
          admission: InstalledItemUninstallAdmissionSchema.optional(),
          initiator: InstalledItemUninstallInitiatorSchema,
          _meta,
        }),
        result: InstalledItemUninstallCommittedSchema,
      }),
    'core.catalog.installedItems.hostRequest.respond': defineCanopyInstruction({
      ...host,
      idempotency: 'inherent',
      params: z.strictObject({
        requestId,
        response: InstalledItemHostResponseSchema,
        _meta,
      }),
      result: z.strictObject({
        outcome: z.enum(['applied', 'already_settled']),
      }),
    }),
    'core.catalog.installedItems.hostRequest.callback': defineCanopyInstruction(
      {
        ...host,
        idempotency: 'none',
        params: z.strictObject({
          requestId,
          callback: InstalledItemHostCallbackSchema,
          _meta,
        }),
        result: z.strictObject({ outcome: z.literal('ran') }),
      },
    ),
  });

export const CORE_CATALOG_INSTALLED_ITEM_UNINSTALL_STREAMS =
  defineCanopyStreamRegistry('core', {
    'core.catalog.installedItems.hostRequests': defineCanopyStream({
      ...host,
      version: 2,
      idempotency: 'inherent',
      params: z.strictObject({ cursor: z.null().optional(), _meta }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: z.null(),
      }),
      item: InstalledItemHostRequestSchema,
      end: CanopyStreamEndSchema.extend({ error: host.error.nullable() }),
    }),
  });

export const InstalledItemHostAnswerSchemas = {
  inventoryList: InstalledItemHostInventorySchema,
  pluginRefs: z.array(pluginRef).max(20_000),
  installConflict: z.strictObject({ message: z.string().max(4096).nullable() }),
  none: z.null(),
  forceResult: ForceMcpRemovalResultSchema,
  boolean: z.boolean(),
  begin: z.strictObject({ snapshotId: requestId }),
  admit: z.strictObject({ admit: z.boolean() }),
} as const;
