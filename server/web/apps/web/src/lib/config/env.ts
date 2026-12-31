import type { z } from 'zod';
import {
  containsLineBreak,
  effectiveEmailTransport,
  isLoopbackSmtpHost,
} from './email-delivery';
import { activeEncryptionKeyProblem } from './encryption-key';
import { readSetting, type EnvSource } from './read-setting';
import {
  isPairedProviderPartial,
  PAIRED_PROVIDER_SETTINGS,
} from './social-provider-settings';
import {
  resolveImageModeration,
  resolveStorageBackend,
  S3_REQUIRED_SETTINGS,
  S3_SETTINGS,
  type StorageBackend,
} from './storage-settings';
import { readHostnameListSetting, readOriginListSetting } from './strict-list';
import { findTestSwitches, TEST_SWITCH_REFUSAL_REASON } from './test-switches';
import {
  ENV_SETTINGS,
  ENV_SETTING_PATTERNS,
  MARKETING_SITE_SETTING,
  PROFILE_SETTING,
  PROFILES,
  type Profile,
  type SettingName,
} from './env-schema';

export { readSetting, type EnvSource } from './read-setting';

const TRUE_VALUES = new Set(['1', 'true', 'yes', 'on']);

export function readBooleanSetting(
  name: SettingName,
  env: EnvSource = process.env,
): boolean {
  const value = readSetting(name, env);
  return value !== undefined && TRUE_VALUES.has(value.toLowerCase());
}

export function readCsvSetting(
  name: SettingName,
  env: EnvSource = process.env,
): string[] {
  const value = readSetting(name, env);
  if (value === undefined) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function readParsedSetting<T extends z.ZodType>(
  name: SettingName,
  schema: T,
  env: EnvSource = process.env,
): z.output<T> | undefined {
  const value = readSetting(name, env);
  if (value === undefined) return undefined;
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

export class InvalidProfileError extends Error {
  override readonly name = 'InvalidProfileError';
  constructor() {
    super(
      `${PROFILE_SETTING} must be one of ${PROFILES.join(', ')}, or unset for hosted.`,
    );
  }
}

function isProfile(value: string): value is Profile {
  return PROFILES.some((profile) => profile === value);
}

export function parseProfile(env: EnvSource = process.env): Profile | null {
  const raw = env[PROFILE_SETTING]?.trim() ?? '';
  if (raw === '') return 'hosted';
  return isProfile(raw) ? raw : null;
}

export function activeProfile(env: EnvSource = process.env): Profile {
  const profile = parseProfile(env);
  if (profile === null) throw new InvalidProfileError();
  return profile;
}

export function isSelfhostProfile(env: EnvSource = process.env): boolean {
  return activeProfile(env) === 'selfhost';
}

export function requiredSettings(profile: Profile): SettingName[] {
  const names: SettingName[] = [];
  for (const name of Object.keys(ENV_SETTINGS)) {
    if (!isDeclared(name)) continue;
    if (ENV_SETTINGS[name].profiles[profile] === 'required') names.push(name);
  }
  return names.sort();
}

function isDeclared(name: string): name is SettingName {
  return Object.hasOwn(ENV_SETTINGS, name);
}

const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function allowsUnknownHostDefault(
  env: EnvSource = process.env,
): boolean {
  return (
    env.NODE_ENV !== 'production' ||
    env.CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT === 'true'
  );
}

let publicHostnameCache: { raw: string; hostname: string | null } | null = null;

export function publicOriginHostname(
  env: EnvSource = process.env,
): string | null {
  const raw = env.BETTER_AUTH_URL?.trim() ?? '';
  if (publicHostnameCache?.raw === raw) return publicHostnameCache.hostname;
  let hostname: string | null = null;
  if (raw) {
    try {
      hostname = new URL(raw).hostname.toLowerCase().replace(/\.$/, '') || null;
    } catch {
      hostname = null;
    }
  }
  publicHostnameCache = { raw, hostname };
  return hostname;
}

export function selfhostPublicHostname(
  env: EnvSource = process.env,
): string | null {
  if (parseProfile(env) !== 'selfhost') return null;
  return publicOriginHostname(env);
}

export interface EnvFinding {
  readonly setting: string;
  readonly reason: string;
}

export interface EnvValidation {
  readonly profile: Profile | null;
  readonly missing: readonly EnvFinding[];
  readonly invalid: readonly EnvFinding[];
  readonly warnings: readonly EnvFinding[];
}

const AGENTIC_CORE_CONNECTION: readonly SettingName[] = [
  'AGENTIC_CORE_BASE_URL',
  'AGENTIC_CORE_AUTH_TOKEN',
  'AGENTIC_CORE_CLOUD_AGENT_ID',
];
const DEVICE_RELAY_CONNECTION: readonly SettingName[] = [
  'DEVICE_RELAY_URL',
  'DEVICE_RELAY_TOKEN_SECRET',
];

const ENCRYPTION_KEY_PATTERN = ENV_SETTING_PATTERNS.find(
  (entry) => entry.group === 'encryption',
);

const STRICT_SETTINGS: readonly SettingName[] = [
  MARKETING_SITE_SETTING,
  'CANOPY_SIGN_UP',
  'CANOPY_EMAIL_TRANSPORT',
  'CANOPY_SMTP_SECURE',
  'CANOPY_STORAGE_BACKEND',
  'CANOPY_IMAGE_MODERATION',
];
const SELFHOST_STRICT_SETTINGS: readonly SettingName[] = ['BETTER_AUTH_URL'];
const STORAGE_CHOICES: readonly SettingName[] = [
  'CANOPY_STORAGE_BACKEND',
  'CANOPY_IMAGE_MODERATION',
];

export const HOSTED_FORMERLY_DEFAULTED: readonly SettingName[] = [
  'AGENTIC_CORE_DIRECT_ORIGINS',
  'APPLE_CLIENT_ID',
  'CANOPY_RELEASE_NOTES_OIDC_AUDIENCE',
  'CANOPY_RELEASE_NOTES_REPOSITORY',
  'CANOPY_RELEASE_NOTES_REPOSITORY_ID',
  'CANOPY_RELEASE_NOTES_REPOSITORY_OWNER_ID',
  'CANOPY_UPDATE_BASE_URL',
  'CANOPY_WEB_SSO_ENTRY_HOSTS',
  'GCS_PUBLIC_ASSETS_BUCKET',
  'GCS_USER_IMAGES_QUARANTINE_BUCKET',
  'SLACK_SIGNUP_FEED_CHANNEL_ID',
];
const GCS_ONLY_FORMERLY_DEFAULTED: readonly SettingName[] = [
  'GCS_PUBLIC_ASSETS_BUCKET',
  'GCS_USER_IMAGES_QUARANTINE_BUCKET',
];

function isSet(env: EnvSource, name: string): boolean {
  return Boolean(env[name]?.trim());
}

function isLoopbackHostname(hostname: string): boolean {
  return LOOPBACK_HOSTNAMES.has(hostname);
}

function storageEnv(profile: Profile, env: EnvSource): EnvSource {
  const scoped: EnvSource = { ...env, [PROFILE_SETTING]: profile };
  for (const name of STORAGE_CHOICES) {
    const value = readSetting(name, scoped);
    if (
      value !== undefined &&
      !ENV_SETTINGS[name].parse.safeParse(value).success
    )
      delete scoped[name];
  }
  return scoped;
}

function isStrictSetting(
  name: SettingName,
  profile: Profile,
  backend: StorageBackend,
): boolean {
  if (name === 'CANOPY_STORAGE_LOCAL_DIR') return backend === 'local';
  return (
    STRICT_SETTINGS.includes(name) ||
    (profile === 'selfhost' && SELFHOST_STRICT_SETTINGS.includes(name))
  );
}

function storageFindings(
  profile: Profile,
  env: EnvSource,
  backend: StorageBackend,
  missing: EnvFinding[],
  warnings: EnvFinding[],
): void {
  if (backend === 's3') {
    for (const name of S3_REQUIRED_SETTINGS) {
      if (!isSet(env, name)) {
        missing.push({
          setting: name,
          reason: 'is not set, and CANOPY_STORAGE_BACKEND is s3',
        });
      }
    }
  } else {
    for (const name of S3_SETTINGS) {
      if (isSet(env, name)) {
        warnings.push({
          setting: name,
          reason: `is set but ignored, because CANOPY_STORAGE_BACKEND is ${backend}`,
        });
      }
    }
  }
  if (profile === 'hosted' && backend === 'local') {
    warnings.push({
      setting: 'CANOPY_STORAGE_BACKEND',
      reason:
        'is local under hosted; objects stay on one disk that every web and worker pod must share',
    });
  }
  const moderation = resolveImageModeration(storageEnv(profile, env));
  if (profile === 'hosted' && moderation === 'off') {
    warnings.push({
      setting: 'CANOPY_IMAGE_MODERATION',
      reason:
        'is off under hosted; uploaded avatars and logos are not moderated',
    });
  }
  if (
    moderation === 'vision' &&
    !isSet(env, 'LOCAL_GS_UPLOAD_KEY') &&
    !isSet(env, 'GCS_RUNTIME_SERVICE_ACCOUNT')
  ) {
    warnings.push({
      setting: 'CANOPY_IMAGE_MODERATION',
      reason:
        'is vision, but neither LOCAL_GS_UPLOAD_KEY nor GCS_RUNTIME_SERVICE_ACCOUNT is set, so Cloud Vision cannot authenticate',
    });
  }
}

export function validateEnv(
  profile: Profile,
  env: EnvSource = process.env,
): Omit<EnvValidation, 'profile'> {
  const missing: EnvFinding[] = [];
  const invalid: EnvFinding[] = [];
  const warnings: EnvFinding[] = [];
  const backend = resolveStorageBackend(storageEnv(profile, env));

  for (const name of requiredSettings(profile)) {
    if (!isSet(env, name))
      missing.push({ setting: name, reason: 'is not set' });
  }

  for (const name of Object.keys(ENV_SETTINGS)) {
    if (!isDeclared(name) || !isSet(env, name)) continue;
    const definition = ENV_SETTINGS[name];
    const value = env[name]?.trim() ?? '';
    const parsed = definition.parse.safeParse(value);
    if (!parsed.success) {
      const finding = {
        setting: name,
        reason: parsed.error.issues[0]?.message ?? 'is invalid',
      };
      const strict = isStrictSetting(name, profile, backend);
      (strict ? invalid : warnings).push(finding);
    }
    if (
      profile === 'selfhost' &&
      definition.profiles.selfhost === 'hosted-only'
    ) {
      warnings.push({
        setting: name,
        reason:
          'is a hosted-only setting and is ignored or unsupported under selfhost',
      });
    }
  }

  const keyProblem = activeEncryptionKeyProblem(env);
  if (keyProblem !== null) {
    const keyRequired =
      ENCRYPTION_KEY_PATTERN?.profiles[profile] === 'required';
    const notSet = keyProblem.reason === 'is not set';
    if (keyRequired) (notSet ? missing : invalid).push(keyProblem);
    else if (!notSet) warnings.push(keyProblem);
  }

  const strictLists = [
    ['CANOPY_WEB_SSO_ENTRY_HOSTS', readHostnameListSetting, 'hostname'],
    ['AGENTIC_CORE_DIRECT_ORIGINS', readOriginListSetting, 'http(s) origin'],
  ] as const;
  for (const [name, read, shape] of strictLists) {
    const { dropped } = read(name, env);
    if (dropped > 0) {
      warnings.push({
        setting: name,
        reason: `has ${dropped} ${dropped === 1 ? 'entry' : 'entries'} that ${dropped === 1 ? 'is not an exact' : 'are not exact'} ${shape}${dropped === 1 ? '' : 's'}; ignored`,
      });
    }
  }

  if (profile === 'hosted') {
    for (const name of HOSTED_FORMERLY_DEFAULTED) {
      if (backend !== 'gcs' && GCS_ONLY_FORMERLY_DEFAULTED.includes(name))
        continue;
      if (!isSet(env, name)) {
        warnings.push({
          setting: name,
          reason:
            'is not set; it no longer has a code default, so its feature is off',
        });
      }
    }
  }
  storageFindings(profile, env, backend, missing, warnings);
  if (isSet(env, 'GITHUB_APP_ID') && !isSet(env, 'GITHUB_APP_SLUG')) {
    warnings.push({
      setting: 'GITHUB_APP_SLUG',
      reason: 'is not set although the GitHub App is configured',
    });
  }

  if (profile === 'selfhost') {
    const hostname = publicOriginHostname(env);
    const url = env.BETTER_AUTH_URL?.trim();
    if (hostname && url?.startsWith('http:') && !isLoopbackHostname(hostname)) {
      warnings.push({
        setting: 'BETTER_AUTH_URL',
        reason: 'uses http on a non-loopback host; sessions travel unencrypted',
      });
    }
  }

  validateEmailDelivery(profile, env, invalid, warnings);

  if (env.NODE_ENV === 'production') {
    for (const name of findTestSwitches(env)) {
      invalid.push({ setting: name, reason: TEST_SWITCH_REFUSAL_REASON });
    }
  }

  for (const [provider, names] of Object.entries(PAIRED_PROVIDER_SETTINGS)) {
    if (provider !== 'google' && provider !== 'github') continue;
    if (!isPairedProviderPartial(provider, env)) continue;
    const unset = isSet(env, names.id) ? names.secret : names.id;
    warnings.push({
      setting: unset,
      reason: `is not set although ${isSet(env, names.id) ? names.id : names.secret} is, so this login provider is off`,
    });
  }

  const coreSet = AGENTIC_CORE_CONNECTION.filter((name) => isSet(env, name));
  if (coreSet.length > 0 && coreSet.length < AGENTIC_CORE_CONNECTION.length) {
    for (const name of AGENTIC_CORE_CONNECTION) {
      if (!isSet(env, name)) {
        warnings.push({
          setting: name,
          reason:
            'is not set, so cloud chats stay unavailable although other Agentic Core settings are set',
        });
      }
    }
  }
  const relaySet = DEVICE_RELAY_CONNECTION.every((name) => isSet(env, name));
  if (
    profile === 'selfhost' &&
    coreSet.length < AGENTIC_CORE_CONNECTION.length &&
    !relaySet
  ) {
    warnings.push({
      setting: 'DEVICE_RELAY_URL',
      reason:
        'and DEVICE_RELAY_TOKEN_SECRET are not set and Agentic Core is not configured, so /chat returns 404 for signed-in users',
    });
  }

  return { missing, invalid, warnings };
}

const SMTP_MAIL_MISSING_REASON =
  'is not set, so no verification, invite or password reset email is sent; only admins created with selfhost:create-admin can sign in';

function validateEmailDelivery(
  profile: Profile,
  env: EnvSource,
  invalid: EnvFinding[],
  warnings: EnvFinding[],
): void {
  const transport = effectiveEmailTransport(profile, env);
  if (transport === 'console' && env.NODE_ENV === 'production') {
    invalid.push({
      setting: 'CANOPY_EMAIL_TRANSPORT',
      reason:
        'is console, which writes messages and verification codes to the logs and is refused in production',
    });
  }
  if (transport === 'pubsub' && profile === 'selfhost') {
    invalid.push({
      setting: 'CANOPY_EMAIL_TRANSPORT',
      reason: 'is pubsub, which is hosted-only; use smtp under selfhost',
    });
  }

  const host = readSetting('CANOPY_SMTP_HOST', env);
  const hasUsername = isSet(env, 'CANOPY_SMTP_USERNAME');
  const hasPassword = isSet(env, 'CANOPY_SMTP_PASSWORD');
  if (
    readSetting('CANOPY_SMTP_SECURE', env) === 'none' &&
    (hasUsername || hasPassword) &&
    host !== undefined &&
    !isLoopbackSmtpHost(host)
  ) {
    invalid.push({
      setting: 'CANOPY_SMTP_SECURE',
      reason:
        'is none while SMTP credentials are set for a non-loopback host; they would travel unencrypted',
    });
  }

  for (const name of [
    'CANOPY_EMAIL_FROM_ADDRESS',
    'CANOPY_EMAIL_FROM_NAME',
  ] as const) {
    const raw = env[name];
    if (raw !== undefined && containsLineBreak(raw.trim())) {
      invalid.push({ setting: name, reason: 'contains a line break' });
    }
  }

  if (transport === 'smtp') {
    if (host === undefined) {
      warnings.push({
        setting: 'CANOPY_SMTP_HOST',
        reason: SMTP_MAIL_MISSING_REASON,
      });
    }
    if (!isSet(env, 'CANOPY_EMAIL_FROM_ADDRESS')) {
      warnings.push({
        setting: 'CANOPY_EMAIL_FROM_ADDRESS',
        reason: SMTP_MAIL_MISSING_REASON,
      });
    }
  }
  if (hasUsername !== hasPassword) {
    warnings.push({
      setting: hasUsername ? 'CANOPY_SMTP_PASSWORD' : 'CANOPY_SMTP_USERNAME',
      reason: `is not set although ${hasUsername ? 'CANOPY_SMTP_USERNAME' : 'CANOPY_SMTP_PASSWORD'} is, so SMTP authentication will fail`,
    });
  }
}
