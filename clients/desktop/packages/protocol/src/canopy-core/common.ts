import { z } from 'zod';

import { CanopyGrantNameSchema } from './names';

/** Matches the cloud chat limit, measured in JavaScript UTF-16 code units. */
export const CHAT_CUSTOM_TITLE_MAX_LENGTH = 256;

const BOUNDED_IDENTIFIER_SCHEMA = z.string().min(1).max(512);

export const CanopyWorkspaceScopeSchema = z.strictObject({
  organizationId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  workspaceId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  worktreeId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  chatId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  operationId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  executionId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  repoId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  authorityId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
  targetId: BOUNDED_IDENTIFIER_SCHEMA.optional(),
});

export type CanopyWorkspaceScope = z.output<typeof CanopyWorkspaceScopeSchema>;

/** The builtin bundled worker's execution-target id (`execution-targets.yaml`). */
export const CANOPY_IN_PROCESS_WORKER_TARGET_ID = 'in_process_worker';

export const CanopyRequestMetadataSchema = z.strictObject({
  idempotencyKey: z.string().min(1).max(512).optional(),
  deadlineAt: z.iso.datetime({ offset: true }).optional(),
  traceparent: z.string().min(1).max(512).optional(),
  tracestate: z.string().min(1).max(2048).optional(),
  /**
   * An instruction's report-only dispatch tag (CAN-4733): the worker keeps
   * the dispatch's settlement under it for `worker.operation.receipt.get`
   * and never replays it. Host-reserved, so catalog pages do not list it
   * (`CANOPY_HOST_RESERVED_METADATA`); `_meta` is never fingerprinted.
   */
  dispatchId: z.string().min(1).max(512).optional(),
  /**
   * The execution context Electron main captured for a hook settings save it
   * sends to the daemon (CAN-4413): a serialized workspace context, or `null`
   * while organization projects are off. Host-reserved: only
   * `core.workspace.hooks.update` reads it, only the daemon accepts it, and
   * only from the launching desktop's proven peer.
   */
  hookExecutionContext: z.string().min(1).max(512).nullable().optional(),
  /**
   * The local repository directory path Electron main supplies when routing
   * `core.workspace.repository.add` to the daemon (CAN-9912). Host-reserved:
   * only `core.workspace.repository.add` reads it, only the daemon accepts it,
   * and only from the launching desktop's proven peer. Hashed via
   * `projectW5HostPathFingerprint` into the path-free receipt parameter
   * fingerprint and never returned on the wire.
   */
  repositorySelectionPath: z.string().min(1).max(4096).optional(),
  // A single selection grant for temporary core.workspace.create. The proven
  // desktop peer holds the proposed id until W5 takes its own identity claim.
  temporaryRepositorySelection: z
    .strictObject({
      grantId: z.uuid(),
      proposedId: z.string().min(1).max(128),
      repos: z
        .array(
          z.strictObject({
            name: z.string().min(1).max(512),
            path: z.string().min(1).max(4096),
          }),
        )
        .min(1)
        .max(200),
    })
    .optional(),
  /**
   * CAN-9912: the manifest whose inherited defaults main normalized before
   * a daemon plugins save. Host-reserved, accepted only from the desktop
   * peer; a new decision must still match this SHA-256 preimage.
   */
  pluginDefaultsPreimage: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  /**
   * CAN-9911: the cloud account id Electron main is signed in as, sent with
   * a daemon call that uses the daemon's own provisioned cloud credential.
   * Host-reserved: a daemon handler that reads it refuses with a typed
   * `accountMismatch` decline before any cloud call when its credential
   * belongs to another account, so a result is never labelled or written
   * under an account main did not expect. Queries carry it too.
   */
  expectedCloudAccountId: z.string().min(1).max(256).optional(),
  /**
   * CAN-9905 LG-3a: the Ledger caller binding Electron main resolved for one
   * `core.ledger.*` call it forwards to the daemon, JSON-encoded, with the
   * original caller's interface and authority. Host-reserved: the
   * dispatcher refuses it from any caller without `core.ledger.host` (only
   * main's Ledger connection holds that grant), main drops a caller's own
   * value and sets it only from its registry, and the daemon's Ledger reads
   * it only for that one call.
   */
  ledgerCallerBinding: z.string().min(2).max(32_768).optional(),
  // The launching desktop's synced, single-use manifest under its archive
  // lock. Only opaque identities and directory-bound digests cross the wire.
  archivePublication: z
    .strictObject({
      archiveId: z.string().min(1).max(512),
      appManaged: z.boolean(),
      stageId: z.uuid(),
      createdAt: z.string().min(1).max(512),
      revision: z.string().regex(/^[a-f0-9]{64}$/),
      previousRevision: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .nullable(),
    })
    .optional(),
  // CAN-9912: the peer's staged checkout and local selections, encoded for
  // sourceChanges.apply only. The handler fingerprints paths before W5.
  sourceChangeSelection: z.string().min(2).max(2_097_152).optional(),
});

/** `_meta` members every instruction admits that catalog pages leave out (CAN-4733). */
export const CANOPY_HOST_RESERVED_METADATA = [
  'dispatchId',
  'hookExecutionContext',
  'repositorySelectionPath',
  'temporaryRepositorySelection',
  'pluginDefaultsPreimage',
  'expectedCloudAccountId',
  'ledgerCallerBinding',
  'sourceChangeSelection',
  'archivePublication',
] as const;

/**
 * The grant a caller must hold for the dispatcher to admit each host-reserved
 * `_meta` member (CAN-9905 LG-3a n2), checked before a handler runs. `null`
 * means the dispatcher admits it from any caller and the reader gates it:
 * `dispatchId` is scoped to the caller's own peer, and the W5/catalog keys
 * are accepted only from the launching desktop's proven peer by the daemon
 * handlers that read them. Typed over the reserved list, so a new reserved
 * key must state its grant here. It lives beside the list so the reserved
 * key names stay in this one security-read file.
 */
export const CANOPY_HOST_RESERVED_METADATA_GRANTS: Readonly<
  Record<
    (typeof CANOPY_HOST_RESERVED_METADATA)[number],
    z.output<typeof CanopyGrantNameSchema> | null
  >
> = Object.freeze({
  dispatchId: null,
  hookExecutionContext: null,
  repositorySelectionPath: null,
  temporaryRepositorySelection: 'core.workspace.repository.write',
  pluginDefaultsPreimage: null,
  expectedCloudAccountId: null,
  // Only Electron main's Ledger connection (`LEDGER_HOST_GRANT`) says which
  // caller a forwarded Ledger call runs as.
  ledgerCallerBinding: 'core.ledger.host',
  sourceChangeSelection: 'core.workspace.sourceRepo.write',
  archivePublication: 'core.archive.storage',
});

// Read queries do not negotiate keyed replay or carry a dispatch tag; the
// operation catalog omits both.
export const CanopyQueryRequestMetadataSchema =
  CanopyRequestMetadataSchema.omit({
    idempotencyKey: true,
    dispatchId: true,
    hookExecutionContext: true,
    repositorySelectionPath: true,
    temporaryRepositorySelection: true,
    pluginDefaultsPreimage: true,
    sourceChangeSelection: true,
    archivePublication: true,
  });

/** An unkeyed instruction's metadata: no idempotency key, but a dispatch tag. */
export const CanopyUnkeyedInstructionRequestMetadataSchema =
  CanopyRequestMetadataSchema.omit({
    idempotencyKey: true,
  });

export type CanopyQueryRequestMetadata = z.output<
  typeof CanopyQueryRequestMetadataSchema
>;

export type CanopyRequestMetadata = z.output<
  typeof CanopyRequestMetadataSchema
>;

export const CANOPY_INTERFACE_KINDS = [
  'desktop',
  'portal',
  'cli',
  'http',
  'mcp',
  'daemon',
  'worker',
  'test',
] as const;

/**
 * The principal a local core daemon gives every leased interface connection
 * (CAN-9910). With the lease's client instance it keys a keyed write's replay
 * receipt, so a host that routes writes looks receipts up under it.
 */
export const CANOPY_DAEMON_LEASED_PRINCIPAL_ID = 'local-user';

/**
 * The principal only a local core daemon's proven owner connection gets
 * (CAN-5771): the owner-only writes, such as a prepared import, are keyed by
 * it (CAN-9910).
 */
export const CANOPY_DAEMON_OWNER_PRINCIPAL_ID = 'desktop-owner';

/**
 * The most grants one caller descriptor may carry. A size (DoS) bound, not an
 * authority boundary: a caller holds only the grants its host composes, and the
 * fully composed desktop peer names one grant per operation family (CAN-9907).
 */
export const CANOPY_CALLER_MAX_GRANTS = 1024;

export const CanopyCallerDescriptorSchema = z.strictObject({
  principalId: BOUNDED_IDENTIFIER_SCHEMA,
  clientInstanceId: BOUNDED_IDENTIFIER_SCHEMA,
  authorityId: BOUNDED_IDENTIFIER_SCHEMA,
  interfaceKind: z.enum(CANOPY_INTERFACE_KINDS),
  grants: z.array(CanopyGrantNameSchema).max(CANOPY_CALLER_MAX_GRANTS),
  dispatchTagPrincipal: BOUNDED_IDENTIFIER_SCHEMA.optional(),
});

export type CanopyCallerDescriptor = z.output<
  typeof CanopyCallerDescriptorSchema
>;

export * from './shared-multi-repo-validation';
