import { z } from 'zod';
import { MEMORY_SYNC_LIMITS } from './constants';
import { MemoryChangeCursorSchema } from './cursor';
import {
  MemoryAccountIdSchema,
  MemoryCommitIdSchema,
  MemoryDeviceIdSchema,
  MemoryDocumentPathSchema,
  MemoryNoteFileKeySchema,
  MemoryNoteIdSchema,
  MemoryOrganizationIdSchema,
  MemoryProjectIdSchema,
  MemoryRevisionSchema,
  MemoryScopeIdSchema,
  MemorySha256Schema,
  MemoryTimestampSchema,
  MemoryUuidSchema,
} from './identifiers';
import { MemoryScopeKindSchema, type MemoryScopeRef } from './records';
import { MemoryCommitKindSchema, MemoryNoteOpSchema } from './requests';

export const MEMORY_REPLICA_ROOT_DIRNAME = 'memory-replicas';
export const MEMORY_REPLICA_USER_DIRNAME = 'user';
export const MEMORY_REPLICA_PROJECTS_DIRNAME = 'projects';
export const MEMORY_REPLICA_ACCOUNT_FILENAME = 'account.json';
export const MEMORY_MANIFEST_FILENAME = 'manifest.json';
export const MEMORY_SYNC_STATE_FILENAME = 'sync-state.json';
export const MEMORY_SYNC_OUTBOX_FILENAME = 'sync-outbox.json';
export const MEMORY_SYNC_PRIVATE_DIRNAME = '.sync';
export const MEMORY_LOCK_DIRNAME = '.lock';
export const MEMORY_LOCK_OWNER_FILENAME = 'owner.json';

const MEMORY_LOCAL_NOTE_FILE_MAX_CHARS = 512 * 1024;

export function memoryReplicaPathSegments(
  accountId: string,
  scope: MemoryScopeRef,
): string[] {
  const root = [MEMORY_REPLICA_ROOT_DIRNAME, accountId];
  return scope.kind === 'user'
    ? [...root, MEMORY_REPLICA_USER_DIRNAME]
    : [...root, MEMORY_REPLICA_PROJECTS_DIRNAME, scope.projectId];
}

export const MEMORY_LOCAL_FORMAT_VERSION = 2;

export const MemoryManifestV1FileSchema = z.looseObject({
  version: z.literal(1),
});

export const MemoryReplicaBindingSchema = z.looseObject({
  accountId: MemoryAccountIdSchema,
  scopeId: MemoryScopeIdSchema,
  kind: MemoryScopeKindSchema,
  projectId: MemoryProjectIdSchema.nullable(),
});

export const MemoryManifestFileSchema = z.looseObject({
  version: z.literal(2),
  incarnation: MemoryUuidSchema,
  revision: MemoryRevisionSchema,
  minWriterFormat: z.int().min(MEMORY_LOCAL_FORMAT_VERSION),
  createdAt: MemoryTimestampSchema,
  backfilledAt: MemoryTimestampSchema.nullable(),
  binding: MemoryReplicaBindingSchema.nullable(),
  migratedTo: z
    .array(
      z.looseObject({
        accountId: MemoryAccountIdSchema,
        scopeId: MemoryScopeIdSchema,
        at: MemoryTimestampSchema,
      }),
    )
    .max(50),
});
export type MemoryManifestFile = z.output<typeof MemoryManifestFileSchema>;

export const MemoryReplicaAccountFileSchema = z.looseObject({
  version: z.literal(1),
  accountId: MemoryAccountIdSchema,
  deviceId: MemoryDeviceIdSchema,
  createdAt: MemoryTimestampSchema,
  settingsRevision: z.int().min(0),
});

export const MemoryReplicaModeSchema = z.enum([
  'syncing',
  'paused',
  'device_only',
  'repair_needed',
  'deleted_in_cloud',
]);

export const MemoryConflictReasonSchema = z.enum([
  'overlap',
  'too_costly',
  'too_large',
]);
export type MemoryConflictReason = z.output<typeof MemoryConflictReasonSchema>;

export const MemorySyncStateFileSchema = z.looseObject({
  version: z.literal(1),
  binding: MemoryReplicaBindingSchema,
  deviceId: MemoryDeviceIdSchema,
  mode: MemoryReplicaModeSchema,
  cursor: MemoryChangeCursorSchema.nullable(),
  baseRevision: MemoryRevisionSchema,
  baseDocuments: z.record(
    MemoryDocumentPathSchema,
    z.looseObject({
      contentHash: MemorySha256Schema,
      changedInRevision: MemoryRevisionSchema.min(1),
    }),
  ),
  localOnlyNoteIds: z.array(MemoryNoteIdSchema),
  snapshotKept: z
    .looseObject({
      cursor: MemoryChangeCursorSchema,
      notes: z.array(
        z.looseObject({
          noteId: MemoryNoteIdSchema,
          replayed: z
            .looseObject({
              contentHash: MemorySha256Schema,
              cursor: MemoryChangeCursorSchema.nullable(),
            })
            .optional(),
        }),
      ),
    })
    .optional(),
  pendingCommit: z
    .looseObject({
      commitId: MemoryCommitIdSchema,
      kind: MemoryCommitKindSchema,
      baseRevision: MemoryRevisionSchema,
      startedAt: MemoryTimestampSchema,
    })
    .nullable(),
  conflicts: z.array(
    z.looseObject({
      path: MemoryDocumentPathSchema,
      detectedAt: MemoryTimestampSchema,
      theirsRevision: MemoryRevisionSchema,
      oursFile: z.string().min(1).max(256),
      reason: MemoryConflictReasonSchema.catch('overlap'),
      oursDeleted: z.boolean().optional(),
      autoNoteIds: z.array(MemoryNoteIdSchema).max(64).optional(),
      autoNotesQueued: z.boolean().optional(),
    }),
  ),
  firstEnable: z
    .looseObject({
      state: z.enum(['uploading', 'merging', 'reviewing', 'done']),
      startedAt: MemoryTimestampSchema,
      preMergeRevision: MemoryRevisionSchema.nullable(),
      commitId: MemoryCommitIdSchema.optional(),
      sentNoteIds: z.array(MemoryNoteIdSchema).max(100_000).optional(),
    })
    .nullable(),
  lastPulledAt: MemoryTimestampSchema.nullable(),
  lastPushedAt: MemoryTimestampSchema.nullable(),
  lastError: z
    .looseObject({
      code: z.string().min(1).max(64),
      at: MemoryTimestampSchema,
    })
    .nullable(),
});
export type MemorySyncStateFile = z.output<typeof MemorySyncStateFileSchema>;

export const MemorySyncOutboxFileSchema = z.looseObject({
  version: z.literal(1),
  binding: MemoryReplicaBindingSchema,
  nextSeq: z.int().min(1).optional(),
  ops: z
    .array(
      z.looseObject({
        seq: z.int().min(1).optional(),
        queuedAt: MemoryTimestampSchema,
        attempts: z.int().min(0),
        sent: z.boolean().optional(),
        op: MemoryNoteOpSchema,
      }),
    )
    .max(MEMORY_SYNC_LIMITS.pendingNotesPerScopeMax),
  localDeletes: z
    .array(
      z.looseObject({
        noteId: MemoryNoteIdSchema,
        fileKey: MemoryNoteFileKeySchema,
        contentHash: MemorySha256Schema.optional(),
        replacedBy: MemoryNoteIdSchema.optional(),
        replacement: z
          .looseObject({
            contentHash: MemorySha256Schema,
            content: z.string().max(MEMORY_LOCAL_NOTE_FILE_MAX_CHARS),
            localOnly: z.boolean().optional(),
          })
          .optional(),
      }),
    )
    .optional(),
  usage: z.record(
    z.string().min(1).max(256),
    z.looseObject({
      uses: z.int().min(1),
      lastUsedAt: MemoryTimestampSchema,
    }),
  ),
  usageSent: z
    .looseObject({
      seq: z.int().min(1),
      deltas: z
        .array(
          z.object({
            fileKey: z.string().min(1).max(256),
            uses: z.int().min(1).max(MEMORY_SYNC_LIMITS.usageDeltaUsesMax),
            lastUsedAt: MemoryTimestampSchema,
          }),
        )
        .max(MEMORY_SYNC_LIMITS.usageDeltasMax),
    })
    .optional(),
});
export type MemorySyncOutboxFile = z.output<typeof MemorySyncOutboxFileSchema>;

export const MemoryNoteFrontmatterIdentitySchema = z.looseObject({
  id: MemoryNoteIdSchema,
  device: MemoryDeviceIdSchema.optional(),
  deviceLabel: z
    .string()
    .min(1)
    .max(MEMORY_SYNC_LIMITS.deviceLabelMaxChars)
    .optional(),
  origin: z
    .looseObject({
      projectId: MemoryProjectIdSchema.optional(),
      organizationId: MemoryOrganizationIdSchema.optional(),
    })
    .optional(),
  supersedes: MemoryNoteIdSchema.optional(),
});
export type MemoryNoteFrontmatterIdentity = z.output<
  typeof MemoryNoteFrontmatterIdentitySchema
>;

export const MemoryLocalLockOwnerFileSchema = z.looseObject({
  version: z.literal(1),
  token: MemoryUuidSchema,
  pid: z.int().min(1),
  hostname: z.string().min(1).max(255),
  processKind: z.enum(['app', 'cli', 'daemon', 'test']),
  acquiredAt: MemoryTimestampSchema,
  heartbeatAt: MemoryTimestampSchema,
});
export type MemoryLocalLockOwnerFile = z.output<
  typeof MemoryLocalLockOwnerFileSchema
>;
