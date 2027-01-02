import { z } from 'zod';

export const SLACK_THREAD_ACTION_TYPES = [
  'slack_thread.read',
  'slack_thread.open_file',
] as const;

const slackThreadTokenSchema = z
  .string()
  .min(3)
  .max(2_048)
  .regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

export const slackThreadActionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('slack_thread.read'),
    cursor: slackThreadTokenSchema.optional(),
  }),
  z.strictObject({
    type: z.literal('slack_thread.open_file'),
    handle: slackThreadTokenSchema,
  }),
]);

export type SlackThreadAction = z.infer<typeof slackThreadActionSchema>;
