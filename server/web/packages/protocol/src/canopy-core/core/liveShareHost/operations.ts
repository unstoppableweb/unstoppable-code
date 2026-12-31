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

export const LIVE_SHARE_HOST_GRANTS = {
  owner: 'core.liveShareHost.owner',
  transport: 'core.liveShareHost.transport',
} as const;

export const LIVE_SHARE_HOST_ERROR_CODES = {
  notAdmitted: 'core.liveShareHost.notAdmitted',
  viewerLimit: 'core.liveShareHost.viewerLimit',
  withheld: 'core.liveShareHost.withheld',
  rateLimited: 'core.liveShareHost.rateLimited',
  fileChanged: 'core.liveShareHost.fileChanged',
  rangeUnsupported: 'core.liveShareHost.rangeUnsupported',
  storeUnavailable: 'core.liveShareHost.storeUnavailable',
} as const;

const entityId = z.string().min(1).max(256);
const isoInstant = z.iso.datetime({ offset: true });
const fileRootId = z.string().min(1).max(512);

export const LiveShareViewerIdentitySchema = z.strictObject({
  grantId: z.uuid(),
  userId: z.string().min(1).max(256),
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
});
export type LiveShareViewerIdentity = z.output<
  typeof LiveShareViewerIdentitySchema
>;

export const LiveShareHostShareSchema = z.strictObject({
  shareId: z.uuid(),
  kind: LiveShareKindSchema,
  projectId: entityId,
  entryId: entityId,
  title: z.string().min(1).max(256),
  viewerIds: z.array(z.uuid()).max(LIVE_SHARE_MAX_VIEWERS),
  ownerAccountId: z.string().min(1).max(256).optional(),
  viewerLabels: z.record(z.uuid(), z.string().min(1).max(256)).optional(),
  createdAt: isoInstant,
});
export type LiveShareHostShare = z.output<typeof LiveShareHostShareSchema>;

export const LIVE_SHARE_HOST_MISSING_CONFIRM_MS = 60_000;

export const LIVE_SHARE_HOST_MAX_ENDED_SHARES = 256;

export const LiveShareHostEndedShareSchema = z.strictObject({
  shareId: z.uuid(),
  projectId: entityId,
  entryId: entityId,
  ownerAccountId: z.string().min(1).max(256).optional(),
  endedAt: isoInstant,
});
export type LiveShareHostEndedShare = z.output<
  typeof LiveShareHostEndedShareSchema
>;

export const LiveShareHostEndedSharesFileSchema = z.strictObject({
  version: z.literal(1),
  endedShares: z
    .array(LiveShareHostEndedShareSchema)
    .max(LIVE_SHARE_HOST_MAX_ENDED_SHARES),
});
export type LiveShareHostEndedSharesFile = z.output<
  typeof LiveShareHostEndedSharesFileSchema
>;

export const LiveShareHostGrantsFileSchema = z.strictObject({
  version: z.literal(1),
  shares: z.array(LiveShareHostShareSchema),
  pins: z.record(z.uuid(), z.string().min(1).max(256)),
});
export type LiveShareHostGrantsFile = z.output<
  typeof LiveShareHostGrantsFileSchema
>;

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

export const LiveShareRangeReadResultSchema = z.strictObject({
  sizeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  mtimeMs: z.number().min(0),
  offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  kind: z.enum(['pdf', 'docx', 'xlsx', 'pptx', 'video']),
  mediaType: z.string().min(1).max(128),
  encoding: z.literal('base64'),
  content: z.string().max(Math.ceil(LIVE_SHARE_RANGE_READ_MAX_BYTES / 3) * 4),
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

export const LiveShareHostFileReadResultSchema =
  WorkerFilesystemFileReadResultSchema.safeExtend({
    hiddenRanges: z.string().optional(),
  });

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
        unredacted: z.literal(true).optional(),
      }),
      result: LiveShareHostFileReadResultSchema,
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
      result: z.strictObject({ ended: z.array(LiveShareHostShareSchema) }),
      error: ownerErrors,
    }),
    'core.liveShareHost.shares.endMissing': defineCanopyInstruction({
      plane: 'core',
      domain: 'liveShareHost',
      version: 1,
      placement: 'core-only',
      idempotency: 'inherent',
      requiredGrants: ['core.liveShareHost.owner'],
      params: z.strictObject({}),
      result: z.strictObject({
        ended: z.array(LiveShareHostShareSchema),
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
