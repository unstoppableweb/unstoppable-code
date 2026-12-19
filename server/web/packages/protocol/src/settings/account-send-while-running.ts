import { z } from 'zod';
import {
  isSendWhileRunning,
  SEND_WHILE_RUNNING_CHOICES,
  type SendWhileRunning,
} from '../remote-control/shell/input-delivery';
import { loadedAccountSchema } from './account-precondition';

/**
 * Web Account → Appearance → "When a turn is running" (CAN-7352): the
 * account's saved Steer or Queue choice, on its own route so the chat detail
 * contract stays as it is. Desktop keeps its own choice per computer
 * (`PreferencesData.sendWhileRunning`); the two are not synced.
 */
export const ACCOUNT_SEND_WHILE_RUNNING_PATH =
  '/api/account/appearance/send-while-running';

const sendWhileRunningSchema = z.enum(SEND_WHILE_RUNNING_CHOICES);

/**
 * The load: the saved choice (`null` while none is saved, or when the stored
 * value is not a known choice; Steer applies then, through
 * `resolveSendWhileRunningPreference`).
 *
 * `steerByDefault` is unread compatibility (CAN-10532): it was the retired
 * Labs "Steer by default" state. The server still answers `true` so older
 * bundles, which require it and hide the row while it is false, show the row
 * with Steer as the default; an older server's value is accepted and ignored.
 */
export const accountSendWhileRunningSchema = z.strictObject({
  sendWhileRunning: sendWhileRunningSchema.nullable(),
  steerByDefault: z.boolean().optional(),
});

export type AccountSendWhileRunning = z.infer<
  typeof accountSendWhileRunningSchema
>;

/** The load as the route answers it: with the account it was read for. */
export const accountSendWhileRunningForAccountSchema =
  accountSendWhileRunningSchema.extend({ account: loadedAccountSchema });

export type AccountSendWhileRunningForAccount = z.infer<
  typeof accountSendWhileRunningForAccountSchema
>;

/** A save's answer: the choice the account now holds. */
export const accountSendWhileRunningUpdateSchema = z.strictObject({
  sendWhileRunning: sendWhileRunningSchema,
});

export type AccountSendWhileRunningUpdate = z.infer<
  typeof accountSendWhileRunningUpdateSchema
>;

/** A save: the choice, with the account the row was loaded for (CAN-9860). */
export const accountSendWhileRunningUpdateInputSchema = z.strictObject({
  sendWhileRunning: sendWhileRunningSchema,
  account: loadedAccountSchema,
});

export type AccountSendWhileRunningUpdateInput = z.infer<
  typeof accountSendWhileRunningUpdateInputSchema
>;

/** A stored value as a choice: anything but `steer` or `queue` is unset. */
export function readStoredSendWhileRunning(
  stored: unknown,
): SendWhileRunning | null {
  return isSendWhileRunning(stored) ? stored : null;
}
