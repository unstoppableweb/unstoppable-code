import { z } from 'zod';

import { WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_FILE_BYTES } from '../canopy-core/worker/filesystem-document-bytes';

export const REMOTE_CONTROL_FILE_READ_RANGE_CHANNEL = 'file:read-range';

export const REMOTE_CONTROL_FILE_READ_RANGE_MAX_LENGTH = 1024 * 1024;

export const REMOTE_CONTROL_FILE_READ_RANGE_MAX_FILE_BYTES =
  WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_FILE_BYTES;

const localId = z.string().min(1).max(256);

export const RemoteControlFileReadRangeRequestSchema = z.strictObject({
  absolutePath: z
    .string()
    .min(1)
    .max(4096)
    .refine((value) => !value.includes('\0')),
  workspaceTarget: z.strictObject({
    projectId: localId,
    worktreeId: localId,
  }),
  offset: z
    .number()
    .int()
    .min(0)
    .max(REMOTE_CONTROL_FILE_READ_RANGE_MAX_FILE_BYTES),
  length: z
    .number()
    .int()
    .min(1)
    .max(REMOTE_CONTROL_FILE_READ_RANGE_MAX_LENGTH),
  version: z.string().min(1).max(512).optional(),
});
export type RemoteControlFileReadRangeRequest = z.output<
  typeof RemoteControlFileReadRangeRequestSchema
>;

export const RemoteControlFileReadRangeReplySchema = z.discriminatedUnion(
  'kind',
  [
    z.strictObject({
      kind: z.literal('bytes'),
      content: z.string(),
      offset: z.number().int().min(0),
      returnedBytes: z
        .number()
        .int()
        .min(0)
        .max(REMOTE_CONTROL_FILE_READ_RANGE_MAX_LENGTH),
      sizeBytes: z.number().int().min(0),
      version: z.string().min(1).max(512),
    }),
    z.strictObject({ kind: z.literal('missing') }),
    z.strictObject({ kind: z.literal('changed') }),
    z.strictObject({
      kind: z.literal('too-large'),
      maxBytes: z.number().int().positive(),
    }),
    z.strictObject({ kind: z.literal('hidden') }),
  ],
);
export type RemoteControlFileReadRangeReply = z.output<
  typeof RemoteControlFileReadRangeReplySchema
>;

export function fileReadRangeArgsAllowed(args: readonly unknown[]): boolean {
  return (
    args.length === 1 &&
    RemoteControlFileReadRangeRequestSchema.safeParse(args[0]).success
  );
}
