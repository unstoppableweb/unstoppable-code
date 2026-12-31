import { z } from 'zod';

import { WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_FILE_BYTES } from '../canopy-core/worker/filesystem-document-bytes';

/**
 * One byte range of a worktree file, read by a paired phone over the
 * tunneled `file:read-range` channel to download a file it cannot show (a
 * PDF, a video, an Office document, a large picture). The host serves it
 * from `worker.filesystem.documentBytes.read`, with the scoping, roots and
 * secret screen of the phone's `file:read-content`. Among the restricted
 * controller profiles only mobile has the channel (an ordinary desktop
 * controller has the whole tunnel).
 *
 * Any regular file inside the worktree's roots is readable, whatever its
 * type. The phone reads the file in order, passing the `version` of its
 * first range with every later one, and the host answers `changed` once the
 * file is no longer that version.
 */
export const REMOTE_CONTROL_FILE_READ_RANGE_CHANNEL = 'file:read-range';

/** Bytes one range returns at most (1 MiB, about 1.4 MiB as base64). */
export const REMOTE_CONTROL_FILE_READ_RANGE_MAX_LENGTH = 1024 * 1024;

/** The largest file a phone downloads (100 MiB). */
export const REMOTE_CONTROL_FILE_READ_RANGE_MAX_FILE_BYTES =
  WORKER_FILESYSTEM_DOCUMENT_BYTES_MAX_FILE_BYTES;

const localId = z.string().min(1).max(256);

export const RemoteControlFileReadRangeRequestSchema = z.strictObject({
  /** This computer's path, exactly as `file:read-content` takes it. */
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
  /** The `version` an earlier range of this download answered. */
  version: z.string().min(1).max(512).optional(),
});
export type RemoteControlFileReadRangeRequest = z.output<
  typeof RemoteControlFileReadRangeRequestSchema
>;

/**
 * - `bytes`: base64 of bytes `[offset, offset + returnedBytes)`, never more
 *   than the request's `length`; a range at `offset == sizeBytes` returns
 *   none. `version` is the file's opaque version, as
 *   `worker.filesystem.file.read` reports it.
 * - `missing`: the file does not exist.
 * - `changed`: the request's `version` is no longer the file's, or the file
 *   changed while the range was read.
 * - `too-large`: the file is over `maxBytes` (100 MiB).
 * - `hidden`: the range, or the bytes screened around it, holds a secret an
 *   agent was given, so the file can't be downloaded.
 *
 * A folder, a path outside the worktree's roots, a range past the end of
 * the file, or a secret store that can't be read fail as `file:read-content`
 * fails for them.
 */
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

/** Whether a controller's arguments are one well-formed range request. */
export function fileReadRangeArgsAllowed(args: readonly unknown[]): boolean {
  return (
    args.length === 1 &&
    RemoteControlFileReadRangeRequestSchema.safeParse(args[0]).success
  );
}
