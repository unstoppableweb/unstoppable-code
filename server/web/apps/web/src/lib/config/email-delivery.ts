// ---------------------------------------------------------------------------
// Email delivery settings (CAN-7959).
//
// Pure readers shared by the boot check (`validateEnv`) and the running app
// (`lib/email/email-transport-composition.ts`), so the two can never disagree
// about which transport is in effect or how SMTP is configured. Imports
// nothing outside `lib/config`, so the boot bundle can load it.
// ---------------------------------------------------------------------------

import {
  EMAIL_SUBMIT_MAX_TIMEOUT_MS,
  EMAIL_TRANSPORT_IDS,
  SMTP_SECURE_MODES,
  type EmailTransportId,
  type Profile,
  type SmtpSecureMode,
} from './env-schema';
import { readSetting, type EnvSource } from './read-setting';

function isEmailTransportId(value: string): value is EmailTransportId {
  return EMAIL_TRANSPORT_IDS.some((id) => id === value);
}

function isSmtpSecureMode(value: string): value is SmtpSecureMode {
  return SMTP_SECURE_MODES.some((mode) => mode === value);
}

/** The transport `CANOPY_EMAIL_TRANSPORT` names; undefined when unset or invalid. */
export function configuredEmailTransport(
  env: EnvSource = process.env,
): EmailTransportId | undefined {
  const value = readSetting('CANOPY_EMAIL_TRANSPORT', env);
  return value !== undefined && isEmailTransportId(value) ? value : undefined;
}

/**
 * The transport in effect: the setting, else `pubsub` under `hosted` and
 * `smtp` under `selfhost` (and under an unknown profile, which never boots).
 */
export function effectiveEmailTransport(
  profile: Profile | null,
  env: EnvSource = process.env,
): EmailTransportId {
  return (
    configuredEmailTransport(env) ?? (profile === 'hosted' ? 'pubsub' : 'smtp')
  );
}

/** `CANOPY_SMTP_SECURE`, defaulting to `starttls`. */
export function smtpSecureMode(env: EnvSource = process.env): SmtpSecureMode {
  const value = readSetting('CANOPY_SMTP_SECURE', env);
  return value !== undefined && isSmtpSecureMode(value) ? value : 'starttls';
}

function readIntegerInRange(
  value: string | undefined,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined || !/^\d+$/.test(value)) return undefined;
  const parsed = Number(value);
  return parsed >= min && parsed <= max ? parsed : undefined;
}

/** `CANOPY_SMTP_PORT`, else 465 for implicit TLS and 587 otherwise. */
export function smtpPort(env: EnvSource = process.env): number {
  return (
    readIntegerInRange(readSetting('CANOPY_SMTP_PORT', env), 1, 65_535) ??
    (smtpSecureMode(env) === 'tls' ? 465 : 587)
  );
}

/** `CANOPY_SMTP_TIMEOUT_MS`, never above {@link EMAIL_SUBMIT_MAX_TIMEOUT_MS}. */
export function smtpTimeoutMs(env: EnvSource = process.env): number {
  return (
    readIntegerInRange(
      readSetting('CANOPY_SMTP_TIMEOUT_MS', env),
      1_000,
      EMAIL_SUBMIT_MAX_TIMEOUT_MS,
    ) ?? EMAIL_SUBMIT_MAX_TIMEOUT_MS
  );
}

export interface SmtpSettings {
  readonly host: string | undefined;
  readonly port: number;
  readonly secure: SmtpSecureMode;
  readonly username: string | undefined;
  readonly password: string | undefined;
  readonly timeoutMs: number;
  readonly fromAddress: string | undefined;
  /** Undefined means the brand's display name, resolved by the transport. */
  readonly fromName: string | undefined;
}

export function readSmtpSettings(env: EnvSource = process.env): SmtpSettings {
  return {
    host: readSetting('CANOPY_SMTP_HOST', env),
    port: smtpPort(env),
    secure: smtpSecureMode(env),
    username: readSetting('CANOPY_SMTP_USERNAME', env),
    password: readSetting('CANOPY_SMTP_PASSWORD', env),
    timeoutMs: smtpTimeoutMs(env),
    fromAddress: readSetting('CANOPY_EMAIL_FROM_ADDRESS', env),
    fromName: readSetting('CANOPY_EMAIL_FROM_NAME', env),
  };
}

const IPV4_LOOPBACK = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Loopback means exactly `localhost`, `127.0.0.0/8` and `::1`. A compose
 * service name such as `mailpit` is not loopback.
 */
export function isLoopbackSmtpHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[(.*)\]$/, '$1');
  if (normalized === 'localhost' || normalized === '::1') return true;
  const match = IPV4_LOOPBACK.exec(normalized);
  if (match === null) return false;
  return match.slice(1).every((octet) => Number(octet) <= 255);
}

/** A header value that could start a new header line. */
export function containsLineBreak(value: string): boolean {
  return value.includes('\r') || value.includes('\n');
}
