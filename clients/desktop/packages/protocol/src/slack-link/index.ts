import { z } from 'zod';
import {
  DEVICE_ID_PATTERN,
  DEVICE_RELAY_INSTALL_ID_PATTERN,
} from '../device-relay';
import {
  MESSAGING_DESKTOP_SETUP_ADMISSION_REFUSALS,
  MESSAGING_DESKTOP_SETUP_PAIRING_REFUSALS,
  MESSAGING_DESKTOP_SETUP_REQUEST_REFUSALS,
} from '../messaging-channels/desktop-setup';

export const SLACK_DESKTOP_CONNECT_PREPARE_PATH =
  '/api/v1/slack/link/desktop-connect/prepare';
export const SLACK_DESKTOP_CONNECT_PATH = '/api/v1/slack/link/desktop-connect';

export const slackDesktopConnectPrepareRequestSchema = z.strictObject({
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  installId: z.string().regex(DEVICE_RELAY_INSTALL_ID_PATTERN),
});
export type SlackDesktopConnectPrepareRequest = z.infer<
  typeof slackDesktopConnectPrepareRequestSchema
>;

export const slackDesktopConnectPrepareResponseSchema = z.strictObject({
  controllerDeviceId: z.string().regex(DEVICE_ID_PATTERN),
});
export type SlackDesktopConnectPrepareResponse = z.infer<
  typeof slackDesktopConnectPrepareResponseSchema
>;

export const slackDesktopConnectRequestSchema = z.strictObject({
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  installId: z.string().regex(DEVICE_RELAY_INSTALL_ID_PATTERN),
  repair: z.boolean(),
});
export type SlackDesktopConnectRequest = z.infer<
  typeof slackDesktopConnectRequestSchema
>;

export const slackDesktopConnectResponseSchema = z.strictObject({
  intent: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
});
export type SlackDesktopConnectResponse = z.infer<
  typeof slackDesktopConnectResponseSchema
>;

export const SLACK_DESKTOP_CONNECT_REQUEST_REFUSALS =
  MESSAGING_DESKTOP_SETUP_REQUEST_REFUSALS;

export const SLACK_DESKTOP_CONNECT_ADMISSION_REFUSALS =
  MESSAGING_DESKTOP_SETUP_ADMISSION_REFUSALS;

export const SLACK_DESKTOP_CONNECT_PAIRING_REFUSALS =
  MESSAGING_DESKTOP_SETUP_PAIRING_REFUSALS;

export const SLACK_DESKTOP_CONNECT_REFUSALS = [
  ...SLACK_DESKTOP_CONNECT_REQUEST_REFUSALS,
  ...SLACK_DESKTOP_CONNECT_ADMISSION_REFUSALS,
  ...SLACK_DESKTOP_CONNECT_PAIRING_REFUSALS,
  'too_many_attempts',
  'unavailable',
] as const;
export type SlackDesktopConnectRefusal =
  (typeof SLACK_DESKTOP_CONNECT_REFUSALS)[number];

export const slackDesktopConnectRefusalResponseSchema = z.strictObject({
  error: z.enum(SLACK_DESKTOP_CONNECT_REFUSALS),
  code: z.enum(SLACK_DESKTOP_CONNECT_REFUSALS),
});
export type SlackDesktopConnectRefusalResponse = z.infer<
  typeof slackDesktopConnectRefusalResponseSchema
>;
