// CAN-4168 golden: the cloud account lifecycle as desktop serves it today,
// captured before core.integration.cloudAccount takes ownership. It drives the
// real Settings IPC handlers, sign-in flows and the encrypted account store on
// the isolated test data root; only IPC registration, the cloud base URL, the
// browser open, enforced-settings application and the replica fences are
// replaced, and HTTP goes to an in-test fake cloud. A change here is a
// behaviour change: re-record deliberately with `pnpm test <this file> -u`
// and review the snapshot diff.
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { safeStorage } from 'electron';
import { dirname, basename, join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { BRAND } from '@canopy/brand/current';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as CloudConfig from '../canopy-cloud/config';
import type * as Instrumentation from '@canopy/desktop-instrumentation/electron/main';
import {
  CanopyOperationError,
  createRuntimeProfileGraph,
} from '@canopy/core-runtime';
import { createMemoryVaultRepository } from '@canopy/core-runtime/vault/testing';
import {
  CLOUD_ACCOUNT_VAULT_FAMILY,
  createDaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  CloudAccountCustodyViewSchema,
  CloudAccountEntryJsonSchema,
  CoreCloudAccountProvisionResultSchema,
  cloudAccountEndpointAuthority,
  type CanopyCallerDescriptor,
  type CanopyJsonValue,
  type CloudAccountCustodyView,
  type CoreCloudAccountProvisionParams,
  type CoreCloudAccountProvisionResult,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonCloudAccountRoute,
  type DaemonCloudAccountClient,
  type DaemonCloudAccountSession,
} from '../canopy-cloud/daemon-account-route';
import { getFeatureFlagService } from '../feature-flags';
import { getCanopyCloudAccountFilePath } from '../lib/paths';
import {
  clearCanopyCloudAccount,
  invalidateCanopyCloudAccountCache,
  saveCanopyCloudAccount,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { resetCanopyCloudSessionCredential } from '../canopy-cloud/session-status';
import { requestDeviceRelayToken } from '../canopy-cloud/client';
import {
  loadModelGatewayCredential,
  saveModelGatewayCredential,
} from '../lib/model-gateway-credential-store';
import { startModelGatewayStaleKeyCleanup } from '../lib/model-gateway-stale-key-cleanup';
import { mintGuest } from '../canopy-cloud/guest-auth';
import { RemoteAccessStore } from '../remote-control/remote-access-store';
import {
  openDesktopCredentialRuntime,
  type DesktopCredentialRuntime,
} from './helpers/credential-validate-harness';
import { secretPaths } from './helpers/secret-evidence';

jest.setTimeout(30_000);

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));
jest.mock('../lib/github-pat-env', () => ({
  initializeGitHubPatEnvRuntime: jest.fn(),
}));
let mockBaseUrlError: Error | null = null;
jest.mock('../canopy-cloud/config', () => ({
  ...jest.requireActual<typeof CloudConfig>('../canopy-cloud/config'),
  getCanopyCloudBaseUrl: (): string => {
    if (mockBaseUrlError) throw mockBaseUrlError;
    return 'https://cloud.example.test';
  },
}));
const enforcedApplications: unknown[] = [];
jest.mock('../services/org-enforced-settings', () => ({
  applyEnforcedSettings: (state: {
    hasApiKey: boolean;
    enforcedSettings: { organizationId: string }[];
  }): void => {
    enforcedApplications.push({
      hasApiKey: state.hasApiKey,
      organizations: state.enforcedSettings.map(
        (setting) => setting.organizationId,
      ),
    });
  },
}));
jest.mock('../shared-containers/organization-snapshot-transition', () => ({
  organizationSnapshotTransition:
    (): ((persist: () => Promise<unknown>) => Promise<unknown>) =>
    (persist: () => Promise<unknown>): Promise<unknown> =>
      persist(),
}));
const purgeFences: number[] = [];
jest.mock('../shared-containers/reconciliation-service', () => ({
  getSharedContainerReconciliationService: (): object => ({
    withReplicaPurgeFence: (
      persist: () => Promise<unknown>,
    ): Promise<unknown> => {
      purgeFences.push(purgeFences.length + 1);
      return persist();
    },
  }),
}));
const accessLossProcessed: unknown[] = [];
jest.mock('../services/organization-access-loss-service', () => ({
  getOrganizationAccessLossService: (): object => ({
    process: (
      records: readonly { organizationId: string }[],
    ): Promise<object> => {
      accessLossProcessed.push(records.map((record) => record.organizationId));
      return Promise.resolve({ outcomes: [], incomplete: false });
    },
    onOwnershipChanged: (): (() => void) => () => undefined,
  }),
}));
// Reported failures, for the CAN-8608 redaction checks.
const mockReports: unknown[] = [];
jest.mock('@canopy/desktop-instrumentation/electron/main', () => ({
  ...jest.requireActual<typeof Instrumentation>(
    '@canopy/desktop-instrumentation/electron/main',
  ),
  reportMainAppError: (...args: unknown[]): void => {
    mockReports.push(args);
  },
}));
const browserOpens: string[] = [];
let onBrowserOpen: ((url: string) => void) | null = null;
/** Remote Control's store for this computer's saved relay key (CAN-7468). */
let mockRelayStore: RemoteAccessStore | null = null;
/** Counts saved relay identity reads; while set, a read waits for it. */
let savedIdentityReads = 0;
let holdSavedIdentityRead: Promise<void> | null = null;
jest.mock('../remote-control/electron-remote-control', () => ({
  // Remote Control's runtime needs Electron; its service reads the store so.
  savedRelayDeviceId: async (): Promise<string | null> => {
    savedIdentityReads += 1;
    await holdSavedIdentityRead;
    return (await mockRelayStore?.savedIdentity())?.deviceId ?? null;
  },
}));
jest.mock('../lib/open-external', () => ({
  openExternalGuarded: (url: string): Promise<void> => {
    browserOpens.push(url);
    onBrowserOpen?.(url);
    return Promise.resolve();
  },
}));

const BASE = 'https://cloud.example.test';
const API = `/api/v1/${BRAND.web.apiNamespace}`;
const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const CAPABILITIES = [
  'pipelines-crud-v1',
  'account-v1',
  'organizations-v1',
  'teams-v1',
];

interface FakeAccount {
  readonly id: string;
  readonly organizations: readonly string[];
  /** More account response fields, such as the AI gateway projection. */
  readonly extra?: Record<string, unknown>;
}
const keys = new Map<string, FakeAccount>([
  ['csk_manual_one', { id: 'account-one', organizations: [ORG_A] }],
  ['csk_manual_two', { id: 'account-two', organizations: [ORG_B] }],
  ['csk_oauth_one', { id: 'account-one', organizations: [ORG_A, ORG_B] }],
  ['csk_guest', { id: 'guest-account', organizations: [] }],
]);
const keyLabel = (key: string | undefined): string =>
  key === undefined
    ? 'none'
    : keys.has(key)
      ? `<${key}>`
      : key.length > 0
        ? '<unknown>'
        : 'empty';

function organization(id: string): Record<string, unknown> {
  return {
    id,
    name: `Org ${id.slice(0, 4)}`,
    role: 'MEMBER',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  };
}
function accountBody(account: FakeAccount): Record<string, unknown> {
  return {
    account: {
      id: account.id,
      name: `Name ${account.id}`,
      email: `${account.id}@example.test`,
      role: 'DEVELOPER',
    },
    capabilities: CAPABILITIES,
    organizations: account.organizations.map(organization),
    teams: [],
    enforcedSettings: account.organizations.map((organizationId) => ({
      organizationId,
      organizationName: `Org ${organizationId.slice(0, 4)}`,
      policies: [],
    })),
    ...account.extra,
  };
}

const accountOverrides = new Map<string, FakeAccount>();
// An account response other than the account itself, per key.
const accountRefusals = new Map<string, () => Promise<Response>>();
let wellKnownResponse: (() => Response) | null = null;
const requests: string[] = [];
const relayRevocationBodies: string[] = [];
const keyRevokeBodies: string[] = [];
let relayRevocationStatus = 204;
/** While set, the relay revocation answers only once it settles. */
let holdRelayRevocation: Promise<void> | null = null;
/** While set, the key revoke answers once it resolves, or fails if it rejects. */
let holdKeyRevocation: Promise<void> | null = null;
/** The order key revokes answered and relay tokens were minted in. */
const relayOrder: string[] = [];
let tokenResponse: (() => Response) | null = null;
function bearer(init: RequestInit | undefined): string | undefined {
  const headers = new Headers(init?.headers);
  const value = headers.get('authorization');
  return value?.replace(/^Bearer\s+/i, '');
}
function fakeCloud(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const url = new URL(
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url,
  );
  const method = (init?.method ?? 'GET').toUpperCase();
  const key = bearer(init);
  requests.push(`${method} ${url.pathname} auth=${keyLabel(key)}`);
  if (url.origin !== BASE) {
    return Promise.reject(new TypeError('Unexpected origin'));
  }
  if (url.pathname.startsWith('/.well-known/')) {
    return Promise.resolve(
      wellKnownResponse
        ? wellKnownResponse()
        : Response.json({ capabilities: CAPABILITIES }),
    );
  }
  const refusal = key === undefined ? undefined : accountRefusals.get(key);
  if (url.pathname === `${API}/account` && refusal) return refusal();
  if (url.pathname === `${API}/account`) {
    const account =
      key === undefined
        ? undefined
        : (accountOverrides.get(key) ?? keys.get(key));
    return Promise.resolve(
      account
        ? Response.json(accountBody(account))
        : new Response(JSON.stringify({ error: 'Invalid API key' }), {
            status: 401,
          }),
    );
  }
  if (url.pathname === `${API}/desktop-auth/token` && method === 'POST') {
    return Promise.resolve(
      tokenResponse
        ? tokenResponse()
        : Response.json({
            token: 'csk_oauth_one',
            userApiKey: { id: 'server-key-oauth' },
            ...accountBody({
              id: 'account-one',
              organizations: [ORG_A, ORG_B],
            }),
          }),
    );
  }
  if (url.pathname === `${API}/desktop-auth/guest` && method === 'POST') {
    return Promise.resolve(
      Response.json({
        token: 'csk_guest',
        userApiKey: { id: 'server-key-guest' },
        ...accountBody({ id: 'guest-account', organizations: [] }),
      }),
    );
  }
  if (url.pathname === `${API}/desktop-auth/guest-link-ticket`) {
    return Promise.resolve(Response.json({ ticket: 'glt_ticket' }));
  }
  if (
    url.pathname === '/api/v1/device-relay/revocations' &&
    method === 'POST'
  ) {
    relayRevocationBodies.push(typeof init?.body === 'string' ? init.body : '');
    return (holdRelayRevocation ?? Promise.resolve()).then(() =>
      relayRevocationStatus === 204
        ? new Response(null, { status: 204 })
        : Response.json(
            { error: 'Too many devices' },
            { status: relayRevocationStatus },
          ),
    );
  }
  if (url.pathname === `${API}/desktop-auth/current-key`) {
    keyRevokeBodies.push(typeof init?.body === 'string' ? init.body : '');
    return (holdKeyRevocation ?? Promise.resolve()).then(() => {
      relayOrder.push('key revoked');
      return new Response(null, { status: 204 });
    });
  }
  if (url.pathname === '/api/v1/device-relay/token' && method === 'POST') {
    relayOrder.push(`mint ${keyLabel(key)}`);
    return Promise.resolve(Response.json({ token: 'relay-token' }));
  }
  if (url.pathname === `${API}/auth-link` && method === 'POST') {
    return Promise.resolve(
      key !== undefined && keys.has(key)
        ? Response.json({ url: `${BASE}/auth/consume?code=one-time` })
        : new Response(JSON.stringify({ error: 'Invalid API key' }), {
            status: 401,
          }),
    );
  }
  return Promise.resolve(new Response('Not found', { status: 404 }));
}

const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g;
// Snapshots hold for every brand pack: brand names and namespaces are tokens.
function unbrand(text: string): string {
  return text
    .split(`/api/v1/${BRAND.web.apiNamespace}/`)
    .join('/api/v1/<brand-api>/')
    .split(`/.well-known/${BRAND.web.wellKnownNamespace}`)
    .join('/.well-known/<brand>')
    .split(BRAND.displayName)
    .join('<Brand>');
}
function normalize(value: unknown): unknown {
  return JSON.parse(
    unbrand(JSON.stringify(value ?? null))
      .replace(ISO, '<time>')
      .replace(/127\.0\.0\.1:\d+/g, '127.0.0.1:<port>')
      .replace(/"backend":(?:null|"[^"]*")/g, '"backend":"<host-backend>"')
      .replace(/\.bak-[0-9A-Za-z-]+/g, '.bak-<stamp>'),
  );
}

function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing handler ${channel}`);
  return Promise.resolve(handler({}, ...args));
}

const changes: (string | null)[] = [];
let fetchSpy: jest.SpyInstance;

// A recognisable stand-in for the OS cipher: sealed bytes never carry the
// plaintext, and anything not sealed by it fails to decrypt.
const SEALED = 'sealed:';
function seal(value: string): Buffer {
  return Buffer.from(
    `${SEALED}${Buffer.from(value, 'utf8').toString('base64')}`,
  );
}
function unseal(value: Buffer): string {
  const text = value.toString('utf8');
  if (!text.startsWith(SEALED)) throw new Error('Unable to decrypt');
  return Buffer.from(text.slice(SEALED.length), 'base64').toString('utf8');
}

// The desktop runtime's core.integration registration, which the Cloud
// validate channel projects since CAN-8608.
let credentialRuntime: DesktopCredentialRuntime;
let settingsRuntime: DesktopCredentialRuntime['settings'];

beforeAll(async () => {
  jest.spyOn(safeStorage, 'encryptString').mockImplementation(seal);
  jest.spyOn(safeStorage, 'decryptString').mockImplementation(unseal);
  const { registerSettingsHandlers } = await import('../ipc/settings');
  credentialRuntime = await openDesktopCredentialRuntime();
  settingsRuntime = credentialRuntime.settings;
  registerSettingsHandlers(settingsRuntime);
  subscribeCanopyCloudAccountChanges((account) => {
    changes.push(account?.account?.id ?? (account ? '<no-id>' : null));
  });
});

beforeEach(async () => {
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(fakeCloud);
  await clearCanopyCloudAccount();
  resetCanopyCloudSessionCredential();
  const dir = dirname(getCanopyCloudAccountFilePath());
  for (const name of safeReaddir(dir)) {
    if (name.startsWith(basename(getCanopyCloudAccountFilePath()))) {
      rmSync(`${dir}/${name}`, { force: true });
    }
  }
  invalidateCanopyCloudAccountCache();
  resetTrace();
  browserOpens.length = 0;
  onBrowserOpen = null;
  tokenResponse = null;
  accountOverrides.clear();
  accountRefusals.clear();
  wellKnownResponse = null;
  mockBaseUrlError = null;
  credentialRuntime.validations.length = 0;
  credentialRuntime.rejections.length = 0;
});

afterEach(() => {
  fetchSpy.mockRestore();
});

afterAll(async () => {
  await credentialRuntime.close();
});

/**
 * Saves a relay key on disk, as an earlier Remote Control session did, then
 * restarts: the store in use hasn't loaded it. Returns its device ID.
 */
async function restartWithSavedRelayKey(dir: string): Promise<string> {
  const identityPath = join(dir, 'remote-control-identity.key');
  const options = {
    settingsPath: join(dir, 'remote-control.json'),
    identityPath,
    // A reversible stand-in for the OS keychain, so the key saves encrypted
    // on every platform.
    secretStorage: {
      getStatus: (): never => {
        throw new Error('Not used by the relay key store.');
      },
      isWriteAvailable: (): boolean => true,
      nativeEncryptionAvailable: (): boolean => true,
      assertCanRead: (): void => undefined,
      assertCanWrite: (): void => undefined,
      encrypt: (text: string): Buffer => Buffer.from(`test:${text}`),
      decrypt: (ciphertext: Buffer): string => {
        const text = ciphertext.toString();
        if (!text.startsWith('test:')) throw new Error('Not encrypted here.');
        return text.slice('test:'.length);
      },
    },
  };
  const { deviceId } = await new RemoteAccessStore(options).identity();
  expect(readFileSync(identityPath, 'utf8')).toMatch(/^safe-storage:/);
  mockRelayStore = new RemoteAccessStore(options);
  return deviceId;
}

/** Runs `run` as on Linux, where the relay key is always saved encrypted. */
async function onLinux<T>(run: () => Promise<T>): Promise<T> {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: 'linux' });
  try {
    return await run();
  } finally {
    if (platform) Object.defineProperty(process, 'platform', platform);
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function backups(): string[] {
  const name = basename(getCanopyCloudAccountFilePath());
  return safeReaddir(dirname(getCanopyCloudAccountFilePath()))
    .filter((entry) => entry.startsWith(`${name}.bak-`))
    .map((entry) => entry.replace(/\.bak-.*$/, '.bak-<stamp>'));
}

function trace(): unknown {
  return normalize({
    requests: [...requests],
    changes: [...changes],
    enforcedApplications: [...enforcedApplications],
    replicaPurgeFences: purgeFences.length,
    accessLossProcessed: [...accessLossProcessed],
  });
}

function resetTrace(): void {
  requests.length = 0;
  changes.length = 0;
  enforcedApplications.length = 0;
  purgeFences.length = 0;
  accessLossProcessed.length = 0;
}

async function publicState(): Promise<unknown> {
  return invoke(IPC_CHANNELS.settingsLoadCanopyCloudAccount);
}

describe('API key lifecycle', () => {
  it('reports a signed-out account with no key', async () => {
    expect(normalize(await publicState())).toMatchSnapshot();
    expect(await invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey)).toBe('');
  });

  it('refuses an empty key and a rejected key without writing', async () => {
    const empty = await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: '   ',
    });
    const rejected = await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_rejected',
    });
    expect(normalize({ empty, rejected, trace: trace() })).toMatchSnapshot();
    expect(normalize(await publicState())).toMatchObject({ hasApiKey: false });
  });

  it('validates a candidate and the stored key without saving', async () => {
    const candidate = await invoke(
      IPC_CHANNELS.settingsValidateCanopyCloudApiKey,
      { apiKey: 'csk_manual_one' },
    );
    const storedWhenSignedOut = await invoke(
      IPC_CHANNELS.settingsValidateCanopyCloudApiKey,
      {},
    );
    expect(
      normalize({ candidate, storedWhenSignedOut, trace: trace() }),
    ).toMatchSnapshot();
    expect(normalize(await publicState())).toMatchObject({ hasApiKey: false });
  });

  it('saves a manual key, projects it without the secret and returns it to the renderer', async () => {
    const saved = await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_one',
    });
    const state = await publicState();
    expect(JSON.stringify(state)).not.toContain('csk_manual_one');
    expect(
      normalize({
        saved,
        state,
        rendererKey: await invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey),
        trace: trace(),
      }),
    ).toMatchSnapshot();
  });

  it('replaces a manual key with another account as an identity change', async () => {
    await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_one',
    });
    resetTrace();
    const replaced = await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_two',
    });
    expect(normalize({ replaced, trace: trace() })).toMatchSnapshot();
  });

  it('clears and disconnects a manual key', async () => {
    await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_one',
    });
    resetTrace();
    const cleared = await invoke(IPC_CHANNELS.settingsClearCanopyCloudApiKey);
    const disconnectedAgain = await invoke(
      IPC_CHANNELS.settingsDisconnectCanopyCloudAccount,
    );
    expect(
      normalize({ cleared, disconnectedAgain, trace: trace() }),
    ).toMatchSnapshot();
  });
});

describe('guest accounts', () => {
  it('mints a guest and protects it from disconnect and manual replacement', async () => {
    const minted = await mintGuest();
    const disconnect = await invoke(
      IPC_CHANNELS.settingsDisconnectCanopyCloudAccount,
    );
    const manual = await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_one',
    });
    expect(
      normalize({
        minted,
        disconnect,
        manual,
        rendererKey: await invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey),
        trace: trace(),
      }),
    ).toMatchSnapshot();
  });
});

describe('unreadable credential recovery', () => {
  it.each([
    [
      'bytes the OS cipher cannot decrypt',
      (): Buffer => Buffer.from('not an account'),
    ],
    [
      'a decryptable file that is not an account',
      (): Buffer => seal('not an account'),
    ],
  ])(
    'reports %s as unreadable and resets it to a backup once',
    async (_label, bytes) => {
      const path = getCanopyCloudAccountFilePath();
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, bytes());
      invalidateCanopyCloudAccountCache();
      const unreadable = await publicState();
      const reset = await invoke(
        IPC_CHANNELS.settingsResetUnreadableCanopyCloudAccount,
      );
      const again = await invoke(
        IPC_CHANNELS.settingsResetUnreadableCanopyCloudAccount,
      );
      expect(
        normalize({
          unreadable,
          reset,
          again,
          backups: backups(),
          trace: trace(),
        }),
      ).toMatchSnapshot();
    },
  );
});

function callback(url: string, query: Record<string, string>): Promise<number> {
  const authorize = new URL(url);
  const redirect = new URL(authorize.searchParams.get('redirect_uri') ?? '');
  for (const [name, value] of Object.entries(query)) {
    redirect.searchParams.set(name, value);
  }
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      redirect,
      { method: 'GET', headers: { host: redirect.host } },
      (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode ?? 0));
      },
    );
    request.on('error', reject);
    request.end();
  });
}

function authorizeShape(url: string): unknown {
  const authorize = new URL(url);
  return {
    origin: authorize.origin,
    pathname: authorize.pathname,
    params: [...authorize.searchParams.keys()].sort(),
    challengeMethod: authorize.searchParams.get('code_challenge_method'),
    redirect: authorize.searchParams.get('redirect_uri'),
    guestLinkTicket: authorize.searchParams.get('guest_link_ticket'),
  };
}

describe('browser sign-in', () => {
  it('completes the loopback exchange and stores the account', async () => {
    const callbacks: Promise<number>[] = [];
    onBrowserOpen = (url): void => {
      const state = new URL(url).searchParams.get('state') ?? '';
      callbacks.push(callback(url, { code: 'auth-code', state }));
    };
    const result = await invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    );
    const callbackStatus = await Promise.all(callbacks);
    const state = await publicState();
    expect(JSON.stringify([result, state])).not.toContain('csk_oauth_one');
    expect(
      normalize({
        result,
        callbackStatus,
        authorize: browserOpens.map(authorizeShape),
        rendererKey: await invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey),
        trace: trace(),
      }),
    ).toMatchSnapshot();
  });

  it('carries a guest link ticket when signing in from a guest', async () => {
    await mintGuest();
    resetTrace();
    const callbacks: Promise<number>[] = [];
    onBrowserOpen = (url): void => {
      const state = new URL(url).searchParams.get('state') ?? '';
      callbacks.push(callback(url, { code: 'auth-code', state }));
    };
    const result = await invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    );
    await Promise.all(callbacks);
    expect(
      normalize({
        result,
        authorize: browserOpens.map(authorizeShape),
        trace: trace(),
      }),
    ).toMatchSnapshot();
  });

  it('rejects a callback whose state does not match', async () => {
    const callbacks: Promise<number>[] = [];
    onBrowserOpen = (url): void => {
      callbacks.push(callback(url, { code: 'auth-code', state: 'forged' }));
    };
    const outcome = await invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    ).then(
      (value) => ({ resolved: value }),
      (error: unknown) => ({
        rejected: error instanceof Error ? error.message : String(error),
      }),
    );
    const callbackStatus = await Promise.all(callbacks);
    expect(
      normalize({ outcome, callbackStatus, trace: trace() }),
    ).toMatchSnapshot();
    expect(normalize(await publicState())).toMatchObject({ hasApiKey: false });
  });

  it('reports a provider error and a failed exchange', async () => {
    onBrowserOpen = (url): void => {
      const state = new URL(url).searchParams.get('state') ?? '';
      void callback(url, { error: 'access_denied', state });
    };
    const denied = await invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    ).then(
      (value) => ({ resolved: value }),
      (error: unknown) => ({
        rejected: error instanceof Error ? error.message : String(error),
      }),
    );
    tokenResponse = (): Response =>
      new Response(JSON.stringify({ error: 'Code expired' }), { status: 400 });
    onBrowserOpen = (url): void => {
      const state = new URL(url).searchParams.get('state') ?? '';
      void callback(url, { code: 'auth-code', state });
    };
    const exchangeFailed = await invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    ).then(
      (value) => ({ resolved: value }),
      (error: unknown) => ({
        rejected: error instanceof Error ? error.message : String(error),
      }),
    );
    expect(
      normalize({ denied, exchangeFailed, trace: trace() }),
    ).toMatchSnapshot();
  });

  it('cancels a pending sign-in and replaces it with a new one', async () => {
    const opened: string[] = [];
    let release: () => void = () => undefined;
    const browserOpened = new Promise<void>((resolve) => {
      release = resolve;
    });
    onBrowserOpen = (url): void => {
      opened.push(url);
      release();
    };
    const cancelled = invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    ).then(
      () => 'resolved',
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );
    await browserOpened;
    await invoke(IPC_CHANNELS.settingsCancelCanopyCloudOAuthLogin);
    const cancelledOutcome = await cancelled;

    let releaseSecond: () => void = () => undefined;
    const secondOpened = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    onBrowserOpen = (): void => releaseSecond();
    const replaced = invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    ).then(
      () => 'resolved',
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );
    await secondOpened;
    const callbacks: Promise<number>[] = [];
    onBrowserOpen = (url): void => {
      const state = new URL(url).searchParams.get('state') ?? '';
      callbacks.push(callback(url, { code: 'auth-code', state }));
    };
    const winner = await invoke(
      IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin,
    );
    await Promise.all(callbacks);
    expect(
      normalize({
        cancelledOutcome,
        replacedOutcome: await replaced,
        winner,
        browserOpens: browserOpens.length,
        trace: trace(),
      }),
    ).toMatchSnapshot();
  });
});

describe('enforced settings', () => {
  it('re-probes the stored account and applies each organization once', async () => {
    const entry: CanopyCloudAccountEntry = {
      apiKey: 'csk_oauth_one',
      authMode: 'oauth',
      credentialSource: 'oauth_desktop',
      capabilities: CAPABILITIES,
      account: {
        id: 'account-one',
        name: 'Name account-one',
        email: 'account-one@example.test',
        role: 'DEVELOPER',
      },
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    };
    await saveCanopyCloudAccount(entry);
    resetTrace();
    const refreshed = await invoke(
      IPC_CHANNELS.settingsRefreshCanopyCloudEnforcedSettings,
    );
    expect(normalize({ refreshed, trace: trace() })).toMatchSnapshot();
  });
});

const OAUTH_ENTRY: CanopyCloudAccountEntry = {
  apiKey: 'csk_oauth_one',
  authMode: 'oauth',
  credentialSource: 'oauth_desktop',
  serverApiKeyId: 'server-key-oauth',
  capabilities: CAPABILITIES,
  account: {
    id: 'account-one',
    name: 'Name account-one',
    email: 'account-one@example.test',
    role: 'DEVELOPER',
  },
  organizations: [ORG_A, ORG_B].map((id) => ({
    id,
    name: `Org ${id.slice(0, 4)}`,
    role: 'MEMBER',
    createdAt: '2026-11-01T00:00:00.000Z',
    updatedAt: '2026-11-01T00:00:00.000Z',
  })),
  createdAt: '2026-11-16T00:00:00.000Z',
  updatedAt: '2026-11-16T00:00:00.000Z',
};

// CAN-7641: a gateway removed on the web, or on another computer, leaves no
// key on this one after its next account refresh; one turned off keeps it.
describe('AI gateway keys after an account refresh', () => {
  const PERSONAL = '33333333-3333-4333-8333-333333333333';
  const GATEWAY_URL = 'https://gateway.example.test';
  function gatewayFields(state: 'on' | 'off' | 'removed'): FakeAccount {
    return {
      id: 'account-one',
      organizations: [ORG_A, ORG_B],
      extra: {
        personalOrganizationId: PERSONAL,
        ...(state === 'on'
          ? {
              personalModelGateway: {
                organizationId: PERSONAL,
                kind: 'model-gateway',
                baseUrl: GATEWAY_URL,
                models: [],
                enforced: false,
                promptCachePassthrough: true,
              },
            }
          : {}),
        personalModelGatewayConfig: {
          organizationId: PERSONAL,
          enabled: state === 'on',
          baseUrl: state === 'removed' ? null : GATEWAY_URL,
        },
        organizationModelGatewayConfigs: [],
      },
    };
  }
  async function storedKey(): Promise<string | null> {
    return (
      (await loadModelGatewayCredential(PERSONAL, GATEWAY_URL))?.apiKey ?? null
    );
  }
  async function refreshAs(state: 'on' | 'off' | 'removed'): Promise<void> {
    accountOverrides.set('csk_oauth_one', gatewayFields(state));
    await invoke(IPC_CHANNELS.settingsRefreshCanopyCloudEnforcedSettings);
  }

  it('startModelGatewayStaleKeyCleanup keeps the key while the gateway is off and deletes it once removed', async () => {
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    await refreshAs('on');
    await saveModelGatewayCredential({
      organizationId: PERSONAL,
      apiKey: 'gateway-key',
      baseUrlAtSave: GATEWAY_URL,
    });
    const stop = startModelGatewayStaleKeyCleanup();
    try {
      await refreshAs('off');
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(await storedKey()).toBe('gateway-key');

      await refreshAs('removed');
      const deadline = Date.now() + 5_000;
      while ((await storedKey()) !== null && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 50));
      expect(await storedKey()).toBeNull();
    } finally {
      stop();
    }
  });
});

// The renderer hands the authenticated cloud page channel only a same-origin
// path; main mints the one-time link with the stored key, which never leaves
// main, and opens the page signed out when there is no account.
describe('authenticated cloud page', () => {
  it('opens a page signed in with a minted link, signed out without an account, and refuses an off-origin destination', async () => {
    const signedOut = await invoke(
      IPC_CHANNELS.settingsOpenAuthenticatedCloudPage,
      '/settings/billing',
    );
    const opensSignedOut = [...browserOpens];
    await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_one',
    });
    browserOpens.length = 0;
    resetTrace();
    const signedIn = await invoke(
      IPC_CHANNELS.settingsOpenAuthenticatedCloudPage,
      '/settings/billing',
    );
    expect({
      signedOut,
      opensSignedOut,
      signedIn,
      opensSignedIn: [...browserOpens],
      requests: [...requests].map(unbrand),
    }).toEqual({
      signedOut: true,
      opensSignedOut: [`${BASE}/settings/billing`],
      signedIn: true,
      opensSignedIn: [`${BASE}/auth/consume?code=one-time`],
      requests: ['POST /api/v1/<brand-api>/auth-link auth=<csk_manual_one>'],
    });
    browserOpens.length = 0;
    await expect(
      invoke(
        IPC_CHANNELS.settingsOpenAuthenticatedCloudPage,
        '//evil.example.test/settings',
      ),
    ).rejects.toThrow('same-origin path');
    expect(browserOpens).toEqual([]);
  });
});

describe('browser key revocation', () => {
  it('revokes the replaced browser key on a manual save, and the browser key on disconnect', async () => {
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    resetTrace();
    const manual = await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_two',
    });
    const afterManual = trace();
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    resetTrace();
    const disconnected = await invoke(
      IPC_CHANNELS.settingsDisconnectCanopyCloudAccount,
    );
    expect(
      normalize({
        manualAccount: (manual as { account: unknown }).account,
        afterManual,
        disconnected,
        afterDisconnect: trace(),
      }),
    ).toMatchSnapshot();
  });

  it("revokes an OAuth key and this computer's relay device in one request on disconnect (CAN-7468)", async () => {
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    const dir = mkdtempSync(join(tmpdir(), 'relay-key-'));
    const deviceId = await onLinux(() => restartWithSavedRelayKey(dir));
    keyRevokeBodies.length = 0;
    resetTrace();
    try {
      await onLinux(() =>
        invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount),
      );
    } finally {
      mockRelayStore = null;
      rmSync(dir, { recursive: true, force: true });
    }
    // The key can't mint a relay token between a separate cutoff and its
    // own revoke: the web app records both together.
    expect(
      requests.some((line) =>
        line.startsWith('POST /api/v1/device-relay/revocations '),
      ),
    ).toBe(false);
    // The ID saved on disk, read after a restart without loading the key.
    expect(keyRevokeBodies).toEqual([
      JSON.stringify({ relayDeviceId: deviceId }),
    ]);
  });

  it('has the relay revoke this computer with a manual key, which sign-out keeps, and still signs out when that is refused (CAN-7468)', async () => {
    await saveCanopyCloudAccount({
      apiKey: 'csk_manual_one',
      authMode: 'api_key',
      credentialSource: 'manual',
      capabilities: CAPABILITIES,
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    });
    const dir = mkdtempSync(join(tmpdir(), 'relay-key-'));
    const deviceId = await onLinux(() => restartWithSavedRelayKey(dir));
    relayRevocationBodies.length = 0;
    relayRevocationStatus = 429;
    resetTrace();
    try {
      await onLinux(() =>
        invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount),
      );
    } finally {
      mockRelayStore = null;
      relayRevocationStatus = 204;
      rmSync(dir, { recursive: true, force: true });
    }
    expect(relayRevocationBodies).toHaveLength(1);
    // The device ID is base64url, so it needs no escaping here.
    expect(relayRevocationBodies[0]).toMatch(
      new RegExp(
        `^\\{"deviceId":"${deviceId}","idempotencyKey":"[0-9a-f-]{36}"\\}$`,
      ),
    );
    expect(
      requests.some((line) =>
        line.startsWith(`DELETE ${API}/desktop-auth/current-key `),
      ),
    ).toBe(false);
    expect(await invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey)).toBe('');
  });

  it('keeps an account signed in while a sign-out is still revoking at the relay (CAN-7468)', async () => {
    await saveCanopyCloudAccount({
      apiKey: 'csk_manual_one',
      authMode: 'api_key',
      credentialSource: 'manual',
      capabilities: CAPABILITIES,
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    });
    const dir = mkdtempSync(join(tmpdir(), 'relay-key-'));
    await onLinux(() => restartWithSavedRelayKey(dir));
    relayRevocationBodies.length = 0;
    let release = (): void => undefined;
    holdRelayRevocation = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const disconnecting = onLinux(() =>
        invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount),
      );
      for (let i = 0; i < 200 && relayRevocationBodies.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(relayRevocationBodies).toHaveLength(1);
      // Another account signs in while the revocation is in flight.
      await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
        apiKey: 'csk_manual_two',
      });
      enforcedApplications.length = 0;
      release();
      const disconnected = await disconnecting;
      // No signed-out teardown of the new account, and sign-out reports it.
      expect(enforcedApplications).toEqual([]);
      expect(disconnected).toMatchObject({
        hasApiKey: true,
        credentialSource: 'manual',
      });
      expect(await invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey)).toBe(
        'csk_manual_two',
      );
    } finally {
      release();
      holdRelayRevocation = null;
      mockRelayStore = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('applies a sign-in made while sign-out reads the relay identity after the signed-out teardown (CAN-7468)', async () => {
    await saveCanopyCloudAccount({
      apiKey: 'csk_manual_one',
      authMode: 'api_key',
      credentialSource: 'manual',
      capabilities: CAPABILITIES,
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    });
    const dir = mkdtempSync(join(tmpdir(), 'relay-key-'));
    await onLinux(() => restartWithSavedRelayKey(dir));
    savedIdentityReads = 0;
    let release = (): void => undefined;
    holdSavedIdentityRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const disconnecting = onLinux(() =>
        invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount),
      );
      for (let i = 0; i < 200 && savedIdentityReads === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(savedIdentityReads).toBe(1);
      enforcedApplications.length = 0;
      // Another account signs in while sign-out reads the relay identity.
      const signingIn = invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
        apiKey: 'csk_manual_two',
      });
      // Unlocked, the sign-in applies its policies now; locked, it waits.
      for (let i = 0; i < 100 && enforcedApplications.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      release();
      await Promise.all([disconnecting, signingIn]);
      // The signed-out teardown can't land after the new account's policies.
      expect(enforcedApplications.at(-1)).toMatchObject({ hasApiKey: true });
      expect(await invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey)).toBe(
        'csk_manual_two',
      );
    } finally {
      release();
      holdSavedIdentityRead = null;
      mockRelayStore = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mints a sign-in's relay token only after a pending sign-out's key revoke answers (CAN-7468)", async () => {
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    const dir = mkdtempSync(join(tmpdir(), 'relay-key-'));
    await onLinux(() => restartWithSavedRelayKey(dir));
    keyRevokeBodies.length = 0;
    relayOrder.length = 0;
    let release = (): void => undefined;
    holdKeyRevocation = new Promise<void>((resolve) => {
      release = resolve;
    });
    try {
      const disconnecting = onLinux(() =>
        invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount),
      );
      for (let i = 0; i < 200 && keyRevokeBodies.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(keyRevokeBodies).toHaveLength(1);
      // A second sign-out, with nothing signed in, can't end the wait.
      await onLinux(() =>
        invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount),
      );
      // Another account signs in and mints while the revoke is in flight.
      await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
        apiKey: 'csk_manual_two',
      });
      const minting = requestDeviceRelayToken('{}');
      await new Promise((resolve) => setTimeout(resolve, 20));
      release();
      await Promise.all([disconnecting, minting]);
      // The old key's cutoff is recorded before the new token's mint.
      expect(relayOrder).toEqual([
        'key revoked',
        `mint ${keyLabel('csk_manual_two')}`,
      ]);
    } finally {
      release();
      holdKeyRevocation = null;
      mockRelayStore = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still mints a relay token when the pending sign-out key revoke fails (CAN-7468)', async () => {
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    const dir = mkdtempSync(join(tmpdir(), 'relay-key-'));
    await onLinux(() => restartWithSavedRelayKey(dir));
    keyRevokeBodies.length = 0;
    relayOrder.length = 0;
    let fail = (): void => undefined;
    holdKeyRevocation = new Promise<void>((_resolve, reject) => {
      fail = (): void => reject(new TypeError('network down'));
    });
    holdKeyRevocation.catch(() => undefined);
    try {
      const disconnecting = onLinux(() =>
        invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount),
      );
      for (let i = 0; i < 200 && keyRevokeBodies.length === 0; i += 1)
        await new Promise((resolve) => setTimeout(resolve, 5));
      await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
        apiKey: 'csk_manual_two',
      });
      const minting = requestDeviceRelayToken('{}');
      fail();
      // The failed revoke is logged by sign-out and never reaches the mint.
      await expect(minting).resolves.toEqual({ token: 'relay-token' });
      await disconnecting;
      expect(relayOrder).toEqual([`mint ${keyLabel('csk_manual_two')}`]);
    } finally {
      fail();
      holdKeyRevocation = null;
      mockRelayStore = null;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('organization access loss', () => {
  it('commits a lost organization with the refreshed snapshot and hands it off without projecting it', async () => {
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    accountOverrides.set('csk_oauth_one', {
      id: 'account-one',
      organizations: [ORG_A],
    });
    resetTrace();
    const refreshed = await invoke(
      IPC_CHANNELS.settingsRefreshCanopyCloudEnforcedSettings,
    );
    await new Promise((resolve) => setImmediate(resolve));
    const state = await publicState();
    expect(JSON.stringify(state)).not.toContain('organizationAccessLoss');
    expect(
      normalize({
        refreshed,
        organizations: (
          state as { organizations: { id: string }[] }
        ).organizations.map((organization) => organization.id),
        trace: trace(),
      }),
    ).toMatchSnapshot();
  });
});

describe('secure storage', () => {
  it('writes the account through the OS cipher, never in the clear', async () => {
    await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
      apiKey: 'csk_manual_one',
    });
    const raw = readFileSync(getCanopyCloudAccountFilePath());
    const text = raw.toString('utf8');
    expect(text.startsWith(SEALED)).toBe(true);
    expect(text).not.toContain('csk_manual_one');
    expect(text).not.toContain('account-one');
    const stored: unknown = JSON.parse(unseal(raw));
    expect(stored).toMatchObject({
      apiKey: 'csk_manual_one',
      account: { id: 'account-one' },
    });
    expect(
      typeof stored === 'object' && stored !== null
        ? Object.keys(stored).sort()
        : stored,
    ).toMatchSnapshot();
  });

  it('refuses to save, read or reset while the OS cipher is unavailable', async () => {
    await saveCanopyCloudAccount({
      apiKey: 'csk_manual_one',
      authMode: 'api_key',
      credentialSource: 'manual',
      capabilities: CAPABILITIES,
      createdAt: '2026-11-16T00:00:00.000Z',
      updatedAt: '2026-11-16T00:00:00.000Z',
    });
    resetTrace();
    await jest.isolateModulesAsync(async () => {
      const electron = await import('electron');
      jest
        .spyOn(electron.safeStorage, 'encryptString')
        .mockImplementation(seal);
      jest
        .spyOn(electron.safeStorage, 'decryptString')
        .mockImplementation(unseal);
      jest
        .spyOn(electron.safeStorage, 'isEncryptionAvailable')
        .mockReturnValue(false);
      const settings = await import('../ipc/settings');
      settings.registerSettingsHandlers(settingsRuntime);
      const state = await publicState();
      const save = await invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, {
        apiKey: 'csk_manual_two',
      });
      const reset = await invoke(
        IPC_CHANNELS.settingsResetUnreadableCanopyCloudAccount,
      ).then(
        (value) => ({ resolved: value }),
        (error: unknown) => ({
          rejected: error instanceof Error ? error.message : String(error),
        }),
      );
      expect(JSON.stringify([state, save, reset])).not.toContain('csk_');
      expect(
        normalize({ state, save, reset, backups: backups(), trace: trace() }),
      ).toMatchSnapshot();
    });
  });
});

describe('account changes made in the main process', () => {
  it('tells every window when an App Advisor key save changes the account, and only then', async () => {
    const { broadcastCanopyCloudAccountChanges } =
      await import('../canopy-cloud/account-change-broadcast');
    const { mainAdvisorCredentialActionHost } =
      await import('../app-advisor/advisor-credential-actions-host');
    const sent: string[] = [];
    const stop = broadcastCanopyCloudAccountChanges((channel) => {
      sent.push(channel);
    });
    try {
      // App Advisor's own executor, not a Settings screen, which would
      // announce the change in its window itself.
      const advisor = mainAdvisorCredentialActionHost({
        getMainWindow: () => null,
        revealOllamaSettings: () => Promise.resolve(),
      });
      await advisor.saveCloudApiKey({ apiKey: 'csk_manual_one' });
      expect(sent).toEqual([IPC_CHANNELS.canopyCloudAccountChanged]);
      // The same account saved again changes no identity and tells no window.
      await advisor.saveCloudApiKey({ apiKey: 'csk_manual_one' });
      expect(sent).toEqual([IPC_CHANNELS.canopyCloudAccountChanged]);
      // The same account signing in through the browser is a new session.
      onBrowserOpen = (url): void => {
        const state = new URL(url).searchParams.get('state') ?? '';
        void callback(url, { code: 'auth-code', state });
      };
      await advisor.startCloudOAuthLogin();
      expect(sent).toHaveLength(2);
      // A manual key over that browser sign-in, still the same account, is
      // another kind of credential, though it keeps the sign-in time.
      await advisor.saveCloudApiKey({ apiKey: 'csk_manual_one' });
      expect(sent).toHaveLength(3);
      // Another account's key is another change.
      await advisor.saveCloudApiKey({ apiKey: 'csk_manual_two' });
      expect(sent).toHaveLength(4);
      // A key the cloud refuses changes nothing and tells no window.
      await advisor.saveCloudApiKey({ apiKey: 'csk_rejected' });
      expect(sent).toHaveLength(4);
      // Signing out is a change of identity too.
      await advisor.disconnectCloudAccount();
      expect(sent).toHaveLength(5);
      expect(new Set(sent)).toEqual(
        new Set([IPC_CHANNELS.canopyCloudAccountChanged]),
      );
    } finally {
      stop();
    }
  });
});

describe('typed validation (CAN-8608)', () => {
  // The secure-storage test registered an isolated copy of the handlers,
  // whose projection captures apart from the runtime's host.
  beforeAll(async () => {
    const { registerSettingsHandlers } = await import('../ipc/settings');
    registerSettingsHandlers(settingsRuntime);
  });
  const validate = (request?: unknown): Promise<unknown> =>
    invoke(IPC_CHANNELS.settingsValidateCanopyCloudApiKey, request);
  const settled = (): unknown[] =>
    credentialRuntime.validations.map((record) => record.settled);
  const account = (apiKey: string): CanopyCloudAccountEntry => ({
    apiKey,
    authMode: 'api_key',
    credentialSource: 'manual',
    capabilities: CAPABILITIES,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  });
  const unreachable = { result: { valid: false, errorKind: 'unreachable' } };
  const unauthorized = { result: { valid: false, errorKind: 'unauthorized' } };

  it('gives each candidate its own verdict from the one probe the legacy status came from', async () => {
    accountOverrides.set('csk_partial', {
      id: 'account-one',
      organizations: [ORG_A],
      extra: { capabilities: ['account-v1', 'organizations-v1'] },
    });
    const status = (code: number) => (): Promise<Response> =>
      Promise.resolve(new Response('Refused', { status: code }));
    accountRefusals.set('csk_forbidden', status(403));
    accountRefusals.set('csk_limited', status(429));
    accountRefusals.set('csk_down', status(503));
    accountRefusals.set('csk_offline', () =>
      Promise.reject(new TypeError('fetch failed')),
    );
    accountRefusals.set('csk_slow', () =>
      Promise.reject(
        Object.assign(new Error('aborted'), { name: 'AbortError' }),
      ),
    );
    accountRefusals.set('csk_garbled', () =>
      Promise.resolve(new Response('not json', { status: 200 })),
    );
    const rows: unknown[] = [];
    for (const apiKey of [
      'csk_manual_one',
      'csk_partial',
      'csk_rejected',
      'csk_forbidden',
      'csk_limited',
      'csk_down',
      'csk_offline',
      'csk_slow',
      'csk_garbled',
    ]) {
      requests.length = 0;
      credentialRuntime.validations.length = 0;
      const legacy = (await validate({ apiKey })) as {
        authenticated: boolean;
        missingCapabilities: string[];
        credentialRejected?: boolean;
      };
      rows.push({
        apiKey,
        authenticated: legacy.authenticated,
        missingCapabilities: legacy.authenticated
          ? legacy.missingCapabilities
          : undefined,
        credentialRejected: legacy.credentialRejected,
        typed: settled(),
        probes: requests.length,
      });
    }
    accountRefusals.clear();
    wellKnownResponse = (): Response =>
      new Response('Unavailable', { status: 500 });
    requests.length = 0;
    credentialRuntime.validations.length = 0;
    const wellKnownRefused = (await validate({
      apiKey: 'csk_manual_one',
    })) as { authenticated: boolean };
    rows.push({
      apiKey: 'csk_manual_one (well-known refused)',
      authenticated: wellKnownRefused.authenticated,
      missingCapabilities: undefined,
      credentialRejected: undefined,
      typed: settled(),
      probes: requests.length,
    });
    const row = (
      apiKey: string,
      typed: unknown,
      probes = 2,
      credentialRejected?: true,
    ): unknown => ({
      apiKey,
      authenticated: false,
      missingCapabilities: undefined,
      credentialRejected,
      typed: [typed],
      probes,
    });
    expect(rows).toEqual([
      {
        apiKey: 'csk_manual_one',
        authenticated: true,
        missingCapabilities: [],
        credentialRejected: undefined,
        typed: [{ result: { valid: true } }],
        probes: 2,
      },
      {
        apiKey: 'csk_partial',
        authenticated: true,
        missingCapabilities: ['pipelines-crud-v1', 'teams-v1'],
        credentialRejected: undefined,
        typed: [
          {
            result: {
              valid: true,
              missingCapabilities: ['pipelines-crud-v1', 'teams-v1'],
            },
          },
        ],
        probes: 2,
      },
      row('csk_rejected', unauthorized, 2, true),
      row('csk_forbidden', unauthorized),
      row('csk_limited', unreachable),
      row('csk_down', unreachable),
      row('csk_offline', unreachable),
      row('csk_slow', unreachable),
      row('csk_garbled', unreachable),
      row('csk_manual_one (well-known refused)', unreachable, 1),
    ]);
  });

  it('sends a blank or missing key without a secret, coerces any other value, and keeps an over-cap key on the legacy path', async () => {
    const rows: unknown[] = [];
    for (const request of [
      undefined,
      {},
      { apiKey: '' },
      { apiKey: '   ' },
      { apiKey: null },
      { apiKey: 42 },
      { apiKey: '  csk_manual_one  ' },
    ]) {
      requests.length = 0;
      credentialRuntime.validations.length = 0;
      const legacy = (await validate(request)) as {
        authenticated: boolean;
        error: string | null;
      };
      rows.push({
        authenticated: legacy.authenticated,
        error: legacy.error === null ? null : unbrand(legacy.error),
        dispatched: credentialRuntime.validations.map(
          ({ credentialKind, secretProvided, grants }) => ({
            credentialKind,
            secretProvided,
            grants,
          }),
        ),
        typed: settled(),
        requests: normalize(requests),
      });
    }
    requests.length = 0;
    credentialRuntime.validations.length = 0;
    const overCap = (await validate({ apiKey: 'k'.repeat(16385) })) as {
      authenticated: boolean;
    };
    const blank = {
      authenticated: false,
      error: '<Brand> Cloud API key is required.',
      dispatched: [
        {
          credentialKind: 'canopyCloud.apiKey',
          secretProvided: false,
          grants: ['core.integration.write'],
        },
      ],
      typed: [{ result: { valid: false, errorKind: 'invalid' } }],
      requests: [],
    };
    expect(rows).toEqual([
      blank,
      blank,
      blank,
      blank,
      blank,
      {
        authenticated: false,
        error: '{"error":"Invalid API key"}',
        dispatched: [
          {
            credentialKind: 'canopyCloud.apiKey',
            secretProvided: true,
            grants: ['core.integration.write'],
          },
        ],
        typed: [unauthorized],
        requests: [
          'GET /.well-known/<brand> auth=none',
          'GET /api/v1/<brand-api>/account auth=<unknown>',
        ],
      },
      {
        authenticated: true,
        error: null,
        dispatched: [
          {
            credentialKind: 'canopyCloud.apiKey',
            secretProvided: true,
            grants: ['core.integration.write'],
          },
        ],
        typed: [{ result: { valid: true } }],
        requests: [
          'GET /.well-known/<brand> auth=none',
          'GET /api/v1/<brand-api>/account auth=<csk_manual_one>',
        ],
      },
    ]);
    expect(overCap.authenticated).toBe(false);
    expect(normalize(requests)).toEqual([
      'GET /.well-known/<brand> auth=none',
      'GET /api/v1/<brand-api>/account auth=<unknown>',
    ]);
    expect(credentialRuntime.validations).toEqual([]);
  });

  it('probes the stored key the app account store holds, following an account switch through its write path', async () => {
    const probe = async (): Promise<unknown> => {
      requests.length = 0;
      credentialRuntime.validations.length = 0;
      const legacy = (await validate({})) as { account: { id: string } | null };
      return {
        account: legacy.account?.id ?? null,
        typed: settled(),
        requests: normalize(requests),
      };
    };
    await saveCanopyCloudAccount(account('csk_manual_one'));
    const first = await probe();
    await saveCanopyCloudAccount(account('csk_manual_two'));
    const switched = await probe();
    await clearCanopyCloudAccount();
    const signedOut = await probe();
    expect({ first, switched, signedOut }).toEqual({
      first: {
        account: 'account-one',
        typed: [{ result: { valid: true } }],
        requests: [
          'GET /.well-known/<brand> auth=none',
          'GET /api/v1/<brand-api>/account auth=<csk_manual_one>',
        ],
      },
      switched: {
        account: 'account-two',
        typed: [{ result: { valid: true } }],
        requests: [
          'GET /.well-known/<brand> auth=none',
          'GET /api/v1/<brand-api>/account auth=<csk_manual_two>',
        ],
      },
      signedOut: {
        account: null,
        typed: [{ result: { valid: false, errorKind: 'invalid' } }],
        requests: [],
      },
    });
  });

  it('answers a secure-storage failure on the stored-key read with the legacy failed status and storageUnavailable', async () => {
    await saveCanopyCloudAccount(account('csk_manual_one'));
    invalidateCanopyCloudAccountCache();
    const decrypt = jest.spyOn(safeStorage, 'decryptString');
    decrypt.mockImplementation(() => {
      throw Object.assign(new Error('Secure storage is locked'), {
        secureStorageFailure: {
          version: 1,
          code: 'SECURE_STORAGE_READ_UNAVAILABLE',
          operation: 'read',
          state: 'locked',
          backend: null,
          retryable: true,
        },
      });
    });
    requests.length = 0;
    let legacy: unknown;
    try {
      legacy = await validate({});
    } finally {
      decrypt.mockImplementation(unseal);
      invalidateCanopyCloudAccountCache();
    }
    expect(normalize(legacy)).toMatchObject({
      authenticated: false,
      error: 'Secure storage is unavailable for <Brand> Cloud credentials.',
      secureStorageFailure: { code: 'SECURE_STORAGE_READ_UNAVAILABLE' },
    });
    expect(settled()).toEqual([
      {
        error: {
          kind: 'unavailable',
          code: 'core.integration.credential.storageUnavailable',
          message: 'Secure storage is unavailable for this credential.',
          retry: { kind: 'never' },
        },
        runtimeCause: 'SecureStorageOperationError: Secure storage unavailable',
      },
    ]);
    expect(requests).toEqual([]);
  });

  it('rethrows any other stored-key read error as the legacy channel did', async () => {
    const path = getCanopyCloudAccountFilePath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, seal('not an account'));
    invalidateCanopyCloudAccountCache();
    const { readCanopyCloudAccountWithStatus } =
      await import('../lib/canopy-cloud-account-store');
    const read = await readCanopyCloudAccountWithStatus();
    expect(read).toMatchObject({ status: 'error' });
    if (read.status !== 'error') throw new Error('Expected a read error');
    expect(read.secureStorageFailure).toBeUndefined();
    invalidateCanopyCloudAccountCache();
    const rejected = await validate({}).then(
      () => null,
      (error: unknown) => error,
    );
    expect(rejected).toBeInstanceOf(Error);
    expect(rejected).not.toBeInstanceOf(CanopyOperationError);
    expect(String(rejected)).toBe(String(read.error));
    const [record] = credentialRuntime.validations;
    expect(credentialRuntime.validations).toHaveLength(1);
    if (!('error' in record.settled)) throw new Error('Expected an error');
    expect(record.settled.error.kind).toBe('internal');
    expect(record.settled.runtimeCause).toBe(String(read.error));
  });

  it('answers an unconfigured Cloud with its legacy status and capability_unavailable', async () => {
    mockBaseUrlError = new Error('Cloud base URL is not configured.');
    const legacy = (await validate({ apiKey: 'csk_manual_one' })) as {
      authenticated: boolean;
      error: string;
    };
    expect(legacy).toMatchObject({
      authenticated: false,
      error: 'Cloud base URL is not configured.',
    });
    expect(settled()).toEqual([
      {
        error: {
          kind: 'capability_unavailable',
          message: 'This host has no provider configured for this credential.',
          retry: { kind: 'never' },
        },
        runtimeCause: 'Error: Cloud base URL is not configured.',
      },
    ]);
    expect(requests).toEqual([]);
  });

  it('denies a caller without core.integration.write before the handler runs', async () => {
    const denied = await credentialRuntime.dispatcher
      .instruction(
        'core.integration.credential.validate',
        { credentialKind: 'canopyCloud.apiKey', secret: 'csk_manual_one' },
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-web-contents:1',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.integration.read'],
          },
        },
      )
      .then(
        () => null,
        (error: unknown) =>
          error instanceof CanopyOperationError ? error.payload.kind : error,
      );
    expect(denied).toBe('permission_denied');
    expect(requests).toEqual([]);
  });

  const discovery = 'GET /.well-known/<brand> auth=none';
  const accountRequest =
    'GET /api/v1/<brand-api>/account auth=<csk_manual_one>';
  it.each([
    ['discovery, which answers late', '/.well-known/', false, [discovery]],
    ['discovery, which honours the abort', '/.well-known/', true, [discovery]],
    [
      'the account request, which answers late',
      `${API}/account`,
      false,
      [discovery, accountRequest],
    ],
    [
      'the account request, which honours the abort',
      `${API}/account`,
      true,
      [discovery, accountRequest],
    ],
  ])(
    'abandons the probe when the call is cancelled during %s',
    async (_stage, heldPath, honoursAbort, sent) => {
      const { desktopCoreIntegrationHost } =
        await import('../canopy-runtime/core-integration-adapter');
      const port = desktopCoreIntegrationHost.cloudAccount;
      if (!port) throw new Error('Missing Cloud port');
      const validateCloud = port.validate.bind(port);
      const probing: ReturnType<typeof port.validate>[] = [];
      const probe = jest
        .spyOn(port, 'validate')
        .mockImplementation((secret, options) => {
          const started = validateCloud(secret, options);
          probing.push(started);
          return started;
        });
      let heldSignal: AbortSignal | null | undefined;
      let answerHeld: () => void = () => undefined;
      const holding = new Promise<void>((started) => {
        fetchSpy.mockImplementation(
          (
            input: Parameters<typeof fetch>[0],
            init?: RequestInit,
          ): Promise<Response> => {
            const url =
              typeof input === 'string'
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url;
            if (!url.includes(heldPath)) return fakeCloud(input, init);
            heldSignal = init?.signal;
            started();
            return new Promise<Response>((resolve, reject) => {
              answerHeld = (): void => resolve(fakeCloud(input, init));
              // As fetch does when its signal aborts.
              if (honoursAbort)
                init?.signal?.addEventListener('abort', () =>
                  reject(new DOMException('Aborted', 'AbortError')),
                );
            });
          },
        );
      });
      mockReports.length = 0;
      const controller = new AbortController();
      try {
        const settled = credentialRuntime.dispatcher
          .instruction(
            'core.integration.credential.validate',
            { credentialKind: 'canopyCloud.apiKey', secret: 'csk_manual_one' },
            {
              caller: {
                principalId: 'local-desktop-user',
                clientInstanceId: 'electron-web-contents:1',
                authorityId: 'local-desktop',
                interfaceKind: 'desktop',
                grants: ['core.integration.write'],
              },
              signal: controller.signal,
            },
          )
          .then(
            () => null,
            (error: unknown) =>
              error instanceof CanopyOperationError
                ? error.payload.kind
                : error,
          );
        await holding;
        controller.abort();
        const kind = await settled;
        const heldAborted = heldSignal?.aborted;
        answerHeld();
        const probed = await probing[0]?.then(
          () => 'answered',
          () => 'abandoned',
        );
        expect({
          kind,
          heldAborted,
          probed,
          requests: normalize(requests),
          reports: mockReports,
        }).toEqual({
          kind: 'cancelled',
          heldAborted: true,
          probed: 'abandoned',
          requests: sent,
          // A caller's cancellation is not a Cloud failure.
          reports: [],
        });
      } finally {
        probe.mockRestore();
      }
    },
  );

  it('leaves the status unchanged when the flag refresh after an authenticated validate rejects', async () => {
    const service = getFeatureFlagService();
    const refresh = jest.spyOn(service, 'refreshContext');
    const stderr = jest
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);
    try {
      refresh.mockResolvedValue(service.getSnapshot());
      const refreshed = await validate({ apiKey: 'csk_manual_one' });
      refresh.mockRejectedValue(new Error('Flags are unavailable'));
      const failed = await validate({ apiKey: 'csk_manual_one' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(failed).toEqual(refreshed);
      expect(refresh).toHaveBeenCalledTimes(2);
      expect(settled()).toEqual([
        { result: { valid: true } },
        { result: { valid: true } },
      ]);
      const written = stderr.mock.calls.map(([chunk]) => String(chunk));
      expect(written.join('')).toContain('Flags are unavailable');
      expect(written.join('')).not.toContain('csk_manual_one');
    } finally {
      refresh.mockRestore();
      stderr.mockRestore();
    }
  });

  it('serves App Advisor through the same operation as the main process, with the same status', async () => {
    const { mainAdvisorCredentialActionHost } =
      await import('../app-advisor/advisor-credential-actions-host');
    const advisor = mainAdvisorCredentialActionHost({
      getMainWindow: () => null,
      revealOllamaSettings: () => Promise.resolve(),
    });
    const dispatch = jest.spyOn(credentialRuntime.dispatcher, 'instruction');
    try {
      const viaWindow = await validate({ apiKey: 'csk_manual_one' });
      const viaAdvisor = await advisor.validateCloudApiKey({
        apiKey: 'csk_manual_one',
      });
      expect(viaAdvisor).toEqual(viaWindow);
      expect(
        dispatch.mock.calls.map(([name, params, options]) => ({
          name,
          credentialKind: Reflect.get(params, 'credentialKind'),
          client: options.caller.clientInstanceId,
          grants: options.caller.grants,
        })),
      ).toEqual([
        {
          name: 'core.integration.credential.validate',
          credentialKind: 'canopyCloud.apiKey',
          client: 'electron-web-contents:1',
          grants: ['core.integration.write'],
        },
        {
          name: 'core.integration.credential.validate',
          credentialKind: 'canopyCloud.apiKey',
          client: 'electron-main-credential-validate',
          grants: ['core.integration.write'],
        },
      ]);
    } finally {
      dispatch.mockRestore();
    }
  });

  it('never returns, records or reports a key', async () => {
    mockReports.length = 0;
    accountRefusals.set('csk_down_secret', () =>
      Promise.resolve(new Response('Unavailable', { status: 503 })),
    );
    accountRefusals.set('csk_offline_secret', () =>
      Promise.reject(new TypeError('fetch failed')),
    );
    const outputs: unknown[] = [];
    for (const apiKey of [
      'csk_manual_one',
      'csk_rejected_secret',
      'csk_down_secret',
      'csk_offline_secret',
    ])
      outputs.push(await validate({ apiKey }));
    await saveCanopyCloudAccount(account('csk_manual_two'));
    outputs.push(await validate({}));
    // The typed rejections: an unconfigured Cloud given a key, and a
    // secure-storage failure reading the stored one.
    mockBaseUrlError = new Error('Cloud base URL is not configured.');
    outputs.push(await validate({ apiKey: 'csk_unconfigured_secret' }));
    mockBaseUrlError = null;
    invalidateCanopyCloudAccountCache();
    const decrypt = jest.spyOn(safeStorage, 'decryptString');
    decrypt.mockImplementation(() => {
      throw Object.assign(new Error('Secure storage is locked'), {
        secureStorageFailure: {
          version: 1,
          code: 'SECURE_STORAGE_READ_UNAVAILABLE',
          operation: 'read',
          state: 'locked',
          backend: null,
          retryable: true,
        },
      });
    });
    try {
      outputs.push(await validate({}));
    } finally {
      decrypt.mockImplementation(unseal);
      invalidateCanopyCloudAccountCache();
    }
    expect(credentialRuntime.validations).toHaveLength(7);
    expect(
      credentialRuntime.rejections.map((error) =>
        error instanceof CanopyOperationError ? error.payload.kind : error,
      ),
    ).toEqual(['capability_unavailable', 'unavailable']);
    expect(mockReports.length).toBeGreaterThan(0);
    for (const evidence of [
      outputs,
      credentialRuntime.validations,
      credentialRuntime.rejections,
      mockReports,
    ])
      for (const key of [
        'csk_manual_one',
        'csk_manual_two',
        'csk_rejected_secret',
        'csk_down_secret',
        'csk_offline_secret',
        'csk_unconfigured_secret',
      ])
        expect(secretPaths(evidence, key)).toEqual([]);
  });
});

describe('daemon account provisioning from the app sign-in (CAN-9094)', () => {
  const endpoint = {
    baseUrl: 'https://cloud.example.test',
    wellKnownNamespace: 'canopy',
    apiNamespace: 'desktop-app',
  };
  const endpointAuthority = cloudAccountEndpointAuthority(endpoint);
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'desktop',
    authorityId: 'authority-1',
    interfaceKind: 'desktop',
    grants: [
      'core.integration.read',
      'core.integration.write',
      CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
    ],
  };
  const otherClient: CanopyCallerDescriptor = {
    ...caller,
    clientInstanceId: 'another-client',
  };
  const signedIn = (apiKey: string): { apiKey: string } =>
    Object.assign(
      { apiKey },
      {
        organizationAccessLossState: { version: 1, pending: [] },
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: 'now',
      },
    );
  /** An entry as another client sends it. */
  const wire = (entry: { apiKey: string }): Record<string, CanopyJsonValue> => {
    const parsed = CloudAccountEntryJsonSchema.parse(
      JSON.parse(JSON.stringify(entry)),
    );
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Expected an account fixture object.');
    return parsed;
  };

  /** The daemon's real account authority and module, with its Cloud offline. */
  async function daemonAccount(): Promise<{
    readonly session: DaemonCloudAccountSession;
    /** Every provision this app's route delivered, as the daemon received it. */
    readonly sent: CoreCloudAccountProvisionParams[];
    held(): Promise<string | null>;
    provisionElsewhere(entry: { apiKey: string } | null): Promise<void>;
    recover(): void;
    stop(): Promise<void>;
  }> {
    const memory = createMemoryVaultRepository();
    const services = createDaemonCloudAccountServices({
      repository: () => Promise.resolve(memory.repository),
      writer: () => Promise.resolve(memory.writer(CLOUD_ACCOUNT_VAULT_FAMILY)),
      cloud: endpoint,
      fetch: () => Promise.resolve(new Response(null, { status: 503 })),
    });
    const graph = createRuntimeProfileGraph({
      profile: 'core',
      modules: [services.module],
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
      phaseDeadlineMs: 1000,
      shutdownTimeoutMs: 50,
    });
    await graph.start();
    const custody = async (
      by: CanopyCallerDescriptor,
    ): Promise<CloudAccountCustodyView> =>
      CloudAccountCustodyViewSchema.parse(
        await graph.dispatcher.query(
          'core.integration.cloudAccount.custody.get',
          { endpointAuthority },
          { caller: by },
        ),
      );
    const provision = async (
      params: CoreCloudAccountProvisionParams,
      by: CanopyCallerDescriptor,
    ): Promise<CoreCloudAccountProvisionResult> =>
      CoreCloudAccountProvisionResultSchema.parse(
        await graph.dispatcher.instruction(
          'core.integration.cloudAccount.provision',
          params,
          { caller: by },
        ),
      );
    const sent: CoreCloudAccountProvisionParams[] = [];
    const signal = new AbortController().signal;
    let recoveries = 1;
    const lease: { state: string; lease: { leaseId: string } } = {
      state: 'active',
      lease: { leaseId: 'lease-1' },
    };
    const client: DaemonCloudAccountClient = {
      signal,
      query: () => custody(caller),
      instruction: (_name, params) => {
        sent.push(params);
        return provision(params, caller);
      },
    };
    return {
      session: { signal, client, lease },
      sent,
      held: async () => {
        const read = await services.authority.read();
        return read.kind === 'ok' ? (read.record?.apiKey ?? null) : null;
      },
      provisionElsewhere: async (entry) => {
        const view = await custody(otherClient);
        await provision(
          {
            endpointAuthority,
            entry: entry && wire(entry),
            expectedCredentialDigest: view.credentialDigest,
            expectedCredentialGeneration: view.credentialGeneration ?? 0,
          },
          otherClient,
        );
      },
      recover: () => {
        recoveries += 1;
        lease.lease = { leaseId: `lease-${recoveries}` };
      },
      stop: async () => {
        await graph.shutdown('test');
        await services.dispose();
      },
    };
  }

  it('sends a numeric fence with every provision, so the daemon never answers fenceRequired', async () => {
    let current: { apiKey: string } | null = signedIn('csk-one');
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(current),
    });
    const daemon = await daemonAccount();
    try {
      // A daemon that never held an account, then a replacement.
      route.observe(daemon.session);
      await route.idle();
      current = signedIn('csk-two');
      route.changed(current);
      await route.idle();
      // Another client changed it; the recovered lease reconciles.
      await daemon.provisionElsewhere(signedIn('csk-from-cli'));
      daemon.recover();
      route.observe(daemon.session);
      await route.idle();
      // Sign-out clears with a fence too.
      current = null;
      route.changed(null);
      await route.idle();
      for (const params of daemon.sent)
        expect(params.expectedCredentialGeneration).toEqual(expect.any(Number));
      expect(daemon.sent.map((params) => params.entry === null)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      expect(await daemon.held()).toBeNull();
      expect(route.provisioned()).toBe(false);
    } finally {
      await daemon.stop();
    }
  });
});
