import { z } from 'zod';

import {
  CanopyQueryRequestMetadataSchema,
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
  defineCanopyQuery,
  defineCanopyQueryRegistry,
} from '../../definitions';
import {
  REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES,
  REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES,
} from '../../../remote-control/shell';
import {
  inherentOperationErrorSchema,
  keyedOperationErrorSchema,
} from '../shared';

export const ARCHIVE_GRANTS = {
  read: 'core.archive.read',
  write: 'core.archive.write',
} as const;

const ID = z.string().min(1).max(512);
const TIMESTAMP = z.string().min(1).max(64);

export const ArchiveContainerKindSchema = z.enum([
  'worktree',
  'work-entry',
  'workspace',
]);
const REVISION = z.number().int().nonnegative();

export const ArchiveContainerSummarySchema = z.strictObject({
  archiveId: ID,
  kind: ArchiveContainerKindSchema,
  workspaceId: ID,
  workspaceName: z.string(),
  revision: REVISION.nullable(),
  name: z.string(),
  branchName: z.string().nullable(),
  archivedAt: TIMESTAMP,
  expiresAt: TIMESTAMP.nullable(),
  locked: z.boolean(),
  lockedAt: TIMESTAMP.nullable(),
  chatCount: z.number().int().nonnegative(),
  archivedChatCount: z.number().int().nonnegative(),
  executionCount: z.number().int().nonnegative(),
  partiallyRestored: z.boolean(),
  checkpointUnavailable: z.boolean().optional(),
  scope: CanopyWorkspaceScopeSchema.optional(),
});
export type ArchiveContainerSummary = z.output<
  typeof ArchiveContainerSummarySchema
>;

export const CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION = 2;

export const ArchiveContainerListParamsSchema = z.strictObject({
  workspaceId: ID.optional(),
  revision: z.literal(CORE_ARCHIVE_CONTAINER_LIST_SCHEMA_REVISION).optional(),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export const ArchiveContainerListResultSchema = z.strictObject({
  workspaceId: ID.nullable(),
  containers: z.array(ArchiveContainerSummarySchema),
});
export type ArchiveContainerListResult = z.output<
  typeof ArchiveContainerListResultSchema
>;

export const ARCHIVE_CHAT_MESSAGE_LIMIT = 100;

export const ArchiveChatMessageSchema = z.strictObject({
  id: ID,
  role: z.enum(['user', 'assistant', 'system']),
  timestamp: z.number(),
  text: z.string(),
  truncated: z.boolean(),
});

export const ArchiveChatGetParamsSchema = z.strictObject({
  workspaceId: ID,
  archiveId: ID,
  chatId: ID,
  limit: z.number().int().min(1).max(ARCHIVE_CHAT_MESSAGE_LIMIT),
  _meta: CanopyQueryRequestMetadataSchema.optional(),
});

export type ArchiveChatGetParams = z.output<typeof ArchiveChatGetParamsSchema>;

export const ArchiveChatGetResultSchema = z.strictObject({
  workspaceId: ID,
  archiveId: ID,
  chatId: ID,
  title: z.string().nullable(),
  totalMessages: z.number().int().nonnegative(),
  messages: z.array(ArchiveChatMessageSchema),
});
export type ArchiveChatGetResult = z.output<typeof ArchiveChatGetResultSchema>;

const CHECKS = z.enum(['passing', 'failing', 'pending', 'neutral', 'none']);
const COUNT = z.number().int().nonnegative();
const TEXT = z.string();
const LABEL = { name: TEXT, color: TEXT, description: TEXT.nullable() };
const CHECK = {
  name: TEXT,
  status: CHECKS,
  executionState: z.enum(REMOTE_CONTROL_PULL_REQUEST_CHECK_EXECUTION_STATES),
  detailsUrl: TEXT.nullable(),
};
const QUEUE = {
  required: z.boolean(),
  inQueue: z.boolean(),
  position: z.number().int().nullable(),
  phase: z.enum(REMOTE_CONTROL_PR_MERGE_QUEUE_PHASES),
  estimatedSecondsToMerge: z.number(),
  observedAt: TEXT,
};

export const ArchivePullRequestStatusSchema = z.strictObject({
  prNumber: z.number().int().positive(),
  prUrl: TEXT,
  state: z.enum(['open', 'closed', 'merged', 'draft']),
  title: TEXT,
  checkStatus: CHECKS,
  checkDetails: z.array(
    z.strictObject(CHECK).partial({ executionState: true }),
  ),
  reviewStatus: z.enum(['approved', 'changes_requested', 'pending', 'none']),
  reviewers: z.array(
    z.strictObject({
      login: TEXT,
      state: z.enum(['approved', 'changes_requested', 'pending']),
    }),
  ),
  hasConflicts: z.boolean(),
  commentCount: COUNT,
  updatedAt: TEXT,
  ...z
    .object({
      headSha: TEXT,
      body: TEXT,
      labels: z.array(z.strictObject(LABEL)),
      mergeable: z.boolean().nullable(),
      mergeableState: TEXT.nullable(),
      unresolvedReviewThreadCount: COUNT,
      mergeQueue: z.strictObject(QUEUE).partial(),
      openedAt: TEXT,
      mergedAt: TEXT,
      baseRefName: TEXT,
      additions: COUNT,
      deletions: COUNT,
      changedFiles: COUNT,
    })
    .partial().shape,
});

const ArchivePreparationSchema = z.strictObject({
  appManaged: z.boolean(),
  expectedCreatedAt: TIMESTAMP,
  expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
});

export const ArchiveContainerUpdateParamsSchema = z.strictObject({
  workspaceId: ID,
  archiveId: ID,
  locked: z.boolean(),
  prepared: ArchivePreparationSchema.optional(),
  expectedRevision: REVISION.optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type ArchiveContainerUpdateParams = z.output<
  typeof ArchiveContainerUpdateParamsSchema
>;

export const ArchiveContainerUpdateResultSchema = z.strictObject({
  container: ArchiveContainerSummarySchema,
});

export const ArchiveContainerDeleteParamsSchema = z.strictObject({
  workspaceId: ID,
  archiveId: ID,
  expectedRevision: REVISION,
  prepared: ArchivePreparationSchema.extend({
    onlyIfDeleted: z.boolean(),
  }).optional(),
  _meta: CanopyRequestMetadataSchema.extend({ idempotencyKey: ID }),
});
export type ArchiveContainerDeleteParams = z.output<
  typeof ArchiveContainerDeleteParamsSchema
>;

export const ArchiveContainerDeleteResultSchema = z.strictObject({
  archiveId: ID,
  deleted: z.literal(true),
  revision: REVISION,
});
export type ArchiveContainerDeleteResult = z.output<
  typeof ArchiveContainerDeleteResultSchema
>;

const FOREIGN_AUTHORITY = 'core.archive.foreignAuthority';

const NOT_FOUND_CODES = [
  'core.archive.container.notFound',
  'core.archive.chat.notFound',
] as const;

const BASE = {
  plane: 'core',
  domain: 'archive',
  version: 1,
  placement: 'core-only',
} as const;

export const CORE_ARCHIVE_QUERY_DEFINITIONS = defineCanopyQueryRegistry(
  'core',
  {
    'core.archive.container.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [ARCHIVE_GRANTS.read],
      params: ArchiveContainerListParamsSchema,
      result: ArchiveContainerListResultSchema,
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        FOREIGN_AUTHORITY,
      ]),
    }),
    'core.archive.chat.get': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [ARCHIVE_GRANTS.read],
      params: ArchiveChatGetParamsSchema,
      result: ArchiveChatGetResultSchema,
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        ...NOT_FOUND_CODES,
        FOREIGN_AUTHORITY,
      ]),
    }),
  },
);

const ARCHIVE_DISK_USAGE_SCHEMA = z.strictObject({
  filesBytes: COUNT,
  gitBytes: COUNT,
  gitBytesComplete: z.boolean().optional(),
  totalBytes: COUNT,
  computedAt: TIMESTAMP,
});

const ARCHIVE_RESTORED_TO_SCHEMA = z.strictObject({
  kind: z.enum(['worktree', 'work-entry']),
  id: ID,
  restoredAt: TIMESTAMP,
  createdAt: TIMESTAMP.optional(),
});

const ARCHIVE_SUMMARY_BASE_SHAPE = {
  id: ID,
  projectId: ID,
  name: TEXT,
  label: TEXT.optional(),
  createdAt: TIMESTAMP,
  archivedAt: TIMESTAMP,
  retentionDays: z.number().int().positive(),
  expiresAt: TIMESTAMP,
  lockedAt: TIMESTAMP.optional(),
  chatCount: COUNT,
  archivedChatCount: COUNT,
  executionCount: COUNT,
  executionRestorePending: z.boolean().optional(),
  branchName: TEXT.optional(),
  worktreeName: TEXT.optional(),
  workspaceType: z.enum(['single-repo', 'multi-repo']).optional(),
  diskUsage: ARCHIVE_DISK_USAGE_SCHEMA.optional(),
  observedCostUsd: z.number().nonnegative().optional(),
  restoredTo: ARCHIVE_RESTORED_TO_SCHEMA.optional(),
};

const ARCHIVE_GIT_BASE_BRANCH_SUMMARY_SCHEMA = z.union([
  z.strictObject({
    repoId: ID,
    repoName: TEXT,
    status: z.literal('complete'),
    branchName: TEXT,
    commit: TEXT,
  }),
  z.strictObject({
    repoId: ID,
    repoName: TEXT,
    status: z.literal('unavailable'),
    branchName: TEXT.optional(),
  }),
]);

const ARCHIVE_GIT_CHANGES_SUMMARY_SCHEMA = z.union([
  z.strictObject({
    status: z.literal('complete'),
    capturedAt: TIMESTAMP,
    fileCount: COUNT,
    insertions: COUNT,
    deletions: COUNT,
    repositories: z.array(
      z.strictObject({
        repoId: ID,
        repoName: TEXT,
        fileCount: COUNT,
        insertions: COUNT,
        deletions: COUNT,
      }),
    ),
  }),
  z.strictObject({
    status: z.literal('unavailable'),
    capturedAt: TIMESTAMP,
  }),
]);

const ARCHIVE_CAPTURED_PR_METADATA_SCHEMA = z.strictObject({
  number: z.number().int().positive(),
  url: TEXT,
  title: TEXT,
  state: z.enum(['open', 'draft', 'closed', 'merged']),
  baseRefName: TEXT.optional(),
  updatedAt: TIMESTAMP,
});

const ARCHIVE_PR_CAPTURE_SCHEMA = z.strictObject({
  capturedAt: TIMESTAMP,
  repositories: z.array(
    z.union([
      z.strictObject({
        repoId: ID,
        repoName: TEXT,
        status: z.literal('complete'),
        pullRequest: ARCHIVE_CAPTURED_PR_METADATA_SCHEMA.nullable(),
      }),
      z.strictObject({
        repoId: ID,
        repoName: TEXT,
        status: z.literal('unavailable'),
      }),
    ]),
  ),
});

export const ArchiveContainerDesktopSummarySchema = z.discriminatedUnion(
  'version',
  [
    z.strictObject({
      ...ARCHIVE_SUMMARY_BASE_SHAPE,
      version: z.literal(1),
      kind: z.enum(['worktree', 'work-entry']),
    }),
    z.strictObject({
      ...ARCHIVE_SUMMARY_BASE_SHAPE,
      version: z.literal(2),
      kind: z.literal('worktree'),
      baseBranches: z.array(ARCHIVE_GIT_BASE_BRANCH_SUMMARY_SCHEMA),
      gitChanges: ARCHIVE_GIT_CHANGES_SUMMARY_SCHEMA,
      pullRequestMetadata: ARCHIVE_PR_CAPTURE_SCHEMA,
    }),
    z.strictObject({
      ...ARCHIVE_SUMMARY_BASE_SHAPE,
      version: z.literal(3),
      kind: z.literal('worktree'),
      recovery: z.strictObject({
        kind: z.literal('files-only'),
        source: z.enum(['retained', 'partial', 'absent']),
        gitCleanupPending: z.boolean().optional(),
      }),
    }),
  ],
);
export type ArchiveContainerDesktopSummary = z.output<
  typeof ArchiveContainerDesktopSummarySchema
>;

export const ArchiveChangedFileStatusSchema = z.enum([
  'added',
  'modified',
  'deleted',
  'renamed',
  'copied',
  'unmerged',
  'type-changed',
  'untracked',
  'unknown',
]);

export const ArchiveChangedFileSchema = z.strictObject({
  path: z.string().min(1).max(4096),
  status: ArchiveChangedFileStatusSchema,
  insertions: COUNT,
  deletions: COUNT,
  previousPath: z.string().min(1).max(4096).optional(),
  repoId: ID.optional(),
  repoName: TEXT.optional(),
});
export type ArchiveChangedFile = z.output<typeof ArchiveChangedFileSchema>;

export const CORE_ARCHIVE_PULL_REQUEST_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('core', {
    'core.archive.container.pullRequests.refresh': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [ARCHIVE_GRANTS.read],
      params: z.strictObject({
        workspaceId: ID,
        archiveId: ID,
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({
        workspaceId: ID,
        archiveId: ID,
        repos: z.array(
          z.strictObject({
            repoId: ID,
            repoName: TEXT,
            status: ArchivePullRequestStatusSchema.nullable(),
          }),
        ),
        fetchedAt: TIMESTAMP,
      }),
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.container.notFound',
        FOREIGN_AUTHORITY,
      ]),
    }),
    'core.archive.container.summaries.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [ARCHIVE_GRANTS.read],
      params: z.strictObject({
        workspaceId: ID,
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({
        workspaceId: ID,
        containers: z.array(ArchiveContainerDesktopSummarySchema),
        expiredIds: z.array(ID),
      }),
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        FOREIGN_AUTHORITY,
      ]),
    }),
    'core.archive.container.changes.list': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [ARCHIVE_GRANTS.read],
      params: z.strictObject({
        workspaceId: ID,
        archiveId: ID,
        cursor: z.string().min(1).max(1024).optional(),
        limit: z.number().int().min(1).max(500).optional(),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({
        workspaceId: ID,
        archiveId: ID,
        files: z.array(ArchiveChangedFileSchema),
        totalCount: COUNT,
        nextCursor: z.string().min(1).nullable(),
        truncated: z.boolean(),
      }),
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.container.notFound',
        'core.archive.changes.unavailable',
        'core.archive.changes.invalidCursor',
        FOREIGN_AUTHORITY,
      ]),
    }),
    'core.archive.container.changeDiff.read': defineCanopyQuery({
      ...BASE,
      idempotency: 'inherent',
      requiredGrants: [ARCHIVE_GRANTS.read],
      params: z.strictObject({
        workspaceId: ID,
        archiveId: ID,
        repoId: ID,
        filePath: z.string().min(1).max(4096),
        _meta: CanopyQueryRequestMetadataSchema.optional(),
      }),
      result: z.strictObject({
        workspaceId: ID,
        archiveId: ID,
        oldValue: TEXT,
        newValue: TEXT,
        filePath: TEXT,
        source: z.literal('combined'),
        truncated: z.boolean(),
        binary: z.boolean(),
        imagePreview: z
          .strictObject({
            oldDataUrl: TEXT.optional(),
            newDataUrl: TEXT.optional(),
          })
          .optional(),
      }),
      error: inherentOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.container.notFound',
        'core.archive.changes.unavailable',
        'core.archive.changes.fileNotFound',
        'core.archive.changes.invalidPath',
        FOREIGN_AUTHORITY,
      ]),
    }),
  });

export const CORE_ARCHIVE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.archive.container.update': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [ARCHIVE_GRANTS.write],
      params: ArchiveContainerUpdateParamsSchema,
      result: ArchiveContainerUpdateResultSchema,
      error: keyedOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.container.notFound',
        'core.archive.revisionConflict',
        FOREIGN_AUTHORITY,
      ]),
    }),
  });

export const CORE_ARCHIVE_DELETE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.archive.container.delete': defineCanopyInstruction({
      ...BASE,
      idempotency: 'keyed',
      requiredGrants: [ARCHIVE_GRANTS.write],
      params: ArchiveContainerDeleteParamsSchema,
      result: ArchiveContainerDeleteResultSchema,
      error: keyedOperationErrorSchema([
        'core.archive.workspace.invalid',
        'core.archive.container.notFound',
        'core.archive.locked',
        'core.archive.revisionConflict',
        'core.archive.restoreInProgress',
        FOREIGN_AUTHORITY,
      ]),
    }),
  });

export const ARCHIVE_STORAGE_GRANT = 'core.archive.storage';
const ArchiveStorageTargetSchema = z.strictObject({
  workspaceId: ID,
  archiveId: ID,
  ...ArchivePreparationSchema.shape,
});
export type ArchiveStorageTarget = z.output<typeof ArchiveStorageTargetSchema>;
const storageInstruction = {
  ...BASE,
  idempotency: 'keyed',
  requiredGrants: [ARCHIVE_STORAGE_GRANT],
  error: keyedOperationErrorSchema([
    'core.archive.container.notFound',
    'core.archive.revisionConflict',
    'core.archive.locked',
    FOREIGN_AUTHORITY,
  ]),
} as const;
const storageMetadata = CanopyRequestMetadataSchema.extend({
  idempotencyKey: ID,
});
export const CORE_ARCHIVE_STORAGE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('core', {
    'core.archive.container.setLocked': defineCanopyInstruction({
      ...storageInstruction,
      params: ArchiveStorageTargetSchema.extend({
        locked: z.boolean(),
        _meta: storageMetadata,
      }),
      result: z.strictObject({ changed: z.boolean() }),
    }),
    'core.archive.container.purge': defineCanopyInstruction({
      ...storageInstruction,
      params: ArchiveStorageTargetSchema.extend({
        onlyIfDeleted: z.boolean(),
        _meta: storageMetadata,
      }),
      result: z.strictObject({ deleted: z.literal(true) }),
    }),
  });
