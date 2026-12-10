// ---------------------------------------------------------------------------
// A Slack thread's human messages as the `channel_threads` row keeps them
// (CAN-9835), read by every ambient gate that asks whether someone answered:
// the dispatch worker's re-check and the reply reservation. Each selects the
// columns as `humanColumns` and judges them with `slackHumanAnsweredAfter`,
// so the rule lives in one place.
// ---------------------------------------------------------------------------

import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../../generated/client';
import {
  slackHumanAnsweredAfter,
  type SlackThreadHumans,
} from '../follow-up-store';

/** The row's human-message columns, from a `channel_threads` row read as `t`. */
export const THREAD_HUMAN_COLUMNS = Prisma.sql`
  t."last_human_message_id", t."last_human_sender_id",
  t."last_human_sender_message_id", t."last_other_human_message_id"`;

/** The columns, nullable: a thread with no row has no human message. */
export const ThreadHumanFields = {
  last_human_message_id: z.string().nullable(),
  last_human_sender_id: z.string().nullable(),
  last_human_sender_message_id: z.string().nullable(),
  last_other_human_message_id: z.string().nullable(),
};

type ThreadHumanRow = {
  readonly [K in keyof typeof ThreadHumanFields]: string | null;
};

/**
 * The thread's human messages from its row's columns. The stored sender is
 * the latest's only while it names the latest: a writer from before CAN-9835
 * moves the latest alone, and its sender then reads as unknown, so as
 * someone else.
 */
export function threadHumansOf(row: ThreadHumanRow): SlackThreadHumans {
  return {
    lastTs: row.last_human_message_id,
    lastSenderUserId:
      row.last_human_sender_message_id === row.last_human_message_id
        ? row.last_human_sender_id
        : null,
    lastOtherTs: row.last_other_human_message_id,
  };
}

/**
 * Whether someone other than the message's own sender wrote in the thread
 * after it, from the thread row's columns.
 */
export function humanAnsweredAfter(
  row: ThreadHumanRow,
  message: { readonly messageTs: string; readonly senderUserId: string },
): boolean {
  return slackHumanAnsweredAfter(threadHumansOf(row), message);
}
