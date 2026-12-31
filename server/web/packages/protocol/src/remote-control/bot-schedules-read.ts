import { z } from 'zod';

import type { BotScheduleRow } from '../bots/bot-schedules';
import { BotIdSchema } from '../canopy-core/core/bots/record';

export const RemoteBotSchedulesReadRequestSchema = z.strictObject({
  botId: BotIdSchema,
});
export type RemoteBotSchedulesReadRequest = z.output<
  typeof RemoteBotSchedulesReadRequestSchema
>;

const IsoTimeSchema = z.iso.datetime({ offset: true });

export const RemoteBotScheduleRowSchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  kind: z.enum(['chat', 'workflow']),
  schedule: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('cron'), expression: z.string().min(1) }),
    z.object({ kind: z.literal('once'), runAt: IsoTimeSchema }),
    z.object({ kind: z.literal('unknown') }),
  ]),
  status: z.discriminatedUnion('kind', [
    z.object({
      kind: z.literal('held'),
      hold: z.enum(['shared-bot', 'bot-template', 'other']),
    }),
    z.object({ kind: z.literal('off'), reason: z.string().optional() }),
    z.object({ kind: z.literal('waiting-for-usage-limit') }),
    z.object({
      kind: z.literal('on'),
      waitingForCredits: z.literal(true).optional(),
    }),
  ]),
  nextRunAt: IsoTimeSchema.optional(),
  lastResult: z
    .object({
      status: z.enum(['success', 'failure', 'skipped', 'canceled']),
      completedAt: IsoTimeSchema,
    })
    .optional(),
  local: z.boolean(),
  switchable: z.boolean(),
});
type RemoteBotScheduleRow = z.output<typeof RemoteBotScheduleRowSchema>;

export const RemoteBotSchedulesReadReplySchema = z
  .discriminatedUnion('status', [
    z.object({
      status: z.literal('ok'),
      rows: z.array(RemoteBotScheduleRowSchema),
      timeZone: z.string().min(1).max(100),
    }),
    z.object({ status: z.literal('off') }),
    z.object({ status: z.literal('unreadable') }),
  ])
  .transform((reply) => {
    if (reply.status !== 'ok') return reply;
    return {
      ...reply,
      rows: reply.rows.map((row): BotScheduleRow =>
        row.status.kind === 'on' && row.status.waitingForCredits === true
          ? { ...row, status: { kind: 'waiting-for-credits' } }
          : row,
      ),
    };
  });
export type RemoteBotSchedulesReadWireReply = z.input<
  typeof RemoteBotSchedulesReadReplySchema
>;
export type RemoteBotSchedulesReadReply = z.output<
  typeof RemoteBotSchedulesReadReplySchema
>;

export function remoteBotScheduleRow(
  row: BotScheduleRow,
): RemoteBotScheduleRow {
  const { schedule, status, lastResult } = row;
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    schedule:
      schedule.kind === 'cron'
        ? { kind: 'cron', expression: schedule.expression }
        : schedule.kind === 'once'
          ? { kind: 'once', runAt: schedule.runAt }
          : { kind: 'unknown' },
    status:
      status.kind === 'held'
        ? { kind: 'held', hold: status.hold }
        : status.kind === 'off'
          ? status.reason === undefined
            ? { kind: 'off' }
            : { kind: 'off', reason: status.reason }
          : status.kind === 'waiting-for-credits'
            ? { kind: 'on', waitingForCredits: true }
            : { kind: status.kind },
    ...(row.nextRunAt === undefined ? {} : { nextRunAt: row.nextRunAt }),
    ...(lastResult === undefined
      ? {}
      : {
          lastResult: {
            status: lastResult.status,
            completedAt: lastResult.completedAt,
          },
        }),
    local: row.local,
    switchable: row.switchable,
  };
}
