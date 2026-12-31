/**
 * @jest-environment node
 */
import { signUpPolicy } from '../../auth/sign-up-policy';
import { assertBootEnv, checkBootEnv } from '../boot-check';
import {
  effectiveEmailTransport,
  isLoopbackSmtpHost,
  smtpPort,
  smtpTimeoutMs,
} from '../email-delivery';
import { activeEncryptionKeyProblem } from '../encryption-key';
import {
  activeProfile,
  allowsUnknownHostDefault,
  HOSTED_FORMERLY_DEFAULTED,
  InvalidProfileError,
  parseProfile,
  readBooleanSetting,
  readCsvSetting,
  selfhostPublicHostname,
} from '../env';
import { findSetting } from '../env-schema';
import { configuredSocialProviders } from '../social-provider-settings';
import {
  resolveImageModeration,
  resolveStorageBackend,
} from '../storage-settings';
import { readHostnameListSetting, readOriginListSetting } from '../strict-list';
import {
  findTestSwitches,
  TEST_SWITCH_PREFIX,
  testSwitchRefusalMessage,
} from '../test-switches';

type Env = Record<string, string>;
const key = (bytes: number) => Buffer.alloc(bytes, 1).toString('base64');
const MINIMUM: Env = {
  CANOPY_WEB_PROFILE: 'selfhost',
  DATABASE_URL: 'postgresql://canopy:sentinel-db-pass@db:5432/canopy',
  BETTER_AUTH_SECRET: 'sentinel-auth-secret',
  BETTER_AUTH_URL: 'https://canopy.example.org',
  AUTH_PASSWORD_PEPPER: 'sentinel-pepper',
  SECRET_ENCRYPTION_KEY_V1: key(32),
};
const SELFHOST: Env = {
  ...MINIMUM,
  DEVICE_RELAY_URL: 'wss://relay.example.org',
  DEVICE_RELAY_TOKEN_SECRET: 'x',
  CANOPY_SMTP_HOST: 'smtp.example.org',
  CANOPY_EMAIL_FROM_ADDRESS: 'canopy@example.org',
};
const HOSTED_REQUIRED = [
  'DATABASE_URL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GITHUB_CLIENT_ID',
  'GITHUB_CLIENT_SECRET',
  'BETTER_AUTH_SECRET',
  'AUTH_PASSWORD_PEPPER',
  'BETTER_AUTH_URL',
  'AI_GATEWAY_API_KEY',
  'AI_CREDITS_MANAGEMENT_API_KEY',
];
const GCS_BUCKETS = {
  GCS_PUBLIC_ASSETS_BUCKET: 'public-assets',
  GCS_USER_IMAGES_QUARANTINE_BUCKET: 'quarantine',
};
const ONCE_DEFAULTED: Env = {
  AGENTIC_CORE_DIRECT_ORIGINS: 'http://core.svc.local',
  APPLE_CLIENT_ID: 'org.example.app',
  CANOPY_RELEASE_NOTES_OIDC_AUDIENCE: 'https://app.example.org/notes',
  CANOPY_RELEASE_NOTES_REPOSITORY: 'example/app',
  CANOPY_RELEASE_NOTES_REPOSITORY_ID: '1',
  CANOPY_RELEASE_NOTES_REPOSITORY_OWNER_ID: '2',
  CANOPY_UPDATE_BASE_URL: 'https://releases.example.org',
  CANOPY_WEB_SSO_ENTRY_HOSTS: 'app.example.org',
  SLACK_SIGNUP_FEED_CHANNEL_ID: 'C000',
};
const HOSTED: Env = {
  ...Object.fromEntries(
    HOSTED_REQUIRED.map((name) => [name, `sentinel-${name}`]),
  ),
  BETTER_AUTH_URL: 'https://app.example.org',
  GCS_RUNTIME_SERVICE_ACCOUNT: 'runtime@example.iam.gserviceaccount.com',
  ...ONCE_DEFAULTED,
  ...GCS_BUCKETS,
};
const S3_KEYS = [
  'CANOPY_STORAGE_S3_ACCESS_KEY_ID',
  'CANOPY_STORAGE_S3_BUCKET',
  'CANOPY_STORAGE_S3_SECRET_ACCESS_KEY',
];
const S3: Env = {
  CANOPY_STORAGE_BACKEND: 's3',
  ...Object.fromEntries(S3_KEYS.map((name) => [name, 'sentinel-s3'])),
};
const PLAIN_SMTP = {
  CANOPY_SMTP_SECURE: 'none',
  CANOPY_SMTP_USERNAME: 'canopy',
  CANOPY_SMTP_PASSWORD: 'sentinel-smtp-pass',
};
const unset = (...names: string[]): Env =>
  Object.fromEntries(names.map((name) => [name, ' ']));

const ENV = process.env;
afterEach(() => {
  process.env = ENV;
});

function boot(env: Env) {
  const { errors, warnings } = checkBootEnv(env);
  const findings = [...errors, ...warnings];
  expect(findings.map((one) => one.reason).join()).not.toContain('sentinel');
  const names = (from: typeof errors) => from.map((one) => one.setting).sort();
  return { stops: names(errors), warns: names(warnings) };
}

type Case = readonly [change: Env, stops: string[], warns: string[]];
const cases = (groups: {
  fine: Env[];
  stops: Env[];
  warns: Env[];
  other: Case[];
}): Case[] => [
  ...groups.fine.map((change): Case => [change, [], []]),
  ...groups.stops.map((change): Case => [change, Object.keys(change), []]),
  ...groups.warns.map((change): Case => [change, [], Object.keys(change)]),
  ...groups.other,
];
const BREAK = '\r\nBcc: x@example.org';
const BOTH = cases({
  fine: [
    {},
    S3,
    { GITHUB_APP_ID: '1', GITHUB_APP_SLUG: 'app' },
    { CANOPY_STORAGE_LOCAL_DIR: '/var/lib/canopy/storage' },
    { CANOPY_EMAIL_TRANSPORT: 'console', NODE_ENV: 'development' },
  ],
  stops: [
    { CANOPY_WEB_MARKETING_SITE: 'sentinel' },
    { CANOPY_SIGN_UP: 'sentinel' },
    { CANOPY_EMAIL_TRANSPORT: 'sentinel' },
    { CANOPY_SMTP_SECURE: 'sentinel' },
    { CANOPY_STORAGE_BACKEND: 'sentinel' },
    { CANOPY_IMAGE_MODERATION: 'sentinel' },
    { CANOPY_EMAIL_FROM_ADDRESS: `canopy@example.org${BREAK}` },
    { CANOPY_EMAIL_FROM_NAME: `Canopy${BREAK}` },
  ],
  warns: [],
  other: [
    [{ CANOPY_STORAGE_BACKEND: 's3' }, S3_KEYS, []],
    ...S3_KEYS.map((name): Case => [{ ...S3, ...unset(name) }, [name], []]),
    [{ GITHUB_APP_ID: '1' }, [], ['GITHUB_APP_SLUG']],
    [
      { AGENTIC_CORE_BASE_URL: 'https://core.example.org' },
      [],
      ['AGENTIC_CORE_AUTH_TOKEN', 'AGENTIC_CORE_CLOUD_AGENT_ID'],
    ],
  ],
});
const PAIRED = HOSTED_REQUIRED.filter((name) => /^G.*CLIENT/.test(name));
const NO_VISION_KEY = unset('GCS_RUNTIME_SERVICE_ACCOUNT');
const HOSTED_ONLY = cases({
  fine: [{ ...NO_VISION_KEY, LOCAL_GS_UPLOAD_KEY: 'sentinel' }],
  stops: HOSTED_REQUIRED.filter((name) => !PAIRED.includes(name)).map((name) =>
    unset(name),
  ),
  warns: [
    { BETTER_AUTH_URL: 'app.example.org' },
    { SECRET_ENCRYPTION_KEY_V1: key(16) },
    { CANOPY_STORAGE_BACKEND: 'local' },
    { CANOPY_STORAGE_LOCAL_DIR: 'data/storage' },
    { CANOPY_IMAGE_MODERATION: 'off' },
    { CANOPY_WEB_SSO_ENTRY_HOSTS: 'sentinel.example.org, *.sentinel.example' },
    unset(...Object.keys({ ...ONCE_DEFAULTED, ...GCS_BUCKETS })),
  ],
  other: [
    ...PAIRED.map((name): Case => [unset(name), [name], [name]]),
    [NO_VISION_KEY, [], ['CANOPY_IMAGE_MODERATION']],
    [
      { ...unset(...HOSTED_FORMERLY_DEFAULTED), ...S3 },
      [],
      Object.keys(ONCE_DEFAULTED),
    ],
  ],
});
const SELFHOST_ONLY = cases({
  fine: [
    { BETTER_AUTH_URL: 'http://localhost:3000' },
    { ...PLAIN_SMTP, CANOPY_SMTP_HOST: '127.0.0.1' },
  ],
  stops: [
    ...Object.keys(MINIMUM)
      .filter((name) => name !== 'CANOPY_WEB_PROFILE')
      .map((name) => unset(name)),
    { BETTER_AUTH_URL: 'canopy.example.org' },
    { SECRET_ENCRYPTION_KEY_V1: key(16) },
    { CANOPY_EMAIL_TRANSPORT: 'pubsub' },
    { CANOPY_STORAGE_LOCAL_DIR: 'data/storage' },
  ],
  warns: [
    { BETTER_AUTH_URL: 'http://canopy.example.org' },
    { AI_CREDITS_MANAGEMENT_API_KEY: 'sentinel' },
    { CANOPY_IMAGE_MODERATION: 'vision' },
    unset('CANOPY_SMTP_HOST', 'CANOPY_EMAIL_FROM_ADDRESS', 'DEVICE_RELAY_URL'),
  ],
  other: [
    [
      { GOOGLE_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'sentinel' },
      [],
      ['GITHUB_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
    ],
    [
      { CANOPY_EMAIL_TRANSPORT: 'console', NODE_ENV: 'production' },
      ['CANOPY_EMAIL_TRANSPORT'],
      [],
    ],
    [PLAIN_SMTP, ['CANOPY_SMTP_SECURE'], []],
    [{ CANOPY_SMTP_USERNAME: 'canopy' }, [], ['CANOPY_SMTP_PASSWORD']],
    [
      {
        ...S3,
        CANOPY_STORAGE_BACKEND: 'local',
        CANOPY_STORAGE_S3_REGION: 'eu',
      },
      [],
      ['CANOPY_STORAGE_S3_REGION', ...S3_KEYS],
    ],
  ],
});

describe.each([
  ['hosted', HOSTED, [...BOTH, ...HOSTED_ONLY]],
  ['selfhost', SELFHOST, [...BOTH, ...SELFHOST_ONLY]],
] as const)('booting %s', (_, base, changes) => {
  it('stops on what would break it, warns about the rest, and names no value', () => {
    for (const [change, stops, warns] of changes)
      expect({ change, ...boot({ ...base, ...change }) }).toEqual({
        change,
        stops: [...stops].sort(),
        warns: [...warns].sort(),
      });
  });

  it('refuses every test-only switch in production, and none elsewhere', () => {
    const switches = {
      CANOPY_PORTAL_E2E_CLOUD_AGENTS: 'sentinel-switch',
      CANOPY_PORTAL_E2E: '0',
      CANOPY_PORTAL_E2E_LEDGER: ' ',
    };
    const production = { ...base, ...switches, NODE_ENV: 'production' };
    expect(boot(production)).toEqual({
      stops: ['CANOPY_PORTAL_E2E', 'CANOPY_PORTAL_E2E_CLOUD_AGENTS'],
      warns: [],
    });
    for (const NODE_ENV of ['development', 'test'])
      expect(boot({ ...production, NODE_ENV }).stops).toEqual([]);
  });
});

it('reads an unset profile as hosted and refuses an unknown one', () => {
  expect(
    [undefined, '  ', ' selfhost ', 'SelfHost'].map((CANOPY_WEB_PROFILE) =>
      parseProfile({ CANOPY_WEB_PROFILE }),
    ),
  ).toEqual(['hosted', 'hosted', 'selfhost', null]);
  const unknown = { ...HOSTED, CANOPY_WEB_PROFILE: 'cloud' };
  expect(() => activeProfile(unknown)).toThrow(InvalidProfileError);
  expect(boot(unknown).stops).toEqual(['CANOPY_WEB_PROFILE']);
  expect(boot(MINIMUM).stops).toEqual([]);
});

it('stops the boot naming each setting and the docs, and never prints a value', () => {
  const lines: string[] = [];
  const env = {
    ...MINIMUM,
    DATABASE_URL: '',
    SECRET_ENCRYPTION_KEY_V1: 'sentinel-short-key',
    AI_CREDITS_MANAGEMENT_API_KEY: 'sentinel-key',
    CANOPY_PORTAL_E2E_LEDGER: 'sentinel-switch',
    NODE_ENV: 'production',
  };
  try {
    assertBootEnv(env, (line) => lines.push(line));
  } catch (error) {
    lines.push(`refused: ${String(error)}`);
  }
  const printed = lines.join('\n');
  for (const text of [
    'refused: ',
    'DATABASE_URL',
    'SECRET_ENCRYPTION_KEY_V1',
    'CANOPY_PORTAL_E2E_LEDGER is a test-only switch and is refused in production',
    'selfhost:create-admin',
    'docs/web-configuration-reference.md',
  ])
    expect(printed).toContain(text);
  expect(printed).not.toContain('sentinel');
});

it('finds only set test switches, and its refusal spells out no switch of its own', () => {
  expect(
    findTestSwitches({
      CANOPY_PORTAL_E2E_LEDGER: '0',
      CANOPY_PORTAL_E2E_DIGESTS: 'false',
      CANOPY_PORTAL_E2E_SIGNED_OUT_COMPOSER: '',
      CANOPY_PORTAL_E2E_VERBOSE: undefined,
      CANOPY_PORTAL_E2EX: '1',
      OTHER_CANOPY_PORTAL_E2E: '1',
    }),
  ).toEqual([
    'CANOPY_PORTAL_E2EX',
    'CANOPY_PORTAL_E2E_DIGESTS',
    'CANOPY_PORTAL_E2E_LEDGER',
  ]);
  expect(TEST_SWITCH_PREFIX).toBe('CANOPY_PORTAL_E2E');
  expect(testSwitchRefusalMessage([])).not.toMatch(/CANOPY_PORTAL_E2E\w/);
  expect(testSwitchRefusalMessage(['CANOPY_PORTAL_E2E_LEDGER'])).toContain(
    'CANOPY_PORTAL_E2E_LEDGER',
  );
});

it('defaults sign-up, mail, storage and moderation by profile, closing sign-up on doubt', () => {
  const own = { CANOPY_WEB_PROFILE: 'selfhost' };
  expect(
    [
      {},
      own,
      { ...own, CANOPY_SIGN_UP: 'open' },
      { CANOPY_SIGN_UP: 'maybe' },
      { CANOPY_WEB_PROFILE: 'cloud' },
    ].map((env) => signUpPolicy(env)),
  ).toEqual(['open', 'closed', 'open', 'closed', 'closed']);
  expect([
    effectiveEmailTransport('hosted', {}),
    effectiveEmailTransport('selfhost', {}),
    effectiveEmailTransport('hosted', { CANOPY_EMAIL_TRANSPORT: 'smtp' }),
  ]).toEqual(['pubsub', 'smtp', 'smtp']);
  expect([{}, own].map((env) => resolveStorageBackend(env))).toEqual([
    'gcs',
    'local',
  ]);
  expect([{}, own].map((env) => resolveImageModeration(env))).toEqual([
    'vision',
    'off',
  ]);
  expect(findSetting('CANOPY_STORAGE_S3_SECRET_ACCESS_KEY')).toMatchObject({
    secret: true,
    secretFile: true,
  });
  const google = { GOOGLE_CLIENT_ID: 'id', GOOGLE_CLIENT_SECRET: 'secret' };
  const github = { GITHUB_CLIENT_ID: 'id', GITHUB_CLIENT_SECRET: 'secret' };
  expect(
    configuredSocialProviders({ ...google, ...github, APPLE_CLIENT_ID: 'app' }),
  ).toEqual(['google', 'github', 'apple']);
  expect(
    configuredSocialProviders({
      ...google,
      GOOGLE_CLIENT_SECRET: ' ',
      GITHUB_CLIENT_SECRET: 'secret',
    }),
  ).toEqual([]);
});

it('reads mail, boolean and list settings', () => {
  expect(
    ['localhost', '127.12.0.1', '[::1]', '127.0.0.256', 'mailpit'].map(
      isLoopbackSmtpHost,
    ),
  ).toEqual([true, true, true, false, false]);
  const tls = { CANOPY_SMTP_SECURE: 'tls' };
  expect(
    [{}, tls, { ...tls, CANOPY_SMTP_PORT: '2465' }].map((env) => smtpPort(env)),
  ).toEqual([587, 465, 2465]);
  expect(
    [undefined, '60000', '2500'].map((CANOPY_SMTP_TIMEOUT_MS) =>
      smtpTimeoutMs({ CANOPY_SMTP_TIMEOUT_MS }),
    ),
  ).toEqual([10_000, 10_000, 2_500]);
  expect(
    ['1', 'true', 'YES', 'on', 'off'].map((DATADOG_ENABLE) =>
      readBooleanSetting('DATADOG_ENABLE', { DATADOG_ENABLE }),
    ),
  ).toEqual([true, true, true, true, false]);
  expect(
    readCsvSetting('GTM_TAG_ALLOWLIST', { GTM_TAG_ALLOWLIST: ' a, ,b ' }),
  ).toEqual(['a', 'b']);
  expect(
    readHostnameListSetting('CANOPY_WEB_SSO_ENTRY_HOSTS', {
      CANOPY_WEB_SSO_ENTRY_HOSTS:
        ' App.Example.org , *.example.org, example.org:443, https://example.org, ,app.example.org',
    }),
  ).toEqual({ values: ['app.example.org'], dropped: 3 });
  expect(
    readOriginListSetting('AGENTIC_CORE_DIRECT_ORIGINS', {
      AGENTIC_CORE_DIRECT_ORIGINS:
        'http://core.svc.local, https://core.example.org:8443/, http://core.svc.local/api, https://*.example.org, ftp://core.example.org, https://user@core.example.org',
    }),
  ).toEqual({
    values: ['http://core.svc.local', 'https://core.example.org:8443'],
    dropped: 4,
  });
});

it('uses version 1 of the encryption key unless told otherwise, and checks the one it uses', () => {
  const v2 = { SECRET_ENCRYPTION_ACTIVE_VERSION: '2' };
  const V1 = { SECRET_ENCRYPTION_KEY_V1: key(32) };
  expect(activeEncryptionKeyProblem(V1)).toBeNull();
  expect(
    activeEncryptionKeyProblem({
      SECRET_ENCRYPTION_ACTIVE_VERSION: 'v2',
      SECRET_ENCRYPTION_KEY_V2: key(32),
    }),
  ).toBeNull();
  expect(activeEncryptionKeyProblem({ ...V1, ...v2 })).toEqual({
    setting: 'SECRET_ENCRYPTION_KEY_V2',
    reason: 'is not set',
  });
  expect(
    activeEncryptionKeyProblem({ SECRET_ENCRYPTION_ACTIVE_VERSION: 'two' }),
  ).toMatchObject({ setting: 'SECRET_ENCRYPTION_ACTIVE_VERSION' });
});

function fresh<T>(load: () => T, env: Env): T {
  process.env = { ...ENV, NODE_ENV: 'production', ...env };
  for (const name of [
    'CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT',
    'CANOPY_WEB_DEFAULT_BRAND',
    'CANOPY_WEB_SSO_ENTRY_HOSTS',
    'AGENTIC_CORE_DIRECT_ORIGINS',
  ])
    delete process.env[name];
  let loaded: T | undefined;
  jest.isolateModules(() => {
    loaded = load();
  });
  if (loaded === undefined) throw new Error('module did not load');
  return loaded;
}
const brandModule = () =>
  jest.requireActual<typeof import('../../brand')>('../../brand');

it('serves the default brand on the self-hosted public host only, and never by guess when hosted', () => {
  const own = fresh(brandModule, {
    CANOPY_WEB_PROFILE: 'selfhost',
    BETTER_AUTH_URL: 'https://Canopy.Example.org:8443',
  });
  const brandId = own.getDefaultBrand().id;
  expect(
    [
      'canopy.example.org',
      'CANOPY.example.org:443',
      'canopy.example.org.',
      'www.canopy.example.org',
      'other.example.org',
    ].map((host) => own.resolveBrandFromHost(host)?.id),
  ).toEqual([brandId, brandId, brandId, undefined, undefined]);

  const BETTER_AUTH_URL = 'https://canopy.example.org';
  const shared = fresh(brandModule, { BETTER_AUTH_URL });
  expect(
    ['canopy.example.org', 'localhost', 'unstoppable.ai'].map(
      (host) => shared.resolveBrandFromHost(host)?.id,
    ),
  ).toEqual([undefined, brandId, 'unstoppable-code']);
  expect(selfhostPublicHostname({ BETTER_AUTH_URL })).toBeNull();
  const NODE_ENV = 'production';
  expect(
    [
      { NODE_ENV: 'development' },
      { NODE_ENV },
      { NODE_ENV, CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT: 'true' },
    ].map((env) => allowsUnknownHostDefault(env)),
  ).toEqual([true, false, true]);
});

it('gives a self-hosted web core a stable identity, and never guesses one when hosted', async () => {
  const { webCoreIdentity } = await import('../../web-core/identity');
  const identity = (env: Env) =>
    webCoreIdentity('canopy', { NODE_ENV: 'production', ...env });
  const first = identity(MINIMUM);
  expect(first).toMatchObject({ runtimeId: 'selfhost', hostId: 'selfhost' });
  expect(identity(MINIMUM).authorityId).toBe(first.authorityId);
  expect(
    identity({ ...MINIMUM, BETTER_AUTH_URL: 'https://b.org' }).authorityId,
  ).not.toBe(first.authorityId);
  expect(
    identity({ ...MINIMUM, CANOPY_WEB_CORE_RUNTIME_ID: 'release-a' }),
  ).toMatchObject({ runtimeId: 'release-a', hostId: 'selfhost' });
  expect(() => identity({})).toThrow('Web core identity is not configured');
});

it('enters automatic SSO and calls Core directly only on exactly the configured entries', () => {
  const { policy, core } = fresh(
    () => ({
      policy: jest.requireActual<
        typeof import('../../web-signin/entry-policy')
      >('../../web-signin/entry-policy'),
      core: jest.requireActual<typeof import('../../agentic-core/config')>(
        '../../agentic-core/config',
      ),
    }),
    {},
  );
  const sso = (requestHost: string, mode: 'oidc' | 'legacy-ud' = 'oidc') =>
    policy.isAutomaticSsoEntry({ requestHost, mode });
  const direct = (origin: string) => core.isAgenticCoreDirectOrigin(origin);
  expect(sso('app.example.org')).toBe(false);
  expect(direct('http://core.svc.local')).toBe(false);

  process.env.CANOPY_WEB_SSO_ENTRY_HOSTS = 'app.example.org, *.example.org';
  process.env.AGENTIC_CORE_DIRECT_ORIGINS = 'http://core.svc.local';
  expect(sso('APP.example.org')).toBe(true);
  expect(sso('www.example.org')).toBe(false);
  expect(sso('app.example.org', 'legacy-ud')).toBe(false);
  expect(direct('http://core.svc.local')).toBe(true);
  expect(direct('https://core.svc.local')).toBe(false);
});
