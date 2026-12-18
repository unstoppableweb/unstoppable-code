/**
 * Desktop setup for a messaging channel: the wire contract (CAN-7606,
 * generalized from Connect Slack for every channel).
 *
 * Before a channel step that needs a computer set up for agents (Slack's
 * connect intent, Telegram's deep link, a webhook token), desktop main gets
 * the computer it runs on ready with two web calls, authenticated with its
 * own `csk_` key:
 *
 * - `POST /api/v1/messaging/desktop-setup/prepare` checks that the channel is
 *   offered to the account, that this computer's relay device belongs to the
 *   account and that hosted admission would admit it, and returns the
 *   account's hosted root relay device id, which the desktop arms its
 *   prompt-free pairing expectation with. A refusal changes nothing.
 * - `POST /api/v1/messaging/desktop-setup` pairs this computer for agents
 *   when it isn't paired (or when the desktop asks to repair) and returns its
 *   agent remote id, which the channel step names the computer by.
 *
 * Both answer `{ error: <refusal>, code: <refusal> }` on any refusal. Slack's
 * older routes (`../slack-link`) run the same checks and pairing and keep
 * their own paths for desktops released before these.
 */
import { z } from 'zod';
import {
  DEVICE_ID_PATTERN,
  DEVICE_RELAY_INSTALL_ID_PATTERN,
} from '../device-relay';
import { MESSAGING_CHANNEL_IDS } from './index';

export const MESSAGING_DESKTOP_SETUP_PREPARE_PATH =
  '/api/v1/messaging/desktop-setup/prepare';
export const MESSAGING_DESKTOP_SETUP_PATH = '/api/v1/messaging/desktop-setup';

/**
 * The longest the setup route waits for a pairing before it answers
 * `timeout` and cancels it. A prompt-free pairing finishes in seconds.
 */
export const MESSAGING_DESKTOP_SETUP_PAIRING_TIMEOUT_MS = 60_000;

/**
 * Bot triggers (CAN-10271): Linear and a Bot's webhook reach Bots through a
 * computer paired for agents. A setup target, not a messaging channel: it
 * pairs and turns on Allow incoming, and never listens for a channel.
 */
export const BOT_TRIGGERS_DESKTOP_SETUP_TARGET = 'bot-triggers';

/** What a desktop may set itself up for: each messaging channel, and Bot triggers. */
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

/**
 * The channel (or Bot triggers) being set up, and this computer: relay
 * device and install. The field keeps its name for older desktops.
 */
export const messagingDesktopSetupPrepareRequestSchema = z.strictObject({
  channel: channelSchema,
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  installId: z.string().regex(DEVICE_RELAY_INSTALL_ID_PATTERN),
});
export type MessagingDesktopSetupPrepareRequest = z.infer<
  typeof messagingDesktopSetupPrepareRequestSchema
>;

export const messagingDesktopSetupPrepareResponseSchema = z.strictObject({
  /** The account's hosted root relay device id. */
  controllerDeviceId: z.string().regex(DEVICE_ID_PATTERN),
});
export type MessagingDesktopSetupPrepareResponse = z.infer<
  typeof messagingDesktopSetupPrepareResponseSchema
>;

export const messagingDesktopSetupRequestSchema = z.strictObject({
  channel: channelSchema,
  deviceId: z.string().regex(DEVICE_ID_PATTERN),
  installId: z.string().regex(DEVICE_RELAY_INSTALL_ID_PATTERN),
  /**
   * Pair again even when the web still records this computer as paired: the
   * desktop sets it when it holds no hosted controller of its own.
   */
  repair: z.boolean(),
});
export type MessagingDesktopSetupRequest = z.infer<
  typeof messagingDesktopSetupRequestSchema
>;

/** The agent remote id channel steps name a computer by (a UUID). */
export const MESSAGING_DESKTOP_REMOTE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const messagingDesktopSetupResponseSchema = z.strictObject({
  /** This computer's agent remote id, now paired for agents. */
  remoteId: z.string().regex(MESSAGING_DESKTOP_REMOTE_ID_PATTERN),
});
export type MessagingDesktopSetupResponse = z.infer<
  typeof messagingDesktopSetupResponseSchema
>;

/** Request and account refusals both routes share. */
export const MESSAGING_DESKTOP_SETUP_REQUEST_REFUSALS = [
  /** Missing, invalid or revoked key (401). */
  'unauthorized',
  /** Guest or service-account key, or an account that isn't active (403). */
  'forbidden',
  /** The channel isn't offered to this account (404). */
  'not_enabled',
  /** Malformed body (400). */
  'invalid_request',
  /** The relay device or install isn't this account's (404). */
  'device_not_found',
  /**
   * Too many failed attempts with this key or from this client, refused
   * before the key lookup (429, CAN-8220). Retry after `Retry-After`.
   */
  'rate_limited',
] as const;

/** Hosted admission refusals, as `/api/v1/mcp/remotes/pair` answers them. */
export const MESSAGING_DESKTOP_SETUP_ADMISSION_REFUSALS = [
  'entitlement_denied',
  'personal_account_required',
  'feature_disabled',
  'hosted_pairing_busy',
  'hosted_capacity',
  'entitlement_unavailable',
  'device_relay_not_configured',
] as const;

/** Pairing outcomes other than success (the setup route only). */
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
  /** A store or server failure (503). */
  'unavailable',
] as const;
export type MessagingDesktopSetupRefusal =
  (typeof MESSAGING_DESKTOP_SETUP_REFUSALS)[number];

/**
 * Why setting this computer up for a channel did not finish, as desktop
 * main reports it to the settings section (the desktop's own reasons and
 * the web's refusals it passes through). Defined once here so desktop and
 * the shared settings UI can't drift.
 *
 * - `not_enabled`: the channel is off for this app or account.
 * - `signed_out`: no account (or a guest) is signed in.
 * - The hosted admission refusals, and `forbidden` (this computer's relay
 *   device is not this account's).
 * - The pairing refusals; `timeout` is also the setup's 2-minute deadline.
 * - `rate_limited`: too many failed key checks (CAN-8220).
 */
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
