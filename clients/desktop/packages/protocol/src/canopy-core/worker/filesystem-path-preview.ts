import { z } from 'zod';
import { defineCanopyQuery, defineCanopyQueryRegistry } from '../definitions';
import {
  CanopyErrorPayloadSchema,
  CanopyQueryRetryDirectiveSchema,
} from '../errors';

export const WORKER_FILESYSTEM_PATH_PREVIEW_GRANT =
  'worker.filesystem.pathPreview.read' as const;

export const WORKER_FILESYSTEM_PATH_PREVIEW_MAX_TEXT_BYTES = 2048;

export const WORKER_FILESYSTEM_PATH_PREVIEW_MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const MAX_PATH_LENGTH = 32_767;
export const WORKER_FILESYSTEM_PATH_PREVIEW_MAX_MESSAGE_LENGTH =
  2 * MAX_PATH_LENGTH + 1024;

const HostPathSchema = z.string().min(1).max(MAX_PATH_LENGTH);

export const WorkerFilesystemPathPreviewReadParamsSchema = z.strictObject({
  path: HostPathSchema,
  videoFrame: z.boolean().optional(),
});
export type WorkerFilesystemPathPreviewReadParams = z.output<
  typeof WorkerFilesystemPathPreviewReadParamsSchema
>;

const FILE_FACTS = {
  sizeBytes: z.number().int().min(0),
  modifiedAtMs: z.number(),
} as const;

export const WorkerFilesystemPathPreviewReadResultSchema = z.strictObject({
  resolvedPath: HostPathSchema,
  preview: z.discriminatedUnion('kind', [
    z.strictObject({
      kind: z.enum(['text', 'markdown', 'html']),
      text: z.string().max(WORKER_FILESYSTEM_PATH_PREVIEW_MAX_TEXT_BYTES),
      truncated: z.boolean(),
      ...FILE_FACTS,
    }),
    z.strictObject({
      kind: z.literal('image'),
      mediaType: z.string().min(1).max(255),
      data: z
        .string()
        .max(Math.ceil(WORKER_FILESYSTEM_PATH_PREVIEW_MAX_IMAGE_BYTES / 3) * 4),
      ...FILE_FACTS,
    }),
    z.strictObject({ kind: z.literal('video'), ...FILE_FACTS }),
    z.strictObject({ kind: z.literal('unsupported'), ...FILE_FACTS }),
    z.strictObject({
      kind: z.literal('failed'),
      errorCode: z.string().min(1).max(64),
      message: z
        .string()
        .max(WORKER_FILESYSTEM_PATH_PREVIEW_MAX_MESSAGE_LENGTH),
    }),
  ]),
});
export type WorkerFilesystemPathPreviewReadResult = z.output<
  typeof WorkerFilesystemPathPreviewReadResultSchema
>;
export type WorkerFilesystemPathPreview =
  WorkerFilesystemPathPreviewReadResult['preview'];

export const WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES = {
  notAbsolute: 'worker.filesystem.pathPreview.notAbsolute',
  changed: 'worker.filesystem.pathPreview.changed',
} as const;

export const WorkerFilesystemPathPreviewReadErrorSchema =
  CanopyErrorPayloadSchema.extend({
    code: z
      .enum([
        WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES.notAbsolute,
        WORKER_FILESYSTEM_PATH_PREVIEW_READ_ERROR_CODES.changed,
      ])
      .optional(),
    retry: CanopyQueryRetryDirectiveSchema,
  });

export const WORKER_FILESYSTEM_PATH_PREVIEW_QUERY_DEFINITIONS =
  defineCanopyQueryRegistry('worker', {
    'worker.filesystem.pathPreview.read': defineCanopyQuery({
      plane: 'worker',
      domain: 'filesystem',
      version: 1,
      placement: 'worker-only',
      params: WorkerFilesystemPathPreviewReadParamsSchema,
      result: WorkerFilesystemPathPreviewReadResultSchema,
      error: WorkerFilesystemPathPreviewReadErrorSchema,
      idempotency: 'inherent',
      requiredGrants: [WORKER_FILESYSTEM_PATH_PREVIEW_GRANT],
    }),
  });
