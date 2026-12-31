/**
 * @jest-environment node
 */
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
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS,
  CLIENT_FEATURE_FLAGS,
  CORE_FEATURE_FLAG_KEYS,
} from '@canopy/protocol/feature-flags';
import { webCoreTestSession } from '../../web-core/__tests__/outcome';
import { checkBootEnv } from '../boot-check';
import { SERVER_ONLY_FEATURE_FLAGS } from '../../feature-flags/server-only';

const DEFAULTS = CLIENT_FEATURE_FLAG_LAUNCHDARKLY_DISABLED_DEFAULTS;
const LAUNCHDARKLY =
  CLIENT_FEATURE_FLAG_LAUNCHDARKLY_ENABLED_UNAVAILABLE_DEFAULTS;
const BILLING = CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key;
const LEDGER = CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key;
const LABS = CLIENT_FEATURE_FLAGS.canopyDesktopLabsSidebar.key;
const SSO_REDIRECT = 'canopy-web-sso-redirect';
const SELFHOST = { CANOPY_WEB_PROFILE: 'selfhost' };
const SDK_KEY = { LAUNCHDARKLY_SDK_KEY: 'sdk-key' };
const CONTEXT = { kind: 'user', key: 'u-1' } as const;

const ORIGINAL_ENV = process.env;
let directory = '';
let files = 0;

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), 'canopy-flags-'));
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
});

afterAll(() => {
  rmSync(directory, { recursive: true, force: true });
});

function flagsFile(content: unknown) {
  files += 1;
  const path = join(directory, `flags-${files}.json`);
  writeFileSync(
    path,
    typeof content === 'string' ? content : JSON.stringify(content),
  );
  return { CANOPY_FLAGS_FILE: path };
}

function boot(env: Record<string, string>) {
  return checkBootEnv({
    ...SELFHOST,
    DATABASE_URL: 'postgresql://canopy@db:5432/canopy',
    BETTER_AUTH_SECRET: 'x',
    BETTER_AUTH_URL: 'https://canopy.example.org',
    AUTH_PASSWORD_PEPPER: 'x',
    SECRET_ENCRYPTION_KEY_V1: Buffer.alloc(32, 1).toString('base64'),
    DEVICE_RELAY_URL: 'wss://relay.example.org',
    DEVICE_RELAY_TOKEN_SECRET: 'x',
    CANOPY_SMTP_HOST: 'smtp.example.org',
    CANOPY_EMAIL_FROM_ADDRESS: 'canopy@example.org',
    ...env,
  });
}

function started<T>(env: Record<string, string>, load: () => T): T {
  process.env = { ...ORIGINAL_ENV };
  delete process.env.LAUNCHDARKLY_SDK_KEY;
  delete process.env.CANOPY_FLAGS_FILE;
  delete process.env.CANOPY_WEB_PROFILE;
  Object.assign(process.env, env);
  const loaded: T[] = [];
  jest.isolateModules(() => loaded.push(load()));
  const [module] = loaded;
  if (module === undefined) throw new Error('the server did not load');
  return module;
}

const flagServer = (env: Record<string, string>) =>
  started(env, () =>
    jest.requireActual<typeof import('../../feature-flags/server')>(
      '../../feature-flags/server',
    ),
  );

describe('starting a self-hosted server with a flags file', () => {
  it.each<[string, () => Record<string, string>, string[]]>([
    [
      'is not an object',
      () => flagsFile([]),
      ['the top level must be a JSON object'],
    ],
    [
      'has misspelt flags and wrong values',
      () =>
        flagsFile({
          'canopy-billing-enabld': true,
          [LEDGER]: 'yes',
          [BILLING]: null,
          [LABS]: 'sometimes',
        }),
      [
        'canopy-billing-enabld is not a registered flag',
        `${LEDGER} must be a boolean`,
        `${BILLING} is null`,
        `${LABS} must be "hidden", "offered" or "on"`,
      ],
    ],
    ['is not JSON', () => flagsFile('{'), ['the file is not valid JSON']],
    [
      'is missing',
      () => ({ CANOPY_FLAGS_FILE: join(directory, 'none') }),
      ['the file cannot be read'],
    ],
    [
      'has a relative path',
      () => ({ CANOPY_FLAGS_FILE: 'flags.json' }),
      ['must be an absolute path'],
    ],
  ])('stops and says why when the file %s', (_problem, env, reasons) => {
    expect(boot(env()).errors).toEqual(
      reasons.map((reason) => ({ setting: 'CANOPY_FLAGS_FILE', reason })),
    );
  });

  it('starts with a retired flag in the file, warning by name without its value', async () => {
    const env = flagsFile({
      'canopy-web-mcp-server': 'stale-value',
      'canopy-cloud-agents': false,
      [LEDGER]: false,
    });
    const { errors, warnings } = boot(env);
    expect(errors).toEqual([]);
    expect(warnings).toEqual([
      {
        setting: 'CANOPY_FLAGS_FILE',
        reason: expect.stringMatching(
          /retired.*canopy-web-mcp-server, canopy-cloud-agents/,
        ),
      },
    ]);
    expect(JSON.stringify(warnings)).not.toContain('stale-value');
    expect(await flagServer(env).variation(LEDGER, CONTEXT)).toBe(false);
  });

  it('ignores the file, with a warning, once a LaunchDarkly key is set', async () => {
    const env = { ...flagsFile({ 'not-a-flag': 1 }), ...SDK_KEY };
    expect(boot(env)).toMatchObject({
      errors: [],
      warnings: [{ setting: 'CANOPY_FLAGS_FILE' }],
    });
    expect(
      await flagServer({ ...SELFHOST, ...env }).variation(BILLING, CONTEXT),
    ).toBe(LAUNCHDARKLY[BILLING]);
  });

  it('refuses every flag read from a bad file, not just the first', () => {
    const overrides = started(flagsFile({ [LEDGER]: 'on' }), () =>
      jest.requireActual<typeof import('../../feature-flags/overrides')>(
        '../../feature-flags/overrides',
      ),
    );
    const problem = `${LEDGER} must be a boolean`;
    expect(() => overrides.staticFlagValue(LEDGER)).toThrow(problem);
    expect(() => overrides.staticFlagValue(LEDGER)).toThrow(problem);
    expect(() => overrides.assertStaticFlagsLoadable()).toThrow(problem);
  });
});

describe('flags without LaunchDarkly', () => {
  const override = { [BILLING]: true, [LEDGER]: false, [LABS]: 'hidden' };

  it.each([
    [
      'hosted defaults',
      {},
      undefined,
      [DEFAULTS[BILLING], DEFAULTS[LEDGER], true, DEFAULTS[LABS]],
      'not_configured',
    ],
    [
      'self-host defaults',
      SELFHOST,
      undefined,
      [false, DEFAULTS[LEDGER], false, DEFAULTS[LABS]],
      'configured',
    ],
    [
      'the file over the self-host defaults',
      SELFHOST,
      override,
      [true, false, false, 'hidden'],
      'configured',
    ],
    [
      'the file over the hosted defaults',
      {},
      override,
      [true, false, true, 'hidden'],
      'configured',
    ],
  ])('serve %s', async (_name, profile, file, values, source) => {
    const server = flagServer({ ...profile, ...(file && flagsFile(file)) });
    expect([
      await server.variation(BILLING, CONTEXT),
      await server.variation(LEDGER, CONTEXT),
      await server.serverOnlyVariation(SSO_REDIRECT, CONTEXT),
      await server.variation(LABS, CONTEXT),
    ]).toEqual(values);
    expect(await server.variationWithSource(BILLING, CONTEXT)).toEqual({
      value: values[0],
      source,
    });
    expect(await server.serverOnlyVariationReason(SSO_REDIRECT, CONTEXT)).toBe(
      source,
    );
  });

  it.each([
    ['false', false],
    ['true', true],
  ])(
    'serve the Workflows page only with realtime streams on (%s)',
    async (realtime, served) => {
      const workflows = started(
        {
          ...SELFHOST,
          ...flagsFile({ 'canopy-cloud-pipelines': true }),
          CANOPY_REALTIME_STREAM_ENABLED: realtime,
          AGENTIC_CORE_BASE_URL: 'https://core.example.com',
          AGENTIC_CORE_AUTH_TOKEN: 'test-core-token',
          AGENTIC_CORE_CLOUD_AGENT_ID: 'test-agent',
        },
        () =>
          jest.requireActual<
            typeof import('../../feature-flags/web-workflows')
          >('../../feature-flags/web-workflows'),
      );
      expect(
        await workflows.isWebWorkflowsEnabledForBrowserUser({
          externalId: 'u-1',
          email: 'u-1@example.com',
        }),
      ).toBe(served);
    },
  );

  it('never share a key between those the browser gets and those only the server may read', () => {
    const serverOnly = new Set<string>(
      Object.values(SERVER_ONLY_FEATURE_FLAGS).map((flag) => flag.key),
    );
    expect(
      Object.values(CLIENT_FEATURE_FLAGS).filter((flag) =>
        serverOnly.has(flag.key),
      ),
    ).toEqual([]);
  });
});

describe('the flags the web app reads from its core', () => {
  const key = [...CORE_FEATURE_FLAG_KEYS].find(
    (candidate) => typeof DEFAULTS[candidate] === 'boolean',
  );
  if (key === undefined) throw new Error('No boolean core flag.');

  it.each([
    ['not configured on hosted without a file', {}, false, 'not_configured'],
    ['ready with the file’s values on hosted', {}, true, 'ready'],
    ['ready with the file’s values on self-host', SELFHOST, true, 'ready'],
    ['LaunchDarkly’s, whatever the file says', SDK_KEY, true, 'ready'],
  ])('are %s', async (_name, env, withFile, status) => {
    const base = env === SDK_KEY ? LAUNCHDARKLY : DEFAULTS;
    const changed = { [key]: !base[key] };
    const { WEB_CORE_FEATURE_FLAG_OPERATIONS } = started(
      { ...env, ...(withFile ? flagsFile(changed) : {}) },
      () =>
        jest.requireActual<typeof import('../../web-core/feature-flags')>(
          '../../web-core/feature-flags',
        ),
    );
    const snapshot =
      WEB_CORE_FEATURE_FLAG_OPERATIONS['core.featureFlag.snapshot.get'];
    expect(
      await snapshot?.handle({ session: webCoreTestSession(1), params: {} }),
    ).toMatchObject({
      flags:
        env === SELFHOST
          ? changed
          : {
              ...Object.fromEntries(
                [...CORE_FEATURE_FLAG_KEYS].map((flag) => [flag, base[flag]]),
              ),
              ...(withFile && env !== SDK_KEY ? changed : {}),
            },
      provenance: { status, initialized: status === 'ready', error: null },
    });
  });
});
