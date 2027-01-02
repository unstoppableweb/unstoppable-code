import { z } from 'zod';
import {
  DEVICE_ID_PATTERN,
  DEVICE_RELAY_INSTALL_ID_PATTERN,
} from '../device-relay';
import { MESSAGING_CHANNEL_IDS } from './index';

export const MESSAGING_DESKTOP_SETUP_PREPARE_PATH =
  '/api/v1/messaging/desktop-setup/prepare';
export const MESSAGING_DESKTOP_SETUP_PATH = '/api/v1/messaging/desktop-setup';

export const MESSAGING_DESKTOP_SETUP_PAIRING_TIMEOUT_MS = 60_000;

export const BOT_TRIGGERS_DESKTOP_SETUP_TARGET = 'bot-triggers';

export const MESSAGING_DESKTOP_SETUP_TARGETS = [
  ...MESSAGING_CHANNEL_IDS,
  BOT_TRIGGERS_DESKTOP_SETUP_TARGET,
] as const;
export type MessagingDesktopSetupTarget =
  (typeof MESSAGING_DESKTOP_SETUP_TARGETS)[number];

export function isMessagingDesktopSetupTarget(
  value: unknown,
): value is MessagingDesktopSetupTarget {
  return MESSAGING_DESKTOP_SETUP_TARGETS.some((target) => target === value);
}

const channelSchema = z.enum(MESSAGING_DESKTOP_SETUP_TARGETS);

export const messagingDesktopSetupPrepareRequestSchema = z.strictObject({
  channel: channelSchema,
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  installId: z.string().regex(DEVICE_RELAY_INSTALL_ID_PATTERN),
});
export type MessagingDesktopSetupPrepareRequest = z.infer<
  typeof messagingDesktopSetupPrepareRequestSchema
>;

export const messagingDesktopSetupPrepareResponseSchema = z.strictObject({
  controllerDeviceId: z.string().regex(DEVICE_ID_PATTERN),
});
export type MessagingDesktopSetupPrepareResponse = z.infer<
  typeof messagingDesktopSetupPrepareResponseSchema
>;

export const messagingDesktopSetupRequestSchema = z.strictObject({
  channel: channelSchema,
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  installId: z.string().regex(DEVICE_RELAY_INSTALL_ID_PATTERN),
  repair: z.boolean(),
});
export type MessagingDesktopSetupRequest = z.infer<
  typeof messagingDesktopSetupRequestSchema
>;

export const MESSAGING_DESKTOP_REMOTE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const messagingDesktopSetupResponseSchema = z.strictObject({
  remoteId: z.string().regex(MESSAGING_DESKTOP_REMOTE_ID_PATTERN),
});
export type MessagingDesktopSetupResponse = z.infer<
  typeof messagingDesktopSetupResponseSchema
>;

export const MESSAGING_DESKTOP_SETUP_REQUEST_REFUSALS = [
  'unauthorized',
  'forbidden',
  'not_enabled',
  'invalid_request',
  'device_not_found',
  'rate_limited',
] as const;

export const MESSAGING_DESKTOP_SETUP_ADMISSION_REFUSALS = [
  'entitlement_denied',
  'personal_account_required',
  'feature_disabled',
  'hosted_pairing_busy',
  'hosted_capacity',
  'entitlement_unavailable',
  'device_relay_not_configured',
] as const;

export const MESSAGING_DESKTOP_SETUP_PAIRING_REFUSALS = [
  'denied',
  'offline',
  'host_unsupported',
  'timeout',
  'failed',
  'link_failed',
] as const;

export const MESSAGING_DESKTOP_SETUP_REFUSALS = [
  ...MESSAGING_DESKTOP_SETUP_REQUEST_REFUSALS,
  ...MESSAGING_DESKTOP_SETUP_ADMISSION_REFUSALS,
  ...MESSAGING_DESKTOP_SETUP_PAIRING_REFUSALS,
  'unavailable',
] as const;
export type MessagingDesktopSetupRefusal =
  (typeof MESSAGING_DESKTOP_SETUP_REFUSALS)[number];

export const MESSAGING_THIS_COMPUTER_SETUP_FAILURES = [
  'not_enabled',
  'signed_out',
  ...MESSAGING_DESKTOP_SETUP_ADMISSION_REFUSALS,
  'forbidden',
  ...MESSAGING_DESKTOP_SETUP_PAIRING_REFUSALS,
  'rate_limited',
] as const;
export type MessagingThisComputerSetupFailure =
  (typeof MESSAGING_THIS_COMPUTER_SETUP_FAILURES)[number];
