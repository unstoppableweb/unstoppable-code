/**
 * @jest-environment node
 */
// The web core flag snapshot loads the database client and builds a flag
// context; neither is read for a session that carries its organizations.
// LaunchDarkly, when a case sets an SDK key, serves every flag's fallback.
jest.mock('@/lib/prisma', () => ({ prisma: {} }));
jest.mock('@/lib/feature-flags/context', () => ({
  buildBrowserUserFeatureFlagContext: async (user: { externalId: string }) => ({
    kind: 'user',
    key: user.externalId,
  }),
}));
jest.mock('@launchdarkly/node-server-sdk', () => ({
  basicLogger: () => ({}),
  init: () => ({
    waitForInitialization: async function (this: unknown) {
      return this;
    },
    initialized: () => true,
    variation: async (_key: string, _context: unknown, fallback: unknown) =>
      fallback,
    variationDetail: async (
      _key: string,
      _context: unknown,
      fallback: unknown,
    ) => ({ value: fallback, reason: { kind: 'FALLTHROUGH' } }),
    on: () => undefined,
    off: () => undefined,
    close: () => undefined,
  }),
}));

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
  CORE_FEATURE_FLAG_KEYS,
} from '@canopy/protocol/feature-flags';
import { webCoreTestSession } from '../../web-core/__tests__/outcome';
import SELFHOST_FLAGS from '../../../../config/selfhost-flags.json';
import { checkBootEnv } from '../boot-check';
import {
  FlagsFileError,
  loadFlagsFile,
  parseStaticFlagValues,
  registeredFlagDefaults,
  RETIRED_FLAG_KEYS,
} from '../../feature-flags/overrides';
import { SERVER_ONLY_FEATURE_FLAGS } from '../../feature-flags/server-only';

const BILLING = CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key;
const LEDGER = CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key;
const LABS = CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key;
const RETIRED = 'canopy-web-mcp-server';
// A retired client flag: both registries' removed keys are tolerated.
const RETIRED_CLIENT = 'canopy-cloud-agents';

const SELFHOST_MINIMUM = {
  CANOPY_WEB_PROFILE: 'selfhost',
  DATABASE_URL: 'postgresql://canopy@db:5432/canopy',
  BETTER_AUTH_SECRET: 'x',
  BETTER_AUTH_URL: 'https://canopy.example.org',
  AUTH_PASSWORD_PEPPER: 'x',
  SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 1).toString('base64'),
  DEVICE_RELAY_URL: 'wss://relay.example.org',
  DEVICE_RELAY_TOKEN_SECRET: 'x',
  // CAN-7959: without SMTP the boot check warns that no auth mail is sent.
  CANOPY_SMTP_HOST: 'smtp.example.org',
  CANOPY_EMAIL_FROM_ADDRESS: 'canopy@example.org',
};

let directory = '';

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'canopy-flags-'));
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function flagsFile(name: string, content: string): string {
  const path = join(directory, name);
  writeFileSync(path, content);
  return path;
}

function problemsOf(run: () => unknown): readonly string[] {
  try {
    run();
  } catch (error) {
    if (error instanceof FlagsFileError) return error.problems;
    throw error;
  }
  return [];
}

describe('flag file validation', () => {
  it('rejects unknown keys, wrong types, null and a non-object', () => {
    expect(problemsOf(() => parseStaticFlagValues([], 'f'))).toEqual([
      'the top level must be a JSON object',
    ]);
    expect(
      problemsOf(() =>
        parseStaticFlagValues(
          {
            'canopy-billing-enabld': true,
            [LEDGER]: 'yes',
            [BILLING]: null,
            [LABS]: 'sometimes',
          },
          'f',
        ),
      ),
    ).toEqual([
      'canopy-billing-enabld is not a registered flag',
      `${LEDGER} must be a boolean`,
      `${BILLING} is null`,
      `${LABS} must be "hidden", "offered" or "on"`,
    ]);
    expect(
      parseStaticFlagValues({ [LEDGER]: false, [LABS]: 'on' }, 'f').get(LABS),
    ).toBe('on');
  });

  it('requires an absolute, readable JSON file', () => {
    expect(problemsOf(() => loadFlagsFile('flags.json'))).toEqual([
      'must be an absolute path',
    ]);
    expect(problemsOf(() => loadFlagsFile(join(directory, 'none')))).toEqual([
      'the file cannot be read',
    ]);
    expect(problemsOf(() => loadFlagsFile(flagsFile('bad.json', '{')))).toEqual(
      ['the file is not valid JSON'],
    );
  });

  it('fails the boot check on an unusable file and ignores it beside an SDK key', () => {
    const typo = flagsFile('typo.json', '{"canopy-ledgr-enabled": true}');
    expect(
      checkBootEnv({ ...SELFHOST_MINIMUM, CANOPY_FLAGS_FILE: typo }).errors,
    ).toEqual([
      {
        setting: 'CANOPY_FLAGS_FILE',
        reason: 'canopy-ledgr-enabled is not a registered flag',
      },
    ]);
    expect(
      checkBootEnv({ ...SELFHOST_MINIMUM, CANOPY_FLAGS_FILE: 'flags.json' })
        .errors,
    ).toEqual([
      { setting: 'CANOPY_FLAGS_FILE', reason: 'must be an absolute path' },
    ]);
    const withKey = checkBootEnv({
      ...SELFHOST_MINIMUM,
      CANOPY_FLAGS_FILE: typo,
      LAUNCHDARKLY_SDK_KEY: 'sdk-key',
    });
    expect(withKey.errors).toEqual([]);
    expect(withKey.warnings).toEqual([
      expect.objectContaining({ setting: 'CANOPY_FLAGS_FILE' }),
    ]);
  });

  it('loads a flags file naming a retired key, with a warning that names only the key', () => {
    const path = flagsFile(
      'retired.json',
      JSON.stringify({
        [RETIRED]: 'stale-value',
        [RETIRED_CLIENT]: false,
        [LEDGER]: false,
      }),
    );
    const values = loadFlagsFile(path);
    expect(values.has(RETIRED)).toBe(false);
    expect(values.has(RETIRED_CLIENT)).toBe(false);
    expect(values.get(LEDGER)).toBe(false);
    const boot = checkBootEnv({ ...SELFHOST_MINIMUM, CANOPY_FLAGS_FILE: path });
    expect(boot.errors).toEqual([]);
    expect(boot.warnings).toEqual([
      {
        setting: 'CANOPY_FLAGS_FILE',
        reason: expect.stringContaining(RETIRED),
      },
    ]);
    expect(boot.warnings[0]?.reason).toContain(RETIRED_CLIENT);
    expect(JSON.stringify(boot.warnings)).toMatch(/retired/);
    expect(JSON.stringify(boot.warnings)).not.toContain('stale-value');
  });
});

describe('self-host defaults', () => {
  it('validate against the registries and differ from the protocol default', () => {
    const values = parseStaticFlagValues(SELFHOST_FLAGS, 'selfhost-flags.json');
    const defaults = registeredFlagDefaults();
    expect(values.size).toBeGreaterThan(0);
    for (const [key, value] of values) {
      expect({ key, same: defaults.get(key) === value }).toEqual({
        key,
        same: false,
      });
    }
  });

  it('still reject a retired key', () => {
    expect(RETIRED_FLAG_KEYS.has(RETIRED)).toBe(true);
    expect(RETIRED_FLAG_KEYS.has(RETIRED_CLIENT)).toBe(true);
    expect(
      problemsOf(() =>
        parseStaticFlagValues(
          { [RETIRED]: true, [RETIRED_CLIENT]: true },
          'config/selfhost-flags.json',
        ),
      ),
    ).toEqual([
      `${RETIRED} is not a registered flag`,
      `${RETIRED_CLIENT} is not a registered flag`,
    ]);
  });

  it('never lists a registered key as retired', () => {
    const registered = new Set<string>([
      ...Object.values(CLIENT_FEATURE_FLAGS).map((flag) => flag.key),
      ...Object.values(SERVER_ONLY_FEATURE_FLAGS).map((flag) => flag.key),
    ]);
    expect(RETIRED_FLAG_KEYS.size).toBeGreaterThan(0);
    expect([...RETIRED_FLAG_KEYS].filter((key) => registered.has(key))).toEqual(
      [],
    );
  });

  it('never shares a key between the client and server-only registries', () => {
    const client = Object.values(CLIENT_FEATURE_FLAGS).map((flag) => flag.key);
    const serverOnly = new Set<string>(
      Object.values(SERVER_ONLY_FEATURE_FLAGS).map((flag) => flag.key),
    );
    expect(client.filter((key) => serverOnly.has(key))).toEqual([]);
  });
});

describe('flag evaluation without LaunchDarkly', () => {
  const ORIGINAL_ENV = process.env;

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  function load(env: Record<string, string>): {
    server: typeof import('../../feature-flags/server');
    overrides: typeof import('../../feature-flags/overrides');
  } {
    process.env = { ...ORIGINAL_ENV, ...env };
    delete process.env.LAUNCHDARKLY_SDK_KEY;
    delete process.env.CANOPY_FLAGS_FILE;
    delete process.env.CANOPY_WEB_PROFILE;
    Object.assign(process.env, env);
    let server: typeof import('../../feature-flags/server') | undefined;
    let overrides: typeof import('../../feature-flags/overrides') | undefined;
    jest.isolateModules(() => {
      server = jest.requireActual('../../feature-flags/server');
      overrides = jest.requireActual('../../feature-flags/overrides');
    });
    if (!server || !overrides) throw new Error('flag modules did not load');
    return { server, overrides };
  }

  const context = { kind: 'user', key: 'u-1' } as const;

  it('keeps hosted without a file on the protocol defaults, not_configured', async () => {
    const { server, overrides } = load({});
    expect(overrides.staticLayerActive()).toBe(false);
    await expect(server.variationWithSource(BILLING, context)).resolves.toEqual(
      {
        value: CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[BILLING],
        source: 'not_configured',
      },
    );
    await expect(
      server.serverOnlyVariationReason('canopy-web-sso-redirect', context),
    ).resolves.toBe('not_configured');
  });

  it('serves the self-host defaults as configured under selfhost', async () => {
    const { server } = load({ CANOPY_WEB_PROFILE: 'selfhost' });
    await expect(server.variationWithSource(BILLING, context)).resolves.toEqual(
      { value: false, source: 'configured' },
    );
    await expect(server.variation(LEDGER, context)).resolves.toBe(
      CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[LEDGER],
    );
    await expect(
      server.serverOnlyVariation('canopy-web-sso-redirect', context),
    ).resolves.toBe(false);
  });

  // CAN-6924: no flag gates the web core client now, but the connection's
  // replies need the realtime push stream, which self-host and local dev
  // leave off. With the cloud surface configured and the cloud flags on, the
  // realtime switch alone decides the Workflows page, which needs that
  // connection.
  it.each([
    ['false', false],
    ['true', true],
  ])(
    'serves the Workflows page only with the realtime streams on (%s)',
    async (realtime, served) => {
      const user = { externalId: 'u-1', email: 'u-1@example.com' };
      const path = flagsFile(
        'workflows.json',
        JSON.stringify({
          'canopy-cloud-pipelines': true,
        }),
      );
      load({
        CANOPY_WEB_PROFILE: 'selfhost',
        CANOPY_FLAGS_FILE: path,
        CANOPY_REALTIME_STREAM_ENABLED: realtime,
        AGENTIC_CORE_BASE_URL: 'https://core.example.com',
        AGENTIC_CORE_AUTH_TOKEN: 'test-core-token',
        AGENTIC_CORE_CLOUD_AGENT_ID: 'test-agent',
      });
      let workflows:
        | typeof import('../../feature-flags/web-workflows')
        | undefined;
      jest.isolateModules(() => {
        workflows = jest.requireActual('../../feature-flags/web-workflows');
      });
      if (!workflows) throw new Error('web workflows gate did not load');
      await expect(
        workflows.isWebWorkflowsEnabledForBrowserUser(user),
      ).resolves.toBe(served);
    },
  );

  it('lets the flags file override the self-host defaults, and work under hosted', async () => {
    const path = flagsFile(
      'override.json',
      JSON.stringify({ [BILLING]: true, [LEDGER]: false }),
    );
    const selfhost = load({
      CANOPY_WEB_PROFILE: 'selfhost',
      CANOPY_FLAGS_FILE: path,
    }).server;
    await expect(selfhost.variation(BILLING, context)).resolves.toBe(true);
    await expect(selfhost.variation(LEDGER, context)).resolves.toBe(false);

    const hosted = load({ CANOPY_FLAGS_FILE: path }).server;
    await expect(hosted.variationWithSource(LEDGER, context)).resolves.toEqual({
      value: false,
      source: 'configured',
    });
    // Hosted gets no self-host defaults: an unlisted key keeps its default.
    await expect(
      hosted.serverOnlyVariation('canopy-web-sso-redirect', context),
    ).resolves.toBe(true);
  });

  it('consults nothing static once an SDK key is set', () => {
    const path = flagsFile('ignored.json', '{"not-a-flag": 1}');
    const { overrides } = load({
      CANOPY_WEB_PROFILE: 'selfhost',
      CANOPY_FLAGS_FILE: path,
      LAUNCHDARKLY_SDK_KEY: 'sdk-key',
    });
    expect(overrides.staticLayerActive()).toBe(false);
    expect(overrides.staticFlagValue(BILLING)).toBeUndefined();
    expect(() => overrides.assertStaticFlagsLoadable()).not.toThrow();
  });

  it('throws on every read of a bad file instead of caching a partial result', () => {
    const path = flagsFile('broken.json', '{"canopy-ledger-enabled": "on"}');
    const { overrides } = load({ CANOPY_FLAGS_FILE: path });
    // The isolated registry has its own error class, so match its message.
    const problem = `${LEDGER} must be a boolean`;
    expect(() => overrides.staticFlagValue(LEDGER)).toThrow(problem);
    expect(() => overrides.staticFlagValue(LEDGER)).toThrow(problem);
    expect(() => overrides.assertStaticFlagsLoadable()).toThrow(problem);
  });
});

describe('the web core flag snapshot', () => {
  const ORIGINAL_ENV = process.env;

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  // A boolean core flag, so a static value can differ from its default.
  const CORE_KEY = [...CORE_FEATURE_FLAG_KEYS].find(
    (key) =>
      typeof CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[key] ===
      'boolean',
  );
  if (CORE_KEY === undefined) throw new Error('No boolean core flag.');
  const CORE_DEFAULT =
    CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[CORE_KEY];

  /** The snapshot a fresh process with `env` serves, without its timestamp. */
  async function snapshotFor(env: Record<string, string>): Promise<unknown> {
    process.env = { ...ORIGINAL_ENV };
    delete process.env.LAUNCHDARKLY_SDK_KEY;
    delete process.env.CANOPY_FLAGS_FILE;
    delete process.env.CANOPY_WEB_PROFILE;
    Object.assign(process.env, env);
    let operations:
      | typeof import('../../web-core/feature-flags').WEB_CORE_FEATURE_FLAG_OPERATIONS
      | undefined;
    jest.isolateModules(() => {
      operations = jest.requireActual<
        typeof import('../../web-core/feature-flags')
      >('../../web-core/feature-flags').WEB_CORE_FEATURE_FLAG_OPERATIONS;
    });
    const operation = operations?.['core.featureFlag.snapshot.get'];
    if (!operation) throw new Error('The snapshot operation did not load.');
    const result: unknown = await operation.handle({
      session: webCoreTestSession(1),
      params: {},
    });
    return { ...Object(result), evaluatedAt: 'stripped' };
  }

  const expectedDefaults = Object.fromEntries(
    [...CORE_FEATURE_FLAG_KEYS].map((key) => [
      key,
      CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS[key],
    ]),
  );

  it('is ready under the static layer, and serves its values', async () => {
    const path = flagsFile(
      'snapshot.json',
      JSON.stringify({ [CORE_KEY]: !CORE_DEFAULT }),
    );
    const envs: readonly Record<string, string>[] = [
      { CANOPY_FLAGS_FILE: path },
      { CANOPY_WEB_PROFILE: 'selfhost', CANOPY_FLAGS_FILE: path },
    ];
    for (const env of envs) {
      await expect(snapshotFor(env)).resolves.toEqual({
        revision: 0,
        flags: {
          ...expectedDefaults,
          ...selfhostCore(env),
          [CORE_KEY]: !CORE_DEFAULT,
        },
        provenance: { status: 'ready', initialized: true, error: null },
        evaluatedAt: 'stripped',
      });
    }
  });

  it('keeps the hosted snapshot as it was, with and without an SDK key', async () => {
    await expect(snapshotFor({})).resolves.toEqual({
      revision: 0,
      flags: expectedDefaults,
      provenance: { status: 'not_configured', initialized: false, error: null },
      evaluatedAt: 'stripped',
    });
    // With an SDK key the static layer is never read, so a self-host profile
    // and a flags file change nothing.
    const hosted = await snapshotFor({ LAUNCHDARKLY_SDK_KEY: 'sdk-key' });
    expect(hosted).toMatchObject({
      provenance: { status: 'ready', initialized: true, error: null },
    });
    const path = flagsFile(
      'ignored-snapshot.json',
      JSON.stringify({ [CORE_KEY]: !CORE_DEFAULT }),
    );
    await expect(
      snapshotFor({
        LAUNCHDARKLY_SDK_KEY: 'sdk-key',
        CANOPY_WEB_PROFILE: 'selfhost',
        CANOPY_FLAGS_FILE: path,
      }),
    ).resolves.toEqual(hosted);
  });
});

/** The self-host defaults among the core flags, under the selfhost profile. */
function selfhostCore(env: Record<string, string>): Record<string, unknown> {
  if (env.CANOPY_WEB_PROFILE !== 'selfhost') return {};
  const core = new Set<string>(CORE_FEATURE_FLAG_KEYS);
  return Object.fromEntries(
    Object.entries(SELFHOST_FLAGS).filter(([key]) => core.has(key)),
  );
}
