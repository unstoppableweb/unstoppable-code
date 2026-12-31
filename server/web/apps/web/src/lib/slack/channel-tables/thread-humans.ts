import 'server-only';
import { z } from 'zod';
import { Prisma } from '../../../../generated/client';
import {
  slackHumanAnsweredAfter,
  type SlackThreadHumans,
} from '../follow-up-store';

export const THREAD_HUMAN_COLUMNS = Prisma.sql`
  t."last_human_message_id", t."last_human_sender_id",
  t."last_human_sender_message_id", t."last_other_human_message_id"`;

export const ThreadHumanFields = {
  last_human_message_id: z.string().nullable(),
  last_human_sender_id: z.string().nullable(),
  last_human_sender_message_id: z.string().nullable(),
  last_other_human_message_id: z.string().nullable(),
};

type ThreadHumanRow = {
  readonly [K in keyof typeof ThreadHumanFields]: string | null;
};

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

export function humanAnsweredAfter(
  row: ThreadHumanRow,
  message: { readonly messageTs: string; readonly senderUserId: string },
): boolean {
  return slackHumanAnsweredAfter(threadHumansOf(row), message);
}
