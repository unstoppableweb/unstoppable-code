import { z } from 'zod';
import { DEVICE_ID_PATTERN } from '../../../device-relay/device-id';
import {
  LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES,
  LIVE_SHARE_RANGE_READ_MAX_BYTES,
  LIVE_SHARE_WITHHELD_FILE_REASONS,
} from '../../../live-share';
import {
  CanopyStreamCursorSchema,
  CanopyStreamEndSchema,
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
  defineCanopyStream,
  defineCanopyStreamRegistry,
} from '../../definitions';
import { WorkerFilesystemFileReadResultSchema } from '../../worker/filesystem';
import {
  LIVE_SHARE_MAX_VIEWERS,
  LiveShareKindSchema,
} from '../liveShare/operations';
import { inherentOperationErrorSchema } from '../shared';
import {
  LiveShareLayoutWatchItemSchema,
  LiveShareOwnerLayoutSchema,
} from './layout';

export * from './layout';

/**
 * The host side of live share (CAN-10120, docs/live-share.md): the owner's
 * computer keeps its own list of the shares it hosts and the grants on each,
 * admits a viewer only when the relay's attestation names a grant on that
 * list (D3), and serves the viewer's file reads through a live-share scope.
 * Core-owned; served by core-daemon (`live_share_host_grants`). The web
 * core's `core.liveShare.*` grant operations are separate and never
 * composed here.
 *
 * Two grants, both held only by the launching desktop's proven peer:
 * `owner` keeps the list, and `transport` is the relay transport adapter
 * that attests a viewer's `{ grantId, userId, deviceId }` from the relay.
 * Every viewer read names that attestation and is admitted again.
 */

export const LIVE_SHARE_HOST_GRANTS = {
  owner: 'core.liveShareHost.owner',
  transport: 'core.liveShareHost.transport',
} as const;

export const LIVE_SHARE_HOST_ERROR_CODES = {
  /** No active grant on the host's list matches the relay's attestation. */
  notAdmitted: 'core.liveShareHost.notAdmitted',
  /** The share already has the most viewers it may (D13). */
  viewerLimit: 'core.liveShareHost.viewerLimit',
  /** The file is outside what a viewer may read (credentials, app data, links). */
  withheld: 'core.liveShareHost.withheld',
  /** The viewer read files faster than the limit (D13). */
  rateLimited: 'core.liveShareHost.rateLimited',
  /**
   * A range read's file is not the one its `expect` names: it changed since
   * the read began (CAN-10565), so chunks of two versions are never joined.
   */
  fileChanged: 'core.liveShareHost.fileChanged',
  /** Range reads serve only PDF, Office files and video (CAN-10565). */
  rangeUnsupported: 'core.liveShareHost.rangeUnsupported',
  storeUnavailable: 'core.liveShareHost.storeUnavailable',
} as const;

const entityId = z.string().min(1).max(256);
const isoInstant = z.iso.datetime({ offset: true });
const fileRootId = z.string().min(1).max(512);

/**
 * Who a viewer is, as the relay attested it to the host transport: the
 * grant its live-share token names, the viewer's account (external ID) and
 * the viewer's desktop. Never taken from anything the viewer sent.
 */
export const LiveShareViewerIdentitySchema = z.strictObject({
  grantId: z.uuid(),
  userId: z.string().min(1).max(256),
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
});
export type LiveShareViewerIdentity = z.output<
  typeof LiveShareViewerIdentitySchema
>;

/** One share this computer hosts, as its own list keeps it. */
export const LiveShareHostShareSchema = z.strictObject({
  shareId: z.uuid(),
  kind: LiveShareKindSchema,
  /** The workspace the entry belongs to. */
  projectId: entityId,
  /** The worktree id, or the Cowork work entry id. */
  entryId: entityId,
  title: z.string().min(1).max(256),
  /** Grant ids (the web's viewer ids) that may watch. */
  viewerIds: z.array(z.uuid()).max(LIVE_SHARE_MAX_VIEWERS),
  /**
   * The signed-in account that shares it. This computer hosts only the
   * signed-in account's shares; another account's stay on the list untouched.
   * A share recorded without one (an earlier build) is never hosted.
   */
  ownerAccountId: z.string().min(1).max(256).optional(),
  /**
   * Per grant, the email the owner entered for it (CAN-10119): the name a
   * viewer's comments carry, chosen by the owner, never by the viewer.
   */
  viewerLabels: z.record(z.uuid(), z.string().min(1).max(256)).optional(),
  createdAt: isoInstant,
});
export type LiveShareHostShare = z.output<typeof LiveShareHostShareSchema>;

/**
 * How long an entry must stay gone, across two sweeps, before its share
 * ends (CAN-10738).
 */
export const LIVE_SHARE_HOST_MISSING_CONFIRM_MS = 60_000;

/** The most ended shares the host keeps owing a web delete (CAN-10455). */
export const LIVE_SHARE_HOST_MAX_ENDED_SHARES = 256;

/**
 * A share this computer ended because its entry was archived or deleted
 * (CAN-10455): access is already over here, and the web delete
 * (`core.liveShare.share.delete`) is still owed, as the owner's account.
 */
export const LiveShareHostEndedShareSchema = z.strictObject({
  shareId: z.uuid(),
  /** The entry it shared, so sharing that entry again settles only its own. */
  projectId: entityId,
  entryId: entityId,
  /** The account that shared it; absent for a share an earlier build kept. */
  ownerAccountId: z.string().min(1).max(256).optional(),
  endedAt: isoInstant,
});
export type LiveShareHostEndedShare = z.output<
  typeof LiveShareHostEndedShareSchema
>;

/**
 * The host's ended shares still owed a web delete, version 1: a file of its
 * own beside the grants file, so a pending delete never makes the grants
 * file unreadable to an earlier build.
 */
export const LiveShareHostEndedSharesFileSchema = z.strictObject({
  version: z.literal(1),
  endedShares: z
    .array(LiveShareHostEndedShareSchema)
    .max(LIVE_SHARE_HOST_MAX_ENDED_SHARES),
});
export type LiveShareHostEndedSharesFile = z.output<
  typeof LiveShareHostEndedSharesFileSchema
>;

/**
 * The host's `live_share_host_grants` file, version 1: its shares, and per
 * grant the viewer account first admitted under it.
 */
export const LiveShareHostGrantsFileSchema = z.strictObject({
  version: z.literal(1),
  shares: z.array(LiveShareHostShareSchema),
  pins: z.record(z.uuid(), z.string().min(1).max(256)),
});
export type LiveShareHostGrantsFile = z.output<
  typeof LiveShareHostGrantsFileSchema
>;

/** What an admitted viewer may watch. */
export const LiveShareHostScopeSchema = z.strictObject({
  shareId: z.uuid(),
  kind: LiveShareKindSchema,
  projectId: entityId,
  entryId: entityId,
  title: z.string().min(1).max(256),
});
export type LiveShareHostScope = z.output<typeof LiveShareHostScopeSchema>;

const viewer = LiveShareViewerIdentitySchema;

export const LiveShareHostEntryParamsSchema = z.strictObject({
  projectId: entityId,
  entryId: entityId,
});

/**
 * The entry whose share ends, or with no `entryId` every share of the
 * project: an archived or deleted entry, or a deleted project (CAN-10455).
 */
export const LiveShareHostShareEndParamsSchema = z.strictObject({
  projectId: entityId,
  entryId: entityId.optional(),
});
export type LiveShareHostShareEndParams = z.output<
  typeof LiveShareHostShareEndParamsSchema
>;

export const LiveShareHostSharePutParamsSchema = z.strictObject({
  shareId: z.uuid(),
  kind: LiveShareKindSchema,
  projectId: entityId,
  entryId: entityId,
  title: z.string().trim().min(1).max(256),
  ownerAccountId: z.string().min(1).max(256),
});
export type LiveShareHostSharePutParams = z.output<
  typeof LiveShareHostSharePutParamsSchema
>;

export const LiveShareHostViewerParamsSchema = z.strictObject({
  shareId: z.uuid(),
  viewerId: z.uuid(),
});

export const LiveShareHostViewerPutParamsSchema =
  LiveShareHostViewerParamsSchema.extend({
    /** The email the owner entered; the name the viewer's comments carry. */
    label: z.string().trim().min(1).max(256).optional(),
  });

export const LiveShareHostFileRootSchema = z.strictObject({
  fileRootId,
  name: z.string(),
  kind: z.enum(['git-repo', 'workspace-root', 'attachments', 'standalone']),
});

export const LiveShareHostDirectoryEntrySchema = z.strictObject({
  name: z.string(),
  relativePath: z.string(),
  kind: z.enum(['file', 'directory']),
  isIgnored: z.boolean(),
  isSymlink: z.boolean(),
  hasChildren: z.boolean(),
});
export type LiveShareHostDirectoryEntry = z.output<
  typeof LiveShareHostDirectoryEntrySchema
>;

/** How many entries a listing left out, and why; never their names. */
export const LiveShareWithheldCountsSchema = z.partialRecord(
  z.enum(LIVE_SHARE_WITHHELD_FILE_REASONS),
  z.number().int().min(1),
);

export const LiveShareHostFileWatchItemSchema = z.strictObject({
  kind: z.enum(['created', 'modified', 'deleted', 'renamed', 'overflow']),
  relativePath: z.string(),
  previousRelativePath: z.string().nullable(),
  version: z.string().nullable(),
  occurredAt: isoInstant,
});
export type LiveShareHostFileWatchItem = z.output<
  typeof LiveShareHostFileWatchItemSchema
>;

const ownerErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
]);
const viewerErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
]);
const fileErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
  LIVE_SHARE_HOST_ERROR_CODES.withheld,
  LIVE_SHARE_HOST_ERROR_CODES.rateLimited,
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
  'worker.filesystem.file.notFound',
  'worker.filesystem.file.outsideRoots',
  'worker.filesystem.file.notRegularFile',
  'worker.filesystem.file.tooLarge',
  'worker.filesystem.file.invalidState',
  'worker.filesystem.directory.notFound',
  'worker.filesystem.directory.invalidState',
  'worker.filesystem.watch.notFound',
  'worker.filesystem.watch.invalidState',
  'worker.filesystem.watch.snapshotRequired',
]);

const rangeFileErrors = inherentOperationErrorSchema([
  LIVE_SHARE_HOST_ERROR_CODES.notAdmitted,
  LIVE_SHARE_HOST_ERROR_CODES.withheld,
  LIVE_SHARE_HOST_ERROR_CODES.rateLimited,
  LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
  LIVE_SHARE_HOST_ERROR_CODES.fileChanged,
  LIVE_SHARE_HOST_ERROR_CODES.rangeUnsupported,
  'worker.filesystem.file.notFound',
  'worker.filesystem.file.outsideRoots',
  'worker.filesystem.file.notRegularFile',
  'worker.filesystem.file.invalidState',
]);

/** The file version a range read must still find (CAN-10565). */
export const LiveShareRangeExpectSchema = z.strictObject({
  sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  mtimeMs: z.number().min(0),
});

export const LiveShareRangeReadParamsSchema = z.strictObject({
  viewer: LiveShareViewerIdentitySchema,
  fileRootId,
  relativePath: z.string().min(1).max(4096),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  length: z.number().int().min(1).max(LIVE_SHARE_RANGE_READ_MAX_BYTES),
  expect: LiveShareRangeExpectSchema.optional(),
});

export type LiveShareRangeReadParams = z.output<
  typeof LiveShareRangeReadParamsSchema
>;

/**
 * One chunk of a file a viewer renders from bytes. `content` is base64 with
 * `encoding: 'base64'`, as `files.read`'s binary reads are, so the host's
 * recorded-secret check runs on it. Fewer bytes than asked means the end
 * of the file.
 */
export const LiveShareRangeReadResultSchema = z.strictObject({
  sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  mtimeMs: z.number().min(0),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(['pdf', 'docx', 'xlsx', 'pptx', 'video']),
  mediaType: z.string().min(1).max(128),
  encoding: z.literal('base64'),
  content: z.string().max(Math.ceil(LIVE_SHARE_RANGE_READ_MAX_BYTES / 3) * 4),
  /**
   * The chunk with up to {@link LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES} either
   * side, from the same handle, for the owner's computer only: it checks
   * the whole window for recorded agent secrets and removes it before the
   * result leaves, so a viewer can't split a secret across two ranges.
   */
  window: z
    .strictObject({
      offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
      content: z
        .string()
        .max(
          Math.ceil(
            (LIVE_SHARE_RANGE_READ_MAX_BYTES +
              2 * LIVE_SHARE_RANGE_CHECK_MARGIN_BYTES) /
              3,
          ) * 4,
        ),
    })
    .optional(),
});
export type LiveShareRangeReadResult = z.output<
  typeof LiveShareRangeReadResultSchema
>;

export const CORE_LIVE_SHARE_HOST_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.liveShareHost.share.get': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: LiveShareHostEntryParamsSchema,
      result: z.strictObject({
        share: LiveShareHostShareSchema.nullable(),
        /**
         * Viewer ids this computer has admitted at least once. The owner's
         * dialog shows the rest as invited; it never learns whether an email
         * matched an account (docs/live-share.md, enumeration safety).
         */
        admittedViewerIds: z.array(z.uuid()).max(LIVE_SHARE_MAX_VIEWERS),
      }),
      error: ownerErrors,
    }),
    'core.liveShareHost.shares.list': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: z.strictObject({}),
      result: z.strictObject({ shares: z.array(LiveShareHostShareSchema) }),
      error: ownerErrors,
    }),
    'core.liveShareHost.endedShares.list': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: z.strictObject({}),
      result: z.strictObject({
        endedShares: z
          .array(LiveShareHostEndedShareSchema)
          .max(LIVE_SHARE_HOST_MAX_ENDED_SHARES),
      }),
      error: ownerErrors,
    }),
    'core.liveShareHost.viewer.admit': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.transport'],
      params: z.strictObject({ viewer }),
      result: LiveShareHostScopeSchema,
      error: viewerErrors,
    }),
    'core.liveShareHost.files.roots': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.transport'],
      params: z.strictObject({ viewer }),
      result: z.strictObject({ roots: z.array(LiveShareHostFileRootSchema) }),
      error: fileErrors,
    }),
    'core.liveShareHost.files.directory': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.transport'],
      params: z.strictObject({
        viewer,
        fileRootId,
        relativePath: z.string().max(4096),
      }),
      result: z.strictObject({
        entries: z.array(LiveShareHostDirectoryEntrySchema),
        withheld: LiveShareWithheldCountsSchema,
      }),
      error: fileErrors,
    }),
    'core.liveShareHost.files.read': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.transport'],
      params: z.strictObject({
        viewer,
        fileRootId,
        relativePath: z.string().min(1).max(4096),
      }),
      result: WorkerFilesystemFileReadResultSchema,
      error: fileErrors,
    }),
    'core.liveShareHost.files.readRange': defineCanopyQuery({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.transport'],
      params: LiveShareRangeReadParamsSchema,
      result: LiveShareRangeReadResultSchema,
      error: rangeFileErrors,
    }),
  },
);

export const CORE_LIVE_SHARE_HOST_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.liveShareHost.share.put': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: LiveShareHostSharePutParamsSchema,
      result: LiveShareHostShareSchema,
      error: ownerErrors,
    }),
    'core.liveShareHost.share.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: z.strictObject({ shareId: z.uuid() }),
      result: z.strictObject({ removed: z.boolean() }),
      error: ownerErrors,
    }),
    'core.liveShareHost.share.end': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: LiveShareHostShareEndParamsSchema,
      /** The shares ended, each now owed a web delete; empty if none was. */
      result: z.strictObject({ ended: z.array(LiveShareHostShareSchema) }),
      error: ownerErrors,
    }),
    /**
     * Ends every share on the list whose entry this computer no longer has
     * (CAN-10738): one left behind when an entry went without its share
     * ending, as on a build from before CAN-10455. Only a definite absence
     * counts (missing from records that read in full; an absent index,
     * manifest or list is unknown), and it must hold on two sweeps at least
     * LIVE_SHARE_HOST_MISSING_CONFIRM_MS apart.
     */
    'core.liveShareHost.shares.endMissing': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: z.strictObject({}),
      result: z.strictObject({
        /** The shares ended, each now owed a web delete; empty if none was. */
        ended: z.array(LiveShareHostShareSchema),
        /**
         * When some entry read as gone for the first time: sweep again after
         * this long to end it if it still is.
         */
        recheckAfterMs: z.number().int().min(0).max(3_600_000).optional(),
      }),
      error: ownerErrors,
    }),
    'core.liveShareHost.endedShares.settle': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: z.strictObject({ shareId: z.uuid() }),
      result: z.strictObject({ settled: z.boolean() }),
      error: ownerErrors,
    }),
    'core.liveShareHost.viewer.put': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: LiveShareHostViewerPutParamsSchema,
      result: LiveShareHostShareSchema,
      error: inherentOperationErrorSchema([
        LIVE_SHARE_HOST_ERROR_CODES.viewerLimit,
        LIVE_SHARE_HOST_ERROR_CODES.storeUnavailable,
      ]),
    }),
    /**
     * The owner's window publishes a shared entry's main window layout
     * (CAN-10565). Core keeps only what live share serves, in memory, and
     * sends it to the entry's viewers on `core.liveShareHost.layout.watch`.
     * An entry that isn't shared keeps nothing.
     */
    'core.liveShareHost.layout.publish': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: z.strictObject({
        projectId: entityId,
        entryId: entityId,
        layout: LiveShareOwnerLayoutSchema,
      }),
      result: z.strictObject({
        /** Whether the entry is shared, so the layout was kept. */
        published: z.boolean(),
      }),
      error: ownerErrors,
    }),
    'core.liveShareHost.viewer.remove': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: LiveShareHostViewerParamsSchema,
      result: z.strictObject({ removed: z.boolean() }),
      error: ownerErrors,
    }),
  });

export const CORE_LIVE_SHARE_HOST_STREAM_DEFINITIONS =
  defineCanopyStreamRegistry('core', {
    'core.liveShareHost.files.watch': defineCanopyStream({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.transport'],
      params: z.strictObject({
        viewer,
        fileRootId,
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: LiveShareHostFileWatchItemSchema,
      end: CanopyStreamEndSchema.extend({ error: fileErrors.nullable() }),
      error: fileErrors,
    }),
    /**
     * The shared entry's layout as the owner shows it (CAN-10565): the
     * latest one at once, when there is one, then each new one. Admitted
     * again every 15 seconds.
     */
    'core.liveShareHost.layout.watch': defineCanopyStream({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.transport'],
      params: z.strictObject({
        viewer,
        cursor: CanopyStreamCursorSchema.nullable().optional(),
      }),
      openResult: z.strictObject({
        subscriptionId: z.string().min(1).max(512),
        acceptedCursor: CanopyStreamCursorSchema.nullable(),
      }),
      item: LiveShareLayoutWatchItemSchema,
      end: CanopyStreamEndSchema.extend({ error: viewerErrors.nullable() }),
      error: viewerErrors,
    }),
  });
