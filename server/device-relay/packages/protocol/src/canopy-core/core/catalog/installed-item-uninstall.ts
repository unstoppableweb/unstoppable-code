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

/*
 * CAN-9911 L5: installed-item uninstall on the core daemon.
 *
 * The daemon owns the uninstall: admission (its workspace context), the
 * plugin mutation slot, the recovery receipts in its preferences document,
 * the companion cascade, prune and status. What only Electron main holds it
 * asks for over `core.catalog.installedItems.hostRequests`, one typed
 * request per effect, and main answers on
 * `core.catalog.installedItems.hostRequest.respond`. Main stays the
 * custodian: OAuth tokens, the skill store, the account connection route,
 * Codex's connection, saved selections and the Add's in-memory bookkeeping
 * never leave it. A request that fails leaves the item not removed.
 *
 * Every operation here needs `INSTALLED_ITEM_HOST_GRANT`, which the daemon
 * grants only to the launching desktop's proven peer: never to a window,
 * the renderer relay or Remote Control. So only the daemon raises a host
 * request, and only main answers one.
 */

export const INSTALLED_ITEM_HOST_GRANT =
  'core.catalog.installedItems.host' as const;

/** Who asked for an uninstall; recorded on every host request it raises. */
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

/**
 * The admission an effect runs under, as the daemon admitted it. Main checks
 * its own workspace context still matches at each step of the effect
 * (`validateCurrent`), and the daemon re-checks its own around the effect.
 */
export const InstalledItemHostFenceSchema = z.strictObject({
  /**
   * The admission main registered for this call (its own workspace context,
   * account epoch and revision, or an agent's own admission). Main re-runs
   * it at each step of the effect; an unknown id refuses.
   */
  admissionId: requestId,
  /** `null`: admitted while workspace scoping was off. */
  scope,
});
export type InstalledItemHostFence = z.output<
  typeof InstalledItemHostFenceSchema
>;

const fence = InstalledItemHostFenceSchema;

/**
 * Main's admission of one call (CAN-9911 L5, C1). Main checked the caller's
 * expected revision and account epoch against its own counters and keeps
 * that admission for every host effect and the settlement. The daemon checks
 * its own context on its own counters, bound to main's only by the account
 * and the scope, never by a counter value.
 */
export const InstalledItemUninstallAdmissionSchema = z.strictObject({
  admissionId: requestId,
  /** The signed-in account main admitted under; null signed out. */
  accountId: z.string().min(1).max(512).nullable(),
  scope,
  /** The daemon also holds its own revision for the call. */
  strictRevision: z.boolean(),
  /** The daemon asks main to re-run the admission at each of its checks. */
  recheck: z.boolean(),
});
export type InstalledItemUninstallAdmission = z.output<
  typeof InstalledItemUninstallAdmissionSchema
>;

/** The marketplace fields identity resolution reads, no paths. */
export const InstalledItemHostMarketplaceSchema = z.strictObject({
  id,
  name: id.optional(),
  providerStatus: z.strictObject({
    claude: z.strictObject({ marketplaceName: id.optional() }),
    codex: z.strictObject({ marketplaceName: id.optional() }),
  }),
});

/** One installed item as main's inventory reads it (no credentials). */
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
export type InstalledItemHostInventory = z.output<
  typeof InstalledItemHostInventorySchema
>;

/**
 * One request the daemon raises for main. Each kind is one narrow effect (or
 * read) on the item the uninstall admitted; none carries a path, token or a
 * generic channel name.
 */
export const InstalledItemHostRequestBodySchema = z.discriminatedUnion('kind', [
  // Reads, inside the daemon's slot: main's inventory, an absent skill, the
  // plugins a provider installed, and whether Codex is still adding one.
  z.strictObject({
    kind: z.literal('inventoryRead'),
    read: z.discriminatedUnion('mode', [
      z.strictObject({
        mode: z.literal('list'),
        pluginTarget: InstalledItemRefSchema.optional(),
        scope: scope.optional(),
      }),
      z.strictObject({
        mode: z.literal('assertSkillAbsent'),
        ref: InstalledItemRefSchema.options[1],
        scope: scope.optional(),
      }),
      z.strictObject({ mode: z.literal('pluginRefs') }),
      z.strictObject({ mode: z.literal('installConflict'), pluginName: id }),
    ]),
  }),
  // A: the skill's files. TODO(CAN-7733): the skill store stays main's.
  z.strictObject({
    kind: z.literal('skillRemove'),
    ref: InstalledItemRefSchema.options[1],
    scope: scope.optional(),
    fence: fence.optional(),
  }),
  // B: the account connection. TODO(CAN-9055): the route stays main's.
  z.strictObject({
    kind: z.literal('accountMcpRemove'),
    connectionId: id,
    fence: fence.optional(),
  }),
  // C: once every provider let go (the daemon removes the Codex facet on its
  // own checked writer, I3), the managed cache, the plugin's saved
  // selections and the installed catalog, as one request.
  z.strictObject({
    kind: z.literal('codexPluginUninstall'),
    target: pluginRef,
    pruneRefs: z.array(pluginRef).max(16),
    fence: fence.optional(),
  }),
  // D: one device server's removal, take, delete and restore-if-unchanged in
  // main's per-server lease. `recordRecovery`: main calls back for the
  // receipt between the plan and the take. TODO(CAN-10242).
  z.strictObject({
    kind: z.literal('deviceMcpUninstall'),
    serverId: id,
    expectedSource: McpRemovalSourceIdentitySchema.optional(),
    recordRecovery: z.boolean(),
    projectOwner: CatalogMcpServerDeleteProjectOwnerSchema.optional(),
    fence: fence.optional(),
  }),
  // E: the saved selections that name one item. TODO(CAN-9908).
  z.strictObject({
    kind: z.literal('selectionPrune'),
    ref: InstalledItemRefSchema,
    strictWorkspaceDiscovery: z.boolean(),
    fence: fence.optional(),
  }),
  // F: a saved device removal's recovery, in main's lease. `reconcileForced`
  // calls back for the daemon's reconcile once the server is confirmed gone.
  // TODO(CAN-10242).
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
  // 7: main's in-memory Add bookkeeping for the companion cascade the daemon
  // runs. No disk effect. TODO(CAN-9832): main keeps its own copy for Add.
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
  // I: a Collection's removal, its member prune and its absence, through
  // main's collection store lock and resource-context authorization.
  // TODO(CAN-9911 T02): authorization stays main's.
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
  // R2: main re-runs the call's own admission (an agent's, I4 a repair's).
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

/** A failure main reports: allowlisted tokens and fixed facts only. */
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
  /** A device removal reported the server file unlinked before failing. */
  serverUnlinked: z.literal(true).optional(),
  /** A device removal changed nothing (`removalChangedNothing`). */
  changedNothing: z.literal(true).optional(),
  /**
   * The background service's own refusal text (its outage, or a write it
   * doesn't offer this app), shown as it is.
   */
  outage: z.string().min(1).max(4096).optional(),
});
export type InstalledItemHostFailure = z.output<
  typeof InstalledItemHostFailureSchema
>;

/** A host request's answer, JSON-encoded, at most this long. */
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

/**
 * What a pending host request may call back for while main holds its lease.
 * No target, scope or path: the daemon runs only its own closure for that
 * request, at most once.
 */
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

/** The committed outcome; main builds the refreshed snapshot from it. */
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
    // Codex is still adding the plugin: nothing was read or saved.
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
    // A receipt-backed uninstall: a retry resumes the saved one.
    'core.catalog.installedItems.uninstall': defineCanopyInstruction({
      ...host,
      idempotency: 'inherent',
      params: z.strictObject({
        request: UninstallInstalledItemRequestSchema,
        initiator: InstalledItemUninstallInitiatorSchema,
        /** Main's admission; absent only for an Add's rollback (R3). */
        admission: InstalledItemUninstallAdmissionSchema.optional(),
        /** The agent's calling project owner, for a device delete's fence. */
        projectOwner: CatalogMcpServerDeleteProjectOwnerSchema.optional(),
        /** R3: an Add's rollback; each copy is re-admitted in the slot. */
        rollbackSnapshotId: requestId.optional(),
        _meta,
      }),
      result: InstalledItemUninstallCommittedSchema,
    }),
    // G: finishes a forced device removal's saved uninstall on the slot.
    'core.catalog.installedItems.finishDeviceMcpRemoval':
      defineCanopyInstruction({
        ...host,
        idempotency: 'inherent',
        params: z.strictObject({
          serverId: id,
          recoveryId: z.uuid(),
          context: InstalledItemStatusContextSchema.optional(),
          /** The repair's own admission, when it has one. */
          admission: InstalledItemUninstallAdmissionSchema.optional(),
          initiator: InstalledItemUninstallInitiatorSchema,
          _meta,
        }),
        result: InstalledItemUninstallCommittedSchema,
      }),
    'core.catalog.installedItems.hostRequest.respond': defineCanopyInstruction({
      ...host,
      // A repeat answers `already_settled`.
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
    // At most once per pending request, and only the callback its kind
    // declared; a replay, another kind or an unknown id refuses.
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
    // One owner at a time: a new one replaces the old and receives every
    // pending request again.
    'core.catalog.installedItems.hostRequests': defineCanopyStream({
      ...host,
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

/** Typed answers the daemon parses, per request kind. */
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
