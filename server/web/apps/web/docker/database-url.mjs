import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Where Docker Compose mounts `secrets:`. Each file is named after the
 * setting it holds, for example `/run/secrets/BETTER_AUTH_SECRET`. The
 * default Compose stack passes every setting through `.env` instead, so a
 * missing or empty directory is normal.
 */
export const DEFAULT_SECRET_FILES_DIR = '/run/secrets';

const SECRET_FILE_SETTINGS = [
  'DATABASE_URL',
  'DATABASE_PASSWORD',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'GITHUB_APP_ID',
  'GITHUB_APP_PRIVATE_KEY',
  'BETTER_AUTH_SECRET',
  'AUTH_EMAIL_CRON_SECRET',
  'AUTH_PASSWORD_PEPPER',
  'CANOPY_SMTP_PASSWORD',
  'LAUNCHDARKLY_SDK_KEY',
  'SECRET_ENCRYPTION_KEY_V1',
  'AI_GATEWAY_API_KEY',
  'MEMORY_AI_GATEWAY_API_KEY',
  'AI_CREDITS_MANAGEMENT_API_KEY',
  'FCM_SERVICE_ACCOUNT_JSON',
  'LINEAR_API_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'CANOPY_BILLING_CRON_SECRET',
  'UD_OAUTH_CLIENT_SECRET',
  'CANOPY_WEB_OIDC_CLIENT_SECRET',
  'AGENTIC_CORE_AUTH_TOKEN',
  'SLACK_SIGNUP_FEED_BOT_TOKEN',
  'SLACK_APP_CLIENT_SECRET',
  'SLACK_APP_SIGNING_SECRET',
  'DISCORD_BOT_TOKEN',
  'DISCORD_CLIENT_SECRET',
  'LINEAR_APP_CLIENT_SECRET',
  'LINEAR_APP_WEBHOOK_SECRET',
  'LINEAR_APP_WEBHOOK_SECRET_PREVIOUS',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_WEBHOOK_SECRET',
  'PAGE_VISIT_ATTRIBUTION_SIGNING_SECRET',
  'DOWNLOAD_ATTRIBUTION_DEDUPE_SECRET',
  'DEVICE_RELAY_TOKEN_SECRET',
  'DEVICE_RELAY_REVOCATIONS_SECRET',
  'PIPELINE_RELAY_TOKEN_SECRET',
  'PIPELINE_RUNNER_SESSION_SECRET',
  'VOICE_TURN_SECRET',
  'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY',
];

/**
 * Secret file name to setting name. Every setting the configuration schema
 * marks `secretFile` is here, and nothing else; the schema tests check both
 * directions. A file is named exactly after its setting.
 */
export const SECRET_FILE_ENV = new Map(
  SECRET_FILE_SETTINGS.map((name) => [name, name]),
);

/** Files written by most editors and secret stores end with one newline. */
function stripTrailingNewline(value) {
  return value.replace(/\n$/, '');
}

/**
 * Copies each known secret file into `env`. A value already in `env` wins,
 * so a setting in `.env` is never replaced by a file. Unknown files,
 * subdirectories and empty files are skipped.
 */
export function loadSecretFiles(
  env = process.env,
  secretFilesDir = DEFAULT_SECRET_FILES_DIR,
) {
  if (!existsSync(secretFilesDir) || !statSync(secretFilesDir).isDirectory()) {
    return;
  }

  for (const filename of readdirSync(secretFilesDir)) {
    const envName = SECRET_FILE_ENV.get(filename);
    if (!envName || env[envName]) {
      continue;
    }

    const path = join(secretFilesDir, filename);
    if (!statSync(path).isFile()) {
      continue;
    }

    const value = stripTrailingNewline(readFileSync(path, 'utf8'));
    if (value) {
      env[envName] = value;
    }
  }
}

/**
 * `DATABASE_URL`, or one assembled from the `DATABASE_*` parts when it is
 * unset. Undefined when neither is complete.
 */
export function buildDatabaseUrl(env = process.env) {
  if (env.DATABASE_URL) {
    return env.DATABASE_URL;
  }

  const user = env.DATABASE_USER;
  const password = env.DATABASE_PASSWORD;
  const host = env.DATABASE_HOST;
  const port = env.DATABASE_PORT ?? '5432';
  const name = env.DATABASE_NAME;

  if (!user || !password || !host || !name) {
    return undefined;
  }

  const query = new URLSearchParams();
  query.set('schema', env.DATABASE_SCHEMA ?? 'public');

  if (env.DATABASE_SSL_MODE) {
    query.set('sslmode', env.DATABASE_SSL_MODE);
  }

  // Encoded exactly as the hosted entrypoint does. Assembled from parts so
  // this file never holds a URL with credentials in it.
  const userInfo = [user, password].map(encodeURIComponent).join(':');
  return `postgresql://${[userInfo, host].join('@')}:${port}/${encodeURIComponent(name)}?${query.toString()}`;
}

/** Loads secret files, then sets `DATABASE_URL` when it can be assembled. */
export function ensureDatabaseUrl(
  env = process.env,
  secretFilesDir = DEFAULT_SECRET_FILES_DIR,
) {
  loadSecretFiles(env, secretFilesDir);

  const databaseUrl = buildDatabaseUrl(env);
  if (databaseUrl) {
    env.DATABASE_URL = databaseUrl;
  }

  return env.DATABASE_URL;
}
