/**
 * @jest-environment node
 */
import { checkBootEnv, assertBootEnv } from '../boot-check';
import { activeEncryptionKeyProblem } from '../encryption-key';
import {
  activeProfile,
  allowsUnknownHostDefault,
  HOSTED_FORMERLY_DEFAULTED,
  InvalidProfileError,
  parseProfile,
  readBooleanSetting,
  readCsvSetting,
  requiredSettings,
  selfhostPublicHostname,
  validateEnv,
} from '../env';
import { findSetting } from '../env-schema';
import {
  findTestSwitches,
  TEST_SWITCH_PREFIX,
  testSwitchRefusalMessage,
} from '../test-switches';
import {
  effectiveEmailTransport,
  isLoopbackSmtpHost,
  smtpPort,
  smtpTimeoutMs,
} from '../email-delivery';
import { configuredSocialProviders } from '../social-provider-settings';
import { signUpPolicy } from '../../auth/sign-up-policy';
import {
  resolveImageModeration,
  resolveStorageBackend,
  S3_REQUIRED_SETTINGS,
  S3_SETTINGS,
} from '../storage-settings';
import { readHostnameListSetting, readOriginListSetting } from '../strict-list';

const KEY_V1 = Buffer.alloc(32, 1).toString('base64');
const KEY_V2 = Buffer.alloc(32, 2).toString('base64');

const SELFHOST_MINIMUM = {
  CANOPY_WEB_PROFILE: 'selfhost',
  DATABASE_URL: 'postgresql://canopy:sentinel-db-pass@db:5432/canopy',
  BETTER_AUTH_SECRET: 'sentinel-auth-secret',
  BETTER_AUTH_URL: 'https://canopy.example.org',
  AUTH_PASSWORD_PEPPER: 'sentinel-pepper',
  SECRET_ENCRYPTION_KEY_V1: KEY_V1,
};

const TODAYS_HOSTED_REQUIRED = [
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

/** What Helm now sets in place of the code defaults CAN-7958 removed. */
const HOSTED_FORMERLY_DEFAULTED_VALUES: Record<string, string> = {
  AGENTIC_CORE_DIRECT_ORIGINS: 'http://core.svc.local',
  APPLE_CLIENT_ID: 'org.example.app',
  CANOPY_RELEASE_NOTES_OIDC_AUDIENCE: 'https://app.example.org/notes',
  CANOPY_RELEASE_NOTES_REPOSITORY: 'example/app',
  CANOPY_RELEASE_NOTES_REPOSITORY_ID: '1',
  CANOPY_RELEASE_NOTES_REPOSITORY_OWNER_ID: '2',
  CANOPY_UPDATE_BASE_URL: 'https://releases.example.org',
  CANOPY_WEB_SSO_ENTRY_HOSTS: 'app.example.org',
  GCS_PUBLIC_ASSETS_BUCKET: 'public-assets',
  GCS_USER_IMAGES_QUARANTINE_BUCKET: 'quarantine',
  SLACK_SIGNUP_FEED_CHANNEL_ID: 'C000',
};

/**
 * Today's hosted environment: the ten required names and the Helm values,
 * including the runtime service account Cloud Vision authenticates as.
 */
function hostedEnv(): Record<string, string> {
  const env: Record<string, string> = Object.fromEntries(
    TODAYS_HOSTED_REQUIRED.map((name) => [name, `sentinel-${name}`]),
  );
  env.BETTER_AUTH_URL = 'https://app.example.org';
  env.GCS_RUNTIME_SERVICE_ACCOUNT = 'runtime@example.iam.gserviceaccount.com';
  return { ...env, ...HOSTED_FORMERLY_DEFAULTED_VALUES };
}

describe('profiles', () => {
  it('reads unset or empty as hosted and refuses an unknown value', () => {
    expect(parseProfile({})).toBe('hosted');
    expect(parseProfile({ CANOPY_WEB_PROFILE: '  ' })).toBe('hosted');
    expect(parseProfile({ CANOPY_WEB_PROFILE: ' selfhost ' })).toBe('selfhost');
    expect(parseProfile({ CANOPY_WEB_PROFILE: 'SelfHost' })).toBeNull();
    expect(() => activeProfile({ CANOPY_WEB_PROFILE: 'cloud' })).toThrow(
      InvalidProfileError,
    );
    expect(
      checkBootEnv({ ...hostedEnv(), CANOPY_WEB_PROFILE: 'cloud' }).errors,
    ).toEqual([expect.objectContaining({ setting: 'CANOPY_WEB_PROFILE' })]);
  });

  it("keeps hosted's required set at today's ten names", () => {
    expect(requiredSettings('hosted')).toEqual(
      [...TODAYS_HOSTED_REQUIRED].sort(),
    );
    expect(checkBootEnv(hostedEnv()).errors).toEqual([]);
    for (const name of TODAYS_HOSTED_REQUIRED) {
      const env = { ...hostedEnv(), [name]: '' };
      expect(checkBootEnv(env).errors).toEqual([
        { setting: name, reason: 'is not set' },
      ]);
    }
  });

  it('boots selfhost on five settings and names each missing one', () => {
    expect(requiredSettings('selfhost')).toEqual([
      'AUTH_PASSWORD_PEPPER',
      'BETTER_AUTH_SECRET',
      'BETTER_AUTH_URL',
      'DATABASE_URL',
    ]);
    expect(checkBootEnv(SELFHOST_MINIMUM).errors).toEqual([]);
    const result = checkBootEnv({ CANOPY_WEB_PROFILE: 'selfhost' });
    expect(result.errors.map((finding) => finding.setting).sort()).toEqual([
      'AUTH_PASSWORD_PEPPER',
      'BETTER_AUTH_SECRET',
      'BETTER_AUTH_URL',
      'DATABASE_URL',
      'SECRET_ENCRYPTION_KEY_V1',
    ]);
  });

  it('refuses a relative BETTER_AUTH_URL under selfhost only', () => {
    const env = { ...SELFHOST_MINIMUM, BETTER_AUTH_URL: 'canopy.example.org' };
    expect(checkBootEnv(env).errors).toEqual([
      expect.objectContaining({ setting: 'BETTER_AUTH_URL' }),
    ]);
    const hosted = { ...hostedEnv(), BETTER_AUTH_URL: 'canopy.example.org' };
    expect(checkBootEnv(hosted).errors).toEqual([]);
  });

  it('warns on hosted-only settings, plain http and nothing connected', () => {
    const warnings = validateEnv('selfhost', {
      ...SELFHOST_MINIMUM,
      BETTER_AUTH_URL: 'http://canopy.example.org',
      AI_CREDITS_MANAGEMENT_API_KEY: 'x',
    }).warnings.map((finding) => finding.setting);
    expect(warnings).toEqual(
      expect.arrayContaining([
        'AI_CREDITS_MANAGEMENT_API_KEY',
        'BETTER_AUTH_URL',
        'DEVICE_RELAY_URL',
      ]),
    );
    // CAN-7959: a connected install also configures SMTP; without it the
    // boot check warns that no auth or invite mail is sent (asserted below).
    const connected = validateEnv('selfhost', {
      ...SELFHOST_MINIMUM,
      DEVICE_RELAY_URL: 'wss://relay.example.org',
      DEVICE_RELAY_TOKEN_SECRET: 'x',
      CANOPY_SMTP_HOST: 'smtp.example.org',
      CANOPY_EMAIL_FROM_ADDRESS: 'canopy@example.org',
    }).warnings;
    expect(connected).toEqual([]);
  });

  it('names a partial Agentic Core configuration', () => {
    const warnings = validateEnv('hosted', {
      ...hostedEnv(),
      AGENTIC_CORE_BASE_URL: 'https://core.example.org',
    }).warnings.map((finding) => finding.setting);
    expect(warnings).toEqual(
      expect.arrayContaining([
        'AGENTIC_CORE_AUTH_TOKEN',
        'AGENTIC_CORE_CLOUD_AGENT_ID',
      ]),
    );
  });

  it('fails an invalid marketing switch under both profiles', () => {
    for (const env of [hostedEnv(), SELFHOST_MINIMUM]) {
      expect(
        checkBootEnv({ ...env, CANOPY_WEB_MARKETING_SITE: 'maybe' }).errors,
      ).toEqual([
        expect.objectContaining({ setting: 'CANOPY_WEB_MARKETING_SITE' }),
      ]);
    }
  });

  it('never prints a value in its error or log lines', () => {
    const lines: string[] = [];
    const env = {
      ...SELFHOST_MINIMUM,
      DATABASE_URL: '',
      SECRET_ENCRYPTION_KEY_V1: 'sentinel-short-key',
      AI_CREDITS_MANAGEMENT_API_KEY: 'sentinel-ecw-key',
    };
    let message = '';
    try {
      assertBootEnv(env, (line) => lines.push(line));
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('DATABASE_URL');
    expect(message).toContain('SECRET_ENCRYPTION_KEY_V1');
    expect(message).toContain('docs/web-configuration-reference.md');
    for (const text of [message, ...lines]) {
      expect(text).not.toMatch(/sentinel/);
    }
  });
});

describe('sign-in and email settings (CAN-7959)', () => {
  const SMTP = {
    CANOPY_SMTP_HOST: 'smtp.example.org',
    CANOPY_EMAIL_FROM_ADDRESS: 'canopy@example.org',
  };

  function settingsOf(findings: readonly { setting: string }[]): string[] {
    return findings.map((finding) => finding.setting);
  }

  it('registers a provider only when it is fully configured', () => {
    expect(configuredSocialProviders({})).toEqual([]);
    expect(
      configuredSocialProviders({
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: 'secret',
        GITHUB_CLIENT_ID: 'id',
        GITHUB_CLIENT_SECRET: 'secret',
        APPLE_CLIENT_ID: 'org.example.app',
      }),
    ).toEqual(['google', 'github', 'apple']);
    expect(
      configuredSocialProviders({
        GOOGLE_CLIENT_ID: 'id',
        GOOGLE_CLIENT_SECRET: ' ',
        GITHUB_CLIENT_SECRET: 'secret',
      }),
    ).toEqual([]);
    const warned = settingsOf(
      validateEnv('selfhost', {
        ...SELFHOST_MINIMUM,
        ...SMTP,
        GOOGLE_CLIENT_ID: 'id',
        GITHUB_CLIENT_SECRET: 'secret',
      }).warnings,
    );
    expect(warned).toEqual(
      expect.arrayContaining(['GOOGLE_CLIENT_SECRET', 'GITHUB_CLIENT_ID']),
    );
  });

  it('defaults the transport and sign-up policy by profile', () => {
    expect(effectiveEmailTransport('hosted', {})).toBe('pubsub');
    expect(effectiveEmailTransport('selfhost', {})).toBe('smtp');
    expect(
      effectiveEmailTransport('hosted', { CANOPY_EMAIL_TRANSPORT: 'smtp' }),
    ).toBe('smtp');
    expect(signUpPolicy({})).toBe('open');
    expect(signUpPolicy({ CANOPY_WEB_PROFILE: 'selfhost' })).toBe('closed');
    expect(
      signUpPolicy({ CANOPY_WEB_PROFILE: 'selfhost', CANOPY_SIGN_UP: 'open' }),
    ).toBe('open');
    expect(signUpPolicy({ CANOPY_SIGN_UP: 'maybe' })).toBe('closed');
    expect(signUpPolicy({ CANOPY_WEB_PROFILE: 'cloud' })).toBe('closed');
  });

  it('warns that a self-host install without SMTP sends no mail', () => {
    const warnings = validateEnv('selfhost', {
      ...SELFHOST_MINIMUM,
      DEVICE_RELAY_URL: 'wss://relay.example.org',
      DEVICE_RELAY_TOKEN_SECRET: 'x',
    }).warnings;
    expect(settingsOf(warnings)).toEqual([
      'CANOPY_SMTP_HOST',
      'CANOPY_EMAIL_FROM_ADDRESS',
    ]);
    expect(warnings[0]?.reason).toContain('selfhost:create-admin');
    expect(checkBootEnv(SELFHOST_MINIMUM).errors).toEqual([]);
  });

  it('refuses invalid modes, console in production and pubsub under selfhost', () => {
    for (const [name, value] of [
      ['CANOPY_SIGN_UP', 'invite'],
      ['CANOPY_EMAIL_TRANSPORT', 'sendgrid'],
      ['CANOPY_SMTP_SECURE', 'ssl'],
    ] as const) {
      for (const env of [hostedEnv(), { ...SELFHOST_MINIMUM, ...SMTP }]) {
        expect(
          settingsOf(checkBootEnv({ ...env, [name]: value }).errors),
        ).toEqual([name]);
      }
    }
    const consoleEnv = {
      ...SELFHOST_MINIMUM,
      ...SMTP,
      CANOPY_EMAIL_TRANSPORT: 'console',
    };
    expect(checkBootEnv(consoleEnv).errors).toEqual([]);
    expect(
      settingsOf(
        validateEnv('selfhost', { ...consoleEnv, NODE_ENV: 'production' })
          .invalid,
      ),
    ).toEqual(['CANOPY_EMAIL_TRANSPORT']);
    expect(
      settingsOf(
        checkBootEnv({ ...SELFHOST_MINIMUM, CANOPY_EMAIL_TRANSPORT: 'pubsub' })
          .errors,
      ),
    ).toEqual(['CANOPY_EMAIL_TRANSPORT']);
  });

  it('refuses plaintext SMTP credentials off loopback', () => {
    expect(isLoopbackSmtpHost('localhost')).toBe(true);
    expect(isLoopbackSmtpHost('127.12.0.1')).toBe(true);
    expect(isLoopbackSmtpHost('[::1]')).toBe(true);
    expect(isLoopbackSmtpHost('127.0.0.256')).toBe(false);
    expect(isLoopbackSmtpHost('mailpit')).toBe(false);
    const plaintext = {
      ...SELFHOST_MINIMUM,
      ...SMTP,
      CANOPY_SMTP_SECURE: 'none',
      CANOPY_SMTP_USERNAME: 'canopy',
      CANOPY_SMTP_PASSWORD: 'sentinel-smtp-pass',
    };
    expect(settingsOf(checkBootEnv(plaintext).errors)).toEqual([
      'CANOPY_SMTP_SECURE',
    ]);
    expect(
      checkBootEnv({ ...plaintext, CANOPY_SMTP_HOST: 'mailpit' }).errors,
    ).toHaveLength(1);
    expect(
      checkBootEnv({ ...plaintext, CANOPY_SMTP_HOST: '127.0.0.1' }).errors,
    ).toEqual([]);
    const { CANOPY_SMTP_PASSWORD: _password, ...usernameOnly } = plaintext;
    expect(
      settingsOf(
        validateEnv('selfhost', {
          ...usernameOnly,
          CANOPY_SMTP_SECURE: 'starttls',
        }).warnings,
      ),
    ).toContain('CANOPY_SMTP_PASSWORD');
  });

  it('refuses a line break in the From header and defaults port and timeout', () => {
    for (const name of [
      'CANOPY_EMAIL_FROM_ADDRESS',
      'CANOPY_EMAIL_FROM_NAME',
    ] as const) {
      expect(
        settingsOf(
          checkBootEnv({
            ...SELFHOST_MINIMUM,
            ...SMTP,
            [name]: 'canopy@example.org\r\nBcc: x@example.org',
          }).errors,
        ),
      ).toEqual([name]);
    }
    expect(smtpPort({})).toBe(587);
    expect(smtpPort({ CANOPY_SMTP_SECURE: 'tls' })).toBe(465);
    expect(
      smtpPort({ CANOPY_SMTP_SECURE: 'tls', CANOPY_SMTP_PORT: '2465' }),
    ).toBe(2465);
    expect(smtpTimeoutMs({})).toBe(10_000);
    expect(smtpTimeoutMs({ CANOPY_SMTP_TIMEOUT_MS: '60000' })).toBe(10_000);
    expect(smtpTimeoutMs({ CANOPY_SMTP_TIMEOUT_MS: '2500' })).toBe(2_500);
  });
});

describe('test-only switches in production (CAN-8179)', () => {
  const SENTINEL = 'sentinel-switch-value';
  const names = (findings: readonly { setting: string }[]): string[] =>
    findings.map((finding) => finding.setting);
  const profiles: [string, Record<string, string>][] = [
    ['hosted', hostedEnv()],
    ['selfhost', SELFHOST_MINIMUM],
  ];

  it('refuses every set switch under both profiles, sorted, names only', () => {
    for (const [profile, base] of profiles) {
      const production = { ...base, NODE_ENV: 'production' };
      const baseline = names(checkBootEnv(production).errors);
      const result = checkBootEnv({
        ...production,
        CANOPY_PORTAL_E2E_CLOUD_AGENTS: SENTINEL,
        CANOPY_PORTAL_E2E: '1',
        CANOPY_PORTAL_E2E_PG_ADMIN_URL: 'postgresql://x',
      });
      expect({
        profile,
        refused: names(result.errors).filter(
          (name) => !baseline.includes(name),
        ),
      }).toEqual({
        profile,
        refused: [
          'CANOPY_PORTAL_E2E',
          'CANOPY_PORTAL_E2E_CLOUD_AGENTS',
          'CANOPY_PORTAL_E2E_PG_ADMIN_URL',
        ],
      });
      let message = '';
      try {
        assertBootEnv(
          { ...production, CANOPY_PORTAL_E2E_CLOUD_AGENTS: SENTINEL },
          () => undefined,
        );
      } catch (error) {
        message = error instanceof Error ? error.message : String(error);
      }
      expect(message).toContain(
        'CANOPY_PORTAL_E2E_CLOUD_AGENTS is a test-only switch and is refused in production',
      );
      expect(message).not.toContain(SENTINEL);
    }
  });

  it('refuses nothing outside production', () => {
    for (const [, base] of profiles) {
      for (const NODE_ENV of ['development', 'test']) {
        const env = { ...base, NODE_ENV };
        expect(checkBootEnv({ ...env, CANOPY_PORTAL_E2E: '1' }).errors).toEqual(
          checkBootEnv(env).errors,
        );
      }
    }
  });

  it('counts a non-empty value, including 0, and ignores empty or whitespace', () => {
    expect(
      findTestSwitches({
        CANOPY_PORTAL_E2E_LEDGER: '0',
        CANOPY_PORTAL_E2E_DIGESTS: 'false',
        CANOPY_PORTAL_E2E_SIGNED_OUT_COMPOSER: '',
        CANOPY_PORTAL_E2E_CLOUD_AGENT_TASKS: '   ',
        CANOPY_PORTAL_E2E_VERBOSE: undefined,
        CANOPY_PORTAL_E2EX: '1',
        OTHER_CANOPY_PORTAL_E2E: '1',
      }),
    ).toEqual([
      'CANOPY_PORTAL_E2EX',
      'CANOPY_PORTAL_E2E_DIGESTS',
      'CANOPY_PORTAL_E2E_LEDGER',
    ]);
  });

  it('builds the server refusal without spelling out a switch name', () => {
    expect(TEST_SWITCH_PREFIX).toBe('CANOPY_PORTAL_E2E');
    expect(testSwitchRefusalMessage([])).not.toMatch(
      /CANOPY_PORTAL_E2E(?:_\w|\w)/,
    );
    expect(
      testSwitchRefusalMessage([
        'CANOPY_PORTAL_E2E',
        'CANOPY_PORTAL_E2E_LEDGER',
      ]),
    ).toBe(
      'Refusing to start: test-only switches are set in a production build: CANOPY_PORTAL_E2E, CANOPY_PORTAL_E2E_LEDGER. Unset every CANOPY_PORTAL_E2E* variable.',
    );
  });
});

describe('readers', () => {
  it('parses booleans and CSV the way start.mjs always did', () => {
    for (const value of ['1', 'true', 'YES', 'on']) {
      expect(
        readBooleanSetting('DATADOG_ENABLE', { DATADOG_ENABLE: value }),
      ).toBe(true);
    }
    expect(
      readBooleanSetting('DATADOG_ENABLE', { DATADOG_ENABLE: 'off' }),
    ).toBe(false);
    expect(
      readCsvSetting('GTM_TAG_ALLOWLIST', { GTM_TAG_ALLOWLIST: ' a, ,b ' }),
    ).toEqual(['a', 'b']);
  });
});

describe('active encryption key', () => {
  it('defaults to version 1 and checks length and version', () => {
    expect(
      activeEncryptionKeyProblem({ SECRET_ENCRYPTION_KEY_V1: KEY_V1 }),
    ).toBeNull();
    expect(
      activeEncryptionKeyProblem({
        SECRET_ENCRYPTION_ACTIVE_VERSION: '2',
        SECRET_ENCRYPTION_KEY_V1: KEY_V1,
      }),
    ).toEqual({ setting: 'SECRET_ENCRYPTION_KEY_V2', reason: 'is not set' });
    expect(
      activeEncryptionKeyProblem({
        SECRET_ENCRYPTION_ACTIVE_VERSION: 'v2',
        SECRET_ENCRYPTION_KEY_V2: KEY_V2,
      }),
    ).toBeNull();
    expect(
      activeEncryptionKeyProblem({ SECRET_ENCRYPTION_ACTIVE_VERSION: 'two' }),
    ).toEqual(
      expect.objectContaining({ setting: 'SECRET_ENCRYPTION_ACTIVE_VERSION' }),
    );
    expect(
      activeEncryptionKeyProblem({
        SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(16).toString('base64'),
      }),
    ).toEqual({
      setting: 'SECRET_ENCRYPTION_KEY_V1',
      reason: 'must be a base64-encoded 32-byte key',
    });
  });

  it('stops selfhost on a wrong key but only warns under hosted', () => {
    const shortKey = Buffer.alloc(16).toString('base64');
    expect(
      checkBootEnv({ ...SELFHOST_MINIMUM, SECRET_ENCRYPTION_KEY_V1: shortKey })
        .errors,
    ).toHaveLength(1);
    const hosted = checkBootEnv({
      ...hostedEnv(),
      SECRET_ENCRYPTION_KEY_V1: shortKey,
    });
    expect(hosted.errors).toEqual([]);
    expect(hosted.warnings).toEqual([
      expect.objectContaining({ setting: 'SECRET_ENCRYPTION_KEY_V1' }),
    ]);
  });
});

describe('host resolution', () => {
  const ORIGINAL_ENV = process.env;

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  function brandModule(
    env: Record<string, string>,
  ): typeof import('../../brand') {
    process.env = { ...ORIGINAL_ENV, NODE_ENV: 'production', ...env };
    delete process.env.CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT;
    delete process.env.CANOPY_WEB_DEFAULT_BRAND;
    let loaded: typeof import('../../brand') | undefined;
    jest.isolateModules(() => {
      loaded = jest.requireActual<typeof import('../../brand')>('../../brand');
    });
    if (!loaded) throw new Error('brand module did not load');
    return loaded;
  }

  it("serves the default brand on selfhost's public host only", () => {
    const brand = brandModule({
      CANOPY_WEB_PROFILE: 'selfhost',
      BETTER_AUTH_URL: 'https://Canopy.Example.org:8443',
    });
    const defaultId = brand.getDefaultBrand().id;
    expect(brand.resolveBrandFromHost('canopy.example.org')?.id).toBe(
      defaultId,
    );
    expect(brand.resolveBrandFromHost('CANOPY.example.org:443')?.id).toBe(
      defaultId,
    );
    expect(brand.resolveBrandFromHost('canopy.example.org.')?.id).toBe(
      defaultId,
    );
    expect(brand.resolveBrandFromHost('www.canopy.example.org')).toBeNull();
    expect(brand.resolveBrandFromHost('other.example.org')).toBeNull();
  });

  it('keeps hosted resolution fail-closed with BETTER_AUTH_URL set', () => {
    const brand = brandModule({
      BETTER_AUTH_URL: 'https://canopy.example.org',
    });
    expect(brand.resolveBrandFromHost('canopy.example.org')).toBeNull();
    expect(brand.resolveBrandFromHost('localhost')?.id).toBe(
      brand.getDefaultBrand().id,
    );
    expect(brand.resolveBrandFromHost('unstoppable.ai')?.id).toBe(
      'unstoppable-code',
    );
  });

  it('shares one unknown-host rule and trusts no public host under hosted', () => {
    expect(allowsUnknownHostDefault({ NODE_ENV: 'development' })).toBe(true);
    expect(allowsUnknownHostDefault({ NODE_ENV: 'production' })).toBe(false);
    expect(
      allowsUnknownHostDefault({
        NODE_ENV: 'production',
        CANOPY_WEB_ALLOW_UNKNOWN_HOST_DEFAULT: 'true',
      }),
    ).toBe(true);
    expect(
      selfhostPublicHostname({ BETTER_AUTH_URL: 'https://canopy.example.org' }),
    ).toBeNull();
  });
});

describe('web core identity', () => {
  async function identity(
    env: Record<string, string>,
  ): Promise<
    ReturnType<typeof import('../../web-core/identity').webCoreIdentity>
  > {
    const { webCoreIdentity } = await import('../../web-core/identity');
    return webCoreIdentity('canopy', { NODE_ENV: 'production', ...env });
  }

  it('derives stable defaults under selfhost', async () => {
    const first = await identity(SELFHOST_MINIMUM);
    expect(first).toEqual(
      expect.objectContaining({ runtimeId: 'selfhost', hostId: 'selfhost' }),
    );
    expect((await identity(SELFHOST_MINIMUM)).authorityId).toBe(
      first.authorityId,
    );
    const moved = await identity({
      ...SELFHOST_MINIMUM,
      BETTER_AUTH_URL: 'https://other.example.org',
    });
    expect(moved.authorityId).not.toBe(first.authorityId);
  });

  it('lets an explicit value win per setting', async () => {
    const result = await identity({
      ...SELFHOST_MINIMUM,
      CANOPY_WEB_CORE_RUNTIME_ID: 'release-a',
    });
    expect(result.runtimeId).toBe('release-a');
    expect(result.hostId).toBe('selfhost');
  });

  it('still refuses to guess under hosted', async () => {
    await expect(identity({})).rejects.toThrow(
      'Web core identity is not configured',
    );
  });
});

describe('values that left the code (§4)', () => {
  const ORIGINAL_ENV = process.env;

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  function withoutFormerlyDefaulted(): Record<string, string> {
    const env = hostedEnv();
    for (const name of HOSTED_FORMERLY_DEFAULTED) delete env[name];
    return env;
  }

  it('warns under hosted for each formerly defaulted setting that is unset', () => {
    expect(Object.keys(HOSTED_FORMERLY_DEFAULTED_VALUES).sort()).toEqual(
      [...HOSTED_FORMERLY_DEFAULTED].sort(),
    );
    const result = checkBootEnv(withoutFormerlyDefaulted());
    expect(result.errors).toEqual([]);
    const warned = result.warnings.map((finding) => finding.setting);
    expect(warned).toEqual(
      expect.arrayContaining([...HOSTED_FORMERLY_DEFAULTED]),
    );
    const set = checkBootEnv(hostedEnv());
    expect(set.warnings).toEqual([]);
    // Self-host never had these; it is not warned about leaving them unset.
    const selfhost = validateEnv('selfhost', SELFHOST_MINIMUM).warnings;
    for (const finding of selfhost) {
      expect(HOSTED_FORMERLY_DEFAULTED).not.toContain(finding.setting);
    }
  });

  it('warns when the GitHub App is configured without its slug', () => {
    const warned = (env: Record<string, string>): string[] =>
      validateEnv('hosted', env).warnings.map((finding) => finding.setting);
    expect(warned({ ...hostedEnv(), GITHUB_APP_ID: '1' })).toContain(
      'GITHUB_APP_SLUG',
    );
    expect(
      warned({ ...hostedEnv(), GITHUB_APP_ID: '1', GITHUB_APP_SLUG: 'app' }),
    ).not.toContain('GITHUB_APP_SLUG');
    expect(warned(hostedEnv())).not.toContain('GITHUB_APP_SLUG');
  });

  it('parses the security-sensitive lists strictly and never widens them', () => {
    const hosts = readHostnameListSetting('CANOPY_WEB_SSO_ENTRY_HOSTS', {
      CANOPY_WEB_SSO_ENTRY_HOSTS:
        ' App.Example.org , *.example.org, example.org:443, https://example.org, ,app.example.org',
    });
    expect(hosts).toEqual({ values: ['app.example.org'], dropped: 3 });
    expect(
      readHostnameListSetting('CANOPY_WEB_SSO_ENTRY_HOSTS', {}).values,
    ).toEqual([]);

    const origins = readOriginListSetting('AGENTIC_CORE_DIRECT_ORIGINS', {
      AGENTIC_CORE_DIRECT_ORIGINS:
        'http://core.svc.local, https://core.example.org:8443/, http://core.svc.local/api, https://*.example.org, ftp://core.example.org, https://user@core.example.org',
    });
    expect(origins).toEqual({
      values: ['http://core.svc.local', 'https://core.example.org:8443'],
      dropped: 4,
    });

    // The boot check names the count, never an entry.
    const warnings = validateEnv('hosted', {
      ...hostedEnv(),
      CANOPY_WEB_SSO_ENTRY_HOSTS: 'sentinel.example.org, *.sentinel.example',
      AGENTIC_CORE_DIRECT_ORIGINS: 'http://sentinel.local/path',
    }).warnings;
    expect(warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ setting: 'CANOPY_WEB_SSO_ENTRY_HOSTS' }),
        expect.objectContaining({ setting: 'AGENTIC_CORE_DIRECT_ORIGINS' }),
      ]),
    );
    for (const finding of warnings) {
      expect(finding.reason).not.toMatch(/sentinel/);
    }
  });

  it('enters automatic SSO and bypasses Kong only on configured exact entries', () => {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.CANOPY_WEB_SSO_ENTRY_HOSTS;
    delete process.env.AGENTIC_CORE_DIRECT_ORIGINS;
    let policy: typeof import('../../web-signin/entry-policy') | undefined;
    let core: typeof import('../../agentic-core/config') | undefined;
    jest.isolateModules(() => {
      policy = jest.requireActual<
        typeof import('../../web-signin/entry-policy')
      >('../../web-signin/entry-policy');
      core = jest.requireActual<typeof import('../../agentic-core/config')>(
        '../../agentic-core/config',
      );
    });
    if (!policy || !core) throw new Error('modules did not load');
    const sso = (requestHost: string): boolean | undefined =>
      policy?.isAutomaticSsoEntry({ requestHost, mode: 'oidc' });

    // Unset: no host enters automatic SSO, every origin goes through Kong.
    expect(sso('app.example.org')).toBe(false);
    expect(core.isAgenticCoreDirectOrigin('http://core.svc.local')).toBe(false);

    process.env.CANOPY_WEB_SSO_ENTRY_HOSTS = 'app.example.org, *.example.org';
    process.env.AGENTIC_CORE_DIRECT_ORIGINS = 'http://core.svc.local';
    expect(sso('APP.example.org')).toBe(true);
    expect(sso('www.example.org')).toBe(false);
    expect(
      policy.isAutomaticSsoEntry({
        requestHost: 'app.example.org',
        mode: 'legacy-ud',
      }),
    ).toBe(false);
    expect(core.isAgenticCoreDirectOrigin('http://core.svc.local')).toBe(true);
    expect(core.isAgenticCoreDirectOrigin('https://core.svc.local')).toBe(
      false,
    );
  });
});

describe('object storage and image moderation (CAN-7960)', () => {
  const S3_ENV = {
    CANOPY_STORAGE_BACKEND: 's3',
    CANOPY_STORAGE_S3_BUCKET: 'canopy',
    CANOPY_STORAGE_S3_ACCESS_KEY_ID: 'sentinel-access-key-id',
    CANOPY_STORAGE_S3_SECRET_ACCESS_KEY: 'sentinel-secret-access-key',
  };
  const settingsOf = (findings: readonly { setting: string }[]): string[] =>
    findings.map((finding) => finding.setting);

  it('declares the settings with per-profile defaults and keeps both required sets', () => {
    for (const name of [
      'CANOPY_STORAGE_BACKEND',
      'CANOPY_STORAGE_LOCAL_DIR',
      'CANOPY_STORAGE_TRANSCRIPTS_ENABLED',
      'CANOPY_IMAGE_MODERATION',
      ...S3_SETTINGS,
    ]) {
      expect({ name, declared: findSetting(name) !== undefined }).toEqual({
        name,
        declared: true,
      });
    }
    expect(findSetting('CANOPY_STORAGE_S3_SECRET_ACCESS_KEY')).toEqual(
      expect.objectContaining({ secret: true, secretFile: true }),
    );
    expect(resolveStorageBackend({})).toBe('gcs');
    expect(resolveStorageBackend({ CANOPY_WEB_PROFILE: 'selfhost' })).toBe(
      'local',
    );
    expect(resolveImageModeration({})).toBe('vision');
    expect(resolveImageModeration({ CANOPY_WEB_PROFILE: 'selfhost' })).toBe(
      'off',
    );
    // The storage settings are optional: neither required set grows.
    expect(requiredSettings('hosted')).toEqual(
      [...TODAYS_HOSTED_REQUIRED].sort(),
    );
    expect(requiredSettings('selfhost')).toEqual([
      'AUTH_PASSWORD_PEPPER',
      'BETTER_AUTH_SECRET',
      'BETTER_AUTH_URL',
      'DATABASE_URL',
    ]);
    // Defaults boot clean: gcs and vision under hosted, local and off under selfhost.
    expect(checkBootEnv(hostedEnv())).toEqual(
      expect.objectContaining({ errors: [], warnings: [] }),
    );
    expect(checkBootEnv(SELFHOST_MINIMUM).errors).toEqual([]);
  });

  it('stops the boot on an unknown backend or moderation mode under both profiles', () => {
    for (const env of [hostedEnv(), SELFHOST_MINIMUM]) {
      for (const name of [
        'CANOPY_STORAGE_BACKEND',
        'CANOPY_IMAGE_MODERATION',
      ]) {
        const result = checkBootEnv({ ...env, [name]: 'sentinel-mode' });
        expect(result.errors).toEqual([
          expect.objectContaining({ setting: name }),
        ]);
        for (const finding of [...result.errors, ...result.warnings]) {
          expect(finding.reason).not.toMatch(/sentinel/);
        }
      }
    }
  });

  it('names each missing s3 credential and clears once all are set', () => {
    for (const env of [hostedEnv(), SELFHOST_MINIMUM]) {
      const bare = checkBootEnv({ ...env, CANOPY_STORAGE_BACKEND: 's3' });
      expect(settingsOf(bare.errors).sort()).toEqual(
        [...S3_REQUIRED_SETTINGS].sort(),
      );
      expect(checkBootEnv({ ...env, ...S3_ENV }).errors).toEqual([]);
      for (const name of S3_REQUIRED_SETTINGS) {
        const result = checkBootEnv({ ...env, ...S3_ENV, [name]: '' });
        expect(result.errors).toEqual([
          expect.objectContaining({ setting: name }),
        ]);
        for (const finding of [...result.errors, ...result.warnings]) {
          expect(finding.reason).not.toMatch(/sentinel/);
        }
      }
    }
  });

  it('stops on a relative local directory only while the local backend reads it', () => {
    const relative = { CANOPY_STORAGE_LOCAL_DIR: 'data/storage' };
    const local = checkBootEnv({ ...SELFHOST_MINIMUM, ...relative });
    expect(local.errors).toEqual([
      expect.objectContaining({ setting: 'CANOPY_STORAGE_LOCAL_DIR' }),
    ]);
    const gcs = checkBootEnv({ ...hostedEnv(), ...relative });
    expect(gcs.errors).toEqual([]);
    expect(gcs.warnings).toEqual([
      expect.objectContaining({ setting: 'CANOPY_STORAGE_LOCAL_DIR' }),
    ]);
    expect(
      checkBootEnv({
        ...SELFHOST_MINIMUM,
        CANOPY_STORAGE_LOCAL_DIR: '/var/lib/canopy/storage',
      }).errors,
    ).toEqual([]);
  });

  it('never warns about the local directory the image sets on hosted', () => {
    const result = checkBootEnv({
      ...hostedEnv(),
      CANOPY_STORAGE_LOCAL_DIR: '/var/lib/canopy/storage',
    });
    expect(result).toEqual(
      expect.objectContaining({ errors: [], warnings: [] }),
    );
  });

  it('warns about each s3 setting the active backend ignores', () => {
    const result = validateEnv('selfhost', {
      ...SELFHOST_MINIMUM,
      CANOPY_SMTP_HOST: 'smtp.example.org',
      CANOPY_EMAIL_FROM_ADDRESS: 'sender@example.org',
      ...S3_ENV,
      CANOPY_STORAGE_BACKEND: 'local',
      CANOPY_STORAGE_S3_REGION: 'eu-west-1',
    });
    expect(result.missing).toEqual([]);
    expect(result.invalid).toEqual([]);
    expect(settingsOf(result.warnings).sort()).toEqual(
      [
        ...S3_REQUIRED_SETTINGS,
        'CANOPY_STORAGE_S3_REGION',
        'DEVICE_RELAY_URL',
      ].sort(),
    );
    for (const finding of result.warnings) {
      expect(finding.reason).not.toMatch(/sentinel/);
    }
    expect(
      settingsOf(
        validateEnv('selfhost', {
          ...SELFHOST_MINIMUM,
          CANOPY_SMTP_HOST: 'smtp.example.org',
          CANOPY_EMAIL_FROM_ADDRESS: 'sender@example.org',
          ...S3_ENV,
        }).warnings,
      ),
    ).toEqual(['DEVICE_RELAY_URL']);
  });

  it('warns under hosted about local storage, moderation off and Vision without credentials', () => {
    const warned = (env: Record<string, string>): string[] =>
      settingsOf(checkBootEnv(env).warnings);
    expect(warned({ ...hostedEnv(), CANOPY_STORAGE_BACKEND: 'local' })).toEqual(
      ['CANOPY_STORAGE_BACKEND'],
    );
    expect(warned({ ...hostedEnv(), CANOPY_IMAGE_MODERATION: 'off' })).toEqual([
      'CANOPY_IMAGE_MODERATION',
    ]);
    const withoutCredentials = hostedEnv();
    delete withoutCredentials.GCS_RUNTIME_SERVICE_ACCOUNT;
    expect(warned(withoutCredentials)).toEqual(['CANOPY_IMAGE_MODERATION']);
    expect(
      warned({ ...withoutCredentials, LOCAL_GS_UPLOAD_KEY: 'sentinel-key' }),
    ).toEqual([]);
    // Self-host chose local and off itself; only Vision without credentials warns.
    const selfhost = (env: Record<string, string>): string[] =>
      settingsOf(
        validateEnv('selfhost', {
          ...SELFHOST_MINIMUM,
          CANOPY_SMTP_HOST: 'smtp.example.org',
          CANOPY_EMAIL_FROM_ADDRESS: 'sender@example.org',
          DEVICE_RELAY_URL: 'wss://relay.example.org',
          DEVICE_RELAY_TOKEN_SECRET: 'x',
          ...env,
        }).warnings,
      );
    expect(selfhost({})).toEqual([]);
    expect(selfhost({ CANOPY_IMAGE_MODERATION: 'vision' })).toEqual([
      'CANOPY_IMAGE_MODERATION',
    ]);
  });

  it('skips the formerly defaulted GCS buckets off the gcs backend', () => {
    const env = hostedEnv();
    for (const name of HOSTED_FORMERLY_DEFAULTED) delete env[name];
    const gcsOnly = [
      'GCS_PUBLIC_ASSETS_BUCKET',
      'GCS_USER_IMAGES_QUARANTINE_BUCKET',
    ];
    expect(settingsOf(checkBootEnv(env).warnings)).toEqual(
      expect.arrayContaining(gcsOnly),
    );
    for (const backend of [
      { CANOPY_STORAGE_BACKEND: 'local' },
      { ...S3_ENV },
    ]) {
      const warned = settingsOf(checkBootEnv({ ...env, ...backend }).warnings);
      for (const name of gcsOnly) expect(warned).not.toContain(name);
      expect(warned).toEqual(
        expect.arrayContaining(
          HOSTED_FORMERLY_DEFAULTED.filter((name) => !gcsOnly.includes(name)),
        ),
      );
    }
  });
});
