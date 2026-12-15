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
});

/** `_meta` members every instruction admits that catalog pages leave out (CAN-4733). */
export const CANOPY_HOST_RESERVED_METADATA = [
  'dispatchId',
  'hookExecutionContext',
  'repositorySelectionPath',
  'pluginDefaultsPreimage',
  'expectedCloudAccountId',
] as const;

// Read queries do not negotiate keyed replay or carry a dispatch tag; the
// operation catalog omits both.
export const CanopyQueryRequestMetadataSchema =
  CanopyRequestMetadataSchema.omit({
    idempotencyKey: true,
    dispatchId: true,
    hookExecutionContext: true,
    repositorySelectionPath: true,
    pluginDefaultsPreimage: true,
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

export const CanopyCallerDescriptorSchema = z.strictObject({
  principalId: BOUNDED_IDENTIFIER_SCHEMA,
  clientInstanceId: BOUNDED_IDENTIFIER_SCHEMA,
  authorityId: BOUNDED_IDENTIFIER_SCHEMA,
  interfaceKind: z.enum(CANOPY_INTERFACE_KINDS),
  grants: z.array(CanopyGrantNameSchema).max(256),
  dispatchTagPrincipal: BOUNDED_IDENTIFIER_SCHEMA.optional(),
});

export type CanopyCallerDescriptor = z.output<
  typeof CanopyCallerDescriptorSchema
>;

export * from './shared-multi-repo-validation';
