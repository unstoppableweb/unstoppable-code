import { z } from 'zod';

import {
  CanopyRequestMetadataSchema,
  CanopyWorkspaceScopeSchema,
} from '../common';
import {
  defineCanopyInstruction,
  defineCanopyInstructionRegistry,
} from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyKeyedRetryDirectiveSchema,
  type CanopyErrorPayload,
} from '../errors';
import type { CanopyOperationCode } from '../names';
import { WorkerGitRemoteDeviceOriginSchema } from './git-checkout-writes';

const ID = z.string().min(1).max(512);
const VERSION = z.string().min(1).max(512);
const PATH = z.string().min(1).max(4096);

const KeyedMetaSchema = CanopyRequestMetadataSchema.extend({
  idempotencyKey: ID,
});

const WAKE = z.boolean().optional();

export const WORKER_FILESYSTEM_FILE_WRITE_BRIDGE_ORIGIN_REVISION = 3;
export const WORKER_FILESYSTEM_DIRECTORY_CREATE_BRIDGE_ORIGIN_REVISION = 2;

export const WorkerFilesystemRemoteDeviceOriginSchema =
  WorkerGitRemoteDeviceOriginSchema;
export type WorkerFilesystemRemoteDeviceOrigin = z.output<
  typeof WorkerFilesystemRemoteDeviceOriginSchema
>;

const CreateScopeSchema = CanopyWorkspaceScopeSchema.pick({
  organizationId: true,
  workspaceId: true,
  worktreeId: true,
  chatId: true,
  targetId: true,
});

const FileWriteBase = {
  scope: CanopyWorkspaceScopeSchema,
  fileRootId: ID,
  relativePath: z.string(),
  content: z.string().max(16_777_216).nullable().optional(),
  sourceArtifactId: z.string().nullable().optional(),
  executable: z.boolean().optional(),
  origin: WorkerFilesystemRemoteDeviceOriginSchema.optional(),
  _meta: KeyedMetaSchema,
};

export const WorkerFilesystemFileWriteParamsSchema = z.union([
  z.strictObject({
    ...FileWriteBase,
    createOnly: z.literal(false),
    expectedVersion: z.string(),
  }),
  z.strictObject({ ...FileWriteBase, createOnly: z.literal(true), wake: WAKE }),
]);

export type WorkerFilesystemFileWriteParams = z.output<
  typeof WorkerFilesystemFileWriteParamsSchema
>;

export const WorkerFilesystemFileWriteResultSchema = z
  .object({
    relativePath: z.string(),
    sizeBytes: z.number().int().min(0),
    sha256: z.string(),
    version: VERSION,
    modifiedAt: z.iso.datetime({ offset: true }),
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerFilesystemFileWriteResult = z.output<
  typeof WorkerFilesystemFileWriteResultSchema
>;

export const WorkerFilesystemDirectoryCreateParamsSchema = z.strictObject({
  scope: CreateScopeSchema,
  fileRootId: ID,
  relativePath: PATH,
  createParents: z.boolean(),
  expectedAbsent: z.literal(true),
  wake: WAKE,
  origin: WorkerFilesystemRemoteDeviceOriginSchema.optional(),
  _meta: KeyedMetaSchema,
});

export type WorkerFilesystemDirectoryCreateParams = z.output<
  typeof WorkerFilesystemDirectoryCreateParamsSchema
>;

export const WorkerFilesystemDirectoryCreateResultSchema = z.strictObject({
  fileRootId: ID,
  relativePath: PATH,
  createdParentPaths: z.array(PATH),
  version: VERSION,
});

export type WorkerFilesystemDirectoryCreateResult = z.output<
  typeof WorkerFilesystemDirectoryCreateResultSchema
>;

const DISPOSITION = z.enum(['permanent', 'trash']);

export const WorkerFilesystemEntryDeleteParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  fileRootId: ID,
  relativePath: z.string(),
  expectedVersion: z.string().nullable(),
  recursive: z.boolean(),
  disposition: DISPOSITION,
  wake: WAKE,
  _meta: KeyedMetaSchema,
});

export type WorkerFilesystemEntryDeleteParams = z.output<
  typeof WorkerFilesystemEntryDeleteParamsSchema
>;

export const WorkerFilesystemEntryDeleteResultSchema = z
  .object({
    deleted: z.boolean(),
    deletedEntryCount: z.number().int().min(0),
    disposition: DISPOSITION,
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerFilesystemEntryDeleteResult = z.output<
  typeof WorkerFilesystemEntryDeleteResultSchema
>;

const CONFLICT_POLICY = z.enum(['error', 'increment']);

export const WorkerFilesystemEntryCopyParamsSchema = z.strictObject({
  scope: CreateScopeSchema,
  sourceFileRootId: ID,
  sourceRelativePath: PATH,
  destinationFileRootId: ID,
  destinationRelativePath: PATH,
  expectedSourceVersion: VERSION.nullable(),
  conflictPolicy: CONFLICT_POLICY,
  _meta: KeyedMetaSchema,
});

export type WorkerFilesystemEntryCopyParams = z.output<
  typeof WorkerFilesystemEntryCopyParamsSchema
>;

export const WorkerFilesystemEntryCopyResultSchema = z.strictObject({
  sourceFileRootId: ID,
  sourceRelativePath: PATH,
  destinationFileRootId: ID,
  requestedDestinationRelativePath: PATH,
  destinationRelativePath: PATH,
  copiedEntryCount: z.number().int().min(1),
  version: VERSION,
});

export type WorkerFilesystemEntryCopyResult = z.output<
  typeof WorkerFilesystemEntryCopyResultSchema
>;

export const WorkerFilesystemEntryMoveParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  sourceFileRootId: ID,
  destinationFileRootId: ID,
  fromRelativePath: z.string(),
  toRelativePath: z.string(),
  expectedSourceVersion: z.string().nullable(),
  expectedDestinationAbsent: z.boolean(),
  conflictPolicy: CONFLICT_POLICY,
  wake: WAKE,
  _meta: KeyedMetaSchema,
});

export type WorkerFilesystemEntryMoveParams = z.output<
  typeof WorkerFilesystemEntryMoveParamsSchema
>;

export const WorkerFilesystemEntryMoveResultSchema = z
  .object({
    fromRelativePath: z.string(),
    toRelativePath: z.string(),
    version: VERSION,
    sourceFileRootId: ID,
    destinationFileRootId: ID,
    requestedToRelativePath: z.string().max(4096),
    conflictPolicy: CONFLICT_POLICY,
  })
  .catchall(CanopyJsonValueSchema);

export type WorkerFilesystemEntryMoveResult = z.output<
  typeof WorkerFilesystemEntryMoveResultSchema
>;

function keyedError<
  const Codes extends [CanopyOperationCode, ...CanopyOperationCode[]],
>(codes: Codes): z.ZodType<CanopyErrorPayload> {
  return CanopyErrorPayloadSchema.extend({
    code: z.enum(codes).optional(),
    retry: CanopyKeyedRetryDirectiveSchema,
  });
}

export const WORKER_FILESYSTEM_ENTRY_ERROR_CODES = [
  'worker.filesystem.entry.invalidState',
  'worker.filesystem.entry.revisionConflict',
  'worker.filesystem.entry.notFound',
  'worker.filesystem.entry.invalidPath',
  'worker.filesystem.entry.outsideRoot',
  'worker.filesystem.entry.changed',
  'worker.filesystem.root.notFound',
  'worker.filesystem.root.excluded',
  'worker.filesystem.trash.unavailable',
  'worker.filesystem.trash.failed',
  'worker.filesystem.entry.exists',
  'worker.filesystem.entry.nested',
  'worker.filesystem.entry.crossRootSymlink',
] as const;

export type WorkerFilesystemEntryErrorCode =
  (typeof WORKER_FILESYSTEM_ENTRY_ERROR_CODES)[number];

const ENTRY_ERROR = keyedError([...WORKER_FILESYSTEM_ENTRY_ERROR_CODES]);

export const WORKER_FILESYSTEM_ENTRY_COPY_ERROR_CODES = [
  'worker.filesystem.root.notFound',
  'worker.filesystem.source.notFound',
  'worker.filesystem.source.conflict',
  'worker.filesystem.destination.exists',
  'worker.filesystem.path.escape',
  'worker.filesystem.destination.nested',
  'worker.filesystem.symlink.rejected',
  'worker.filesystem.split.locked',
  'worker.filesystem.entry.invalidPath',
  'worker.filesystem.root.excluded',
] as const;

export type WorkerFilesystemEntryCopyErrorCode =
  (typeof WORKER_FILESYSTEM_ENTRY_COPY_ERROR_CODES)[number];

export const WORKER_FILESYSTEM_FILE_WRITE_ERROR_CODES = [
  'worker.filesystem.file.invalidState',
  'worker.filesystem.file.revisionConflict',
  'worker.filesystem.file.notFound',
  'worker.filesystem.root.notFound',
  'worker.filesystem.path.invalid',
  'worker.filesystem.path.escape',
  'worker.filesystem.split.locked',
  'worker.filesystem.root.excluded',
  'worker.filesystem.write.callerRefused',
] as const;

export type WorkerFilesystemFileWriteErrorCode =
  (typeof WORKER_FILESYSTEM_FILE_WRITE_ERROR_CODES)[number];

export const WORKER_FILESYSTEM_DIRECTORY_CREATE_ERROR_CODES = [
  'worker.filesystem.root.notFound',
  'worker.filesystem.path.invalid',
  'worker.filesystem.path.escape',
  'worker.filesystem.entry.exists',
  'worker.filesystem.symlink.rejected',
  'worker.filesystem.split.locked',
  'worker.filesystem.root.excluded',
  'worker.filesystem.write.callerRefused',
] as const;

export type WorkerFilesystemDirectoryCreateErrorCode =
  (typeof WORKER_FILESYSTEM_DIRECTORY_CREATE_ERROR_CODES)[number];

export const WORKER_FILESYSTEM_WRITE_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.filesystem.file.write': defineCanopyInstruction({
      plane: 'worker',
      domain: 'filesystem',
      version: 2,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: ['worker.filesystem.write'],
      params: WorkerFilesystemFileWriteParamsSchema,
      result: WorkerFilesystemFileWriteResultSchema,
      error: keyedError([...WORKER_FILESYSTEM_FILE_WRITE_ERROR_CODES]),
    }),
    'worker.filesystem.directory.create': defineCanopyInstruction({
      plane: 'worker',
      domain: 'filesystem',
      version: 2,
      placement: 'target-selectable',
      idempotency: 'keyed',
      requiredGrants: ['worker.filesystem.write'],
      params: WorkerFilesystemDirectoryCreateParamsSchema,
      result: WorkerFilesystemDirectoryCreateResultSchema,
      error: keyedError([...WORKER_FILESYSTEM_DIRECTORY_CREATE_ERROR_CODES]),
    }),
  });

export const WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS =
  defineCanopyInstructionRegistry('worker', {
    'worker.filesystem.entry.delete': defineCanopyInstruction({
      plane: 'worker',
      domain: 'filesystem',
      version: 2,
      placement: 'target-selectable',
      idempotency: 'keyed',
      abandonedRetry: 'same_idempotency_key',
      requiredGrants: ['worker.filesystem.write'],
      params: WorkerFilesystemEntryDeleteParamsSchema,
      result: WorkerFilesystemEntryDeleteResultSchema,
      error: ENTRY_ERROR,
    }),
    'worker.filesystem.entry.copy': defineCanopyInstruction({
      plane: 'worker',
      domain: 'filesystem',
      version: 2,
      placement: 'target-selectable',
      idempotency: 'keyed',
      abandonedRetry: 'same_idempotency_key',
      requiredGrants: ['worker.filesystem.write'],
      params: WorkerFilesystemEntryCopyParamsSchema,
      result: WorkerFilesystemEntryCopyResultSchema,
      error: keyedError([...WORKER_FILESYSTEM_ENTRY_COPY_ERROR_CODES]),
    }),
    'worker.filesystem.entry.move': defineCanopyInstruction({
      plane: 'worker',
      domain: 'filesystem',
      version: 2,
      placement: 'target-selectable',
      idempotency: 'keyed',
      abandonedRetry: 'same_idempotency_key',
      requiredGrants: ['worker.filesystem.write'],
      params: WorkerFilesystemEntryMoveParamsSchema,
      result: WorkerFilesystemEntryMoveResultSchema,
      error: ENTRY_ERROR,
    }),
  });

export type WorkerFilesystemEntryInstructionDefinitions =
  typeof WORKER_FILESYSTEM_ENTRY_INSTRUCTION_DEFINITIONS;
