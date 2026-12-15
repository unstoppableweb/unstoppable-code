import { z } from 'zod';

import { BotIdSchema, BotRecordSchema } from '../canopy-core/core/bots/record';
import { BotArchiveStepSchema } from '../canopy-core/core/bots/schemas';

/**
 * Archive and Unarchive a Bot over Remote Control (CAN-8299, BOTS-56): the
 * tunneled channels `bots:archive`, `bots:unarchive` and
 * `bots:archive-progress`. The host serves them from `core.bots.archive`,
 * `.unarchive` and `.archive.progress`, only to a controller it announced
 * `features.botsArchive` to, and the shared client sends nothing to a host
 * that did not.
 *
 * Archive stops every activity of the Bot first and archives it only when all
 * of it stopped. A refusal is a typed reply, never a thrown error, so the
 * controller can show the host's own sentence (which activity could not be
 * stopped, and that the Bot was not archived).
 */

/**
 * The request of each channel: the one custom Bot it names. CAN-9988: no
 * sharing choice crosses Remote Control; its archive always stops sharing.
 */
export const RemoteBotArchiveRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotArchiveRequest = z.output<
  typeof RemoteBotArchiveRequestSchema
>;

/**
 * The Bot record as a controller reads it: unknown keys a newer host adds
 * are dropped instead of refusing the whole reply.
 */
export const RemoteBotRecordSchema = z.object(BotRecordSchema.shape);

/**
 * `bots:list` as a controller reads it (CAN-7400): the visible Bots, each
 * with newer keys dropped.
 */
export const RemoteBotListReplySchema = z.object({
  bots: z.array(RemoteBotRecordSchema),
});

/** An archive step as a controller reads it, newer keys dropped. */
export const RemoteBotArchiveStepSchema = z.object(BotArchiveStepSchema.shape);

/**
 * Reply of `bots:archive` and `bots:unarchive`. A refusal's `reason` is the
 * registry's `details.reason` (`archive_incomplete`, `archive_in_progress`,
 * `default_bot_protected`, `unknown_bot`, `experiment_off`,
 * `storage_failed`, ...) and `message` its sentence when it sent one. The
 * reason is an open string here: a newer host may add one, which an older
 * controller reads as unavailable.
 */
export const RemoteBotArchiveReplySchema = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), bot: RemoteBotRecordSchema }),
  z.object({
    ok: z.literal(false),
    reason: z.string().min(1).max(100),
    message: z.string().min(1).max(2000).nullable(),
  }),
]);

/** Reply of `bots:archive-progress`: the running archive's steps, or null. */
export const RemoteBotArchiveProgressReplySchema = z.object({
  steps: z.array(RemoteBotArchiveStepSchema).nullable(),
});
export type RemoteBotArchiveReply = z.output<
  typeof RemoteBotArchiveReplySchema
>;
export type RemoteBotArchiveProgressReply = z.output<
  typeof RemoteBotArchiveProgressReplySchema
>;
