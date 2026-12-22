import { z } from 'zod';
import { VIDEO_PREVIEW_MAX_BYTES } from '../../document-preview';
import { CanopyWorkspaceScopeSchema } from '../common';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyJsonValueSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';
import { WORKER_FILESYSTEM_GRANTS } from './filesystem';

const BOUNDED_FILE_ROOT_ID_SCHEMA = z.string().min(1).max(512);
const CATALOG_REVISION_SCHEMA = z.string().min(1).max(128);

/**
 * Largest raw byte chunk one `worker.filesystem.documentBytes.read` reply
 * returns (4 MiB -> ~5.33 MiB base64, well below the 8 MiB frame limit).
 */
export const WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * JSON-encoded result budget on a framed binding: matches
 * `WORKER_FILESYSTEM_FILE_READ_MAX_RESULT_BYTES`.
 */
export const WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_RESULT_BYTES =
  7.5 * 1024 * 1024;

/** Largest total file size accepted across chunks (100 MiB video preview cap). */
export const WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_FILE_BYTES =
  VIDEO_PREVIEW_MAX_BYTES;

const DOCUMENT_BYTES_MAX_BASE64_LENGTH =
  Math.ceil(WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_CHUNK_BYTES / 3) * 4;

function carriesNoLocalPath(value: Record<string, unknown>): boolean {
  return !('hostPath' in value) && !('absolutePath' in value);
}

export const WorkerFilesystemDocumentBytesReadParamsSchema = z.strictObject({
  scope: CanopyWorkspaceScopeSchema,
  fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
  relativePath: z.string().min(1).max(4096),
  offset: z
    .number()
    .int()
    .min(0)
    .max(WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_FILE_BYTES),
  maxChunkBytes: z
    .number()
    .int()
    .min(1)
    .max(WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_CHUNK_BYTES),
  maxFileBytes: z
    .number()
    .int()
    .min(1)
    .max(WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_FILE_BYTES),
  expectedVersion: z.string().min(1).max(512).optional(),
  catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
});

export type WorkerFilesystemDocumentBytesReadParams = z.output<
  typeof WorkerFilesystemDocumentBytesReadParamsSchema
>;

// Never refine with `isBoundedCanopyJsonValue`: a 4 MiB base64 chunk exceeds
// its 32,768-character ceiling.
export const WorkerFilesystemDocumentBytesReadResultSchema = z
  .object({
    fileRootId: BOUNDED_FILE_ROOT_ID_SCHEMA,
    relativePath: z.string().min(1).max(4096),
    name: z.string().min(1).max(1024),
    /** Base64 of the bytes read at `offset` (`bytesRead` bytes). */
    data: z.string().max(DOCUMENT_BYTES_MAX_BASE64_LENGTH),
    offset: z.number().int().min(0),
    bytesRead: z
      .number()
      .int()
      .min(0)
      .max(WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_CHUNK_BYTES),
    sizeBytes: z.number().int().min(0),
    eof: z.boolean(),
    modifiedAt: z.iso.datetime({ offset: true }),
    version: z.string().min(1).max(512),
    catalogRevision: CATALOG_REVISION_SCHEMA.optional(),
  })
  .catchall(CanopyJsonValueSchema)
  .refine(carriesNoLocalPath, 'Host paths never cross this boundary');

export type WorkerFilesystemDocumentBytesReadResult = z.output<
  typeof WorkerFilesystemDocumentBytesReadResultSchema
>;

export const WORKER_FILESYSTEM_DOCUMENT_BYTES_READ_ERROR_CODES = [
  'worker.filesystem.documentBytes.invalidState',
  'worker.filesystem.documentBytes.revisionConflict',
  'worker.filesystem.documentBytes.notFound',
  'worker.filesystem.documentBytes.outsideRoots',
  'worker.filesystem.documentBytes.notRegularFile',
  'worker.filesystem.documentBytes.tooLarge',
  'worker.filesystem.documentBytes.versionConflict',
  'worker.filesystem.documentBytes.snapshotUnavailable',
] as const;

export type WorkerFilesystemDocumentBytesReadErrorCode =
  (typeof WORKER_FILESYSTEM_DOCUMENT_BYTES_READ_ERROR_CODES)[number];

export const WorkerFilesystemDocumentBytesReadErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z.enum(WORKER_FILESYSTEM_DOCUMENT_BYTES_READ_ERROR_CODES).optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.filesystem.documentBytes.read': defineCanopyQuery({
      plane: 'worker',
      domain: 'filesystem',
      version: 1,
      placement: 'target-selectable',
      params: WorkerFilesystemDocumentBytesReadParamsSchema,
      result: WorkerFilesystemDocumentBytesReadResultSchema,
      error: WorkerFilesystemDocumentBytesReadErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_FILESYSTEM_GRANTS.read],
    }),
  });

// This registry is not composed into CANOPY_QUERY_DEFINITIONS, so
// CanopyQueryParams cannot name its operations; this type can.
export type WorkerFilesystemDocumentBytesQueryName =
  keyof typeof WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS;
export type WorkerFilesystemDocumentBytesQueryParams<
  K extends WorkerFilesystemDocumentBytesQueryName,
> = z.output<
  (typeof WORKER_FILESYSTEM_DOCUMENT_BYTES_QUERY_DEFINITIONS)[K]['params']
>;
