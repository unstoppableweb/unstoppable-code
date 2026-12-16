// ---------------------------------------------------------------------------
// The web app's environment schema (CAN-7958).
//
// One declaration per environment setting the web app, its workers and its
// scripts read. It drives the boot check (`boot-check.ts`), the generated
// configuration reference (`docs/web-configuration-reference.md`, from
// `pnpm run web:env:generate`), and the census in `pnpm run web:env:check`,
// which fails on any read that is not declared here.
//
// Pure data: nothing here reads the environment or validates at import time,
// because `next build` evaluates modules. Dependency-free apart from zod,
// the setting kit (`setting-kit.ts`) and the hosted env entry
// (`src/hosted/registry.env.ts`, whose public twin declares nothing), so the
// esbuild boot bundle and the generator can load it outside Next. Never put
// a production host, ID or bucket name in a `default`: those live in Helm,
// and this file ships in the public source export.
//
// The `CANOPY_PORTAL_E2E*` test switches are declared in
// `env-schema.harness.ts` instead, which no runtime module imports, so their
// names stay out of the server and worker bundles (CAN-8179).
// ---------------------------------------------------------------------------

import { z } from 'zod';
import {
  settingGroups as hostedSettingGroups,
  settings as hostedSettings,
} from '../../hosted/registry.env';
import {
  absoluteHttpUrl,
  HOSTED_ONLY,
  integerBetween,
  oneOf,
  OPTIONAL,
  PROFILES,
  REQUIRED_BOTH,
  REQUIRED_HOSTED,
  REQUIRED_HOSTED_ONLY,
  settingBuilders,
  text,
  type SettingDefinition as KitSettingDefinition,
  type SettingPatternDefinition as KitSettingPatternDefinition,
} from './setting-kit';

export { PROFILES };
export type {
  HostedRequirement,
  Profile,
  SelfhostRequirement,
  SettingConsumer,
  SettingKind,
} from './setting-kit';

export const SETTING_GROUPS = {
  core: 'Core and database',
  auth: 'Authentication',
  encryption: 'Secret encryption',
  profile: 'Profile and hosts',
  flags: 'Feature flags',
  'ai-gateway': 'AI gateway and model routing',
  credits: 'AI credits and billing',
  storage: 'Object storage',
  pubsub: 'Pub/Sub and email publishing',
  email: 'Email delivery',
  'agentic-core': 'Agentic Core (cloud chats)',
  'web-core': 'Web core identity',
  relays: 'Device and pipeline relays',
  push: 'Mobile push',
  slack: 'Slack',
  discord: 'Discord',
  telegram: 'Telegram',
  linear: 'Linear app',
  github: 'GitHub App',
  observability: 'Logging and observability',
  marketing: 'Marketing site',
  memory: 'Memory',
  digests: 'Work digests',
  transcripts: 'Transcript archive and export',
  // Settings only hosted code reads (`src/hosted/registry.env.ts`).
  ...hostedSettingGroups,
  feedback: 'Feedback',
  downloads: 'Desktop downloads and releases',
  mcp: 'MCP and capabilities',
  cloud: 'Cloud runs and workspaces',
  limits: 'Limits and tuning',
  jobs: 'Internal jobs',
  dev: 'Local development',
  runtime: 'Runtime',
  e2e: 'Test harness',
  build: 'Build time',
} as const;
export type SettingGroup = keyof typeof SETTING_GROUPS;

export type SettingDefinition = KitSettingDefinition<SettingGroup>;
/** A family of settings whose names follow a pattern. */
export type SettingPatternDefinition =
  KitSettingPatternDefinition<SettingGroup>;

/** `CANOPY_SIGN_UP`: whether anyone may create an account, or only invitees. */
export const SIGN_UP_MODES = ['closed', 'open'] as const;
export type SignUpMode = (typeof SIGN_UP_MODES)[number];

/** `CANOPY_EMAIL_TRANSPORT`: how the app hands email off. */
export const EMAIL_TRANSPORT_IDS = ['smtp', 'console', 'pubsub'] as const;
export type EmailTransportId = (typeof EMAIL_TRANSPORT_IDS)[number];

/** `CANOPY_SMTP_SECURE`: exactly one TLS mode per value. */
export const SMTP_SECURE_MODES = ['starttls', 'tls', 'none'] as const;
export type SmtpSecureMode = (typeof SMTP_SECURE_MODES)[number];

/**
 * The ceiling every email transport's submit must finish within. Callers that
 * send from inside a database transaction size their transaction timeout
 * above it (`digests/config.ts`). `CANOPY_SMTP_TIMEOUT_MS` cannot exceed it.
 */
export const EMAIL_SUBMIT_MAX_TIMEOUT_MS = 10_000;
const SMTP_TIMEOUT_MIN_MS = 1_000;

const { setting, secret, flagSetting, intSetting, numSetting } =
  settingBuilders<SettingGroup>();

function runtime(description: string): SettingDefinition {
  return setting('runtime', description, { kind: 'runtime' });
}

/** The profile setting's accepted values, matched exactly after trimming. */
export const PROFILE_SETTING = 'CANOPY_WEB_PROFILE';
export const MARKETING_SITE_SETTING = 'CANOPY_WEB_MARKETING_SITE';
export const FLAGS_FILE_SETTING = 'CANOPY_FLAGS_FILE';

export const ENV_SETTINGS = {
  // Core and database ------------------------------------------------------
  DATABASE_URL: secret(
    'core',
    'PostgreSQL connection URL. The Docker entrypoint assembles it from the `DATABASE_*` parts when unset.',
    { secretFile: true, profiles: REQUIRED_BOTH },
  ),
  DATABASE_HOST: setting(
    'core',
    'Database host, used to assemble `DATABASE_URL`.',
  ),
  DATABASE_NAME: setting(
    'core',
    'Database name, used to assemble `DATABASE_URL`.',
  ),
  DATABASE_USER: setting(
    'core',
    'Database user, used to assemble `DATABASE_URL`.',
  ),
  DATABASE_PASSWORD: secret(
    'core',
    'Database password, used to assemble `DATABASE_URL`.',
    { secretFile: true },
  ),
  DATABASE_PORT: intSetting('core', 'Database port.', { default: '5432' }),
  DATABASE_SCHEMA: setting('core', 'Database schema.', { default: 'public' }),
  DATABASE_SSL_MODE: setting('core', 'libpq `sslmode` for the assembled URL.'),
  CANOPY_SECRET_FILES_DIR: setting(
    'core',
    'Directory the Docker entrypoint loads secret files from.',
    // Documents each image's default; the entrypoints own the values.
    {
      default: { hosted: '/var/run/secrets/canopy', selfhost: '/run/secrets' },
    },
  ),
  CANOPY_DB_POOL_MAX: intSetting('core', 'Maximum database pool connections.'),
  CANOPY_DB_POOL_CONNECTION_TIMEOUT_MS: intSetting(
    'core',
    'Database pool connection timeout, in milliseconds.',
  ),
  CANOPY_DB_QUERY_CONCURRENCY: intSetting(
    'core',
    'Maximum concurrent database queries per fan-out.',
  ),
  CANOPY_TRUSTED_PROXY_HOPS: intSetting(
    'core',
    'Number of trusted reverse proxies in front of the app, for client IP resolution.',
  ),
  CANOPY_REALTIME_STREAM_ENABLED: flagSetting(
    'core',
    'Enables realtime event streams over PostgreSQL LISTEN. Off, web /chat has no cloud chats.',
    { default: 'true' },
  ),
  CANOPY_REALTIME_MAX_SUBSCRIBERS_PER_SCOPE: intSetting(
    'core',
    'Maximum realtime subscribers per scope.',
  ),
  PGPORT: setting(
    'core',
    'PostgreSQL port for the realtime listener, when it is not in the URL.',
  ),

  // Authentication ---------------------------------------------------------
  BETTER_AUTH_SECRET: secret('auth', 'Session signing secret.', {
    secretFile: true,
    profiles: REQUIRED_BOTH,
  }),
  BETTER_AUTH_SECRETS: secret(
    'auth',
    'Previous session signing secrets, for rotation.',
  ),
  AUTH_SECRET: secret(
    'auth',
    'Legacy session secret read by the OAuth token backfill.',
  ),
  BETTER_AUTH_URL: setting(
    'auth',
    "The app's public origin, for example `https://canopy.example.com`. Under `selfhost` its hostname serves the default brand.",
    { parse: absoluteHttpUrl, profiles: REQUIRED_BOTH },
  ),
  AUTH_PASSWORD_PEPPER: secret(
    'auth',
    'Pepper mixed into password hashes. Never change it after users sign up.',
    { secretFile: true, profiles: REQUIRED_BOTH },
  ),
  AUTH_EMAIL_CRON_SECRET: secret(
    'auth',
    'Shared secret for the email-auth maintenance job.',
    { secretFile: true },
  ),
  GOOGLE_CLIENT_ID: setting('auth', 'Google OAuth client ID.', {
    profiles: REQUIRED_HOSTED,
  }),
  GOOGLE_CLIENT_SECRET: secret('auth', 'Google OAuth client secret.', {
    secretFile: true,
    profiles: REQUIRED_HOSTED,
  }),
  GITHUB_CLIENT_ID: setting('auth', 'GitHub OAuth client ID.', {
    secretFile: true,
    profiles: REQUIRED_HOSTED,
  }),
  GITHUB_CLIENT_SECRET: secret('auth', 'GitHub OAuth client secret.', {
    secretFile: true,
    profiles: REQUIRED_HOSTED,
  }),
  // Failed bearer authentication limit (CAN-8014); defaults and bounds mirror
  // BEARER_AUTH_FAILURE_SETTINGS in src/lib/auth/bearer-auth-failure-limit.ts.
  CANOPY_BEARER_AUTH_FAILURE_WINDOW_SECONDS: setting(
    'auth',
    'Window, in seconds, over which failed bearer authentications are counted before further attempts get 429.',
    { parse: integerBetween(1, 3_600), default: '60' },
  ),
  CANOPY_BEARER_AUTH_FAILURE_MAX_PER_TOKEN: setting(
    'auth',
    'Failed bearer authentications allowed per token within the window.',
    { parse: integerBetween(1, 100_000), default: '20' },
  ),
  CANOPY_BEARER_AUTH_FAILURE_MAX_PER_IP: setting(
    'auth',
    'Failed bearer authentications allowed per trusted client IP within the window. Tokens that authenticated recently are exempt.',
    { parse: integerBetween(1, 100_000), default: '60' },
  ),
  CANOPY_BEARER_AUTH_FAILURE_MAX_GLOBAL: setting(
    'auth',
    'Failed bearer authentications allowed within the window, together, from requests with no resolvable client IP. Tokens that authenticated recently are exempt.',
    { parse: integerBetween(1, 1_000_000), default: '600' },
  ),
  UD_OAUTH_BASE_URL: setting('auth', 'Legacy UD OAuth base URL.', {
    profiles: HOSTED_ONLY,
  }),
  UD_OAUTH_INTERNAL_BASE_URL: setting(
    'auth',
    'Legacy UD OAuth in-cluster base URL.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  UD_OAUTH_CLIENT_ID: setting('auth', 'Legacy UD OAuth client ID.', {
    profiles: HOSTED_ONLY,
  }),
  UD_OAUTH_CLIENT_SECRET: secret('auth', 'Legacy UD OAuth client secret.', {
    secretFile: true,
    profiles: HOSTED_ONLY,
  }),
  CANOPY_WEB_SIGN_IN_MODE: setting(
    'auth',
    'Which web sign-in flow the app offers.',
  ),
  CANOPY_WEB_OIDC_ISSUER: setting('auth', 'OIDC sign-in issuer.'),
  CANOPY_WEB_OIDC_DISCOVERY_URL: setting(
    'auth',
    'OIDC discovery document URL.',
  ),
  CANOPY_WEB_OIDC_AUTHORIZATION_URL: setting(
    'auth',
    'OIDC authorization endpoint.',
  ),
  CANOPY_WEB_OIDC_TOKEN_URL: setting('auth', 'OIDC token endpoint.'),
  CANOPY_WEB_OIDC_USERINFO_URL: setting('auth', 'OIDC userinfo endpoint.'),
  CANOPY_WEB_OIDC_JWKS_URL: setting('auth', 'OIDC JWKS endpoint.'),
  CANOPY_WEB_OIDC_CLIENT_ID: setting('auth', 'OIDC client ID.'),
  CANOPY_WEB_OIDC_CLIENT_SECRET: secret('auth', 'OIDC client secret.', {
    secretFile: true,
  }),
  OAUTH_TOKEN_STORAGE_MODE: setting(
    'auth',
    'How connected-account OAuth tokens are stored.',
  ),
  PWNED_PASSWORDS_API_URL: setting(
    'auth',
    'Breached-password range API URL. Unset uses the public Pwned Passwords API under hosted; under selfhost the check runs only when this is set.',
  ),
  APPLE_CLIENT_ID: setting(
    'auth',
    'Sign in with Apple client ID, also used as the iOS app bundle identifier for native sign-in. Unset turns Apple sign-in off.',
  ),
  CANOPY_SIGN_UP: setting(
    'auth',
    '`closed`: only people with an invite can create an account. `open`: anyone can sign up. Wins over the auto-activate sign-ups flag.',
    {
      parse: oneOf(SIGN_UP_MODES),
      default: { hosted: 'open', selfhost: 'closed' },
    },
  ),
  PAGE_VISIT_ATTRIBUTION_SIGNING_SECRET: secret(
    'auth',
    'HMAC secret for page-visit capture authorization.',
    { secretFile: true, profiles: HOSTED_ONLY },
  ),
  PAGE_VISIT_CAPTURE_MODE: setting(
    'auth',
    'Page-visit attribution capture mode.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  DOWNLOAD_ATTRIBUTION_DEDUPE_SECRET: secret(
    'auth',
    'HMAC secret for download attribution de-duplication.',
    { secretFile: true, profiles: HOSTED_ONLY },
  ),

  // Secret encryption ------------------------------------------------------
  SECRET_ENCRYPTION_ACTIVE_VERSION: setting(
    'encryption',
    'Version of the active encryption key, `1` or `v1`. Selects `SECRET_ENCRYPTION_KEY_V<n>`.',
    { default: '1' },
  ),

  // Profile and hosts ------------------------------------------------------
  [PROFILE_SETTING]: setting(
    'profile',
    'Deployment profile: `hosted` or `selfhost`. Unset or empty means `hosted`. Any other value stops the boot check.',
    { parse: z.enum(PROFILES), default: 'hosted' },
  ),
  CANOPY_WEB_DEFAULT_BRAND: setting(
    'profile',
    'Brand served on loopback and trusted unknown hosts.',
  ),
  CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT: setting(
    'profile',
    'Set to `true` to serve the default brand on every unknown host in production. Under `selfhost` only the `BETTER_AUTH_URL` hostname is trusted without it.',
  ),
  CANOPY_WEB_SSO_ENTRY_HOSTS: setting(
    'profile',
    'Comma-separated exact hostnames that enter automatic SSO under the `oidc` sign-in mode. No wildcards; a malformed entry is dropped with a boot warning. Unset means no host does.',
    { profiles: HOSTED_ONLY },
  ),
  CANOPY_WEB_SEARCH_INDEXING: flagSetting(
    'profile',
    'Allows search engines to index the site.',
  ),
  CANOPY_WEB_BLOG_CANONICAL_ORIGIN: setting(
    'marketing',
    'Canonical origin for blog links.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  CANOPY_WEB_MCP_CANONICAL_ORIGINS: setting(
    'mcp',
    'Comma-separated canonical origins for the hosted MCP OAuth issuer.',
  ),
  BACKEND_API_GATEWAY_HOSTS: setting(
    'profile',
    'Hosts of the shared backend API gateway.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  BACKEND_API_URL_PREFIX: setting(
    'profile',
    'Backend API gateway URL prefix.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  BACKEND_API_URL_PREFIX_ENABLED: flagSetting(
    'profile',
    'Enables the backend API gateway prefix.',
    { profiles: HOSTED_ONLY },
  ),
  ECOMMERCE_BASE_WEB_URL: setting(
    'profile',
    'Storefront origin for unowned paths.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  ECOMMERCE_REDIRECT_HOSTS: setting(
    'profile',
    'Hosts that redirect unowned paths to the storefront.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  CSP_MODE: setting('profile', 'Content Security Policy mode.'),

  // Feature flags ----------------------------------------------------------
  LAUNCHDARKLY_SDK_KEY: secret(
    'flags',
    'LaunchDarkly server SDK key. When set, LaunchDarkly evaluates every flag and `CANOPY_FLAGS_FILE` is ignored.',
    { secretFile: true },
  ),
  [FLAGS_FILE_SETTING]: setting(
    'flags',
    'Absolute path to a JSON file of flag values, keyed by flag key. Applies to every user, needs a restart to change, and must be mounted in every workload. Ignored when `LAUNCHDARKLY_SDK_KEY` is set.',
  ),
  CANOPY_MODEL_LIBRARY_PURCHASE_GATE: flagSetting(
    'flags',
    'Local override for the model library purchase gate.',
  ),

  // AI gateway and model routing -------------------------------------------
  AI_GATEWAY_API_KEY: secret(
    'ai-gateway',
    'AI gateway API key for the LLM proxy.',
    {
      secretFile: true,
      profiles: REQUIRED_HOSTED,
    },
  ),
  AI_GATEWAY_BASE_URL: setting('ai-gateway', 'AI gateway base URL.', {
    parse: absoluteHttpUrl,
  }),
  LLM_PROXY_CODEX_OPENAI_ONLY_ENABLED: flagSetting(
    'ai-gateway',
    'Routes Codex requests to OpenAI only.',
  ),
  LLM_PROXY_SAFETY_IDENTIFIER_ENABLED: flagSetting(
    'ai-gateway',
    'Sends a safety identifier with OpenAI requests.',
  ),

  // AI credits and billing -------------------------------------------------
  AI_CREDITS_MANAGEMENT_API_KEY: secret(
    'credits',
    'AI credits management API key.',
    { secretFile: true, profiles: REQUIRED_HOSTED_ONLY },
  ),
  AI_CREDITS_SESSION_CEILING_CREDITS: numSetting(
    'credits',
    'Per-session credit ceiling.',
  ),
  AI_CREDITS_SESSION_CONCURRENCY_LIMIT: intSetting(
    'credits',
    'Concurrent sessions per credit token.',
  ),
  AI_CREDITS_SESSION_MISSING_USAGE_FLOOR_CREDITS: numSetting(
    'credits',
    'Credits charged when a session reports no usage.',
  ),
  AI_CREDITS_SESSION_TOKEN_RETENTION_HOURS: intSetting(
    'credits',
    'Hours to keep session credit tokens.',
  ),
  AI_CREDITS_USER_CONCURRENCY_LIMIT: intSetting(
    'credits',
    'Concurrent sessions per user.',
  ),
  CANOPY_AI_CREDIT_TOP_UP_FEE_PERCENT: numSetting(
    'credits',
    'Fee percentage on credit top-ups.',
  ),
  CANOPY_DEFAULT_TRIAL_DAYS: intSetting(
    'credits',
    'Default trial length, in days.',
  ),
  CANOPY_BILLING_CREDIT_EXPIRY_DISABLED: flagSetting(
    'credits',
    'Disables credit expiry.',
  ),
  CANOPY_BILLING_SANDBOX_SETTLEMENT_DISABLED: flagSetting(
    'credits',
    'Disables sandbox spend settlement.',
  ),
  CANOPY_BILLING_CRON_SECRET: secret(
    'credits',
    'Shared secret for the internal billing jobs.',
    {
      secretFile: true,
    },
  ),
  STRIPE_SECRET_KEY: secret('credits', 'Stripe secret key.', {
    secretFile: true,
  }),
  STRIPE_WEBHOOK_SECRET: secret('credits', 'Stripe webhook signing secret.', {
    secretFile: true,
  }),
  STRIPE_PUBLISHABLE_KEY: setting('credits', 'Stripe publishable key.'),

  // Object storage ---------------------------------------------------------
  CANOPY_STORAGE_BACKEND: setting(
    'storage',
    'Object storage backend: `gcs` (Google Cloud Storage), `s3` (any S3-compatible store) or `local` (a directory on disk). Unset means `gcs` under `hosted` and `local` under `selfhost`. See docs/web-object-storage.md.',
    {
      parse: z.enum(['gcs', 's3', 'local']),
      default: { hosted: 'gcs', selfhost: 'local' },
    },
  ),
  CANOPY_STORAGE_LOCAL_DIR: setting(
    'storage',
    'Directory the `local` backend stores objects in; must be an absolute path. Unset means `.data/storage` under the working directory; the Docker image sets `/var/lib/canopy/storage`. The web server and the workers must share it.',
    {
      parse: z
        .string()
        .refine(
          (value) =>
            value.startsWith('/') ||
            /^[A-Za-z]:[\\/]/.test(value) ||
            value.startsWith('\\\\'),
          'must be an absolute path',
        ),
    },
  ),
  CANOPY_STORAGE_S3_ENDPOINT: setting(
    'storage',
    'Endpoint of the S3-compatible store for the `s3` backend (for example MinIO or R2). Unset means AWS S3.',
    { parse: absoluteHttpUrl },
  ),
  CANOPY_STORAGE_S3_REGION: setting(
    'storage',
    'Region of the `s3` backend bucket.',
    { default: 'us-east-1' },
  ),
  CANOPY_STORAGE_S3_BUCKET: setting(
    'storage',
    'Bucket of the `s3` backend. Each logical store uses its own key prefix in it.',
  ),
  CANOPY_STORAGE_S3_ACCESS_KEY_ID: setting(
    'storage',
    'Static access key id for the `s3` backend. Ambient AWS credentials are never used.',
  ),
  CANOPY_STORAGE_S3_SECRET_ACCESS_KEY: secret(
    'storage',
    'Static secret access key for the `s3` backend.',
    { secretFile: true },
  ),
  CANOPY_STORAGE_S3_FORCE_PATH_STYLE: flagSetting(
    'storage',
    'Address the `s3` backend bucket path-style (`<endpoint>/<bucket>`), as MinIO needs.',
  ),
  CANOPY_STORAGE_TRANSCRIPTS_ENABLED: flagSetting(
    'storage',
    'Lets transcript archive and export use the `local` or `s3` backend. Set the same value on the web server and both transcript workers; turning it off after bodies were archived makes them unreadable. Ignored on `gcs`.',
  ),
  CANOPY_IMAGE_MODERATION: setting(
    'storage',
    'Moderation of uploaded avatars and logos: `vision` (Cloud Vision SafeSearch) or `off`. Unset means `vision` under `hosted` and `off` under `selfhost`. With `off`, or off GCS, uploads are still checked to be PNG, JPEG or GIF images.',
    {
      parse: z.enum(['vision', 'off']),
      default: { hosted: 'vision', selfhost: 'off' },
    },
  ),
  GCS_PUBLIC_ASSETS_BUCKET: setting(
    'storage',
    'Bucket for public user assets on the `gcs` backend. No default; `pnpm run prepare:dev` seeds it locally.',
  ),
  GCS_USER_IMAGES_QUARANTINE_BUCKET: setting(
    'storage',
    'Bucket for uploaded images awaiting moderation on the `gcs` backend. No default; `pnpm run prepare:dev` seeds it locally.',
  ),
  GCS_SHARED_CONTAINERS_BUCKET: setting(
    'storage',
    'Bucket of the `shared-containers` object store, which holds shared artifacts, on the `gcs` backend.',
  ),
  GCS_SHARED_CONTAINERS_SIGNED_URL_TTL_SECONDS: intSetting(
    'storage',
    'Lifetime of shared-container upload and download URLs, in seconds. Applies to every backend despite its `GCS_` name.',
  ),
  GCS_TRANSCRIPT_ARCHIVE_BUCKET: setting(
    'storage',
    'Bucket for transcript archives and exports on the `gcs` backend.',
  ),
  GCS_RUNTIME_SERVICE_ACCOUNT: setting(
    'storage',
    'Service account used to sign storage URLs and call Cloud Vision on the `gcs` backend.',
  ),
  LOCAL_GS_UPLOAD_KEY: secret(
    'storage',
    'Local Google Cloud service-account key for storage and Cloud Vision on the `gcs` backend.',
  ),
  CANOPY_SHARED_CONTAINER_GC_DISABLED: flagSetting(
    'storage',
    'Disables shared-container and shared artifact garbage collection, including retirement of legacy worktree and Cowork shares.',
  ),
  CANOPY_SHARED_ARTIFACT_PUBLICATION_DISABLED: flagSetting(
    'storage',
    'Disables shared artifact publication (stage, upload, commit, republish).',
  ),
  CANOPY_SHARED_ARTIFACT_PUBLIC_LINKS_DISABLED: flagSetting(
    'storage',
    'Pauses every shared artifact public link.',
  ),

  // Pub/Sub and email publishing -------------------------------------------
  GOOGLE_CLOUD_PROJECT: setting('pubsub', 'Google Cloud project for Pub/Sub.', {
    profiles: HOSTED_ONLY,
  }),
  EMAIL_PUBLISH_ENABLED: flagSetting(
    'pubsub',
    'Publishes transactional email jobs.',
    { profiles: HOSTED_ONLY },
  ),
  EMAIL_PUBSUB_TOPIC: setting('pubsub', 'Pub/Sub topic for email jobs.', {
    profiles: HOSTED_ONLY,
  }),

  // Email delivery ---------------------------------------------------------
  CANOPY_EMAIL_TRANSPORT: setting(
    'email',
    'How the app sends email: `smtp`, `console` (development only: it logs messages, including verification codes, and is refused in production) or `pubsub` (hosted only).',
    {
      parse: oneOf(EMAIL_TRANSPORT_IDS),
      default: { hosted: 'pubsub', selfhost: 'smtp' },
    },
  ),
  CANOPY_SMTP_HOST: setting(
    'email',
    'SMTP server host. Without it (and `CANOPY_EMAIL_FROM_ADDRESS`) no verification, invite or password reset email is sent, and only admins created with `selfhost:create-admin` can sign in.',
  ),
  CANOPY_SMTP_PORT: setting(
    'email',
    'SMTP server port. Defaults to `587`, or `465` when `CANOPY_SMTP_SECURE` is `tls`.',
    { parse: integerBetween(1, 65_535) },
  ),
  CANOPY_SMTP_SECURE: setting(
    'email',
    'SMTP connection security: `starttls` (upgrade required), `tls` (implicit TLS) or `none` (never upgrades; refused with credentials on a non-loopback host). Certificates are always verified; use `NODE_EXTRA_CA_CERTS` for a private CA.',
    { parse: oneOf(SMTP_SECURE_MODES), default: 'starttls' },
  ),
  CANOPY_SMTP_USERNAME: setting('email', 'SMTP authentication username.'),
  CANOPY_SMTP_PASSWORD: secret('email', 'SMTP authentication password.', {
    secretFile: true,
  }),
  CANOPY_SMTP_TIMEOUT_MS: setting(
    'email',
    'Deadline for one email submission, in milliseconds, also used as the connection, greeting and socket timeouts.',
    {
      parse: integerBetween(SMTP_TIMEOUT_MIN_MS, EMAIL_SUBMIT_MAX_TIMEOUT_MS),
      default: String(EMAIL_SUBMIT_MAX_TIMEOUT_MS),
    },
  ),
  CANOPY_EMAIL_FROM_ADDRESS: setting(
    'email',
    'The From address on every email the app sends over SMTP or the console.',
  ),
  CANOPY_EMAIL_FROM_NAME: setting(
    'email',
    "The From display name. Defaults to the brand's display name.",
  ),

  // Agentic Core -----------------------------------------------------------
  AGENTIC_CORE_ENABLED: flagSetting(
    'agentic-core',
    "Helm's cloud kill switch. `false` closes the cloud surface even when it is configured.",
  ),
  AGENTIC_CORE_BASE_URL: setting(
    'agentic-core',
    'Agentic Core API base URL. Cloud chats need all three `AGENTIC_CORE_*` connection settings.',
    { parse: absoluteHttpUrl },
  ),
  AGENTIC_CORE_AUTH_TOKEN: secret(
    'agentic-core',
    'Agentic Core bearer token.',
    {
      secretFile: true,
    },
  ),
  AGENTIC_CORE_CLOUD_AGENT_ID: setting(
    'agentic-core',
    'Agent definition used for cloud chats.',
  ),
  AGENTIC_CORE_DIRECT_ORIGINS: setting(
    'agentic-core',
    'Comma-separated exact origins that reach Agentic Core directly, bypassing the API gateway, so the bearer token is not sent there. No wildcards; a malformed entry is dropped with a boot warning. Unset means every origin gets the token.',
    { profiles: HOSTED_ONLY },
  ),
  AGENTIC_CORE_SANDBOX_SPEND_MARKUP: numSetting(
    'agentic-core',
    'Sandbox spend multiplier.',
    { default: '1.2' },
  ),

  // Web core identity ------------------------------------------------------
  CANOPY_WEB_CORE_DATA_AUTHORITY: setting(
    'web-core',
    'Canonical data authority of the web core (the database). Required in production under `hosted`; `selfhost` derives the `BETTER_AUTH_URL` origin.',
  ),
  CANOPY_WEB_CORE_RUNTIME_ID: setting(
    'web-core',
    'Web core runtime ID (the release). Required in production under `hosted`; `selfhost` derives `selfhost`.',
  ),
  CANOPY_WEB_CORE_HOST_ID: setting(
    'web-core',
    'Web core host ID (the cluster or region). Required in production under `hosted`; `selfhost` derives `selfhost`.',
  ),
  // Per-client web core open cap; open-limit.ts reads the same defaults.
  CANOPY_WEB_CORE_OPEN_WINDOW_SECONDS: setting(
    'web-core',
    'Window, in seconds, over which web core connection opens are counted per client, per server process.',
    { parse: integerBetween(1, 3_600), default: '60' },
  ),
  CANOPY_WEB_CORE_OPEN_MAX_PER_CLIENT: setting(
    'web-core',
    'Web core connections one client (desktop key or browser session) may open within the window, per server process, before further opens get 429. 0 turns the cap off.',
    { parse: integerBetween(0, 100_000), default: '60' },
  ),

  // Device and pipeline relays ---------------------------------------------
  DEVICE_RELAY_URL: setting(
    'relays',
    'Device relay URL. Remote Control, and so `/chat` without cloud, needs it and `DEVICE_RELAY_TOKEN_SECRET`.',
  ),
  DEVICE_RELAY_TOKEN_SECRET: secret(
    'relays',
    'HMAC secret shared with the device relay.',
    { secretFile: true },
  ),
  DEVICE_RELAY_REVOCATIONS_SECRET: secret(
    'relays',
    'Bearer secret the device relay presents to pull the revoked-token list. Unset, the pull route refuses and the relay keeps checking tokens only at connect.',
    { secretFile: true },
  ),
  PIPELINE_RELAY_URL: setting('relays', 'Pipeline relay URL for cloud runs.'),
  PIPELINE_RELAY_TOKEN_SECRET: secret(
    'relays',
    'HMAC secret shared with the pipeline relay.',
    {
      secretFile: true,
    },
  ),
  PIPELINE_RUNNER_SESSION_SECRET: secret(
    'relays',
    'Cloud runner session secret.',
    {
      secretFile: true,
    },
  ),
  PIPELINE_RUNNER_LAYER_URL: setting(
    'relays',
    'Cloud runner layer download URL.',
  ),
  PIPELINE_RUNNER_LAYER_DIGEST: setting('relays', 'Cloud runner layer digest.'),
  VOICE_TURN_HOST: setting(
    'relays',
    'TURN server hostname for phone voice calls, without scheme or port. Phone call TURN credentials need it and `VOICE_TURN_SECRET`.',
  ),
  VOICE_TURN_SECRET: secret(
    'relays',
    'Shared secret of the TURN server (coturn `static-auth-secret`), at least 32 characters.',
    { secretFile: true },
  ),

  // Mobile push ------------------------------------------------------------
  FCM_SERVICE_ACCOUNT_JSON: secret(
    'push',
    'Firebase Cloud Messaging service account JSON.',
    {
      secretFile: true,
    },
  ),

  // Slack ------------------------------------------------------------------
  SLACK_APP_ID: setting('slack', 'Slack app ID.'),
  SLACK_APP_INSTALL_URL: setting('slack', 'Slack app install URL.'),
  SLACK_APP_CLIENT_SECRET: secret('slack', 'Slack app client secret.', {
    secretFile: true,
  }),
  SLACK_APP_SIGNING_SECRET: secret('slack', 'Slack request signing secret.', {
    secretFile: true,
  }),
  SLACK_EVENTS_FORWARD_URL: setting(
    'slack',
    'URL Slack events are forwarded to.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  SLACK_EVENTS_FORWARD_TEAM_IDS: setting(
    'slack',
    'Slack team IDs whose events are forwarded.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  SLACK_DISPATCH_PUBSUB_TOPIC: setting(
    'slack',
    'Pub/Sub topic for Slack dispatch.',
  ),
  SLACK_DISPATCH_PUBSUB_SUBSCRIPTION: setting(
    'slack',
    'Pub/Sub subscription for Slack dispatch.',
  ),
  SLACK_REPLY_PUBSUB_TOPIC: setting(
    'slack',
    'Pub/Sub topic for Slack replies.',
  ),
  SLACK_REPLY_PUBSUB_SUBSCRIPTION: setting(
    'slack',
    'Pub/Sub subscription for Slack replies.',
  ),
  SLACK_SIGNUP_FEED_BOT_TOKEN: secret(
    'slack',
    'Bot token for the signup feed.',
    {
      secretFile: true,
      profiles: HOSTED_ONLY,
    },
  ),
  SLACK_SIGNUP_FEED_CHANNEL_ID: setting(
    'slack',
    'Channel for the signup feed. No default: the feed needs both this and its bot token.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  SLACK_WORKER_SHUTDOWN_DRAIN_MS: intSetting(
    'slack',
    'Slack worker shutdown drain, in milliseconds.',
  ),
  SLACK_WORKER_SHUTDOWN_CLEANUP_MS: intSetting(
    'slack',
    'Slack worker shutdown cleanup, in milliseconds.',
  ),

  // Discord (CAN-9007) -----------------------------------------------------
  DISCORD_APPLICATION_ID: setting(
    'discord',
    'Discord application ID; also the bot user ID.',
  ),
  DISCORD_PUBLIC_KEY: setting(
    'discord',
    'Discord application public key (64 hex characters) that verifies /ask interactions.',
  ),
  DISCORD_BOT_TOKEN: secret('discord', 'Discord bot token.', {
    secretFile: true,
  }),
  DISCORD_CLIENT_SECRET: secret(
    'discord',
    'Discord OAuth client secret, for Discord sign-in.',
    { secretFile: true },
  ),
  DISCORD_DISPATCH_PUBSUB_TOPIC: setting(
    'discord',
    'Pub/Sub topic for Discord dispatch.',
  ),
  DISCORD_DISPATCH_PUBSUB_SUBSCRIPTION: setting(
    'discord',
    'Pub/Sub subscription for Discord dispatch.',
  ),
  DISCORD_REPLY_PUBSUB_TOPIC: setting(
    'discord',
    'Pub/Sub topic for Discord replies.',
  ),
  DISCORD_REPLY_PUBSUB_SUBSCRIPTION: setting(
    'discord',
    'Pub/Sub subscription for Discord replies.',
  ),
  DISCORD_WORKER_SHUTDOWN_DRAIN_MS: intSetting(
    'discord',
    'Discord worker shutdown drain, in milliseconds.',
  ),
  DISCORD_WORKER_SHUTDOWN_CLEANUP_MS: intSetting(
    'discord',
    'Discord worker shutdown cleanup, in milliseconds.',
  ),
  // Linear app (CAN-10220) -------------------------------------------------
  // The "Unstoppable" Linear OAuth app: a member links their Linear account
  // and a Linear admin installs the app for the workspace. Both unset → the
  // Linear flows are unavailable.
  LINEAR_APP_CLIENT_ID: setting('linear', 'Linear OAuth app client ID.'),
  LINEAR_APP_CLIENT_SECRET: secret(
    'linear',
    'Linear OAuth app client secret, for linking and installing the app.',
    { secretFile: true },
  ),
  // The app's webhook (CAN-10229): unset → `/api/v1/linear/webhook` answers
  // 503. During a rotation the previous secret also verifies until
  // `LINEAR_APP_WEBHOOK_SECRET_PREVIOUS_UNTIL`, at most 24 hours ahead.
  LINEAR_APP_WEBHOOK_SECRET: secret(
    'linear',
    'Linear OAuth app webhook signing secret.',
    { secretFile: true },
  ),
  LINEAR_APP_WEBHOOK_SECRET_PREVIOUS: secret(
    'linear',
    'Previous Linear webhook signing secret, accepted during a rotation.',
    { secretFile: true },
  ),
  LINEAR_APP_WEBHOOK_SECRET_PREVIOUS_UNTIL: setting(
    'linear',
    'ISO time the previous Linear webhook secret stops verifying (at most 24 hours ahead).',
  ),
  // Telegram (CAN-9005) ----------------------------------------------------
  // The hosted Telegram bot. Telegram is offered only where the token, the
  // webhook secret and the username are all set (a self-host leaves them
  // unset, so its row stays hidden). The channel workers run in the Slack
  // worker process on the channel-table subscriptions below.
  TELEGRAM_BOT_TOKEN: secret('telegram', 'Telegram bot token from BotFather.', {
    secretFile: true,
  }),
  TELEGRAM_WEBHOOK_SECRET: secret(
    'telegram',
    'Secret Telegram sends in X-Telegram-Bot-Api-Secret-Token with each webhook.',
    { secretFile: true },
  ),
  TELEGRAM_BOT_USERNAME: setting(
    'telegram',
    'The Telegram bot username, without the @.',
  ),
  MESSAGING_CHANNEL_DISPATCH_PUBSUB_TOPIC: setting(
    'telegram',
    'Pub/Sub topic for messaging channel dispatch jobs on the channel tables.',
  ),
  MESSAGING_CHANNEL_DISPATCH_PUBSUB_SUBSCRIPTION: setting(
    'telegram',
    'Pub/Sub subscription for messaging channel dispatch jobs.',
  ),
  MESSAGING_CHANNEL_REPLY_PUBSUB_TOPIC: setting(
    'telegram',
    'Pub/Sub topic for messaging channel reply jobs on the channel tables.',
  ),
  MESSAGING_CHANNEL_REPLY_PUBSUB_SUBSCRIPTION: setting(
    'telegram',
    'Pub/Sub subscription for messaging channel reply jobs.',
  ),

  // GitHub App -------------------------------------------------------------
  GITHUB_APP_ID: setting('github', 'GitHub App ID.', { secretFile: true }),
  GITHUB_APP_PRIVATE_KEY: secret('github', 'GitHub App private key (PEM).', {
    secretFile: true,
  }),
  GITHUB_APP_SLUG: setting(
    'github',
    'GitHub App slug, used in install links. No default: required once the GitHub App is configured.',
  ),
  GITHUB_API_BASE_URL: setting(
    'dev',
    'GitHub API base URL for dev GitHub App setup.',
    {
      consumer: 'dev-tooling',
    },
  ),
  GITHUB_WEB_BASE_URL: setting(
    'dev',
    'GitHub web base URL for dev GitHub App setup.',
    {
      consumer: 'dev-tooling',
    },
  ),

  // Logging and observability ----------------------------------------------
  LOGGER_ENV: setting(
    'observability',
    'Environment name for logs. Also part of the web core identity; `selfhost` derives `selfhost`.',
  ),
  LOGGER_SERVICE: setting('observability', 'Service name for logs.'),
  LOGGER_LEVEL: setting('observability', 'Minimum log level.', {
    consumer: 'backend-logging',
  }),
  LOGGER_CONSOLE_ENABLED: flagSetting(
    'observability',
    'Writes logs to the console.',
    {
      consumer: 'backend-logging',
    },
  ),
  LOGGER_GCP_TRANSPORT: flagSetting(
    'observability',
    'Writes logs to Google Cloud Logging.',
    {
      consumer: 'backend-logging',
      profiles: HOSTED_ONLY,
    },
  ),
  LOGGER_GCP_TRANSPORT_REDIRECT_TO_STDOUT: flagSetting(
    'observability',
    'Writes Google Cloud Logging entries to stdout.',
    { consumer: 'backend-logging', profiles: HOSTED_ONLY },
  ),
  LOGGER_GCP_PROJECT_ID: setting(
    'observability',
    'Google Cloud Logging project.',
    {
      consumer: 'backend-logging',
      profiles: HOSTED_ONLY,
    },
  ),
  APP_TYPE: setting('observability', 'Application type label for logs.', {
    consumer: 'backend-logging',
  }),
  APP_VERSION: setting('observability', 'Application version label.'),
  COMMIT_SHA: setting('observability', 'Commit the image was built from.'),
  DATADOG_ENABLE: flagSetting(
    'observability',
    'Loads the Datadog tracer at startup.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  CANOPY_WEB_START_EXTENSION: setting(
    'observability',
    'Set to `required` by the hosted runner image: `docker/start.mjs` then stops when its start extension (`docker/start.hosted.mjs`) is missing. Unset or empty means the extension is loaded only when present.',
    { parse: z.enum(['required']), profiles: HOSTED_ONLY },
  ),
  DD_ENV: setting('observability', 'Datadog environment.', {
    profiles: HOSTED_ONLY,
  }),
  DD_SERVICE: setting('observability', 'Datadog service.', {
    profiles: HOSTED_ONLY,
  }),
  DD_VERSION: setting('observability', 'Datadog version.', {
    profiles: HOSTED_ONLY,
  }),
  DD_SITE: setting('observability', 'Datadog site.', { profiles: HOSTED_ONLY }),
  DD_AGENT_HOST: setting('observability', 'Datadog agent host.', {
    consumer: 'apm-tracer',
    profiles: HOSTED_ONLY,
  }),
  DD_TRACE_AGENT_PORT: setting('observability', 'Datadog trace agent port.', {
    consumer: 'apm-tracer',
    profiles: HOSTED_ONLY,
  }),
  DD_TRACE_ENABLED: flagSetting('observability', 'Enables Datadog tracing.', {
    consumer: 'apm-tracer',
    profiles: HOSTED_ONLY,
  }),
  DD_TRACE_STARTUP_LOGS: flagSetting(
    'observability',
    'Datadog tracer startup logs.',
    {
      consumer: 'apm-tracer',
      profiles: HOSTED_ONLY,
    },
  ),
  DD_LOGS_INJECTION: flagSetting(
    'observability',
    'Datadog log trace injection.',
    {
      consumer: 'apm-tracer',
      profiles: HOSTED_ONLY,
    },
  ),
  DD_PROFILING_ENABLED: flagSetting('observability', 'Datadog profiling.', {
    consumer: 'apm-tracer',
    profiles: HOSTED_ONLY,
  }),
  DD_RUNTIME_METRICS_ENABLED: flagSetting(
    'observability',
    'Datadog runtime metrics.',
    {
      consumer: 'apm-tracer',
      profiles: HOSTED_ONLY,
    },
  ),
  DD_RUM_ENABLED: flagSetting('observability', 'Enables Datadog browser RUM.', {
    profiles: HOSTED_ONLY,
  }),
  DD_RUM_APPLICATION_ID: setting(
    'observability',
    'Datadog RUM application ID.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  DD_RUM_CLIENT_TOKEN: setting('observability', 'Datadog RUM client token.', {
    profiles: HOSTED_ONLY,
  }),
  DD_RUM_SERVICE: setting('observability', 'Datadog RUM service.', {
    profiles: HOSTED_ONLY,
  }),
  DD_RUM_SESSION_SAMPLE_RATE: numSetting(
    'observability',
    'Datadog RUM session sample rate.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  DD_RUM_SESSION_REPLAY_SAMPLE_RATE: numSetting(
    'observability',
    'Datadog RUM session replay sample rate.',
    { profiles: HOSTED_ONLY },
  ),
  DD_RUM_TRACK_LONG_TASKS: flagSetting(
    'observability',
    'Datadog RUM long-task tracking.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  DD_RUM_TRACK_RESOURCES: flagSetting(
    'observability',
    'Datadog RUM resource tracking.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  DD_RUM_TRACK_USER_INTERACTIONS: flagSetting(
    'observability',
    'Datadog RUM interaction tracking.',
    { profiles: HOSTED_ONLY },
  ),

  // Marketing site ---------------------------------------------------------
  [MARKETING_SITE_SETTING]: setting(
    'marketing',
    'Serves the marketing pages: `on` or `off`. Under `off`, `/` redirects to sign-in or chat and the marketing routes return 404; Terms, Privacy, `/download` and `/changelog` stay. Marketing pages also need a brand with a marketing block.',
    { parse: z.enum(['on', 'off']), default: 'on' },
  ),
  MARKETING_TAGS_ENABLED: flagSetting('marketing', 'Loads marketing tags.', {
    profiles: HOSTED_ONLY,
  }),
  GTM_CONTAINER_ID: setting('marketing', 'Google Tag Manager container.', {
    profiles: HOSTED_ONLY,
  }),
  GTM_TAG_ALLOWLIST: setting('marketing', 'Allowed Google Tag Manager tags.', {
    profiles: HOSTED_ONLY,
  }),

  // Memory -----------------------------------------------------------------
  MEMORY_AI_GATEWAY_API_KEY: secret(
    'memory',
    'AI gateway key for memory embedding and reranking.',
    {
      secretFile: true,
    },
  ),
  MEMORY_AUTO_CALIBRATION_ENABLED: flagSetting(
    'memory',
    'Enables memory auto-calibration.',
  ),
  MEMORY_AUTO_CALIBRATION_APPLY: flagSetting(
    'memory',
    'Applies memory auto-calibration results.',
  ),
  MEMORY_INGEST_PAUSED: flagSetting('memory', 'Pauses memory ingestion.'),
  MEMORY_RERANK_SKIP_COSINE_MARGIN: numSetting(
    'memory',
    'Cosine margin above which reranking is skipped.',
  ),
  MEMORY_SEARCH_DEBUG: flagSetting('memory', 'Logs memory search diagnostics.'),
  MEMORY_SEARCH_RATE_LIMIT_MAX_USERS: intSetting(
    'memory',
    'Users tracked by the memory search rate limiter.',
  ),
  MEMORY_TAU_COSINE_OUTAGE: numSetting(
    'memory',
    'Cosine threshold used during a reranker outage.',
  ),
  MEMORY_USEFULNESS_JUDGE_ENABLED: flagSetting(
    'memory',
    'Enables the memory usefulness judge.',
  ),
  MEMORY_WORKER_SHUTDOWN_DRAIN_MS: intSetting(
    'memory',
    'Memory worker shutdown drain, in milliseconds.',
  ),
  MEMORY_WORKER_SHUTDOWN_CLEANUP_MS: intSetting(
    'memory',
    'Memory worker shutdown cleanup, in milliseconds.',
  ),
  MEMORY_CALIBRATE_ORG: setting(
    'memory',
    'Organization for the calibration script.',
    {
      kind: 'runtime',
    },
  ),
  MEMORY_CALIBRATE_SOURCE: setting(
    'memory',
    'Source for the calibration script.',
    {
      kind: 'runtime',
    },
  ),

  // Work digests -----------------------------------------------------------
  DIGEST_PUBLISH_ENABLED: flagSetting('digests', 'Publishes digest jobs.'),
  DIGEST_PUBSUB_TOPIC: setting('digests', 'Pub/Sub topic for digest jobs.'),
  DIGEST_PUBSUB_SUBSCRIPTION: setting(
    'digests',
    'Pub/Sub subscription for digest jobs.',
  ),
  DIGEST_WORKER_ENABLED: flagSetting('digests', 'Runs the digest worker.'),
  DIGEST_WORKER_CONCURRENCY: intSetting(
    'digests',
    'Digest worker concurrency.',
  ),
  DIGEST_WORKER_SHUTDOWN_DRAIN_MS: intSetting(
    'digests',
    'Digest worker shutdown drain, in milliseconds.',
  ),
  DIGEST_WORKER_SHUTDOWN_CLEANUP_MS: intSetting(
    'digests',
    'Digest worker shutdown cleanup, in milliseconds.',
  ),
  DIGEST_SEND_HOUR_UTC: intSetting(
    'digests',
    'Hour (UTC) the digest fan-out job runs.',
    {
      consumer: 'helm',
    },
  ),
  DIGEST_MIN_TURNS: intSetting('digests', 'Minimum chat turns for a digest.'),
  DIGEST_MAX_ATTEMPTS: intSetting(
    'digests',
    'Maximum digest generation attempts.',
  ),
  DIGEST_CLAIM_LEASE_MS: intSetting(
    'digests',
    'Digest claim lease, in milliseconds.',
  ),
  DIGEST_LLM_MODEL: setting('digests', 'Digest model.'),
  DIGEST_LLM_MODEL_LADDER: setting(
    'digests',
    'Comma-separated digest model fallbacks.',
  ),
  DIGEST_LLM_MAX_MODELS: intSetting('digests', 'Maximum digest models to try.'),
  DIGEST_LLM_ATTEMPT_TIMEOUT_MS: intSetting(
    'digests',
    'Digest model attempt timeout.',
  ),
  DIGEST_LLM_REQUEST_TIMEOUT_MS: intSetting(
    'digests',
    'Digest model request timeout.',
  ),
  DIGEST_LLM_TOTAL_TIMEOUT_MS: intSetting('digests', 'Digest total timeout.'),
  DIGEST_LLM_CHUNKED_ATTEMPT_TIMEOUT_MS: intSetting(
    'digests',
    'Chunked digest attempt timeout.',
  ),
  DIGEST_LLM_CHUNKED_REQUEST_TIMEOUT_MS: intSetting(
    'digests',
    'Chunked digest request timeout.',
  ),
  DIGEST_NARRATIVE_CHUNK_CONCURRENCY: intSetting(
    'digests',
    'Digest narrative chunk concurrency.',
  ),
  DIGEST_NARRATIVE_REDUCE_FAN_IN: intSetting(
    'digests',
    'Digest narrative reduce fan-in.',
  ),

  // Transcript archive and export ------------------------------------------
  CANOPY_TRANSCRIPT_ARCHIVE_DISABLED: flagSetting(
    'transcripts',
    'Disables the transcript archiver.',
  ),
  CANOPY_ORG_TRANSCRIPT_EXPORT_DISABLED: flagSetting(
    'transcripts',
    'Disables the organization transcript export worker.',
  ),
  TRANSCRIPT_ARCHIVE_MODE: setting('transcripts', 'Transcript archiver mode.'),
  TRANSCRIPT_ARCHIVE_HOT_DAYS: intSetting(
    'transcripts',
    'Days transcripts stay in the database.',
  ),
  TRANSCRIPT_ARCHIVE_BYTE_LIMIT: intSetting(
    'transcripts',
    'Bytes archived per run.',
  ),
  TRANSCRIPT_ARCHIVE_SESSION_LIMIT: intSetting(
    'transcripts',
    'Sessions archived per run.',
  ),
  TRANSCRIPT_ARCHIVE_MAX_ITERATIONS: intSetting(
    'transcripts',
    'Archive iterations per run.',
  ),
  TRANSCRIPT_ARCHIVE_DEADLINE_SECONDS: intSetting(
    'transcripts',
    'Archive run deadline, in seconds.',
  ),
  TRANSCRIPT_ARCHIVE_DEADLINE_MARGIN_SECONDS: intSetting(
    'transcripts',
    'Archive deadline margin, in seconds.',
  ),
  TRANSCRIPT_ARCHIVE_CLAIM_WORK_MEM: setting(
    'transcripts',
    'PostgreSQL `work_mem` for archive claims.',
  ),
  TRANSCRIPT_ARCHIVE_STATEMENT_TIMEOUT_MS: intSetting(
    'transcripts',
    'Archive statement timeout.',
  ),
  TRANSCRIPT_ARCHIVE_TRANSACTION_MAX_WAIT_MS: intSetting(
    'transcripts',
    'Archive transaction wait.',
  ),
  TRANSCRIPT_ARCHIVE_TRANSACTION_TIMEOUT_MS: intSetting(
    'transcripts',
    'Archive transaction timeout.',
  ),

  // Hosted only (`src/hosted/registry.env.ts`) ----------------------------
  ...hostedSettings,

  // Feedback ---------------------------------------------------------------
  LINEAR_API_KEY: secret('feedback', 'Linear API key for in-app feedback.', {
    secretFile: true,
    profiles: HOSTED_ONLY,
  }),
  LINEAR_FEEDBACK_TEAM_ID: setting('feedback', 'Linear team for feedback.', {
    profiles: HOSTED_ONLY,
  }),
  LINEAR_FEEDBACK_LABEL: setting('feedback', 'Linear label for feedback.', {
    profiles: HOSTED_ONLY,
  }),
  LINEAR_FEEDBACK_BUG_LABEL: setting(
    'feedback',
    'Linear label for bug reports.',
    {
      profiles: HOSTED_ONLY,
    },
  ),
  LINEAR_FEEDBACK_IDEA_LABEL: setting('feedback', 'Linear label for ideas.', {
    profiles: HOSTED_ONLY,
  }),

  // Desktop downloads and releases -----------------------------------------
  CANOPY_UPDATE_BASE_URL: setting(
    'downloads',
    'Base URL of desktop release artifacts. No default: unset means downloads answer unavailable.',
    { parse: absoluteHttpUrl },
  ),
  CANOPY_INTERNAL_RELEASES_URL: setting('downloads', 'Internal releases URL.', {
    profiles: HOSTED_ONLY,
  }),
  CANOPY_RELEASE_STREAM: setting(
    'downloads',
    'Desktop release stream offered for download.',
  ),
  CANOPY_RELEASE_NOTES_OIDC_AUDIENCE: setting(
    'downloads',
    'OIDC audience the release workflow requests when it writes release notes. Release-note writes need all four `CANOPY_RELEASE_NOTES_*` settings; unset answers 401.',
    { profiles: HOSTED_ONLY },
  ),
  CANOPY_RELEASE_NOTES_REPOSITORY: setting(
    'downloads',
    'Repository (`owner/name`) whose release workflows may write release notes.',
    { profiles: HOSTED_ONLY },
  ),
  CANOPY_RELEASE_NOTES_REPOSITORY_ID: setting(
    'downloads',
    'Numeric GitHub ID of that repository.',
    {
      parse: z.string().regex(/^\d+$/, 'must be a numeric ID'),
      profiles: HOSTED_ONLY,
    },
  ),
  CANOPY_RELEASE_NOTES_REPOSITORY_OWNER_ID: setting(
    'downloads',
    "Numeric GitHub ID of that repository's owner.",
    {
      parse: z.string().regex(/^\d+$/, 'must be a numeric ID'),
      profiles: HOSTED_ONLY,
    },
  ),

  // MCP and capabilities ---------------------------------------------------
  CAPABILITY_MCP_PROXY_ORIGIN: setting(
    'mcp',
    'Origin of the capability MCP proxy.',
  ),
  CAPABILITY_MCP_PROXY_ORIGINS: setting(
    'mcp',
    'Comma-separated capability MCP proxy origins.',
  ),
  SKILL_AUDIT_URL: setting('mcp', 'Skill audit service URL.', {
    profiles: HOSTED_ONLY,
  }),

  // Cloud runs and workspaces ----------------------------------------------
  CLOUD_RUN_DEFAULT_SANDBOX_HOURS_CAP: numSetting(
    'cloud',
    'Default sandbox-hours cap per cloud run.',
  ),
  CLOUD_RUN_DEFAULT_SPEND_CAP_CREDITS: numSetting(
    'cloud',
    'Default credit cap per cloud run.',
  ),
  CLOUD_RUN_SUPERVISOR_POLL_MS: intSetting(
    'cloud',
    'Cloud run supervisor poll interval.',
  ),
  CLOUD_RUN_SUPERVISOR_SHUTDOWN_DRAIN_MS: intSetting(
    'cloud',
    'Cloud run supervisor shutdown drain.',
  ),
  CLOUD_RUN_SUPERVISOR_SHUTDOWN_CLEANUP_MS: intSetting(
    'cloud',
    'Cloud run supervisor shutdown cleanup.',
  ),
  CLOUD_OWN_KEY_COMPUTE_USD_PER_MONTH: numSetting(
    'cloud',
    'Monthly own-key compute allowance, in USD.',
  ),
  CLOUD_MULTI_REPO_PROJECTS_ENABLED: flagSetting(
    'cloud',
    'Allows multi-repository cloud projects.',
  ),
  CLOUD_WORKTREE_CREATION_ENABLED: flagSetting(
    'cloud',
    'Allows cloud worktree creation.',
  ),
  CLOUD_WORKTREE_COMBINE_ENABLED: flagSetting(
    'cloud',
    'Allows combining cloud worktrees.',
  ),
  WORKSPACE_FILES_ENABLED: flagSetting(
    'cloud',
    'Enables cloud workspace files on the server.',
  ),

  // Internal jobs ----------------------------------------------------------
  ALLOW_PUBLIC_SHARE_DEMO_SEED: flagSetting(
    'jobs',
    'Allows the public share demo seed script.',
    {
      kind: 'runtime',
    },
  ),

  // Local development ------------------------------------------------------
  CANOPY_DEV_PUBLIC_WEB_BASE_URL: setting(
    'dev',
    'Public tunnel origin in local development.',
    {
      kind: 'runtime',
    },
  ),
  CANOPY_DEV_GITHUB_AUTH_BASE_URL: setting(
    'dev',
    'GitHub OAuth tunnel origin in local development.',
    {
      kind: 'runtime',
    },
  ),
  CANOPY_DEV_GITHUB_APP_CONFIG_PATH: setting(
    'dev',
    'Dev GitHub App config path.',
    {
      kind: 'runtime',
      consumer: 'dev-tooling',
    },
  ),
  CANOPY_DEV_GITHUB_APP_NAME: setting('dev', 'Dev GitHub App name.', {
    kind: 'runtime',
    consumer: 'dev-tooling',
  }),
  CANOPY_DEV_GITHUB_TUNNEL_PURPOSE: setting(
    'dev',
    'Dev GitHub tunnel purpose.',
    {
      kind: 'runtime',
      consumer: 'dev-tooling',
    },
  ),
  CANOPY_SSO_DATABASE_URL: secret('dev', 'Local SSO server database URL.', {
    kind: 'runtime',
    consumer: 'dev-tooling',
  }),

  // Runtime ----------------------------------------------------------------
  NODE_ENV: runtime('Node environment.'),
  NEXT_RUNTIME: runtime('Next.js runtime (`nodejs` or `edge`).'),
  NEXT_DIST_DIR: runtime('Next.js build output directory.'),
  PORT: setting('runtime', 'HTTP port.', { kind: 'runtime', consumer: 'next' }),
  HOSTNAME: runtime('Host name of the process.'),
  JEST_WORKER_ID: runtime('Set by Jest.'),

  // Build time -------------------------------------------------------------
  NEXT_PUBLIC_CANOPY_VERSION: setting(
    'build',
    'Version baked into the browser bundle.',
    {
      kind: 'build',
    },
  ),
  NEXT_PUBLIC_WORKSPACE_FILES_ENABLED: flagSetting(
    'build',
    'Enables cloud workspace files in the browser bundle.',
    { kind: 'build' },
  ),
  NEXT_PUBLIC_CANOPY_MARKETING_IMAGES_UNOPTIMIZED: setting(
    'build',
    'Serves the marketing artwork straight from its bucket instead of through the image optimizer, so the server never fetches it. Read by `next build`. The public self-host build sets it; hosted leaves it unset.',
    { kind: 'build', parse: oneOf(['true', 'false']) },
  ),
  CANOPY_WEB_IMAGE_BUCKETS: setting(
    'build',
    'Comma-separated Cloud Storage buckets whose user assets `next/image` may optimize, read by `next build`. Bucket names only (no `/` or `*`). Empty means none; the hosted image build fails without it.',
    { kind: 'build' },
  ),
} satisfies Record<string, SettingDefinition>;

export type SettingName = keyof typeof ENV_SETTINGS;

/** The encryption key for version `<n>` is `SECRET_ENCRYPTION_KEY_V<n>`. */
export const ENCRYPTION_KEY_PREFIX = 'SECRET_ENCRYPTION_KEY_V';

export const ENV_SETTING_PATTERNS: readonly SettingPatternDefinition[] = [
  {
    pattern: /^SECRET_ENCRYPTION_KEY_V[1-9]\d*$/,
    display: 'SECRET_ENCRYPTION_KEY_V<n>',
    group: 'encryption',
    description:
      'Base64-encoded 32-byte encryption key for version `<n>`. The key for the active version is required under `selfhost`. Keep earlier versions set while data encrypted with them remains.',
    secret: true,
    secretFile: true,
    parse: text,
    profiles: { hosted: 'optional', selfhost: 'required' },
    kind: 'config',
  },
  {
    pattern: /^CANOPY_SCHEDULE_[A-Z][A-Z0-9_]*$/,
    display: 'CANOPY_SCHEDULE_<JOB>',
    group: 'jobs',
    description:
      "Schedule for one scheduled job, named by its ID in upper case with underscores (for example `CANOPY_SCHEDULE_CREDIT_EXPIRY`): a five-field cron expression in the job's time zone, or `off`. Read by the scheduler (`node dist/scheduler.js`).",
    secret: false,
    secretFile: false,
    parse: text,
    profiles: OPTIONAL,
    kind: 'config',
  },
];

export function isSettingName(name: string): name is SettingName {
  return Object.hasOwn(ENV_SETTINGS, name);
}

/** The declaration for `name`, by exact name or by pattern. */
export function findSetting(
  name: string,
): SettingDefinition | SettingPatternDefinition | undefined {
  if (isSettingName(name)) return ENV_SETTINGS[name];
  return ENV_SETTING_PATTERNS.find((entry) => entry.pattern.test(name));
}
