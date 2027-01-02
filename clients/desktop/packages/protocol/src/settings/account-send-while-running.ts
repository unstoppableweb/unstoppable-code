import { z } from 'zod';
import {
  isSendWhileRunning,
  SEND_WHILE_RUNNING_CHOICES,
  type SendWhileRunning,
} from '../remote-control/shell/input-delivery';
import { loadedAccountSchema } from './account-precondition';

export const ACCOUNT_SEND_WHILE_RUNNING_PATH =
  '/api/account/appearance/send-while-running';

const sendWhileRunningSchema = z.enum(SEND_WHILE_RUNNING_CHOICES);

export const accountSendWhileRunningSchema = z.strictObject({
  sendWhileRunning: sendWhileRunningSchema.nullable(),
  steerByDefault: z.boolean().optional(),
});

export type AccountSendWhileRunning = z.infer<
  typeof accountSendWhileRunningSchema
>;

export const accountSendWhileRunningForAccountSchema =
  accountSendWhileRunningSchema.extend({ account: loadedAccountSchema });

export type AccountSendWhileRunningForAccount = z.infer<
  typeof accountSendWhileRunningForAccountSchema
>;

export const accountSendWhileRunningUpdateSchema = z.strictObject({
  sendWhileRunning: sendWhileRunningSchema,
});

export type AccountSendWhileRunningUpdate = z.infer<
  typeof accountSendWhileRunningUpdateSchema
>;

export const accountSendWhileRunningUpdateInputSchema = z.strictObject({
  sendWhileRunning: sendWhileRunningSchema,
  account: loadedAccountSchema,
});

export type AccountSendWhileRunningUpdateInput = z.infer<
  typeof accountSendWhileRunningUpdateInputSchema
>;

export function readStoredSendWhileRunning(
  stored: unknown,
): SendWhileRunning | null {
  return isSendWhileRunning(stored) ? stored : null;
}
