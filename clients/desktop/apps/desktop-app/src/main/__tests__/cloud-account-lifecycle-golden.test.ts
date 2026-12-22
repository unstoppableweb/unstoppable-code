import { createHash } from 'node:crypto';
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
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { safeStorage } from 'electron';
import { dirname, basename, join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { BRAND } from '@canopy/brand/current';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as CloudConfig from '../canopy-cloud/config';
import type * as SkillCatalogRoute from '../lib/daemon-skill-catalog-route';
import type * as CloudEndpointRoute from '../canopy-cloud/daemon-cloud-endpoint-route';
import type * as CloudSignInRoute from '../canopy-cloud/daemon-cloud-sign-in-route';
import type * as CloudKeyValidateRoute from '../canopy-cloud/daemon-cloud-key-validate-route';
import type * as FolderInspection from '../lib/org-member-folder-inspection';
import type * as SettingsModule from '../ipc/settings';
import type * as DaemonConnection from '../canopy-runtime/electron-daemon-connection';
import type * as Instrumentation from '@canopy/desktop-instrumentation/node';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  createRuntimeProfileGraph,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CanopyClientError,
  type CanopyClientError as CanopyClientErrorType,
} from '@canopy/core-client';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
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
  type CoreCloudAccountSignInStepParams,
  CoreIntegrationCredentialValidateResultSchema,
} from '@canopy/protocol/canopy-core';
import { createElectronDaemonConnectionService } from '../canopy-runtime/electron-daemon-connection';
import {
  createCloudAccountOwnerClaim,
  createDaemonCloudAccountRoute,
  ensureCloudAccountPeerSession,
  resetCloudAccountPeerReattachForTests,
  type DaemonCloudAccountClient,
  type DaemonCloudAccountSession,
} from '../canopy-cloud/daemon-account-route';
import { getFeatureFlagService } from '../feature-flags';
import {
  getCanopyCloudAccountFilePath,
  getModelGatewayCredentialStorePath,
} from '../lib/paths';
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
import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import { z } from 'zod';
import { mintGuest } from '../canopy-cloud/guest-auth';
import { RemoteAccessStore } from '../remote-control/remote-access-store';
import {
  openDesktopCredentialRuntime,
  type DesktopCredentialRuntime,
} from './helpers/credential-validate-harness';
import { secretPaths } from './helpers/secret-evidence';
import {
  createOrgProjectCatalogService as createDaemonOrgProjectCatalog,
  type OrgProjectCatalogDeps,
  type OrgProjectCatalogService as DaemonOrgProjectCatalogService,
} from '@canopy/core-runtime/node/org-projects/catalog-service';
import type { OrgProjectCatalogService as MainOrgProjectCatalogService } from '../services/org-project-catalog-service';
import type * as RelationshipService from '../services/org-project-relationship-service';
import { GitRepositoryReadError } from '@canopy/core-runtime/node/git/repository-reads';
import {
  createOrgProjectLinksService,
  type OrgProjectLinksService,
  createW5OrgProjectLinksWorkspaces,
  readStrictOriginUrl,
  type OrgProjectLinksDeps,
} from '@canopy/core-runtime/node/org-projects/links-service';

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
// CAN-9905: core-daemon probes every Cloud key, candidate or stored. The
// route's attach, manifest, endpoint and deadline checks have their own golden
// (daemon-cost-read-route); here core-daemon's real credential validate module
// answers over the same fake Cloud, and the route's mapping of its answer is
// kept. A test may replace the daemon's answer.
let mockDaemonKeyAnswer:
  | ((expected: string, secret: string) => Promise<unknown>)
  | null = null;
jest.mock('../canopy-cloud/daemon-cloud-key-validate-route', () => ({
  ...jest.requireActual<typeof CloudKeyValidateRoute>(
    '../canopy-cloud/daemon-cloud-key-validate-route',
  ),
  validateCanopyCloudApiKeyInDaemon: (
    expected: string,
    secret: string,
    signal: AbortSignal,
  ): Promise<unknown> =>
    mockDaemonKeyAnswer
      ? mockDaemonKeyAnswer(expected, secret)
      : mockServeDaemonKeyValidate(expected, secret, signal),
}));
// CAN-9905: core-daemon makes every Cloud request of the sign-in. The route's
// attach, trust, manifest and endpoint guards have their own golden
// (daemon-cost-read-route); here core-daemon's real sign-in module takes each
// step over the same fake Cloud, keeping its attempts and pending second
// factor across a test's steps as one daemon does. A test may replace it.
let mockDaemonSignInStep:
  | ((params: CoreCloudAccountSignInStepParams) => Promise<unknown>)
  | null = null;
jest.mock('../canopy-cloud/daemon-cloud-sign-in-route', () => ({
  ...jest.requireActual<typeof CloudSignInRoute>(
    '../canopy-cloud/daemon-cloud-sign-in-route',
  ),
  runCloudSignInStepInDaemon: (
    params: CoreCloudAccountSignInStepParams,
    signal?: AbortSignal,
  ): Promise<unknown> =>
    mockDaemonSignInStep
      ? mockDaemonSignInStep(params)
      : mockServeDaemonSignInStep(params, signal),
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
jest.mock('@canopy/desktop-instrumentation/node', () => ({
  ...jest.requireActual<typeof Instrumentation>(
    '@canopy/desktop-instrumentation/node',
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
/** In-app sign-in (CAN-10018): what the desktop registered and sent. */
let signInOptions: (() => Response) | null = null;
let flowStartUrl: string | null = null;
const flowBodies: Record<string, unknown>[] = [];
const directBodies: Array<{ path: string; body: Record<string, unknown> }> = [];
const tokenBodies: Record<string, unknown>[] = [];
let directStep: ((path: string) => Response) | null = null;
function jsonBody(init: RequestInit | undefined): Record<string, unknown> {
  if (typeof init?.body !== 'string') return {};
  const parsed: unknown = JSON.parse(init.body);
  return typeof parsed === 'object' && parsed !== null ? { ...parsed } : {};
}
function bearer(init: RequestInit | undefined): string | undefined {
  const headers = new Headers(init?.headers);
  const value = headers.get('authorization');
  return value?.replace(/^Bearer\s+/i, '');
}
/** Each sign-in step core-daemon took, by action, as the daemon received it. */
const daemonSignInSteps: string[] = [];
let mockSignInDaemon: CoreIntegrationDispatcherLike | null = null;
interface CoreIntegrationDispatcherLike {
  instruction(
    name: 'core.integration.cloudAccount.signIn.step',
    params: CoreCloudAccountSignInStepParams,
    options: { caller: CanopyCallerDescriptor; signal?: AbortSignal },
  ): Promise<unknown>;
}
/** core-daemon's sign-in module, as daemon.ts composes it, one per test. */
async function mockServeDaemonSignInStep(
  params: CoreCloudAccountSignInStepParams,
  signal?: AbortSignal,
): Promise<unknown> {
  // No configured Cloud: main's own error, as the route throws it first.
  jest
    .requireMock<typeof CloudConfig>('../canopy-cloud/config')
    .getCanopyCloudBaseUrl();
  daemonSignInSteps.push(params.action);
  if (!mockSignInDaemon) {
    const [{ createDaemonCloudAccountSignIn }, { createDaemonEgressPolicy }] =
      await Promise.all([
        import('../../../../core-daemon/src/cloud-account-sign-in'),
        import('../../../../core-daemon/src/egress-policy'),
      ]);
    const module = createDaemonCloudAccountSignIn({
      cloud: {
        baseUrl: BASE,
        wellKnownNamespace: BRAND.web.wellKnownNamespace,
        apiNamespace: BRAND.web.apiNamespace,
      },
      dataRoot: tmpdir(),
      egressPolicy: createDaemonEgressPolicy('default'),
      send: (input, init) => globalThis.fetch(input, init),
    });
    mockSignInDaemon = createCanopyDispatcher({
      profile: 'core',
      definitions: module.definitions,
      handlers: module.handlers,
    });
  }
  return mockSignInDaemon.instruction(
    'core.integration.cloudAccount.signIn.step',
    params,
    {
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:cloud-sign-in',
        authorityId: 'local-desktop',
        interfaceKind: 'desktop',
        grants: [
          'core.integration.read',
          'core.integration.write',
          CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
        ],
      },
      ...(signal ? { signal } : {}),
    },
  );
}
/** Daemon key checks this test file served, as the daemon received them. */
const daemonKeyChecks: string[] = [];
/** core-daemon's credential validate module, as daemon.ts composes it. */
async function mockServeDaemonKeyValidate(
  expected: string,
  secret: string,
  signal: AbortSignal,
): Promise<unknown> {
  daemonKeyChecks.push(keyLabel(secret));
  const [
    { createDaemonIntegrationCredentialValidate },
    { createDaemonEgressPolicy },
  ] = await Promise.all([
    import('../../../../core-daemon/src/integration-credential-validate'),
    import('../../../../core-daemon/src/egress-policy'),
  ]);
  const module = createDaemonIntegrationCredentialValidate({
    dataRoot: tmpdir(),
    egressPolicy: createDaemonEgressPolicy('default'),
    cloud: {
      baseUrl: expected.replace(/\/+$/, ''),
      wellKnownNamespace: BRAND.web.wellKnownNamespace,
      apiNamespace: BRAND.web.apiNamespace,
    },
    cloudDisplayName: `${BRAND.displayName} Cloud`,
    send: (input, init) => globalThis.fetch(input, init),
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions: module.definitions,
    handlers: module.handlers,
  });
  try {
    const verdict = CoreIntegrationCredentialValidateResultSchema.parse(
      await dispatcher.instruction(
        'core.integration.credential.validate',
        {
          credentialKind: 'canopyCloud.apiKey',
          secret,
          includeCloudStatus: true,
        },
        {
          caller: {
            principalId: 'local-desktop-user',
            clientInstanceId: 'electron-main:cloud-key-validate',
            authorityId: 'local-desktop',
            interfaceKind: 'desktop',
            grants: ['core.integration.read', 'core.integration.write'],
          },
          signal,
        },
      ),
    );
    const { cloudStatus } = verdict;
    // As the route maps it (daemon-cloud-key-validate-route.ts).
    return cloudStatus && (!verdict.valid || cloudStatus.snapshot)
      ? { ...verdict, cloudStatus }
      : { unavailable: 'no_status' };
  } catch (error) {
    signal.throwIfAborted();
    return { unavailable: 'daemon_unavailable', error };
  }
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
  if (url.pathname === '/api/v1/desktop-auth/options') {
    return Promise.resolve(
      signInOptions
        ? signInOptions()
        : new Response('Not found', { status: 404 }),
    );
  }
  if (url.pathname === '/api/v1/desktop-auth/flows' && method === 'POST') {
    flowBodies.push(jsonBody(init));
    return Promise.resolve(
      Response.json({
        startUrl:
          flowStartUrl ?? `${BASE}/api/v1/desktop-auth/flows/start?flow=f1`,
        flowId: 'f1',
        expiresAt: '2026-12-11T00:10:00.000Z',
      }),
    );
  }
  if (url.pathname.startsWith('/api/v1/desktop-auth/') && method === 'POST') {
    const path = url.pathname.slice('/api/v1/desktop-auth/'.length);
    directBodies.push({ path, body: jsonBody(init) });
    return Promise.resolve(
      directStep
        ? directStep(path)
        : Response.json({ error: 'failed' }, { status: 400 }),
    );
  }
  if (url.pathname === `${API}/desktop-auth/token` && method === 'POST') {
    tokenBodies.push(jsonBody(init));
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
  // The isolateModules blocks below need isolated host state, but share the
  // real protocol catalog so each block doesn't retain another copy of its
  // schemas (about 500 MB each) until the file ends (CAN-9907).
  const protocol = jest.requireActual<object>('@canopy/protocol/canopy-core');
  const protocolCore = jest.requireActual<object>(
    '@canopy/protocol/canopy-core/core',
  );
  jest.doMock('@canopy/protocol/canopy-core', () => protocol);
  jest.doMock('@canopy/protocol/canopy-core/core', () => protocolCore);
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
  signInOptions = null;
  flowStartUrl = null;
  flowBodies.length = 0;
  directBodies.length = 0;
  tokenBodies.length = 0;
  directStep = null;
  mockDaemonKeyAnswer = null;
  daemonKeyChecks.length = 0;
  mockDaemonSignInStep = null;
  mockSignInDaemon = null;
  daemonSignInSteps.length = 0;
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
    accessLossProcessed: [...accessLossProcessed],
  });
}

function resetTrace(): void {
  requests.length = 0;
  changes.length = 0;
  enforcedApplications.length = 0;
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
    // The first save creates secure storage, which the daemon's vault opens
    // only when it is private: a broad mode kept the vault closed for good.
    expect(
      statSync(dirname(getCanopyCloudAccountFilePath())).mode & 0o777,
    ).toBe(0o700);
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

describe('in-app sign-in (CAN-10018)', () => {
  const OPTIONS = {
    version: 1,
    providers: ['google', 'github'],
    emailPassword: true,
    signUpClosed: false,
  };

  /** The loopback the desktop registered for the latest flow. */
  function registeredCallback(query: Record<string, string>): Promise<number> {
    const body = flowBodies.at(-1) ?? {};
    const redirect = new URL(String(body.redirectUri));
    redirect.searchParams.set('state', String(body.state));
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

  function verifierMatches(body: Record<string, unknown>): boolean {
    const challenge = flowBodies.at(-1)?.codeChallenge;
    return (
      typeof body.codeVerifier === 'string' &&
      createHash('sha256').update(body.codeVerifier).digest('base64url') ===
        challenge
    );
  }

  it('offers the server methods, and the browser login when the server has none', async () => {
    // Main's own read: what Settings answers when the route is off or the
    // daemon is built for another Cloud (CAN-9905).
    const { getCanopyCloudSignInMethodsForWindow } =
      await import('../ipc/settings');
    expect(await getCanopyCloudSignInMethodsForWindow()).toEqual({
      kind: 'legacy',
    });
    signInOptions = (): Response => Response.json(OPTIONS);
    expect(await getCanopyCloudSignInMethodsForWindow()).toEqual({
      kind: 'direct',
      options: OPTIONS,
    });
    // Settings' channel itself asks core-daemon: its daemon answer, main's
    // read for another Cloud and its outage answer are in the CAN-9905
    // describe, over the real cloudAccount module.
  });

  it('registers the flow before the browser opens, goes straight to the provider and stores the account', async () => {
    await mintGuest();
    resetTrace();
    const callbacks: Promise<number>[] = [];
    onBrowserOpen = (): void => {
      callbacks.push(registeredCallback({ code: 'auth-code' }));
    };
    const result = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'provider',
      provider: 'google',
    });
    await Promise.all(callbacks);
    // The browser opened only this server's single-use start page, never the
    // website consent page or a link carrying the verifier or guest ticket.
    expect(browserOpens).toEqual([
      `${BASE}/api/v1/desktop-auth/flows/start?flow=f1`,
    ]);
    const registered = flowBodies[0] ?? {};
    expect(registered).toMatchObject({
      provider: 'google',
      codeChallengeMethod: 'S256',
      guestLinkTicket: 'glt_ticket',
    });
    expect(String(registered.redirectUri)).toMatch(
      /^http:\/\/127\.0\.0\.1:\d+\/desktop-connect$/,
    );
    expect(tokenBodies[0]).toMatchObject({
      code: 'auth-code',
      redirectUri: registered.redirectUri,
    });
    expect(verifierMatches(tokenBodies[0] ?? {})).toBe(true);
    expect(JSON.stringify(result)).not.toContain('csk_oauth_one');
    expect(normalize(result)).toMatchObject({
      outcome: 'signed_in',
      status: { authenticated: true },
      account: { hasApiKey: true, authMode: 'oauth' },
    });
  });

  it('refuses a start page on another origin and opens nothing', async () => {
    flowStartUrl =
      'https://elsewhere.example.test/api/v1/desktop-auth/flows/start?flow=f1';
    const outcome = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'provider',
      provider: 'google',
    }).then(
      () => 'resolved',
      () => 'rejected',
    );
    expect(outcome).toBe('rejected');
    expect(browserOpens).toEqual([]);
    expect(normalize(await publicState())).toMatchObject({ hasApiKey: false });
  });

  it('reports a server refusal without storing anything', async () => {
    onBrowserOpen = (): void => {
      void registeredCallback({ error: 'account_pending' });
    };
    const result = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'provider',
      provider: 'github',
    });
    expect(result).toEqual({ outcome: 'refused', error: 'account_pending' });
    expect(tokenBodies).toEqual([]);
    expect(normalize(await publicState())).toMatchObject({ hasApiKey: false });
  });

  it('finishes a second factor in the app with the verifier kept on core-daemon', async () => {
    onBrowserOpen = (): void => {
      void registeredCallback({ two_factor_challenge: 'challenge-1' });
    };
    const first = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'provider',
      provider: 'google',
    });
    expect(first).toEqual({ outcome: 'two_factor_required' });
    expect(tokenBodies).toEqual([]);

    directStep = (path): Response => {
      const body = directBodies.at(-1)?.body ?? {};
      if (path !== 'two-factor') return Response.json({ error: 'failed' });
      if (body.challenge !== 'challenge-1' || !verifierMatches(body)) {
        return Response.json({ error: 'flow_expired' }, { status: 400 });
      }
      return body.code === '123456'
        ? Response.json({ result: 'code', code: 'auth-code' })
        : Response.json({ error: 'invalid_code' }, { status: 400 });
    };
    const wrong = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'two-factor',
      code: '000000',
    });
    expect(wrong).toEqual({ outcome: 'refused', error: 'invalid_code' });
    const verified = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'two-factor',
      code: '123456',
    });
    expect(normalize(verified)).toMatchObject({
      outcome: 'signed_in',
      account: { hasApiKey: true },
    });
    expect(tokenBodies[0]).toMatchObject({
      redirectUri: flowBodies[0]?.redirectUri,
    });
    // The challenge is spent once a code is issued.
    expect(
      await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
        method: 'two-factor',
        code: '123456',
      }),
    ).toEqual({ outcome: 'refused', error: 'flow_expired' });
  });

  it('ends a waiting second factor on cancel', async () => {
    onBrowserOpen = (): void => {
      void registeredCallback({ two_factor_challenge: 'challenge-2' });
    };
    await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'provider',
      provider: 'google',
    });
    directStep = (): Response => Response.json({ result: 'ok' });
    await invoke(IPC_CHANNELS.settingsCancelCanopyCloudOAuthLogin);
    expect(
      await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
        method: 'two-factor',
        code: '123456',
      }),
    ).toEqual({ outcome: 'refused', error: 'flow_expired' });
    // The server is told to drop the waiting factor, proven by the verifier,
    // and no factor is ever sent for it.
    await new Promise((resolve) => setImmediate(resolve));
    const cancel = directBodies.find((entry) => entry.path === 'flows/cancel');
    expect(cancel?.body.challenge).toBe('challenge-2');
    expect(verifierMatches(cancel?.body ?? {})).toBe(true);
    expect(directBodies.some((entry) => entry.path === 'two-factor')).toBe(
      false,
    );
  });

  it('signs in with email and password over a direct code bound to this desktop', async () => {
    directStep = (path): Response => {
      const body = directBodies.at(-1)?.body ?? {};
      if (path === 'email/sign-in' && body.password === 'right-password') {
        return Response.json({ result: 'code', code: 'email-code' });
      }
      if (path === 'email/sign-in') {
        return Response.json({ error: 'invalid_credentials' }, { status: 401 });
      }
      return Response.json({ error: 'failed' }, { status: 400 });
    };
    const wrong = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'email-sign-in',
      email: 'person@example.test',
      password: 'wrong-password',
    });
    expect(wrong).toEqual({ outcome: 'refused', error: 'invalid_credentials' });
    const result = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'email-sign-in',
      email: 'person@example.test',
      password: 'right-password',
    });
    expect(normalize(result)).toMatchObject({
      outcome: 'signed_in',
      account: { hasApiKey: true },
    });
    const signIn = directBodies.at(-1)?.body ?? {};
    expect(signIn.codeChallengeMethod).toBe('S256');
    expect(signIn).not.toHaveProperty('codeVerifier');
    const exchange = tokenBodies[0] ?? {};
    expect(exchange).toMatchObject({
      code: 'email-code',
      redirectUri: 'urn:x-desktop-auth:direct',
    });
    expect(
      createHash('sha256')
        .update(String(exchange.codeVerifier))
        .digest('base64url'),
    ).toBe(signIn.codeChallenge);
    expect(browserOpens).toEqual([]);
  });

  it('keeps each second factor on core-daemon by its id, so ending an abandoned one never ends a newer one (CAN-9905)', async () => {
    let issued = 0;
    directStep = (path): Response => {
      const body = directBodies.at(-1)?.body ?? {};
      if (path === 'email/sign-in') {
        issued += 1;
        return Response.json({
          result: 'two_factor_required',
          challenge: `challenge-${String(issued)}`,
        });
      }
      if (path === 'two-factor')
        return body.challenge === 'challenge-2' && body.code === '123456'
          ? Response.json({ result: 'code', code: 'auth-code' })
          : Response.json({ error: 'flow_expired' }, { status: 400 });
      return Response.json({ result: 'ok' });
    };
    const client = {
      name: 'Desktop',
      deviceId: 'device-1',
      version: null,
      hostname: null,
    };
    const signIn = (n: number): Promise<unknown> =>
      mockServeDaemonSignInStep({
        action: 'email',
        state: `state-${String(n)}-0123456789abcdef`,
        correlationId: `${String(n)}123456789abcdef`,
        request: {
          method: 'email-sign-in',
          email: 'person@example.test',
          password: 'pw',
        },
        client,
      });
    const first = (await signIn(1)) as { challengeId: string };
    const second = (await signIn(2)) as { challengeId: string };
    expect(first.challengeId).not.toBe(second.challengeId);
    // The abandoned first step is ended by its id; the second survives.
    await mockServeDaemonSignInStep({
      action: 'two-factor.cancel',
      challengeId: first.challengeId,
    });
    const cancels = directBodies.filter(
      (entry) => entry.path === 'flows/cancel',
    );
    expect(cancels.map((entry) => entry.body.challenge)).toEqual([
      'challenge-1',
    ]);
    expect(typeof cancels[0]?.body.codeVerifier).toBe('string');
    expect(
      await mockServeDaemonSignInStep({
        action: 'two-factor',
        challengeId: second.challengeId,
        code: '123456',
      }),
    ).toMatchObject({ outcome: 'signed_in' });
    // A spent or ended id redeems nothing.
    for (const challengeId of [first.challengeId, second.challengeId])
      expect(
        await mockServeDaemonSignInStep({
          action: 'two-factor',
          challengeId,
          code: '123456',
        }),
      ).toEqual({ outcome: 'refused', error: 'flow_expired' });
  });

  it('takes every step on core-daemon, and fails one it cannot take without a request from main (CAN-9905)', async () => {
    directStep = (path): Response =>
      path === 'email/sign-in'
        ? Response.json({ result: 'code', code: 'email-code' })
        : Response.json({ error: 'failed' }, { status: 400 });
    await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'email-sign-in',
      email: 'person@example.test',
      password: 'right-password',
    });
    expect(daemonSignInSteps).toEqual(['email']);
    await clearCanopyCloudAccount();
    resetTrace();
    requests.length = 0;
    const { DaemonCloudSignInUnavailableError } = jest.requireActual<
      typeof CloudSignInRoute
    >('../canopy-cloud/daemon-cloud-sign-in-route');
    mockDaemonSignInStep = (): Promise<never> =>
      Promise.reject(new DaemonCloudSignInUnavailableError('route_off'));
    const outcomes: string[] = [];
    for (const step of [
      { method: 'email-sign-in', email: 'a@example.test', password: 'pw' },
      { method: 'email-request-reset', email: 'a@example.test' },
      { method: 'provider', provider: 'google' },
    ]) {
      outcomes.push(
        await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, step).then(
          () => 'resolved',
          (error: unknown) =>
            error instanceof Error ? unbrand(error.message) : String(error),
        ),
      );
    }
    const unavailable =
      "The background service is unavailable, so you couldn't log in to <Brand> Cloud. Try again.";
    expect(outcomes).toEqual([unavailable, unavailable, unavailable]);
    // Main sent nothing to the Cloud and opened no browser.
    expect(requests).toEqual([]);
    expect(browserOpens).toEqual([]);
    expect(normalize(await publicState())).toMatchObject({ hasApiKey: false });
  });

  it('refuses a malformed step before any request', async () => {
    const outcome = await invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, {
      method: 'provider',
      provider: 'apple',
    }).then(
      () => 'resolved',
      () => 'rejected',
    );
    expect(outcome).toBe('rejected');
    expect(flowBodies).toEqual([]);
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
    const pass = passes();
    const stop = startModelGatewayStaleKeyCleanup({
      onPassSettled: pass.onPassSettled,
    });
    try {
      await pass.settled(1);
      await pass.refreshAs(gatewayFields('off'));
      expect(await storedKey()).toBe('gateway-key');

      await pass.refreshAs(gatewayFields('removed'));
      expect(await storedKey()).toBeNull();
    } finally {
      stop();
    }
  });

  // CAN-10012: an owner with a default and a second Personal gateway.
  const DEFAULT_ID = '44444444-4444-4444-8444-444444444444';
  const SECOND_ID = '55555555-5555-4555-8555-555555555555';
  const SECOND_URL = 'https://second.example.test';
  const route = (gatewayId: string, baseUrl: string): object => ({
    organizationId: PERSONAL,
    kind: 'model-gateway',
    gatewayId,
    baseUrl,
    models: [],
    enforced: false,
    promptCachePassthrough: true,
  });
  /** The switched-on Personal gateways, the default first. */
  const listing = (
    gateways: readonly (readonly [string, string])[],
    organizations: readonly string[] = [ORG_A, ORG_B],
  ): FakeAccount => ({
    id: 'account-one',
    organizations,
    extra: {
      capabilities: [...CAPABILITIES, AI_GATEWAY_LIST_CAPABILITY],
      personalOrganizationId: PERSONAL,
      personalModelGateway: route(...gateways[0]),
      personalModelGateways: gateways.map((gateway) => route(...gateway)),
      personalModelGatewayConfig: {
        organizationId: PERSONAL,
        enabled: true,
        baseUrl: gateways[0][1],
      },
      organizationModelGatewayConfigs: [],
    },
  });
  const listed = (
    secondOn: boolean,
    organizations?: readonly string[],
  ): FakeAccount =>
    listing(
      [
        [DEFAULT_ID, GATEWAY_URL],
        ...(secondOn ? [[SECOND_ID, SECOND_URL] as const] : []),
      ],
      organizations,
    );
  const secondKey = async (): Promise<string | null> =>
    (await loadModelGatewayCredential(PERSONAL, SECOND_URL, SECOND_ID))
      ?.apiKey ?? null;
  /** Signs in with both gateways on, each holding its own key. */
  async function saveBothKeys(): Promise<void> {
    await saveCanopyCloudAccount(OAUTH_ENTRY);
    accountOverrides.set('csk_oauth_one', listed(true));
    await invoke(IPC_CHANNELS.settingsRefreshCanopyCloudEnforcedSettings);
    await saveModelGatewayCredential({
      organizationId: PERSONAL,
      apiKey: 'default-key',
      baseUrlAtSave: GATEWAY_URL,
      gatewayId: DEFAULT_ID,
    });
    await saveModelGatewayCredential({
      organizationId: PERSONAL,
      apiKey: 'second-key',
      baseUrlAtSave: SECOND_URL,
      gatewayId: SECOND_ID,
    });
  }
  /**
   * Counts the cleanup's settled passes. Passes run one at a time, so once
   * the pass an account change starts has settled, so has its work.
   */
  function passes(): {
    readonly onPassSettled: () => void;
    settled(count: number): Promise<void>;
    refreshAs(account: FakeAccount): Promise<void>;
  } {
    let count = 0;
    const settled = async (target: number): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (count < target && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 10));
      expect(count).toBeGreaterThanOrEqual(target);
    };
    return {
      onPassSettled: () => {
        count += 1;
      },
      settled,
      refreshAs: async (account) => {
        const target = count + 1;
        accountOverrides.set('csk_oauth_one', account);
        await invoke(IPC_CHANNELS.settingsRefreshCanopyCloudEnforcedSettings);
        await settled(target);
      },
    };
  }

  // The account lists only switched-on Personal gateways, so a gateway that
  // leaves it is checked against the owner's list before its key goes;
  // another gateway's key at the same owner stays.
  it("deletes a removed Personal gateway's own key once the owner's list confirms it, and keeps it while the gateway is only off", async () => {
    let stillListed = true;
    const listReads: string[] = [];
    await saveBothKeys();
    const pass = passes();
    const stop = startModelGatewayStaleKeyCleanup({
      readPersonalGatewayList: (accountId) => {
        listReads.push(accountId);
        return Promise.resolve({
          organizationId: PERSONAL,
          gateways: [
            { gatewayId: DEFAULT_ID, baseUrl: GATEWAY_URL },
            ...(stillListed
              ? [{ gatewayId: SECOND_ID, baseUrl: SECOND_URL }]
              : []),
          ],
        });
      },
      onPassSettled: pass.onPassSettled,
    });
    try {
      await pass.settled(1);
      // Switched off: gone from the account, still in the owner's list.
      await pass.refreshAs(listed(false));
      // One read of the owner's list for the pass.
      expect(listReads).toEqual(['account-one']);
      expect(await secondKey()).toBe('second-key');

      // Another account change while it stays off reads the list no more.
      await pass.refreshAs(listed(false, [ORG_A]));
      expect(listReads).toEqual(['account-one']);

      // Removed: back on, then gone from the account and the owner's list.
      await pass.refreshAs(listed(true));
      stillListed = false;
      await pass.refreshAs(listed(false));
      expect(await secondKey()).toBeNull();
      expect(
        (await loadModelGatewayCredential(PERSONAL, GATEWAY_URL, DEFAULT_ID))
          ?.apiKey,
      ).toBe('default-key');
    } finally {
      stop();
    }
  });

  // CAN-10041: a list from another Personal organization says nothing of
  // the gateway, so the key stays without the gateway being remembered as
  // off: once the owner's own list shows it removed, its key goes.
  it("keeps a key when the owner's list is another organization's, without remembering the gateway as off", async () => {
    let listOrganizationId = '66666666-6666-4666-8666-666666666666';
    const listReads: string[] = [];
    await saveBothKeys();
    const pass = passes();
    const stop = startModelGatewayStaleKeyCleanup({
      readPersonalGatewayList: (accountId) => {
        listReads.push(accountId);
        return Promise.resolve({
          organizationId: listOrganizationId,
          gateways: [{ gatewayId: DEFAULT_ID, baseUrl: GATEWAY_URL }],
        });
      },
      onPassSettled: pass.onPassSettled,
    });
    try {
      await pass.settled(1);
      await pass.refreshAs(listed(false));
      expect(listReads).toEqual(['account-one']);
      expect(await secondKey()).toBe('second-key');

      // The owner's own list, without the gateway: the next pass asks again.
      listOrganizationId = PERSONAL;
      await pass.refreshAs(listed(false, [ORG_A]));
      expect(listReads).toEqual(['account-one', 'account-one']);
      expect(await secondKey()).toBeNull();
      expect(
        (await loadModelGatewayCredential(PERSONAL, GATEWAY_URL, DEFAULT_ID))
          ?.apiKey,
      ).toBe('default-key');
    } finally {
      stop();
    }
  });

  // CAN-10041: the claim also runs against the account a change brings, so
  // a gateway made the default elsewhere has its key in the legacy slot
  // older builds read, and the old default's key moves to its own slot.
  it('files the keys by the new default after another device changes it', async () => {
    await saveBothKeys();
    const sorted = (entries: unknown[][]): unknown[][] =>
      entries.sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right)),
      );
    /** The slots of the records that name their gateway, and that gateway. */
    const slots = (): unknown[][] =>
      sorted(
        Object.entries(
          z
            .object({
              records: z.record(
                z.string(),
                z.object({ gatewayId: z.string().optional() }),
              ),
            })
            .parse(
              JSON.parse(
                readFileSync(getModelGatewayCredentialStorePath(), 'utf8'),
              ),
            ).records,
        )
          .filter(([, record]) => record.gatewayId !== undefined)
          .map(([slot, record]) => [
            z.array(z.string()).parse(JSON.parse(slot)),
            record.gatewayId,
          ]),
      );
    const legacySlot = ['account-one', PERSONAL];
    const ownSlot = (gatewayId: string): string[] => [
      'account-one',
      PERSONAL,
      'gateway',
      gatewayId,
    ];
    expect(slots()).toEqual(
      sorted([
        [legacySlot, DEFAULT_ID],
        [ownSlot(SECOND_ID), SECOND_ID],
      ]),
    );
    const pass = passes();
    const stop = startModelGatewayStaleKeyCleanup({
      readPersonalGatewayList: () =>
        Promise.resolve({
          organizationId: PERSONAL,
          gateways: [
            { gatewayId: SECOND_ID, baseUrl: SECOND_URL },
            { gatewayId: DEFAULT_ID, baseUrl: GATEWAY_URL },
          ],
        }),
      onPassSettled: pass.onPassSettled,
    });
    try {
      await pass.settled(1);
      await pass.refreshAs(
        listing([
          [SECOND_ID, SECOND_URL],
          [DEFAULT_ID, GATEWAY_URL],
        ]),
      );
      expect(slots()).toEqual(
        sorted([
          [legacySlot, SECOND_ID],
          [ownSlot(DEFAULT_ID), DEFAULT_ID],
        ]),
      );
      expect(await secondKey()).toBe('second-key');
      expect(
        (await loadModelGatewayCredential(PERSONAL, GATEWAY_URL, DEFAULT_ID))
          ?.apiKey,
      ).toBe('default-key');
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

  it('sends a blank or missing key without a secret, coerces any other value, and refuses an over-cap key without a request', async () => {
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
      error: string | null;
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
        // Revision 2: the daemon's fixed text for a refused keyed request.
        error: '<Brand> Cloud did not accept the API key (HTTP 401).',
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
    expect(overCap).toMatchObject({
      authenticated: false,
      error: `${BRAND.displayName} Cloud API key is too long.`,
    });
    // No key that long is valid: neither main nor the daemon sends it.
    expect(requests).toEqual([]);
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

  it('sends the stored key, like a candidate, only to core-daemon', async () => {
    await saveCanopyCloudAccount(account('csk_manual_one'));
    requests.length = 0;
    await validate({});
    await validate({ apiKey: 'csk_manual_two' });
    expect(daemonKeyChecks).toEqual(['<csk_manual_one>', '<csk_manual_two>']);
    // Every request is the daemon's: one discovery and one account read each.
    expect(normalize(requests)).toEqual([
      'GET /.well-known/<brand> auth=none',
      'GET /api/v1/<brand-api>/account auth=<csk_manual_one>',
      'GET /.well-known/<brand> auth=none',
      'GET /api/v1/<brand-api>/account auth=<csk_manual_two>',
    ]);
  });

  it('reports the check unavailable, and never probes in main, when core-daemon cannot answer', async () => {
    await saveCanopyCloudAccount(account('csk_manual_one'));
    const reasons: string[] = [];
    mockDaemonKeyAnswer = (_expected, secret): Promise<unknown> => {
      reasons.push(keyLabel(secret));
      return Promise.resolve({ unavailable: 'daemon_unavailable' });
    };
    requests.length = 0;
    credentialRuntime.validations.length = 0;
    const candidate = (await validate({ apiKey: 'csk_manual_two' })) as {
      authenticated: boolean;
      error: string;
    };
    const stored = (await validate({})) as {
      authenticated: boolean;
      error: string;
    };
    expect(reasons).toEqual(['<csk_manual_two>', '<csk_manual_one>']);
    for (const legacy of [candidate, stored]) {
      expect(normalize(legacy)).toEqual({
        authenticated: false,
        capabilities: [],
        missingCapabilities: [
          'pipelines-crud-v1',
          'account-v1',
          'organizations-v1',
          'teams-v1',
        ],
        account: null,
        organizations: [],
        teams: [],
        error:
          'The background service is unavailable, so the <Brand> Cloud API key could not be checked. Try again.',
      });
    }
    expect(settled()).toEqual([unreachable, unreachable]);
    expect(requests).toEqual([]);
    expect(JSON.stringify([candidate, stored])).not.toContain('csk_manual');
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
    // CAN-9905: main no longer probes a key, so it reports no probe.
    expect(mockReports).toEqual([]);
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
  /** A guest the desktop minted; only the desktop writes its own record. */
  const guest = (apiKey: string): { apiKey: string } =>
    Object.assign(signedIn(apiKey), {
      authMode: 'guest',
      credentialSource: 'guest',
    });
  /** A desktop OAuth sign-in, the only way the desktop store replaces a guest. */
  const oauth = (apiKey: string): { apiKey: string } =>
    Object.assign(signedIn(apiKey), {
      authMode: 'oauth',
      credentialSource: 'oauth_desktop',
    });
  /** An entry as another client sends it. */
  const wire = (entry: { apiKey: string }): Record<string, CanopyJsonValue> => {
    const parsed = CloudAccountEntryJsonSchema.parse(
      JSON.parse(JSON.stringify(entry)),
    );
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('Expected an account fixture object.');
    return parsed;
  };

  type MemoryVault = ReturnType<typeof createMemoryVaultRepository>;

  /**
   * The daemon's real account authority and module, with its Cloud offline.
   * `vault` is the data that outlives a daemon restart; `keyRefused` models a
   * Keychain that refuses this daemon build its vault key (CAN-10418): the
   * production vault then answers every read and put `blocked: locked`.
   */
  async function daemonAccount(
    from: {
      readonly vault?: MemoryVault;
      readonly keyRefused?: () => boolean;
    } = {},
  ): Promise<{
    readonly session: DaemonCloudAccountSession;
    /** Every provision this app's route delivered, as the daemon received it. */
    readonly sent: CoreCloudAccountProvisionParams[];
    /** The held key; throws unless custody reads, so a clear is a read null. */
    held(): Promise<string | null>;
    /** The held record's guest markers, as custody stores them. */
    heldKind(): Promise<{
      readonly authMode: string;
      readonly credentialSource: string;
    } | null>;
    provisionElsewhere(entry: { apiKey: string } | null): Promise<void>;
    recover(): void;
    /** While unreachable, this app's client rejects as a down daemon does. */
    reach(up: boolean): void;
    readonly vault: MemoryVault;
    stop(): Promise<void>;
  }> {
    const memory = from.vault ?? createMemoryVaultRepository();
    const refused = (): boolean => from.keyRefused?.() === true;
    const locked = { kind: 'blocked', reason: 'locked' } as const;
    const writer = memory.writer(CLOUD_ACCOUNT_VAULT_FAMILY);
    const services = createDaemonCloudAccountServices({
      repository: () =>
        Promise.resolve({
          ...memory.repository,
          get: (ref) =>
            refused() ? Promise.resolve(locked) : memory.repository.get(ref),
        }),
      writer: () =>
        Promise.resolve({
          ...writer,
          put: (request) =>
            refused() ? Promise.resolve(locked) : writer.put(request),
        }),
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
    let up = true;
    const unreachable = (): Promise<never> =>
      Promise.reject(new Error('The daemon is unreachable.'));
    const client: DaemonCloudAccountClient = {
      signal,
      query: () => (up ? custody(caller) : unreachable()),
      instruction: (_name, params) => {
        if (!up) return unreachable();
        sent.push(params);
        return provision(params, caller);
      },
    };
    return {
      session: { signal, client, lease },
      sent,
      held: async () => {
        const read = await services.authority.read();
        if (read.kind !== 'ok') throw new Error(`Custody is ${read.kind}.`);
        return read.record?.apiKey ?? null;
      },
      heldKind: async () => {
        const read = await services.authority.read();
        if (read.kind !== 'ok') throw new Error(`Custody is ${read.kind}.`);
        return read.record
          ? {
              authMode: read.record.authMode,
              credentialSource: read.record.credentialSource,
            }
          : null;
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
      reach: (next) => {
        up = next;
      },
      vault: memory,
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

  it('a sign-out while the daemon is unreachable reaches it on the next reach (CAN-10243)', async () => {
    let current: { apiKey: string } | null = signedIn('csk-one');
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(current),
    });
    const daemon = await daemonAccount();
    try {
      route.observe(daemon.session);
      await route.idle();
      expect(await daemon.held()).toBe('csk-one');
      // The desktop's own record clears first; the daemon can't be reached.
      daemon.reach(false);
      current = null;
      route.changed(null);
      await route.idle();
      expect(await daemon.held()).toBe('csk-one');
      // The next reach: a recovered lease observes and sends the fenced clear.
      daemon.reach(true);
      daemon.recover();
      route.observe(daemon.session);
      await route.idle();
      expect(await daemon.held()).toBeNull();
      expect(daemon.sent.at(-1)?.entry).toBeNull();
      expect(route.provisioned()).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it('a sign-out that quits before the daemon is reached clears it on the next launch (CAN-10243)', async () => {
    let current: { apiKey: string } | null = signedIn('csk-one');
    const launch = (): ReturnType<typeof createDaemonCloudAccountRoute> =>
      createDaemonCloudAccountRoute({
        endpointAuthority: () => endpointAuthority,
        selected: true,
        current: () => Promise.resolve(current),
      });
    const daemon = await daemonAccount();
    try {
      const first = launch();
      first.observe(daemon.session);
      await first.idle();
      daemon.reach(false);
      current = null;
      first.changed(null);
      await first.idle();
      // Quit: the first launch's route is gone with its unsent intent.
      expect(await daemon.held()).toBe('csk-one');
      daemon.reach(true);
      daemon.recover();
      const next = launch();
      next.observe(daemon.session);
      await next.idle();
      expect(await daemon.held()).toBeNull();
      expect(next.provisioned()).toBe(false);
    } finally {
      await daemon.stop();
    }
  });

  it('provisions a guest like any sign-in, and the OAuth sign-in or sign-out that replaces it on the desktop replaces it through the fence (CAN-10243)', async () => {
    // Only transitions the desktop store admits: a guest leaves by OAuth sign-in
    // (manual saves and plain clears answer guest-protected), then signs out.
    let current: { apiKey: string } | null = guest('csk-guest');
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(current),
    });
    const daemon = await daemonAccount();
    try {
      route.observe(daemon.session);
      await route.idle();
      expect(await daemon.held()).toBe('csk-guest');
      expect(await daemon.heldKind()).toEqual({
        authMode: 'guest',
        credentialSource: 'guest',
      });
      current = oauth('csk-oauth');
      route.changed(current);
      await route.idle();
      expect(await daemon.held()).toBe('csk-oauth');
      expect(await daemon.heldKind()).toEqual({
        authMode: 'oauth',
        credentialSource: 'oauth_desktop',
      });
      current = null;
      route.changed(null);
      await route.idle();
      expect(await daemon.held()).toBeNull();
      current = guest('csk-guest-two');
      route.changed(current);
      await route.idle();
      expect(await daemon.held()).toBe('csk-guest-two');
      expect(await daemon.heldKind()).toEqual({
        authMode: 'guest',
        credentialSource: 'guest',
      });
      // OAuth sign-in and sign-out while the daemon is unreachable: the held
      // guest is cleared on the next reach.
      daemon.reach(false);
      current = oauth('csk-oauth-two');
      route.changed(current);
      current = null;
      route.changed(null);
      await route.idle();
      expect(await daemon.held()).toBe('csk-guest-two');
      daemon.reach(true);
      daemon.recover();
      route.observe(daemon.session);
      await route.idle();
      expect(await daemon.held()).toBeNull();
      for (const params of daemon.sent)
        expect(params.expectedCredentialGeneration).toEqual(expect.any(Number));
    } finally {
      await daemon.stop();
    }
  });

  it('a restarted daemon serves the signed-in account again without a new sign-in, and an emptied one is re-provisioned on the first connection (CAN-10418)', async () => {
    const current = signedIn('csk-one');
    const launch = (): ReturnType<typeof createDaemonCloudAccountRoute> =>
      createDaemonCloudAccountRoute({
        endpointAuthority: () => endpointAuthority,
        selected: true,
        current: () => Promise.resolve(current),
      });
    const first = await daemonAccount();
    const firstLaunch = launch();
    firstLaunch.observe(first.session);
    await firstLaunch.idle();
    expect(await first.held()).toBe('csk-one');
    await first.stop();
    // Same build, same data: the next app launch hands the account over
    // again at the held fence, which keeps its generation.
    const restarted = await daemonAccount({ vault: first.vault });
    const emptied = await daemonAccount();
    try {
      const next = launch();
      next.observe(restarted.session);
      await next.idle();
      expect(
        restarted.sent.map((params) => params.expectedCredentialGeneration),
      ).toEqual([1]);
      expect(await restarted.held()).toBe('csk-one');
      expect(next.provisioned(restarted.session.client)).toBe(true);
      // A daemon that lost its account data gets the app's sign-in on its
      // first observation; nobody signs in again.
      next.observe(emptied.session);
      await next.idle();
      expect(emptied.sent).toHaveLength(1);
      expect(await emptied.held()).toBe('csk-one');
      expect(next.provisioned(emptied.session.client)).toBe(true);
    } finally {
      await restarted.stop();
      await emptied.stop();
    }
  });

  it('still logs a capability refusal on a session that was offered custody', async () => {
    const warnings: string[] = [];
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(signedIn('csk-one')),
      warn: (message) => warnings.push(message),
    });
    // The daemon re-checks grants on every call, so the peer's own session
    // can be refused after its handshake offered custody: that is a cause.
    const refused = (): Promise<never> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'The daemon no longer serves custody to this connection.',
          retry: { kind: 'never' },
        }),
      );
    const signal = new AbortController().signal;
    route.observe({
      signal,
      client: {
        signal,
        manifest: { has: () => true },
        query: refused,
        instruction: refused,
      },
      lease: { state: 'active', lease: { leaseId: 'peer-1' } },
    });
    await route.idle();
    expect(warnings).toEqual([
      '[cloud-account] this sign-in did not reach the daemon (failed: capability_unavailable); the next connection retries',
    ]);
  });

  it('never writes over custody the daemon cannot read, logs why once, and provisions once it can read again (CAN-10418)', async () => {
    const current = signedIn('csk-one');
    const warnings: string[] = [];
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(current),
      warn: (message) => warnings.push(message),
    });
    // Signed in under one build; the rebuilt dev daemon's Keychain then
    // refuses it the vault key that holds the saved account.
    const saved = await daemonAccount();
    const handedOver = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(current),
    });
    handedOver.observe(saved.session);
    await handedOver.idle();
    expect(await saved.held()).toBe('csk-one');
    await saved.stop();
    let refused = true;
    const daemon = await daemonAccount({
      vault: saved.vault,
      keyRefused: () => refused,
    });
    // Main also opens ordinary feature sessions on the same daemon. Only the
    // proven peer's session is offered the custody operations, so their
    // client refuses locally; that is no cause and must not take over the log.
    const notOffered = (): Promise<never> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message:
            'core.integration.cloudAccount.custody.get is not available on this connection.',
          retry: { kind: 'never' },
        }),
      );
    const featureLease = { state: 'active', lease: { leaseId: 'feature-1' } };
    const feature: DaemonCloudAccountSession = {
      signal: new AbortController().signal,
      client: {
        signal: new AbortController().signal,
        manifest: { has: () => false },
        query: notOffered,
        instruction: notOffered,
      },
      lease: featureLease,
    };
    try {
      route.observe(daemon.session);
      await route.idle();
      // Each retry, as the next get or a recovered lease, stays quiet, also
      // while feature sessions are observed between them.
      for (let retry = 0; retry < 2; retry += 1) {
        featureLease.lease = { leaseId: `feature-${retry + 2}` };
        route.observe(feature);
        await route.idle();
        daemon.recover();
        route.observe(daemon.session);
        await route.idle();
      }
      expect(daemon.sent).toEqual([]);
      expect(route.provisioned(daemon.session.client)).toBe(false);
      expect(warnings).toEqual([
        '[cloud-account] this sign-in did not reach the daemon (custody_unavailable: locked); the next connection retries',
      ]);
      expect(warnings.join()).not.toContain('csk-one');
      // Readable again: the app's sign-in lands with no new sign-in.
      refused = false;
      daemon.recover();
      route.observe(daemon.session);
      await route.idle();
      expect(await daemon.held()).toBe('csk-one');
      expect(daemon.sent).toHaveLength(1);
      expect(route.provisioned(daemon.session.client)).toBe(true);
      expect(warnings).toHaveLength(1);
      // A later refusal is a new transition, so it logs again.
      refused = true;
      daemon.recover();
      route.observe(daemon.session);
      await route.idle();
      expect(warnings).toHaveLength(2);
    } finally {
      await daemon.stop();
    }
  });
});

describe('reopened desktop reaches daemon custody as the proven peer (CAN-6997)', () => {
  type Deps = Parameters<typeof ensureCloudAccountPeerSession>[1];
  const PROVISION = 'core.integration.cloudAccount.provision';

  function featureSession(
    peer: boolean,
  ): Parameters<typeof ensureCloudAccountPeerSession>[0] {
    return {
      client: {
        manifest: {
          has: (kind: 'operations', name: string): boolean =>
            peer && kind === 'operations' && name === PROVISION,
        },
      },
    };
  }

  interface Harness {
    readonly deps: Deps;
    readonly claims: () => number;
    readonly opens: () => number;
    readonly warnings: string[];
    readonly owner: AbortController;
    /** Each opened custody session's lifetime, in order. */
    readonly sessions: AbortController[];
    /** Makes the next `n` opens fail. */
    readonly failOpens: (n: number) => void;
  }

  function harness(options: {
    /** Claim answers in order; later claims answer `claimed`. */
    readonly claims?: ReadonlyArray<'claimed' | 'refused' | 'transient'>;
    /** Whether this process is (or becomes, once claimed) the launching peer. */
    readonly launching: boolean | 'after-claim';
    /** Open failures first; later opens succeed. */
    readonly openFailures?: number;
    /** Opened sessions that do not offer the custody operations first. */
    readonly unreadyOpens?: number;
  }): Harness {
    const answers = [...(options.claims ?? [])];
    let claims = 0;
    let opens = 0;
    let claimed = false;
    let failures = options.openFailures ?? 0;
    let unready = options.unreadyOpens ?? 0;
    const warnings: string[] = [];
    const owner = new AbortController();
    const sessions: AbortController[] = [];
    return {
      deps: {
        claimOwnership: (): Promise<'claimed' | 'refused'> => {
          claims++;
          const answer = answers.shift() ?? 'claimed';
          if (answer === 'transient')
            return Promise.reject(new Error('owner session unreachable'));
          if (answer === 'claimed') claimed = true;
          return Promise.resolve(answer);
        },
        isLaunchingPeer: (): boolean =>
          options.launching === 'after-claim' ? claimed : options.launching,
        openCustodySession: () => {
          opens++;
          if (failures > 0) {
            failures--;
            return Promise.reject(new Error('attach failed'));
          }
          const life = new AbortController();
          sessions.push(life);
          const ready = unready === 0;
          if (!ready) unready--;
          return Promise.resolve({
            client: {
              manifest: {
                has: (kind: 'operations', name: string): boolean =>
                  ready && kind === 'operations' && name === PROVISION,
              },
            },
            signal: life.signal,
          });
        },
        signal: owner.signal,
        // No real waiting; the abort test checks the signal is honored.
        delay: (): Promise<void> => Promise.resolve(),
        warn: (message: string): void => {
          warnings.push(message);
        },
      },
      claims: () => claims,
      opens: () => opens,
      warnings,
      owner,
      sessions,
      failOpens: (n: number): void => {
        failures = n;
      },
    };
  }

  beforeEach(() => resetCloudAccountPeerReattachForTests());

  it('leaves a proven peer session alone and claims nothing', async () => {
    const h = harness({ launching: true });
    await expect(
      ensureCloudAccountPeerSession(featureSession(true), h.deps),
    ).resolves.toBe('peer');
    expect(h.claims()).toBe(0);
    expect(h.opens()).toBe(0);
  });

  it('opens its own custody session once and never touches the feature session that triggered it', async () => {
    const h = harness({ launching: 'after-claim' });
    // The session type carries no close(): the feature session stays open.
    const feature = featureSession(false);
    await expect(ensureCloudAccountPeerSession(feature, h.deps)).resolves.toBe(
      'custody_open',
    );
    // The connection service re-announces cached sessions on every get().
    await expect(ensureCloudAccountPeerSession(feature, h.deps)).resolves.toBe(
      'custody_open',
    );
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.claims()).toBe(1);
    expect(h.opens()).toBe(1);
    expect(h.warnings).toEqual([]);
  });

  it('retries a transient claim failure instead of caching it as a refusal', async () => {
    const h = harness({
      claims: ['transient', 'transient'],
      launching: 'after-claim',
    });
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.claims()).toBe(3);
    expect(h.opens()).toBe(1);
  });

  it('lets the same feature session recover after a transient failure', async () => {
    const h = harness({
      claims: ['transient', 'transient', 'transient', 'transient'],
      launching: 'after-claim',
    });
    const feature = featureSession(false);
    await expect(ensureCloudAccountPeerSession(feature, h.deps)).resolves.toBe(
      'unavailable',
    );
    // The connection service announces the same session again.
    await expect(ensureCloudAccountPeerSession(feature, h.deps)).resolves.toBe(
      'custody_open',
    );
    expect(h.claims()).toBe(5);
    expect(h.opens()).toBe(1);
  });

  it('caches only a definitive refusal, never re-claims it, and warns once', async () => {
    // A refusal is confirmed by a second fresh claim before it is cached.
    const h = harness({ claims: ['refused', 'refused'], launching: false });
    for (let i = 0; i < 3; i++)
      await expect(
        ensureCloudAccountPeerSession(featureSession(false), h.deps),
      ).resolves.toBe('not_peer');
    expect(h.claims()).toBe(2);
    expect(h.opens()).toBe(0);
    expect(h.warnings).toHaveLength(1);
  });

  it('is ready only once the custody session offers the custody operations', async () => {
    const h = harness({ launching: true, unreadyOpens: 2 });
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.opens()).toBe(3);
  });

  it('recovers on its own with bounded retries when no later session arrives', async () => {
    const h = harness({ launching: true, openFailures: 2 });
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.opens()).toBe(3);
    expect(h.warnings).toEqual([]);
  });

  it('gives up after the bounded attempts, warns once, and lets a later session start a fresh round', async () => {
    const h = harness({ launching: true, openFailures: 4 });
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('unavailable');
    expect(h.opens()).toBe(4);
    expect(h.warnings).toHaveLength(1);
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.opens()).toBe(5);
    expect(h.warnings).toHaveLength(1);
  });

  it('clears readiness and re-arms recovery when the custody session is lost, with no later session', async () => {
    const h = harness({ launching: true });
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.opens()).toBe(1);
    h.sessions[0]?.abort();
    // Recovery runs on its own; give its microtasks a turn.
    for (let i = 0; i < 10 && h.opens() < 2; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.opens()).toBe(2);
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.opens()).toBe(2);
  });

  it('never answers a stale custody_open after the custody session is lost and recovery is exhausted', async () => {
    const h = harness({ launching: true });
    const feature = featureSession(false);
    await expect(ensureCloudAccountPeerSession(feature, h.deps)).resolves.toBe(
      'custody_open',
    );
    // Every reopen fails: the re-armed recovery exhausts its bounded round.
    h.failOpens(100);
    h.sessions[0]?.abort();
    for (let i = 0; i < 20 && h.opens() < 5; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    expect(h.opens()).toBe(5);
    for (let i = 0; i < 5; i++)
      await new Promise<void>((resolve) => setImmediate(resolve));
    // The same feature session, announced again, is judged on live custody.
    await expect(ensureCloudAccountPeerSession(feature, h.deps)).resolves.toBe(
      'unavailable',
    );
    expect(h.opens()).toBe(9);
    // Once an open succeeds, the same session reaches custody again.
    h.failOpens(0);
    await expect(ensureCloudAccountPeerSession(feature, h.deps)).resolves.toBe(
      'custody_open',
    );
  });

  it('stops retrying when the custody owner ends', async () => {
    const h = harness({ launching: true, openFailures: 10 });
    const deps: Deps = {
      ...h.deps,
      delay: (): Promise<void> => {
        h.owner.abort();
        return Promise.resolve();
      },
    };
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), deps),
    ).resolves.toBe('unavailable');
    expect(h.opens()).toBe(1);
  });

  it('shares one takeover between concurrent sessions and does not cache a session whose client throws', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = harness({ launching: true });
    const deps: Deps = {
      ...h.deps,
      claimOwnership: async (): Promise<'claimed'> => {
        await gate;
        return 'claimed';
      },
    };
    const first = ensureCloudAccountPeerSession(featureSession(false), deps);
    const second = ensureCloudAccountPeerSession(featureSession(false), deps);
    release();
    await expect(first).resolves.toBe('custody_open');
    await expect(second).resolves.toBe('custody_open');
    expect(h.opens()).toBe(1);
    let throws = true;
    const recovering = {
      get client(): { readonly manifest?: undefined } {
        if (throws) throw new Error('lease recovering');
        return {};
      },
    };
    await expect(ensureCloudAccountPeerSession(recovering, deps)).resolves.toBe(
      'closed',
    );
    throws = false;
    await expect(ensureCloudAccountPeerSession(recovering, deps)).resolves.toBe(
      'custody_open',
    );
  });

  it('revalidates the adopted custody session after a different launcher replaces the daemon (CAN-6997 follow-up)', async () => {
    // A replaced daemon reattaches the same session in place: its signal
    // never aborts, but this app is no longer the launching peer and the
    // session is no longer offered the custody operations.
    let launching = true;
    let offered = true;
    let claimAnswer: 'claimed' | 'refused' = 'claimed';
    let claims = 0;
    let opens = 0;
    const life = new AbortController();
    const owner = new AbortController();
    const adopted = {
      client: {
        manifest: {
          has: (kind: 'operations', name: string): boolean =>
            offered && kind === 'operations' && name === PROVISION,
        },
      },
      signal: life.signal,
    };
    const deps: Deps = {
      claimOwnership: (): Promise<'claimed' | 'refused'> => {
        claims++;
        if (claimAnswer === 'claimed') {
          launching = true;
          offered = true;
        }
        return Promise.resolve(claimAnswer);
      },
      isLaunchingPeer: (): boolean => launching,
      // The connection service hands back the cached session for the key.
      openCustodySession: () => {
        opens++;
        return Promise.resolve(adopted);
      },
      signal: owner.signal,
      delay: (): Promise<void> => Promise.resolve(),
      warn: (): void => undefined,
    };
    const feature = featureSession(false);
    await expect(ensureCloudAccountPeerSession(feature, deps)).resolves.toBe(
      'custody_open',
    );
    expect([claims, opens]).toEqual([1, 1]);
    // Another launcher replaces the daemon.
    launching = false;
    offered = false;
    await expect(ensureCloudAccountPeerSession(feature, deps)).resolves.toBe(
      'custody_open',
    );
    // Not answered from the cache: this app took the new daemon over again.
    expect([claims, opens]).toEqual([2, 2]);
    // A replacement this app cannot take over is never reported as custody.
    launching = false;
    offered = false;
    claimAnswer = 'refused';
    await expect(ensureCloudAccountPeerSession(feature, deps)).resolves.toBe(
      'not_peer',
    );
    expect([claims, opens]).toEqual([4, 2]);
    owner.abort();
  });

  it('opens a fresh custody session after a takeover instead of reusing one the replacement daemon handed an ordinary peer (Run 1)', async () => {
    // The connection service caches a session per key and owner signal; its
    // manifest is fixed at the handshake. A session that reconnected to the
    // replacement daemon before this app took it over stays an ordinary peer.
    let launching = true;
    let claims = 0;
    const owners: AbortSignal[] = [];
    const cached = new Map<
      AbortSignal | undefined,
      Awaited<ReturnType<Deps['openCustodySession']>>
    >();
    const handshake = (
      offered: boolean,
    ): Awaited<ReturnType<Deps['openCustodySession']>> => ({
      client: {
        manifest: {
          has: (kind: 'operations', name: string): boolean =>
            offered && kind === 'operations' && name === PROVISION,
        },
      },
      signal: new AbortController().signal,
    });
    const owner = new AbortController();
    const deps: Deps = {
      claimOwnership: (): Promise<'claimed'> => {
        claims++;
        launching = true;
        return Promise.resolve('claimed');
      },
      isLaunchingPeer: (): boolean => launching,
      openCustodySession: (sessionOwner?: AbortSignal) => {
        if (sessionOwner) owners.push(sessionOwner);
        const hit = cached.get(sessionOwner);
        if (hit) return Promise.resolve(hit);
        const session = handshake(launching);
        cached.set(sessionOwner, session);
        return Promise.resolve(session);
      },
      signal: owner.signal,
      delay: (): Promise<void> => Promise.resolve(),
      warn: (): void => undefined,
    };
    const feature = featureSession(false);
    await expect(ensureCloudAccountPeerSession(feature, deps)).resolves.toBe(
      'custody_open',
    );
    // Another launcher replaces the daemon; the cached custody session
    // reconnects to it as an ordinary peer.
    launching = false;
    for (const [key] of cached) cached.set(key, handshake(false));
    await expect(ensureCloudAccountPeerSession(feature, deps)).resolves.toBe(
      'custody_open',
    );
    expect(claims).toBe(2);
    // Each open used its own owner, so the earlier session was let go.
    expect(owners).toHaveLength(2);
    expect(owners[0]?.aborted).toBe(true);
    expect(owners[1]?.aborted).toBe(false);
    owner.abort();
    expect(owners[1]?.aborted).toBe(true);
  });

  it('answers closed, not a cached custody_open, while the adopted session recovers its lease (Run 1, Run 2)', async () => {
    let recovering = false;
    let claims = 0;
    const warnings: string[] = [];
    const owner = new AbortController();
    const session = {
      get client(): {
        readonly manifest: { has(kind: 'operations', name: string): boolean };
      } {
        // The connection service throws here while the lease is replaced.
        if (recovering) throw new Error('lease recovering');
        return {
          manifest: {
            has: (kind: 'operations', name: string): boolean =>
              kind === 'operations' && name === PROVISION,
          },
        };
      },
      signal: new AbortController().signal,
    };
    const deps: Deps = {
      claimOwnership: (): Promise<'claimed'> => {
        claims++;
        return Promise.resolve('claimed');
      },
      isLaunchingPeer: (): boolean => true,
      openCustodySession: () => Promise.resolve(session),
      signal: owner.signal,
      delay: (): Promise<void> => Promise.resolve(),
      warn: (message: string): void => {
        warnings.push(message);
      },
    };
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), deps),
    ).resolves.toBe('custody_open');
    // An unreadable manifest is a lease swap or a replacement daemon, and
    // the launcher check cannot tell them apart: neither custody_open nor a
    // retake until the session is readable again.
    recovering = true;
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), deps),
    ).resolves.toBe('closed');
    expect(claims).toBe(1);
    expect(warnings).toEqual([]);
    recovering = false;
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), deps),
    ).resolves.toBe('custody_open');
    expect(claims).toBe(1);
    owner.abort();
  });

  it('judges a session again once its client reconnects to another daemon (Run 2)', async () => {
    const h = harness({ launching: true });
    interface PeerClient {
      readonly manifest: {
        has(kind: 'operations', name: string): boolean;
      };
    }
    const client = (offered: boolean): PeerClient => ({
      manifest: {
        has: (kind: 'operations', name: string): boolean =>
          offered && kind === 'operations' && name === PROVISION,
      },
    });
    let current = client(true);
    const reconnecting = {
      get client(): PeerClient {
        return current;
      },
    };
    await expect(
      ensureCloudAccountPeerSession(reconnecting, h.deps),
    ).resolves.toBe('peer');
    expect(h.claims()).toBe(0);
    // The lease reconnects in place to a replacement daemon as an ordinary
    // peer: the cached `peer` answer belonged to the old client.
    current = client(false);
    await expect(
      ensureCloudAccountPeerSession(reconnecting, h.deps),
    ).resolves.toBe('custody_open');
    expect(h.claims()).toBe(1);
  });

  it('answers not_peer on a definitive claim refusal even when the launcher record is stale (Run 2)', async () => {
    // A different launcher replaced the daemon; this app still remembers
    // spawning the old one.
    const h = harness({ claims: ['refused', 'refused'], launching: true });
    await expect(
      ensureCloudAccountPeerSession(featureSession(false), h.deps),
    ).resolves.toBe('not_peer');
    expect(h.claims()).toBe(2);
    expect(h.opens()).toBe(0);
    expect(h.warnings).toHaveLength(1);
  });

  it('scopes a definitive refusal to the daemon that refused, so a claimable replacement is taken over (Run 3)', async () => {
    // Each announced client names the daemon instance it reached.
    const onDaemon = (
      daemonEpoch: string,
    ): Parameters<typeof ensureCloudAccountPeerSession>[0] => ({
      client: {
        identity: { daemonEpoch },
        manifest: {
          has: (): boolean => false,
        },
      },
    });
    const h = harness({
      claims: ['refused', 'refused'],
      launching: 'after-claim',
    });
    await expect(
      ensureCloudAccountPeerSession(onDaemon('epoch-a'), h.deps),
    ).resolves.toBe('not_peer');
    // Another client on the same daemon, e.g. after an in-place reconnect:
    // still refused, never re-claimed.
    await expect(
      ensureCloudAccountPeerSession(onDaemon('epoch-a'), h.deps),
    ).resolves.toBe('not_peer');
    expect(h.claims()).toBe(2);
    // A replacement daemon this app can take over is claimed, not answered
    // from the earlier daemon's refusal.
    await expect(
      ensureCloudAccountPeerSession(onDaemon('epoch-b'), h.deps),
    ).resolves.toBe('custody_open');
    expect(h.claims()).toBe(3);
    expect(h.opens()).toBe(1);
  });

  it('never lets a pending refusal from an older daemon answer, or be cached for, a client of the replacement daemon (Run 4)', async () => {
    const onDaemon = (
      daemonEpoch: string,
    ): Parameters<typeof ensureCloudAccountPeerSession>[0] => ({
      client: {
        identity: { daemonEpoch },
        manifest: {
          has: (): boolean => false,
        },
      },
    });
    let releaseRefusal: () => void = () => undefined;
    const refusalGate = new Promise<void>((resolve) => {
      releaseRefusal = resolve;
    });
    let claims = 0;
    let launching = false;
    let opens = 0;
    const owner = new AbortController();
    const deps: Deps = {
      claimOwnership: async (): Promise<'claimed' | 'refused'> => {
        claims++;
        if (claims <= 2) {
          // The older daemon's claim answers only after the replacement's
          // client has been announced; its confirming claim refuses too.
          if (claims === 1) await refusalGate;
          return 'refused';
        }
        launching = true;
        return 'claimed';
      },
      isLaunchingPeer: (): boolean => launching,
      openCustodySession: () => {
        opens++;
        return Promise.resolve({
          client: {
            manifest: {
              has: (kind: 'operations', name: string): boolean =>
                kind === 'operations' && name === PROVISION,
            },
          },
          signal: new AbortController().signal,
        });
      },
      signal: owner.signal,
      delay: (): Promise<void> => Promise.resolve(),
      warn: (): void => undefined,
    };
    const older = ensureCloudAccountPeerSession(onDaemon('epoch-a'), deps);
    const replacementClient = onDaemon('epoch-b');
    const replacement = ensureCloudAccountPeerSession(replacementClient, deps);
    releaseRefusal();
    await expect(older).resolves.toBe('not_peer');
    // The replacement re-evaluates for its own daemon once the older round
    // settles, and is claimed.
    await expect(replacement).resolves.toBe('custody_open');
    expect(claims).toBe(3);
    // The same replacement client, announced again, is never answered from
    // the older daemon's refusal.
    await expect(
      ensureCloudAccountPeerSession(replacementClient, deps),
    ).resolves.toBe('custody_open');
    expect(claims).toBe(3);
    expect(opens).toBe(1);
    owner.abort();
  });

  it("claims a replacement daemon with a fresh owner attach, not the old daemon's cached refusal (Run 5)", async () => {
    const onDaemon = (
      daemonEpoch: string,
    ): Parameters<typeof ensureCloudAccountPeerSession>[0] => ({
      client: {
        identity: { daemonEpoch },
        manifest: {
          has: (): boolean => false,
        },
      },
    });
    // The owner connection reuses a failed setup for one second unless the
    // caller asks to probe again: the running daemon is the replacement by
    // now, but a reused failure still answers the old daemon's refusal.
    let running = 'epoch-a';
    let cachedRefusal = false;
    const attaches: string[] = [];
    let launching = false;
    const owner = new AbortController();
    const deps: Deps = {
      claimOwnership: (options?: {
        readonly fresh?: boolean;
      }): Promise<'claimed' | 'refused'> => {
        if (cachedRefusal && options?.fresh !== true)
          return Promise.resolve('refused');
        attaches.push(running);
        if (running === 'epoch-a') {
          cachedRefusal = true;
          return Promise.resolve('refused');
        }
        cachedRefusal = false;
        launching = true;
        return Promise.resolve('claimed');
      },
      isLaunchingPeer: (): boolean => launching,
      openCustodySession: () =>
        Promise.resolve({
          client: {
            manifest: {
              has: (kind: 'operations', name: string): boolean =>
                kind === 'operations' && name === PROVISION,
            },
          },
          signal: new AbortController().signal,
        }),
      signal: owner.signal,
      delay: (): Promise<void> => Promise.resolve(),
      warn: (): void => undefined,
    };
    await expect(
      ensureCloudAccountPeerSession(onDaemon('epoch-a'), deps),
    ).resolves.toBe('not_peer');
    // Another launcher replaces the daemon inside the reuse window.
    running = 'epoch-b';
    const replacementClient = onDaemon('epoch-b');
    await expect(
      ensureCloudAccountPeerSession(replacementClient, deps),
    ).resolves.toBe('custody_open');
    // The refusal was confirmed by a second fresh attach to the old daemon.
    expect(attaches).toEqual(['epoch-a', 'epoch-a', 'epoch-b']);
    // The same replacement client is never answered not_peer afterwards.
    await expect(
      ensureCloudAccountPeerSession(replacementClient, deps),
    ).resolves.toBe('custody_open');
    owner.abort();
  });

  describe('through the real owner connection service (Run 6)', () => {
    class RefusedForGood extends Error {}
    class Unreachable extends Error {}
    const ownerCaller = {
      principalId: 'electron-main',
      clientInstanceId: 'daemon-pipeline-owner',
      authorityId: 'authority-1',
      interfaceKind: 'desktop' as const,
      grants: [],
    };
    const onDaemon = (
      daemonEpoch: string,
    ): Parameters<typeof ensureCloudAccountPeerSession>[0] => ({
      client: {
        identity: { daemonEpoch },
        manifest: {
          has: (): boolean => false,
        },
      },
    });

    function owners(gate?: Promise<void>): {
      readonly attaches: string[];
      readonly setRunning: (daemon: string) => void;
      readonly independent: () => Promise<unknown>;
      readonly deps: Deps;
      readonly owner: AbortController;
    } {
      let running = 'daemon-a';
      const attaches: string[] = [];
      let gated = gate;
      // The owner connection the app shares: a failed setup is reused for
      // one second unless a caller asks to probe again.
      const service = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: 'authority-1',
        attach: async (): Promise<never> => {
          const daemon = running;
          attaches.push(daemon);
          if (gated) {
            const wait = gated;
            gated = undefined;
            await wait;
          }
          // The old daemon refuses this app's owner proof; the replacement
          // is claimable but not answering yet.
          throw daemon === 'daemon-a'
            ? new RefusedForGood('owner proof refused')
            : new Unreachable('replacement still starting');
        },
      });
      const lifetime = new AbortController();
      const owner = new AbortController();
      return {
        attaches,
        setRunning: (daemon: string): void => {
          running = daemon;
        },
        // Another owner caller (a pipeline step) sharing the same session.
        independent: () =>
          service.get(ownerCaller, lifetime.signal).catch(() => undefined),
        deps: {
          // The production adapter over the same shared owner service.
          claimOwnership: createCloudAccountOwnerClaim({
            getOwnerSession: (options) =>
              service.get(ownerCaller, lifetime.signal, options),
            isRefusedForGood: (error) => error instanceof RefusedForGood,
          }),
          isLaunchingPeer: (): boolean => false,
          openCustodySession: () => Promise.reject(new Error('not reached')),
          signal: owner.signal,
          delay: (): Promise<void> => Promise.resolve(),
          warn: (): void => undefined,
        },
        owner,
      };
    }

    it('does not take a refusal another owner caller cached for the old daemon as the replacement daemon answer', async () => {
      const h = owners();
      await h.independent();
      expect(h.attaches).toEqual(['daemon-a']);
      // Another launcher replaced the daemon inside the reuse window.
      h.setRunning('daemon-b');
      const replacement = onDaemon('epoch-b');
      await expect(
        ensureCloudAccountPeerSession(replacement, h.deps),
      ).resolves.not.toBe('not_peer');
      // The custody claim attached to the replacement itself.
      expect(h.attaches[1]).toBe('daemon-b');
      await expect(
        ensureCloudAccountPeerSession(replacement, h.deps),
      ).resolves.not.toBe('not_peer');
      h.owner.abort();
    });

    it('does not take the refusal of an attach still pending to the old daemon as the replacement daemon answer', async () => {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const h = owners(gate);
      const pending = h.independent();
      // That attach reaches the old daemon and is held there.
      for (let i = 0; i < 50 && h.attaches.length === 0; i++)
        await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.attaches).toEqual(['daemon-a']);
      // The replacement's client is announced while that attach is pending.
      h.setRunning('daemon-b');
      const replacement = onDaemon('epoch-b');
      const judged = ensureCloudAccountPeerSession(replacement, h.deps);
      release();
      await pending;
      await expect(judged).resolves.not.toBe('not_peer');
      expect(h.attaches[0]).toBe('daemon-a');
      expect(h.attaches).toContain('daemon-b');
      await expect(
        ensureCloudAccountPeerSession(replacement, h.deps),
      ).resolves.not.toBe('not_peer');
      h.owner.abort();
    });
  });
});

describe('daemon account admission tells a refusal from an unsettled reconciliation (CAN-9913 R-D6)', () => {
  /*
   * admissionIdentity answers undefined both when the daemon definitely does
   * not serve this app's sign-in and when reconciliation never settled. The
   * MCP account route runs main's own call only on the first: admissionRefused
   * reads the session owner's recorded outcome, sending and writing nothing.
   */
  const endpointAuthority = cloudAccountEndpointAuthority({
    baseUrl: 'https://cloud.example.test',
    wellKnownNamespace: 'canopy',
    apiNamespace: 'desktop-app',
  });
  const SAVED = '2026-11-01T00:00:00.000Z';
  const mine = {
    apiKey: 'csk-mine',
    serverApiKeyId: 'key-mine',
    createdAt: SAVED,
    updatedAt: SAVED,
  };
  const other = { ...mine, apiKey: 'csk-other', serverApiKeyId: 'key-other' };
  const digest = (apiKey: string): string =>
    createHash('sha256').update(apiKey, 'utf8').digest('hex');
  const view = (
    over: Partial<CloudAccountCustodyView> = {},
  ): CloudAccountCustodyView => ({
    endpointAuthority,
    state: 'inactive',
    credentialGeneration: 0,
    credentialDigest: null,
    sessionExpired: false,
    entry: null,
    ...over,
  });
  const holding = (
    entry: typeof mine,
    credentialGeneration: number,
  ): CloudAccountCustodyView => {
    const { apiKey, ...redacted } = entry;
    return view({
      state: 'active',
      credentialGeneration,
      credentialDigest: digest(apiKey),
      entry: redacted,
    });
  };

  /** A daemon session whose custody answers the test scripts. */
  function daemon(
    script: {
      readonly custody: () => Promise<CloudAccountCustodyView>;
      readonly provision?: (
        params: CoreCloudAccountProvisionParams,
      ) => Promise<CoreCloudAccountProvisionResult>;
    },
    leaseState = 'active',
  ): {
    readonly session: DaemonCloudAccountSession;
    readonly client: DaemonCloudAccountClient;
    readonly provisions: jest.Mock;
    readonly end: () => void;
  } {
    const lifetime = new AbortController();
    const provisions = jest.fn(
      (params: CoreCloudAccountProvisionParams) =>
        script.provision?.(params) ??
        Promise.reject(new Error('unexpected provision')),
    );
    const client: DaemonCloudAccountClient = {
      signal: lifetime.signal,
      query: () => script.custody(),
      instruction: (_name, params) => provisions(params),
    };
    return {
      session: {
        signal: lifetime.signal,
        client,
        lease: { state: leaseState, lease: { leaseId: 'lease-1' } },
      },
      client,
      provisions,
      end: () => lifetime.abort(),
    };
  }

  async function admission(
    current: typeof mine | null,
    script: Parameters<typeof daemon>[0],
    leaseState?: string,
  ): Promise<{
    identity: string | undefined;
    refused: boolean;
    provisions: jest.Mock;
  }> {
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(current),
    });
    const fake = daemon(script, leaseState);
    try {
      route.observe(fake.session);
      const identity = await route.admissionIdentity(fake.client);
      return {
        identity,
        refused: route.admissionRefused(fake.client),
        provisions: fake.provisions,
      };
    } finally {
      fake.end();
    }
  }

  it('a custody read that fails leaves admission unsettled, not refused', async () => {
    await expect(
      admission(mine, {
        custody: () => Promise.reject(new Error('custody read failed')),
      }),
    ).resolves.toMatchObject({ identity: undefined, refused: false });
  });

  it('unavailable custody (locked or unreadable storage) leaves admission unsettled, not refused', async () => {
    await expect(
      admission(mine, {
        custody: () => Promise.resolve(view({ state: 'unavailable' })),
      }),
    ).resolves.toMatchObject({ identity: undefined, refused: false });
  });

  it('a lease that is not active leaves admission unsettled, not refused', async () => {
    await expect(
      admission(
        mine,
        { custody: () => Promise.resolve(holding(mine, 1)) },
        'recovering',
      ),
    ).resolves.toMatchObject({ identity: undefined, refused: false });
  });

  it('admission still pending when its 10 s budget ends is unsettled, not refused (R-E2)', async () => {
    // The daemon's verification outlives the launch budget: custody never
    // answers, and the budget's timer is the one that fires.
    const budget = new AbortController();
    const timeout = jest
      .spyOn(AbortSignal, 'timeout')
      .mockImplementationOnce(() => budget.signal);
    try {
      const route = createDaemonCloudAccountRoute({
        endpointAuthority: () => endpointAuthority,
        selected: true,
        current: () => Promise.resolve(mine),
      });
      const fake = daemon({ custody: () => new Promise(() => undefined) });
      try {
        route.observe(fake.session);
        const identity = route.admissionIdentity(fake.client);
        expect(timeout).toHaveBeenCalledWith(10_000);
        budget.abort();
        await expect(identity).resolves.toBeUndefined();
        expect(route.admissionRefused(fake.client)).toBe(false);
      } finally {
        fake.end();
      }
    } finally {
      timeout.mockRestore();
    }
  });

  it("a daemon reconciled to another client's newer sign-in is a definite refusal", async () => {
    await expect(
      admission(mine, {
        custody: () => Promise.resolve(view()),
        provision: () =>
          Promise.resolve({ status: 'superseded', custody: holding(other, 1) }),
      }),
    ).resolves.toMatchObject({ identity: undefined, refused: true });
  });

  it('a signed-out app is a definite refusal', async () => {
    await expect(
      admission(null, { custody: () => Promise.resolve(view()) }),
    ).resolves.toMatchObject({ identity: undefined, refused: true });
  });

  it('a daemon that holds the sign-in admits it, and that is no refusal', async () => {
    await expect(
      admission(mine, {
        custody: () => Promise.resolve(holding(mine, 1)),
        provision: () =>
          Promise.resolve({ status: 'unchanged', custody: holding(mine, 1) }),
      }),
    ).resolves.toMatchObject({ identity: 'key-mine', refused: false });
  });

  it('reading the outcome sends nothing to the daemon', async () => {
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(mine),
    });
    const custody = jest.fn(() => Promise.resolve(holding(mine, 1)));
    const fake = daemon({
      custody,
      provision: () =>
        Promise.resolve({ status: 'unchanged', custody: holding(mine, 1) }),
    });
    try {
      route.observe(fake.session);
      await route.idle();
      const [reads, writes] = [
        custody.mock.calls.length,
        fake.provisions.mock.calls.length,
      ];
      expect(route.admissionRefused(fake.client)).toBe(false);
      expect(route.admissionRefused(fake.client)).toBe(false);
      expect([
        custody.mock.calls.length,
        fake.provisions.mock.calls.length,
      ]).toEqual([reads, writes]);
    } finally {
      fake.end();
    }
  });
});

/**
 * CAN-9913 PR 7.11aq: shared plugins fail closed on a pre-send daemon outage.
 *
 * With the daemon selected (macOS, Linux and Windows), a call from this
 * computer's own window that the daemon could not take before anything was
 * sent (latched, host or connection unreachable, a lapsed lease, or a read
 * whose session dropped) refuses as a code-free, retryable `unavailable`.
 * Nothing runs in process and main's cloud credential is never used. Remote
 * Control bridge senders and callers without a sender keep the in-process
 * path, as do signed out, the daemon's typed refusals, another data root and
 * an op the daemon doesn't offer. A write the daemon may have sent is never
 * run again.
 */
describe('shared plugins fail closed on a pre-send daemon outage (CAN-9913 7.11aq)', () => {
  type AqHandler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
  const aqState: {
    platform: PlatformOperatingSystem;
    latched: boolean;
    hostDown: boolean;
    connectionDown: boolean;
    dataRoot: string | null;
    advertised: boolean;
    account: string | null;
    lanes: boolean;
    realPreflight: boolean;
    send: (op: string, params: unknown) => Promise<unknown>;
    clientAbort: AbortController;
  } = {
    platform: 'darwin',
    latched: false,
    hostDown: false,
    connectionDown: false,
    dataRoot: null,
    advertised: true,
    account: 'acct-1',
    lanes: false,
    realPreflight: false,
    send: () => Promise.resolve(undefined),
    clientAbort: new AbortController(),
  };
  /** Main's in-process cloud client and credential binding: must stay at 0. */
  const aqCloud = {
    json: jest.fn<Promise<unknown>, unknown[]>(),
    conditional: jest.fn<Promise<unknown>, unknown[]>(),
    noContent: jest.fn<Promise<unknown>, unknown[]>(),
    binding: jest.fn<void, []>(),
    /** Main's authenticated capability check (`plugins-crud-v1`). */
    preflight: jest.fn<void, []>(),
  };
  const aqNoteFallback = jest.fn<void, unknown[]>();
  /** A window call's gate (main's capability check), as the handlers pass it. */
  const aqGate = jest.fn<Promise<void>, []>(() => Promise.resolve());
  const aqWriteSent = jest.fn<void, []>();
  const AQ_RC_SENDER_ID = 99;

  /** The modules the route and handlers see, mocked for this describe only. */
  const AQ_MOCKS: ReadonlyArray<[string, () => unknown]> = [
    [
      '@canopy/core-platform',
      () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): PlatformOperatingSystem =>
          aqState.platform,
      }),
    ],
    [
      '../remote-control/host/bridge-window',
      () => ({
        ...jest.requireActual<object>('../remote-control/host/bridge-window'),
        isRemoteBridgeSender: (sender: { id: number }): boolean =>
          sender.id === AQ_RC_SENDER_ID,
      }),
    ],
    [
      '../canopy-runtime/electron-daemon-health',
      () => ({
        ...jest.requireActual<object>(
          '../canopy-runtime/electron-daemon-health',
        ),
        getElectronDaemonHealth: (): object => ({
          isLatched: (): boolean => aqState.latched,
          setConsumerEnabled: (): void => undefined,
          noteFallback: aqNoteFallback,
        }),
      }),
    ],
    [
      '../canopy-runtime/electron-daemon-access',
      () => {
        const { markUnreachable } = jest.requireActual<{
          markUnreachable: (error: unknown, reason: string) => Error;
        }>('../canopy-runtime/electron-daemon-connection');
        const { getDataDir } = jest.requireActual<{ getDataDir: () => string }>(
          '../lib/paths',
        );
        return {
          ...jest.requireActual<object>(
            '../canopy-runtime/electron-daemon-access',
          ),
          getElectronDaemonFilesContext: (): Promise<object> =>
            aqState.hostDown
              ? Promise.reject(new Error('host down'))
              : Promise.resolve({
                  canonicalDataRoot: aqState.dataRoot ?? getDataDir(),
                  authorityId: 'authority-1',
                }),
          getElectronDaemonConnections: (): object => ({
            get: (): Promise<object> =>
              aqState.connectionDown
                ? Promise.reject(
                    markUnreachable(
                      new Error('socket closed'),
                      'connection_lost',
                    ),
                  )
                : Promise.resolve({
                    signal: aqState.clientAbort.signal,
                    client: {
                      signal: aqState.clientAbort.signal,
                      manifest: { has: (): boolean => aqState.advertised },
                      query: (op: string, params: unknown): Promise<unknown> =>
                        aqState.send(op, params),
                      instruction: (
                        op: string,
                        params: unknown,
                      ): Promise<unknown> => aqState.send(op, params),
                    },
                  }),
          }),
        };
      },
    ],
    [
      '../canopy-runtime/electron-daemon-runtime-client',
      () => ({
        ...jest.requireActual<object>(
          '../canopy-runtime/electron-daemon-runtime-client',
        ),
        getDaemonDomainRoute: (): undefined => undefined,
      }),
    ],
    [
      '../lib/canopy-cloud-account-store',
      () => ({
        ...jest.requireActual<object>('../lib/canopy-cloud-account-store'),
        peekCanopyCloudAccountId: (): string | null => aqState.account,
        loadCanopyCloudAccount: (): Promise<object | null> =>
          Promise.resolve(
            aqState.account ? { account: { id: aqState.account } } : null,
          ),
      }),
    ],
    [
      '../canopy-cloud/cloud-write-tracking',
      () => ({
        ...jest.requireActual<object>('../canopy-cloud/cloud-write-tracking'),
        noteCloudWriteSent: (): void => aqWriteSent(),
      }),
    ],
    [
      '../canopy-cloud/client',
      (): object => {
        const actual = jest.requireActual<{
          assertCanopyCloudCapability: (...args: unknown[]) => Promise<void>;
        }>('../canopy-cloud/client');
        return {
          ...actual,
          // Counted; with `realPreflight` it is main's real, uncached check.
          assertCanopyCloudCapability: (...args: unknown[]): Promise<void> => {
            aqCloud.preflight();
            return aqState.realPreflight
              ? actual.assertCanopyCloudCapability(...args)
              : Promise.resolve();
          },
          requestCanopyCloudJson: (...args: unknown[]): Promise<unknown> =>
            aqCloud.json(...args),
          requestCanopyCloudJsonConditional: (
            ...args: unknown[]
          ): Promise<unknown> => aqCloud.conditional(...args),
          requestCanopyCloudNoContent: (...args: unknown[]): Promise<unknown> =>
            aqCloud.noContent(...args),
          runWithCanopyCloudAccountBinding: (
            _account: string | null,
            _changed: unknown,
            run: () => Promise<unknown>,
          ): Promise<unknown> => {
            aqCloud.binding();
            return run();
          },
        };
      },
    ],
    [
      '../plugins/workspace-template-authoring',
      () => ({
        reviewedSharedPluginRef: (ref: unknown): Promise<unknown> =>
          Promise.resolve(ref),
        pluginShareLinkUpToDate: (): Promise<boolean> => Promise.resolve(true),
      }),
    ],
    [
      '../lib/resource-context',
      () => ({
        ...jest.requireActual<object>('../lib/resource-context'),
        resourceContextEnabled: (): boolean => aqState.lanes,
        resourceContextSnapshot: (): Promise<string> =>
          Promise.resolve('snapshot-1'),
        assertResourceContextSnapshot: (): Promise<void> => Promise.resolve(),
        assertResourceContext: (): Promise<void> => Promise.resolve(),
      }),
    ],
    [
      '../lib/workspace-context-service',
      () => ({
        ...jest.requireActual<object>('../lib/workspace-context-service'),
        getWorkspaceContextService: (): object => ({
          accountEpoch: (): number => 1,
          personalOrganizationId: (): null => null,
          getState: (): object => ({
            context: { kind: 'personal' },
            revision: 1,
            organizations: [],
            ready: true,
          }),
        }),
      }),
    ],
  ];
  const PLATFORMS: PlatformOperatingSystem[] = ['darwin', 'linux', 'win32'];
  const OUTAGE =
    "The app's background service is unavailable. Try again in a moment.";
  const WINDOW = { sender: { id: 7 } };
  const REMOTE = { sender: { id: AQ_RC_SENDER_ID } };

  const REF = {
    type: 'plugin',
    marketplace: { type: 'github', repo: 'acme/plugins' },
    plugin_name: 'alpha',
  };
  const DETAIL = {
    externalId: 'p1',
    refKey: 'github:acme/plugins::alpha',
    ref: REF,
    name: 'alpha',
    description: null,
    marketplaceOrigin: 'github:acme/plugins',
    shareScope: 'private',
    owner: { type: 'user', id: 'user-1', name: 'Alice' },
    createdBy: { id: 'user-1', name: 'Alice' },
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };

  type RouteCall = (
    inProcess: () => Promise<string>,
    windowGate: (() => Promise<void>) | undefined,
  ) => Promise<unknown>;
  type Routed = (
    params: unknown,
    inProcess: () => Promise<string>,
    ...rest: unknown[]
  ) => Promise<unknown>;
  type AqRoutes = Record<
    | 'daemonPluginSharedList'
    | 'daemonPluginSharedGet'
    | 'daemonPluginSharedCreate'
    | 'daemonPluginSharedUpdate'
    | 'daemonPluginSharedDelete'
    | 'daemonPluginSharedPublishToPublic'
    | 'daemonPluginSharedRevokePublic',
    Routed
  >;
  let r: AqRoutes;
  let AqClientError: typeof CanopyClientErrorType;
  /** Each op's export, called as a window would call it (flag last). */
  const ROUTES: ReadonlyArray<[string, boolean, RouteCall]> = [
    [
      'core.catalog.plugin.shared.list',
      false,
      (run, f) => r.daemonPluginSharedList({}, run, f),
    ],
    [
      'core.catalog.plugin.shared.get',
      false,
      (run, f) => r.daemonPluginSharedGet({ remoteId: 'p1' }, run, f),
    ],
    [
      'core.catalog.plugin.shared.create',
      true,
      (run, f) =>
        r.daemonPluginSharedCreate({ ref: REF, name: 'alpha' }, run, f),
    ],
    [
      'core.catalog.plugin.shared.update',
      true,
      (run, f) =>
        r.daemonPluginSharedUpdate(
          { remoteId: 'p1', ref: REF, name: 'alpha' },
          run,
          undefined,
          f,
        ),
    ],
    [
      'core.catalog.plugin.shared.delete',
      true,
      (run, f) =>
        r.daemonPluginSharedDelete({ remoteId: 'p1' }, run, undefined, f),
    ],
    [
      'core.catalog.plugin.shared.publishToPublic',
      true,
      (run, f) =>
        r.daemonPluginSharedPublishToPublic(
          { remoteId: 'p1' },
          run,
          undefined,
          f,
        ),
    ],
    [
      'core.catalog.plugin.shared.revokePublic',
      true,
      (run, f) =>
        r.daemonPluginSharedRevokePublic({ remoteId: 'p1' }, run, undefined, f),
    ],
  ];

  const leaseLapsed = (): Promise<never> =>
    Promise.reject(
      new AqClientError({
        kind: 'not_found',
        message: DAEMON_LEASE_REQUIRED_MESSAGE,
        retry: { kind: 'never' },
      }),
    );
  const declined =
    (kind: string, code: `core.${string}.${string}`) => (): Promise<never> =>
      Promise.reject(
        new AqClientError({
          kind: kind as 'failed_precondition',
          code,
          message: 'declined',
          retry: { kind: 'never' },
        }),
      );

  /** Each pre-send outage a window's call must refuse. */
  const OUTAGES: ReadonlyArray<[string, () => void]> = [
    ['latched', () => (aqState.latched = true)],
    ['host unreachable', () => (aqState.hostDown = true)],
    ['connection unreachable', () => (aqState.connectionDown = true)],
    ['lease lapsed', () => (aqState.send = leaseLapsed)],
  ];

  function reset(platform: PlatformOperatingSystem = 'darwin'): void {
    Object.assign(aqState, {
      platform,
      latched: false,
      hostDown: false,
      connectionDown: false,
      dataRoot: null,
      advertised: true,
      account: 'acct-1',
      lanes: false,
      realPreflight: false,
      send: () => Promise.resolve(undefined),
      clientAbort: new AbortController(),
    });
    for (const fn of Object.values(aqCloud)) fn.mockReset();
    aqCloud.json.mockRejectedValue(new Error('in-process cloud call'));
    aqCloud.conditional.mockRejectedValue(new Error('in-process cloud call'));
    aqCloud.noContent.mockRejectedValue(new Error('in-process cloud call'));
    aqNoteFallback.mockReset();
    aqGate.mockClear();
    aqWriteSent.mockReset();
  }

  function expectNoMainCredential(): void {
    expect(aqCloud.binding).not.toHaveBeenCalled();
    expect(aqCloud.json).not.toHaveBeenCalled();
    expect(aqCloud.conditional).not.toHaveBeenCalled();
    expect(aqCloud.noContent).not.toHaveBeenCalled();
  }

  async function expectOutage(call: Promise<unknown>): Promise<void> {
    const error: unknown = await call.then(
      () => new Error('expected the call to refuse'),
      (cause: unknown) => cause,
    );
    expect(error).toMatchObject({
      message: OUTAGE,
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    expect(
      (error as { payload: { code?: string } }).payload.code,
    ).toBeUndefined();
  }

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      for (const [path, factory] of AQ_MOCKS) jest.doMock(path, factory);
      r =
        (await import('../lib/daemon-plugin-shared-route')) as unknown as AqRoutes;
      // The route's own error class, from this registry, so its instanceof
      // checks see the daemon's typed refusals.
      ({ CanopyClientError: AqClientError } =
        await import('@canopy/core-client'));
      (await import('../plugins/plugin-handlers')).registerPluginHandlers();
    });
  });
  afterAll(() => {
    for (const [path] of AQ_MOCKS) jest.dontMock(path);
  });
  beforeEach(() => reset());

  describe.each(PLATFORMS)('route on %s', (platform) => {
    beforeEach(() => reset(platform));

    it.each(
      ROUTES.flatMap(([op, write, call]) =>
        OUTAGES.map(([outage, arm]) => [op, outage, write, call, arm] as const),
      ),
    )(
      '%s, %s: a window call refuses as retryable unavailable',
      async (_op, outage, _write, call, arm) => {
        arm();
        const inProcess = jest.fn(() => Promise.resolve('in-process'));
        await expectOutage(call(inProcess, aqGate));
        expect(inProcess).not.toHaveBeenCalled();
        // The gate runs only once the daemon has admitted the call: a lease
        // refused at send is the only outage that gets that far.
        expect(aqGate).toHaveBeenCalledTimes(outage === 'lease lapsed' ? 1 : 0);
        expectNoMainCredential();
      },
    );

    it.each(ROUTES.filter(([, write]) => !write))(
      '%s: a read whose session dropped after send refuses',
      async (_op, _write, call) => {
        aqState.send = (): Promise<never> => {
          aqState.clientAbort.abort();
          return Promise.reject(new Error('session closed'));
        };
        const inProcess = jest.fn(() => Promise.resolve('in-process'));
        await expectOutage(call(inProcess, aqGate));
        expect(inProcess).not.toHaveBeenCalled();
        expectNoMainCredential();
      },
    );

    it.each(ROUTES.filter(([, write]) => write))(
      '%s: a write the daemon may have sent is never run again (control)',
      async (_op, _write, call) => {
        aqState.send = (): Promise<never> =>
          Promise.reject(new Error('socket reset'));
        const inProcess = jest.fn(() => Promise.resolve('in-process'));
        await expect(call(inProcess, aqGate)).rejects.toThrow('socket reset');
        expect(inProcess).not.toHaveBeenCalled();
        expect(aqWriteSent).toHaveBeenCalledTimes(1);
      },
    );

    it.each(ROUTES)(
      '%s: a reachable daemon still routes (control)',
      async (_op, _write, call) => {
        aqState.send = (): Promise<unknown> => Promise.resolve({ ok: true });
        const inProcess = jest.fn(() => Promise.resolve('in-process'));
        await expect(call(inProcess, aqGate)).resolves.toEqual({
          routed: true,
          result: { ok: true },
        });
        expect(inProcess).not.toHaveBeenCalled();
        expect(aqGate).toHaveBeenCalledTimes(1);
        expectNoMainCredential();
      },
    );

    it.each(ROUTES)(
      '%s: without the flag an outage keeps the in-process path (control)',
      async (_op, _write, call) => {
        aqState.connectionDown = true;
        const inProcess = jest.fn(() => Promise.resolve('in-process'));
        await expect(call(inProcess, undefined)).resolves.toEqual({
          routed: false,
          result: 'in-process',
        });
      },
    );
  });

  const CONTROLS: ReadonlyArray<[string, () => void]> = [
    ['signed out', () => (aqState.account = null)],
    [
      'accountMismatch',
      () =>
        (aqState.send = declined(
          'failed_precondition',
          'core.catalog.plugin.shared.accountMismatch',
        )),
    ],
    [
      'hostUnattached',
      () =>
        (aqState.send = declined(
          'capability_unavailable',
          'core.catalog.plugin.shared.hostUnattached',
        )),
    ],
    ['another data root', () => (aqState.dataRoot = '/elsewhere')],
    ['op not advertised', () => (aqState.advertised = false)],
  ];
  it.each(
    ROUTES.flatMap(([op, , call]) =>
      CONTROLS.map(([name, arm]) => [op, name, call, arm] as const),
    ),
  )(
    '%s, %s: still runs in process for a window (control)',
    async (_op, _name, call, arm) => {
      arm();
      const inProcess = jest.fn(() => Promise.resolve('in-process'));
      await expect(call(inProcess, aqGate)).resolves.toEqual({
        routed: false,
        result: 'in-process',
      });
      expect(inProcess).toHaveBeenCalledTimes(1);
      // A window's in-process run still checks capability first.
      expect(aqGate).toHaveBeenCalledTimes(1);
    },
  );

  describe('IPC handlers', () => {
    const handler = (channel: string): AqHandler => {
      const found = handlers.get(channel) as AqHandler | undefined;
      if (!found) throw new Error(`no handler for ${channel}`);
      return found;
    };
    const CHANNELS: ReadonlyArray<[string, string, unknown]> = [
      ['core.catalog.plugin.shared.list', PLUGINS_CHANNELS.SHARED_LIST, {}],
      [
        'core.catalog.plugin.shared.get',
        PLUGINS_CHANNELS.SHARED_GET,
        { remoteId: 'p1' },
      ],
      [
        'core.catalog.plugin.shared.create',
        PLUGINS_CHANNELS.SHARED_CREATE,
        { ref: REF, name: 'alpha' },
      ],
      [
        'core.catalog.plugin.shared.update',
        PLUGINS_CHANNELS.SHARED_UPDATE,
        { remoteId: 'p1', ref: REF, name: 'alpha' },
      ],
      [
        'core.catalog.plugin.shared.delete',
        PLUGINS_CHANNELS.SHARED_DELETE,
        { remoteId: 'p1' },
      ],
      [
        'core.catalog.plugin.shared.publishToPublic',
        PLUGINS_CHANNELS.SHARED_PUBLIC_PUBLISH,
        'p1',
      ],
      [
        'core.catalog.plugin.shared.revokePublic',
        PLUGINS_CHANNELS.SHARED_PUBLIC_REVOKE,
        'p1',
      ],
    ];
    const MUTATIONS = new Set([
      'core.catalog.plugin.shared.create',
      'core.catalog.plugin.shared.update',
    ]);

    describe.each(PLATFORMS)('on %s', (platform) => {
      beforeEach(() => reset(platform));

      it.each(CHANNELS)(
        '%s: a window call fails closed with the retryable outage message',
        async (op, channel, body) => {
          aqState.connectionDown = true;
          const result = (await handler(channel)(WINDOW, body)) as {
            success: boolean;
            error?: string;
            failure?: unknown;
          };
          expect(result).toMatchObject({ success: false, error: OUTAGE });
          if (MUTATIONS.has(op)) {
            // Nothing was sent: a retryable failure that published nothing.
            expect(result.failure).toMatchObject({
              kind: 'connection',
              commitState: 'not-committed',
              retryable: true,
            });
          }
          expectNoMainCredential();
        },
      );

      it.each(
        CHANNELS.flatMap(([op, channel, body]) =>
          OUTAGES.slice(0, 3).map(
            ([outage, arm]) => [op, outage, channel, body, arm] as const,
          ),
        ),
      )(
        "%s, %s: a window call refuses before main's capability check runs (unstubbed)",
        async (_op, _outage, channel, body, arm) => {
          aqState.realPreflight = true;
          arm();
          const result = await handler(channel)(WINDOW, body);
          expect(result).toMatchObject({ success: false, error: OUTAGE });
          // No authenticated capability discovery: the check never ran and
          // nothing reached the network.
          expect(aqCloud.preflight).not.toHaveBeenCalled();
          expect(fetchSpy).not.toHaveBeenCalled();
          expectNoMainCredential();
        },
      );

      it.each(CHANNELS)(
        '%s: a Remote Control call keeps the in-process path (control)',
        async (_op, channel, body) => {
          aqState.connectionDown = true;
          await handler(channel)(REMOTE, body);
          expect(aqCloud.binding).toHaveBeenCalled();
        },
      );

      it.each(CHANNELS)(
        '%s: a call with no sender keeps the in-process path (control)',
        async (_op, channel, body) => {
          aqState.connectionDown = true;
          await handler(channel)({}, body);
          expect(aqCloud.binding).toHaveBeenCalled();
        },
      );
    });

    it('a window list never shares an in-flight lane with a Remote Control list', async () => {
      reset('win32');
      aqState.lanes = true;
      aqState.connectionDown = true;
      aqCloud.conditional.mockImplementation(
        () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  status: 'fresh',
                  etag: null,
                  body: { data: [DETAIL] },
                }),
              10,
            ),
          ),
      );
      const remote = handler(PLUGINS_CHANNELS.SHARED_LIST)(REMOTE, {});
      const window = handler(PLUGINS_CHANNELS.SHARED_LIST)(WINDOW, {});
      await expect(window).resolves.toMatchObject({
        success: false,
        error: OUTAGE,
      });
      await expect(remote).resolves.toMatchObject({ success: true });
    });

    it.each(PLATFORMS)(
      "on %s with resource context, a window update's access read fails closed and nothing is written",
      async (platform) => {
        reset(platform);
        aqState.lanes = true;
        const sent: string[] = [];
        aqState.send = (op: string): Promise<unknown> => {
          sent.push(op);
          return op.endsWith('.get') ? leaseLapsed() : Promise.resolve({});
        };
        const result = await handler(PLUGINS_CHANNELS.SHARED_UPDATE)(WINDOW, {
          remoteId: 'p1',
          ref: REF,
          name: 'alpha',
        });
        expect(result).toMatchObject({
          success: false,
          error: OUTAGE,
          failure: {
            kind: 'connection',
            stage: 'access',
            commitState: 'not-committed',
            retryable: true,
          },
        });
        // Only the guard's read reached the daemon; the update was never sent.
        expect(sent).toEqual(['core.catalog.plugin.shared.get']);
        expect(aqWriteSent).not.toHaveBeenCalled();
        expectNoMainCredential();
      },
    );
  });
});

describe('org project catalog on core-daemon (CAN-9912 L6 A1)', () => {
  type PortRequest = Parameters<
    OrgProjectCatalogDeps['requests']['request']
  >[0];
  interface Answer {
    readonly status: number;
    readonly body: unknown;
    readonly etag?: string;
  }
  interface DaemonHarness {
    readonly service: DaemonOrgProjectCatalogService;
    readonly root: string;
    readonly requests: PortRequest[];
    readonly events: unknown[];
    answer(next: Answer): void;
    switchAccount(next: string | null): void;
  }
  const ORG = { kind: 'organization', organizationId: 'org-1' } as const;
  const PROJECT = {
    id: 'p-1',
    organizationId: 'org-1',
    name: 'Project',
    description: null,
    kind: 'COWORK',
    purpose: 'project',
    visibility: 'organization',
    memberOwned: false,
    location: 'LOCAL',
    repository: null,
    state: 'ACTIVE',
    revision: 1,
    authorizationVersion: 1,
    defaultListed: true,
    preference: 'FOLLOW_DEFAULTS',
    listed: true,
    capabilities: { administer: false, use: true, manageCloud: false },
    instance: null,
  };
  const tick = (ms = 0): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });

  function daemonCatalog(
    options: { readonly capabilities?: string[] } = {},
  ): DaemonHarness {
    const root = mkdtempSync(join(tmpdir(), 'org-catalog-'));
    const requests: PortRequest[] = [];
    const accountListeners = new Set<() => void>();
    let accountId: string | null = 'acct-1';
    let answer: Answer = {
      status: 200,
      body: { data: [PROJECT], nextCursor: null, revision: 'r1' },
      etag: '"e1"',
    };
    const service = createDaemonOrgProjectCatalog({
      root,
      requests: {
        current: () =>
          Promise.resolve({
            kind: 'ready' as const,
            accountId,
            credentialGeneration: 1,
          }),
        request: (input) => {
          requests.push(input);
          return Promise.resolve({
            kind: 'response' as const,
            credentialGeneration: 1,
            accountId,
            ...answer,
          });
        },
        onAccountChanged: (listener): (() => void) => {
          accountListeners.add(listener);
          return (): void => {
            accountListeners.delete(listener);
          };
        },
      },
      capabilities: () =>
        Promise.resolve(options.capabilities ?? ['org-projects-v1']),
      available: (): boolean => true,
      currentContext: () => Promise.resolve(ORG),
      subscribeContext: (): (() => void) => (): void => undefined,
    });
    const events: unknown[] = [];
    service.subscribe((snapshot) => {
      events.push(snapshot);
    });
    return {
      service,
      root,
      requests,
      events,
      answer(next): void {
        answer = next;
      },
      switchAccount(next): void {
        accountId = next;
        accountListeners.forEach((listener) => {
          listener();
        });
      },
    };
  }

  it('fetches through the request port under the daemon account and owns the disk cache', async () => {
    const h = daemonCatalog();
    await h.service.initialize();
    const snapshot = await h.service.list(ORG);
    expect(snapshot).toMatchObject({
      revision: 'r1',
      error: null,
      stale: false,
    });
    expect(snapshot.projects.map((project) => project.id)).toEqual(['p-1']);
    expect(h.requests).toHaveLength(1);
    expect(h.requests[0]).toMatchObject({
      path: '/api/v1/projects/catalog?context=org%3Aorg-1',
      expectedAccountId: 'acct-1',
      audience: { operation: 'core.orgProject.catalog.list' },
    });
    expect(readdirSync(join(h.root, 'acct-1'))).toEqual([
      'organization-org-1.json',
    ]);
    expect(h.events).toHaveLength(1);
    h.service.dispose();
  });

  it('keeps the projects and revision on a 304 for the same ETag and only refreshes fetchedAt', async () => {
    const h = daemonCatalog();
    await h.service.initialize();
    await h.service.list(ORG);
    h.answer({ status: 304, body: null, etag: '"e1"' });
    const again = await h.service.refresh(ORG);
    expect(h.requests[1]?.ifNoneMatch).toBe('"e1"');
    expect(again).toMatchObject({ revision: 'r1', stale: false, error: null });
    expect(again.projects).toHaveLength(1);
    // Only the freshness stamp can change, as main's service did before the
    // move: every broadcast carries the same revision and projects.
    expect(h.events.length).toBeLessThanOrEqual(2);
    for (const event of h.events)
      expect(event).toMatchObject({
        revision: 'r1',
        projects: [{ id: 'p-1' }],
      });
    h.service.dispose();
  });

  it('purges the old account cache and tells mirrors to reset on an account switch', async () => {
    const h = daemonCatalog();
    await h.service.initialize();
    await h.service.list(ORG);
    h.switchAccount('acct-2');
    await tick(20);
    expect(h.events).toContain(null);
    expect(readdirSync(h.root)).not.toContain('acct-1');
    // The new account refetches under its own fence.
    expect(h.requests[h.requests.length - 1]?.expectedAccountId).toBe('acct-2');
    h.service.dispose();
  });

  it('maps 403 to access-changed and a missing capability to unavailable', async () => {
    const h = daemonCatalog();
    await h.service.initialize();
    h.answer({ status: 403, body: null });
    await expect(h.service.refresh(ORG)).resolves.toMatchObject({
      error: 'access-changed',
    });
    const none = daemonCatalog({ capabilities: [] });
    await none.service.initialize();
    await expect(none.service.list(ORG)).resolves.toMatchObject({
      error: 'unavailable',
    });
    expect(none.requests).toHaveLength(0);
    h.service.dispose();
    none.service.dispose();
  });

  it('refuses an organization id that would leave the catalog root, before any disk or network', async () => {
    // Each harness root is a mkdtemp under tmpdir(), so three `..` reach it.
    const outside = tmpdir();
    const victimName = `org-catalog-victim-${process.pid}-${Date.now()}`;
    const victim = join(outside, `${victimName}.json`);
    writeFileSync(victim, '{"keep":true}\n');
    const escapes = [
      `x/../../../${victimName}`,
      `x\\..\\..\\..\\${victimName}`,
      '../../escape',
    ];
    try {
      for (const capabilities of [[], ['org-projects-v1']]) {
        const h = daemonCatalog({ capabilities });
        await h.service.initialize();
        for (const organizationId of escapes) {
          const context = { kind: 'organization', organizationId } as const;
          await expect(h.service.list(context)).resolves.toMatchObject({
            error: 'unavailable',
          });
          await expect(h.service.refresh(context)).resolves.toMatchObject({
            error: 'unavailable',
          });
          expect(h.service.peek(context)).toMatchObject({
            error: 'unavailable',
          });
        }
        expect(h.requests).toHaveLength(0);
        expect(readdirSync(h.root)).toEqual([]);
        h.service.dispose();
      }
      expect(readFileSync(victim, 'utf8')).toBe('{"keep":true}\n');
      expect(
        readdirSync(outside).filter((name) => name.startsWith(victimName)),
      ).toEqual([`${victimName}.json`]);
    } finally {
      rmSync(victim, { force: true });
    }
  });

  it('sends the install id main passed once with a preference, then refetches unconditionally', async () => {
    const h = daemonCatalog();
    await h.service.initialize();
    h.service.setInstallId('install-1');
    await h.service.list(ORG);
    await h.service.setPreference(ORG, 'p-1', 'ADDED');
    const put = h.requests.find((request) => request.method === 'PUT');
    expect(put).toMatchObject({
      path: '/api/v1/projects/p-1/preference',
      body: { preference: 'ADDED', deviceId: 'install-1' },
    });
    const after = h.requests[h.requests.length - 1];
    expect(after?.path).toContain('deviceId=install-1');
    expect(after?.ifNoneMatch).toBeUndefined();
    h.service.dispose();
  });

  it('main answers from the daemon only: mirror before listeners, reconcile in main, offline on outage', async () => {
    const reconcile = jest.fn((): Promise<void> => Promise.resolve());
    const pending: unknown[] = [];
    let wake: (() => void) | null = null;
    const emit = (item: unknown): void => {
      pending.push(item);
      wake?.();
    };
    async function* frames(): AsyncGenerator<{ kind: 'item'; item: unknown }> {
      for (;;) {
        if (pending.length === 0)
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        yield { kind: 'item', item: pending.shift() };
      }
    }
    const query = jest.fn();
    const client = {
      query,
      instruction: jest.fn(),
      openStream: jest.fn(() =>
        Promise.resolve({ close: (): void => undefined, frames: frames() }),
      ),
    };
    let service: MainOrgProjectCatalogService | null = null;
    jest.isolateModules(() => {
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'a', canonicalDataRoot: '/x' }),
        getElectronDaemonConnections: (): unknown => ({
          get: (): Promise<unknown> =>
            Promise.resolve({
              client,
              signal: new AbortController().signal,
              lease: { register: (): (() => void) => (): void => undefined },
            }),
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => false,
        }),
      }));
      jest.doMock('../lib/install-identity', () => ({
        getInstallId: (): Promise<string> => Promise.resolve('install-1'),
      }));
      jest.doMock('../local-only/hosted-features', () => ({
        organizationProjectsAvailable: (): boolean => true,
      }));
      jest.doMock('../services/org-project-private-memory-reconcile', () => ({
        reconcileOrgProjectPrivateMemory: reconcile,
      }));
      const main: {
        createOrgProjectCatalogService: () => MainOrgProjectCatalogService;
      } = jest.requireActual('../services/org-project-catalog-service');
      service = main.createOrgProjectCatalogService();
    });
    if (service === null) throw new Error('main catalog not created');
    const catalog: MainOrgProjectCatalogService = service;
    await catalog.initialize();
    expect(client.openStream).toHaveBeenCalledWith(
      'core.orgProject.catalog.events',
      { installId: 'install-1' },
      expect.anything(),
    );
    expect(catalog.peek(ORG)).toBeNull();
    const seen: unknown[] = [];
    catalog.subscribe(() => {
      seen.push(catalog.peek(ORG)?.revision);
    });
    const snapshot = {
      context: 'org:org-1',
      revision: 'r9',
      projects: [],
      fetchedAt: '2026-12-14T00:00:00.000Z',
      stale: false,
      error: null,
    };
    await tick();
    emit({ snapshot });
    await tick();
    expect(seen).toEqual(['r9']);
    expect(reconcile).toHaveBeenCalledWith(snapshot);
    query.mockRejectedValueOnce(new Error('daemon gone'));
    await expect(catalog.list(ORG)).resolves.toMatchObject({
      revision: 'r9',
      stale: true,
      error: 'offline',
    });
    emit({ snapshot: null });
    await tick();
    expect(catalog.peek(ORG)).toBeNull();
    catalog.dispose();
  });

  it('a caller abort ends its wait for a first fetch and for a preference change, refuses an unsent change, and the catalog still catches up (CAN-9910)', async () => {
    // core.orgProject.catalog.list and core.orgProject.catalog.setPreference
    // pass their handler context's signal to these service calls.
    const root = mkdtempSync(join(tmpdir(), 'org-catalog-abort-'));
    const requests: PortRequest[] = [];
    const held: (() => void)[] = [];
    const service = createDaemonOrgProjectCatalog({
      root,
      requests: {
        current: () =>
          Promise.resolve({
            kind: 'ready' as const,
            accountId: 'acct-1',
            credentialGeneration: 1,
          }),
        // Answers only when released; an aborted request fails, as the port's.
        request: (input) => {
          requests.push(input);
          return new Promise((resolve, reject) => {
            input.signal?.addEventListener(
              'abort',
              () => {
                reject(new Error('aborted'));
              },
              { once: true },
            );
            held.push(() => {
              resolve({
                kind: 'response' as const,
                credentialGeneration: 1,
                accountId: 'acct-1',
                status: 200,
                body:
                  input.method === 'PUT'
                    ? {}
                    : { data: [PROJECT], nextCursor: null, revision: 'r1' },
                etag: '"e1"',
              });
            });
          });
        },
        onAccountChanged: (): (() => void) => (): void => undefined,
      },
      capabilities: () => Promise.resolve(['org-projects-v1']),
      available: (): boolean => true,
      currentContext: () => Promise.resolve(ORG),
      subscribeContext: (): (() => void) => (): void => undefined,
    });
    const sent = async (count: number): Promise<void> => {
      for (let i = 0; i < 200 && requests.length < count; i += 1) await tick();
      expect(requests).toHaveLength(count);
    };
    const cancelled = { payload: { kind: 'cancelled' } };
    try {
      await service.initialize();
      const listing = new AbortController();
      const listed = service.list(ORG, listing.signal);
      await sent(1);
      listing.abort();
      await expect(listed).rejects.toMatchObject(cancelled);
      // The fetch it stopped waiting for still lands for every other reader.
      held.shift()?.();
      await expect(service.list(ORG)).resolves.toMatchObject({
        revision: 'r1',
        error: null,
      });

      const unsent = new AbortController();
      unsent.abort();
      await expect(
        service.setPreference(ORG, 'p-1', 'ADDED', unsent.signal),
      ).rejects.toMatchObject(cancelled);
      expect(requests).toHaveLength(1);

      const change = new AbortController();
      const changing = service.setPreference(
        ORG,
        'p-1',
        'ADDED',
        change.signal,
      );
      await sent(2);
      expect(requests[1]).toMatchObject({
        method: 'PUT',
        signal: change.signal,
      });
      change.abort();
      await expect(changing).rejects.toMatchObject(cancelled);
      // The change may have applied, so the catalog refreshes anyway.
      await sent(3);
      expect(requests[2]?.method ?? 'GET').toBe('GET');
    } finally {
      // Let the held refresh land before the root goes, so no write recreates it.
      for (const release of held) release();
      await service.list(ORG).catch(() => undefined);
      for (let i = 0; i < 20; i += 1) await tick();
      service.dispose();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('shared skills through core-daemon (CAN-9911 S2)', () => {
  const sk = {
    platform: 'darwin' as PlatformOperatingSystem,
    down: false,
    // One session's connection lost ('read' or 'write'); '' for none.
    downFor: '',
    // That loss also closes every session already open.
    closesOpen: false,
    // The precheck's read answers, then every other open session ends:
    // 'lost' (a tagged connection loss) or 'hold' (a W5 recovery hold).
    endOnRead: '',
    advertised: true,
    lanes: false,
    capable: true,
    // The account main's share credentials resolve to (CAN-10540).
    credAccount: 'acct-1',
    send: ((): Promise<unknown> => Promise.resolve(undefined)) as (
      op: string,
    ) => Promise<unknown>,
  };
  const initial = { ...sk };
  const callers: unknown[] = [];
  const sent: Array<[string, unknown]> = [];
  const cloud = {
    json: jest.fn(),
    conditional: jest.fn(),
    noContent: jest.fn(),
  };
  const capability = jest.fn();
  const WINDOW = { sender: { id: 7 } };
  const REMOTE = { sender: { id: 98 } };
  const DETAIL = { id: 'sk-1', owner: { type: 'user', id: 'u1' }, extra: [1] };
  const PAGE = { skills: [DETAIL], nextCursor: 'c2' };
  const PUBLIC = { externalId: 'pub-1', sharePath: '/s/1' };
  // CAN-10540: a create's or update's answer, and the local skill it links.
  const SHARED = {
    ...DETAIL,
    name: 'review',
    description: 'Review the diff.',
    contentHash: 'h1',
    shareScope: 'organization',
    createdBy: { id: 'u1', name: 'Alice', email: null },
    createdAt: '2026-12-18T00:00:00.000Z',
    updatedAt: '2026-12-18T00:00:00.000Z',
    canUpdate: true,
    canDelete: true,
    publicShare: null,
    rawSkill: '---\nname: review\n---\nReview the diff.\n',
  };
  const SOURCE = 'custom:app/review';
  const RAW = '---\nname: review\n---\nReview the diff.\n';
  const link = jest.fn<void, unknown[]>();
  const unlink = jest.fn<void, unknown[]>();
  const actual = <T extends object>(path: string): T =>
    jest.requireActual<T>(path);

  const MOCKS: ReadonlyArray<[string, () => unknown]> = [
    [
      '@canopy/core-platform',
      () => ({
        ...actual('@canopy/core-platform'),
        hostPlatformOperatingSystem: () => sk.platform,
      }),
    ],
    [
      '../remote-control/host/bridge-window',
      () => ({
        ...actual('../remote-control/host/bridge-window'),
        isRemoteBridgeSender: ({ id }: { id: number }) => id === 98,
      }),
    ],
    [
      // Its own health: other describes' mocks may still be registered.
      '../canopy-runtime/electron-daemon-health',
      () => ({
        getElectronDaemonHealth: () => ({
          isLatched: (): boolean => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }),
    ],
    [
      '../canopy-runtime/electron-daemon-access',
      () => {
        const { markUnreachable, electronDaemonRefusal } = actual<{
          markUnreachable: (error: unknown, reason: string) => Error;
          electronDaemonRefusal: () => Error;
        }>('../canopy-runtime/electron-daemon-connection');
        const { getDataDir } = actual<{ getDataDir: () => string }>(
          '../lib/paths',
        );
        // Why a session ends: a lost connection is tagged unreachable; a W5
        // recovery hold is the connection service's untagged refusal.
        const ended = (why: string): Error =>
          why === 'hold'
            ? electronDaemonRefusal()
            : markUnreachable(new Error('closed'), 'connection_lost');
        // One session per connection: a closed one dispatches nothing.
        const open: AbortController[] = [];
        const session = (): { signal: AbortSignal; client: object } => {
          const controller = new AbortController();
          open.push(controller);
          const call = (op: string, params: unknown): Promise<unknown> => {
            if (controller.signal.aborted) {
              const reason: unknown = controller.signal.reason;
              return Promise.reject(
                reason instanceof Error ? reason : new Error('closed'),
              );
            }
            sent.push([op, params]);
            // The precheck's read answers, then the other sessions end.
            if (sk.endOnRead !== '' && op.endsWith('.get'))
              for (const other of open)
                if (other !== controller) other.abort(ended(sk.endOnRead));
            return sk.send(op);
          };
          return {
            signal: controller.signal,
            client: {
              signal: controller.signal,
              manifest: { has: (): boolean => sk.advertised },
              query: call,
              instruction: call,
            },
          };
        };
        return {
          getElectronDaemonFilesContext: () =>
            Promise.resolve({
              canonicalDataRoot: getDataDir(),
              authorityId: 'a',
            }),
          getElectronDaemonConnections: () => ({
            get: (caller: unknown) => {
              const lost =
                sk.downFor !== '' &&
                typeof caller === 'object' &&
                caller !== null &&
                'clientInstanceId' in caller &&
                caller.clientInstanceId ===
                  `electron-main:skill-shared-${sk.downFor}`;
              if (lost && sk.closesOpen)
                for (const controller of open.splice(0))
                  controller.abort(ended('lost'));
              if (sk.down || lost)
                return Promise.reject(
                  markUnreachable(new Error('closed'), 'connection_lost'),
                );
              callers.push(caller);
              return Promise.resolve(session());
            },
          }),
        };
      },
    ],
    [
      '../lib/canopy-cloud-account-store',
      () => ({
        ...actual('../lib/canopy-cloud-account-store'),
        peekCanopyCloudAccountId: () => 'acct-1',
      }),
    ],
    [
      '../canopy-cloud/client',
      () => ({
        ...actual('../canopy-cloud/client'),
        assertCanopyCloudCapability: (...args: unknown[]) => {
          capability(...args);
          return sk.capable
            ? Promise.resolve()
            : Promise.reject(new Error('skills-crud-v1 unsupported'));
        },
        requestCanopyCloudJson: cloud.json,
        requestCanopyCloudJsonConditional: cloud.conditional,
        requestCanopyCloudNoContent: cloud.noContent,
        resolveCanopyCloudCredentialContext: () =>
          Promise.resolve({
            baseUrl: 'https://cloud.test',
            apiKey: 'k',
            account: { id: sk.credAccount },
          }),
        runWithCanopyCloudAccountBinding: (
          _account: unknown,
          _changed: unknown,
          run: () => Promise<unknown>,
        ) => run(),
      }),
    ],
    [
      '../skills/resource-lanes',
      () => ({
        ...actual('../skills/resource-lanes'),
        skillResourceContextEnabled: () => sk.lanes,
        skillContextSnapshot: () => Promise.resolve('snap'),
        assertSkillContext: () => Promise.resolve(),
        assertSkillContextSnapshot: () => Promise.resolve(),
        // One personal lane, read through the route's lane fetch.
        listSkillLanes: async (
          _request: unknown,
          fetch: (...lane: unknown[]) => Promise<{ body?: unknown }>,
        ) => (await fetch({ kind: 'personal' }, undefined, '"e1"')).body,
      }),
    ],
    [
      '../skills/skill-install-context',
      () => ({
        ...actual('../skills/skill-install-context'),
        getSharedSkillInstallIds: () => Promise.resolve(new Set(['b', 'a'])),
        // The local source a share reads under resource contexts.
        assertStoredSkillContext: () => Promise.resolve(),
        assertSkillShareOrigin: () => Promise.resolve(),
      }),
    ],
    [
      '../skills/skill-service',
      () => ({
        ...actual('../skills/skill-service'),
        readRawSkill: () => Promise.resolve(RAW),
        writeSkillRemoteMetadata: (...args: unknown[]) => {
          link(...args);
          return Promise.resolve();
        },
        // CAN-9911: main's link clear goes to core-daemon's skills writer,
        // which this connection fake does not serve; main's links are
        // observed here, as its link writes are.
        clearSkillRemoteMetadataByRemoteId: (...args: unknown[]) => {
          unlink(...args);
          return Promise.resolve(0);
        },
      }),
    ],
  ];

  type Route = (event: unknown, arg: unknown) => Promise<unknown>;
  let route: Record<string, Route>;
  let ClientError: typeof CanopyClientErrorType;
  const ROUTES: ReadonlyArray<[string, string, unknown, unknown]> = [
    [
      'list',
      'listSharedSkillsViaDaemon',
      { limit: 5 },
      { page: PAGE, etag: null },
    ],
    ['get', 'getSharedSkillViaDaemon', 'sk-1', DETAIL],
    [
      'publishToPublic',
      'publishSkillPublicShareViaDaemon',
      'sk-1',
      { publicShare: PUBLIC },
    ],
    ['revokePublic', 'revokeSkillPublicShareViaDaemon', 'sk-1', null],
    // CAN-10540: the hosted delete, create and update.
    ['delete', 'deleteSharedSkillViaDaemon', 'sk-1', null],
    [
      'create',
      'createSharedSkillViaDaemon',
      { rawSkill: RAW, shareScope: 'private' },
      SHARED,
    ],
    [
      'update',
      'updateSharedSkillViaDaemon',
      { skillId: 'sk-1', rawSkill: RAW },
      SHARED,
    ],
  ];
  /** Main's in-process cloud client answers what the cloud sent the daemon. */
  const mainAnswers = (answer: unknown): void => {
    cloud.json.mockResolvedValue(
      (answer as { page?: unknown })?.page ?? answer,
    );
    cloud.noContent.mockResolvedValue(undefined);
  };

  function reset(platform: PlatformOperatingSystem = 'darwin'): void {
    Object.assign(sk, initial, { platform });
    callers.length = 0;
    sent.length = 0;
    for (const fn of [...Object.values(cloud), capability, link, unlink])
      fn.mockReset();
    for (const fn of Object.values(cloud))
      fn.mockRejectedValue(new Error('in-process cloud call'));
  }

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      for (const [path, factory] of MOCKS) jest.doMock(path, factory);
      route = (await import('../lib/daemon-skill-shared-route')) as never;
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      (await import('../skills/skill-handlers')).registerSkillHandlers();
    });
  });
  afterAll(() => {
    for (const [path] of MOCKS) jest.dontMock(path);
  });
  beforeEach(() => reset());

  describe.each(['darwin', 'linux', 'win32'] as const)('on %s', (platform) => {
    beforeEach(() => reset(platform));

    it.each(ROUTES)(
      '%s: the daemon answers from its peer-only sender; a decline gets the same answer from main',
      async (op, name, arg, answer) => {
        sk.send = (): Promise<unknown> => Promise.resolve(answer);
        const routed = await route[name](WINDOW, arg);
        const grant = ['list', 'get'].includes(op) ? 'read' : 'write';
        expect(sent).toEqual([
          [
            `core.catalog.skill.shared.${op}`,
            expect.objectContaining({
              _meta: { expectedCloudAccountId: 'acct-1' },
            }),
          ],
        ]);
        expect(callers).toEqual([
          expect.objectContaining({
            clientInstanceId: `electron-main:skill-shared-${grant}`,
            grants: [`core.catalog.skill.shared.${grant}`],
          }),
        ]);
        expect(capability).toHaveBeenCalledWith('skills-crud-v1', undefined);
        expect(cloud.json).not.toHaveBeenCalled();
        // Rollback: a daemon without the op declines, and main answers the
        // same value, byte for byte.
        reset(platform);
        sk.advertised = false;
        mainAnswers(answer);
        const fallback = await route[name](WINDOW, arg);
        expect(JSON.stringify(fallback)).toBe(JSON.stringify(routed));
        expect(sent).toEqual([]);
      },
    );

    it.each(ROUTES)(
      '%s: a window fails closed with the daemon down; Remote Control runs in process; no capability, no send',
      async (_op, name, arg, answer) => {
        sk.down = true;
        await expect(route[name](WINDOW, arg)).rejects.toThrow(
          "The app's background service is unavailable. Try again in a moment.",
        );
        expect(cloud.json).not.toHaveBeenCalled();
        expect(capability).not.toHaveBeenCalled();
        mainAnswers(answer);
        await route[name](REMOTE, arg);
        expect(capability).toHaveBeenCalledTimes(1);
        reset(platform);
        sk.capable = false;
        await expect(route[name](WINDOW, arg)).rejects.toThrow(
          'skills-crud-v1 unsupported',
        );
        expect(sent).toEqual([]);
      },
    );
  });

  // CAN-10540: develop deleted in process, so a Remote Control unshare must
  // survive a daemon that drops mid-call. The precheck read keeps the outer
  // caller's kind.
  it("delete: a Remote Control unshare whose precheck read loses the daemon deletes in process; a window's refuses", async () => {
    const lost = (): void => {
      sk.lanes = true;
      // The precheck's read session drops, and the write session's lease
      // lapsed before the send.
      sk.downFor = 'read';
      sk.send = (): Promise<never> =>
        Promise.reject(
          new ClientError({
            kind: 'not_found',
            message: DAEMON_LEASE_REQUIRED_MESSAGE,
            retry: { kind: 'never' },
          }),
        );
      cloud.json.mockResolvedValue(DETAIL);
      cloud.noContent.mockResolvedValue(undefined);
    };
    lost();
    await expect(
      route['deleteSharedSkillViaDaemon'](REMOTE, 'sk-1'),
    ).resolves.toBeUndefined();
    expect(cloud.noContent).toHaveBeenCalledTimes(1);
    expect(cloud.noContent).toHaveBeenCalledWith(
      expect.stringMatching(/\/skills\/sk-1$/),
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(sent.map(([op]) => op)).toEqual([
      'core.catalog.skill.shared.delete',
    ]);
    reset();
    lost();
    await expect(
      route['deleteSharedSkillViaDaemon'](WINDOW, 'sk-1'),
    ).rejects.toThrow(
      "The app's background service is unavailable. Try again in a moment.",
    );
    expect(cloud.noContent).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it("delete: a Remote Control unshare whose daemon disconnects during the precheck, its write lease still valid, deletes in process; a window's refuses", async () => {
    const dropped = (): void => {
      sk.lanes = true;
      // The daemon disconnects while the precheck reads: the read session
      // can't connect and the write session already open closes.
      sk.downFor = 'read';
      sk.closesOpen = true;
      sk.send = (): Promise<unknown> => Promise.resolve(null);
      cloud.json.mockResolvedValue(DETAIL);
      cloud.noContent.mockResolvedValue(undefined);
    };
    dropped();
    await expect(
      route['deleteSharedSkillViaDaemon'](REMOTE, 'sk-1'),
    ).resolves.toBeUndefined();
    expect(cloud.noContent).toHaveBeenCalledTimes(1);
    expect(cloud.noContent).toHaveBeenCalledWith(
      expect.stringMatching(/\/skills\/sk-1$/),
      expect.objectContaining({ method: 'DELETE' }),
    );
    expect(sent).toEqual([]);
    reset();
    dropped();
    await expect(
      route['deleteSharedSkillViaDaemon'](WINDOW, 'sk-1'),
    ).rejects.toThrow(
      "The app's background service is unavailable. Try again in a moment.",
    );
    expect(cloud.noContent).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('delete: a W5 recovery hold that ends the session during the precheck is passed on: nothing sent, nothing deleted in process', async () => {
    const held = (): void => {
      sk.lanes = true;
      sk.endOnRead = 'hold';
      sk.send = (op): Promise<unknown> =>
        Promise.resolve(op.endsWith('.get') ? DETAIL : null);
      cloud.json.mockResolvedValue(DETAIL);
      cloud.noContent.mockResolvedValue(undefined);
    };
    for (const caller of [REMOTE, WINDOW]) {
      reset();
      held();
      await expect(
        route['deleteSharedSkillViaDaemon'](caller, 'sk-1'),
      ).rejects.toThrow('Desktop daemon is not accepting this call now.');
      // Only the precheck's read went out; no daemon or in-process DELETE.
      expect(sent.map(([op]) => op)).toEqual(['core.catalog.skill.shared.get']);
      expect(cloud.noContent).not.toHaveBeenCalled();
    }
  });

  // CAN-10540: create and update. The share dialog's IPC calls them.
  const share = async (
    channel: string,
    request: object,
    caller: object = WINDOW,
  ): Promise<unknown> => {
    let result: unknown;
    // One module registry for the handler and the route it imports, so the
    // share classifier sees the route's error classes. The outer handlers
    // are restored after, so nothing registered here leaks.
    const saved = new Map(handlers);
    try {
      await jest.isolateModulesAsync(async () => {
        (await import('../skills/skill-handlers')).registerSkillHandlers();
        result = await (handlers.get(channel) as Handler)(caller, request);
      });
    } finally {
      handlers.clear();
      for (const [key, value] of saved) handlers.set(key, value);
    }
    return result;
  };

  it('create and update: the IPC channels send the body main built after its checks, then link the local skill', async () => {
    sk.send = (): Promise<unknown> => Promise.resolve(SHARED);
    const sha = createHash('sha256').update(RAW).digest('hex');
    await expect(
      share(SKILLS_CHANNELS.SHARED_CREATE, {
        sourceSkillId: SOURCE,
        expectedSourceSha256: sha,
        rawSkill: RAW,
        shareScope: 'organization',
        teamId: 't-1',
        organizationId: 'org-1',
        committedPackageUploadId: 'up-1',
        expectedAudience: 'organization',
      }),
    ).resolves.toEqual({ ok: true, value: SHARED });
    await expect(
      share(SKILLS_CHANNELS.SHARED_UPDATE, {
        sourceSkillId: SOURCE,
        skillId: 'sk-1',
        rawSkill: RAW,
        preservePackage: false,
        expectedContentHash: 'h0',
        expectedCurrentPackageDigest: null,
      }),
    ).resolves.toEqual({ ok: true, value: SHARED });
    // Main's local source fields never cross; the body is main's, in order.
    expect(sent.map(([op, params]) => [op, JSON.stringify(params)])).toEqual([
      [
        'core.catalog.skill.shared.create',
        JSON.stringify({
          rawSkill: RAW,
          shareScope: 'organization',
          organizationId: 'org-1',
          committedPackageUploadId: 'up-1',
          expectedAudience: 'organization',
          _meta: { expectedCloudAccountId: 'acct-1' },
        }),
      ],
      [
        'core.catalog.skill.shared.update',
        JSON.stringify({
          skillId: 'sk-1',
          rawSkill: RAW,
          expectedContentHash: 'h0',
          expectedCurrentPackageDigest: null,
          _meta: { expectedCloudAccountId: 'acct-1' },
        }),
      ],
    ]);
    expect(callers).toEqual([
      expect.objectContaining({
        clientInstanceId: 'electron-main:skill-shared-write',
      }),
      expect.objectContaining({
        clientInstanceId: 'electron-main:skill-shared-write',
      }),
    ]);
    expect(cloud.json).not.toHaveBeenCalled();
    const linked = {
      accountId: 'acct-1',
      remoteId: 'sk-1',
      contentHash: 'h1',
      shareScope: 'organization',
      sharedAt: '2026-12-18T00:00:00.000Z',
    };
    expect(link.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      [SOURCE, linked],
      [SOURCE, linked],
    ]);
    // A create the cloud answers more widely than the person agreed is never
    // linked (CAN-7037).
    reset();
    sk.send = (): Promise<unknown> => Promise.resolve(SHARED);
    await expect(
      share(SKILLS_CHANNELS.SHARED_CREATE, {
        sourceSkillId: SOURCE,
        rawSkill: RAW,
        shareScope: 'private',
        expectedAudience: 'private',
      }),
    ).resolves.toMatchObject({
      ok: false,
      failure: { httpStatus: 409, serverCode: 'audience_changed' },
    });
    expect(sent).toHaveLength(1);
    expect(link).not.toHaveBeenCalled();
  });

  it('create and update: a changed account, a secret or a window outage refuses before the send and links nothing', async () => {
    const secret = `gh${'p'}_${'Q'.repeat(30)}`;
    const refusals: Array<[string, () => void, object]> = [
      // Main's share credentials are for another account than the call's.
      [
        'authentication',
        () => {
          sk.credAccount = 'acct-2';
        },
        { sourceSkillId: SOURCE, rawSkill: RAW },
      ],
      // The secret scan runs before the send, on the routed path too.
      ['unavailable', () => undefined, { rawSkill: `Use ${secret}.\n` }],
      // A window's daemon outage before the send: retryable.
      [
        'connection',
        () => {
          sk.down = true;
        },
        { rawSkill: RAW },
      ],
    ];
    for (const [kind, arrange, request] of refusals)
      for (const [channel, extra] of [
        [SKILLS_CHANNELS.SHARED_CREATE, { shareScope: 'private' }],
        [SKILLS_CHANNELS.SHARED_UPDATE, { skillId: 'sk-1' }],
      ] as const) {
        reset();
        arrange();
        sk.send = (): Promise<unknown> => Promise.resolve(SHARED);
        const result = await share(channel, { ...request, ...extra });
        expect(result).toMatchObject({
          ok: false,
          failure: {
            kind,
            stage: 'access',
            commitState: 'not-committed',
            retryable: kind === 'connection',
          },
        });
        expect(JSON.stringify(result)).not.toContain(secret);
        expect(sent).toEqual([]);
        expect(cloud.json).not.toHaveBeenCalled();
        expect(link).not.toHaveBeenCalled();
      }
  });

  it('create and update: a daemon reply missing rawSkill fails with an unknown outcome and links nothing', async () => {
    const incomplete = Object.fromEntries(
      Object.entries(SHARED).filter(([key]) => key !== 'rawSkill'),
    );
    for (const [channel, request] of [
      [SKILLS_CHANNELS.SHARED_CREATE, { sourceSkillId: SOURCE, rawSkill: RAW }],
      [
        SKILLS_CHANNELS.SHARED_UPDATE,
        { sourceSkillId: SOURCE, skillId: 'sk-1', rawSkill: RAW },
      ],
    ] as const) {
      reset();
      sk.send = (): Promise<unknown> => Promise.resolve(incomplete);
      await expect(share(channel, request)).resolves.toMatchObject({
        ok: false,
        failure: { kind: 'unknown', stage: 'publish', commitState: 'unknown' },
      });
      expect(sent).toHaveLength(1);
      expect(link).not.toHaveBeenCalled();
    }
  });

  // CAN-10585: the IPC handler's credential-bound check is the share's only
  // skills-crud-v1 probe, so a capability that flips afterwards refuses nothing.
  it('create and update: the share dialog probes skills-crud-v1 once, from a window and from Remote Control', async () => {
    for (const caller of [WINDOW, REMOTE])
      for (const [channel, request] of [
        [
          SKILLS_CHANNELS.SHARED_CREATE,
          { sourceSkillId: SOURCE, rawSkill: RAW },
        ],
        [
          SKILLS_CHANNELS.SHARED_UPDATE,
          { sourceSkillId: SOURCE, skillId: 'sk-1', rawSkill: RAW },
        ],
      ] as const) {
        reset();
        sk.send = (): Promise<unknown> => Promise.resolve(SHARED);
        // The first probe passes; any later one would refuse.
        capability.mockImplementation(() => {
          if (capability.mock.calls.length > 1) sk.capable = false;
        });
        await expect(share(channel, request, caller)).resolves.toEqual({
          ok: true,
          value: SHARED,
        });
        expect(capability).toHaveBeenCalledTimes(1);
        expect(sent).toHaveLength(1);
        expect(link).toHaveBeenCalledTimes(1);
      }
  });

  // CAN-10585: an in-process send uses the credentials the handler captured
  // before its capability check, so it checks main is still on their account.
  it.each([
    [
      'a window whose daemon declines',
      WINDOW,
      (): void => {
        sk.advertised = false;
      },
    ],
    [
      'Remote Control with the daemon down',
      REMOTE,
      (): void => {
        sk.down = true;
      },
    ],
  ] as const)(
    'create and update in process from %s: credentials for another account than main refuse before the send and link nothing',
    async (_name, caller, arrange) => {
      for (const [channel, request] of [
        [
          SKILLS_CHANNELS.SHARED_CREATE,
          { sourceSkillId: SOURCE, rawSkill: RAW },
        ],
        [
          SKILLS_CHANNELS.SHARED_UPDATE,
          { sourceSkillId: SOURCE, skillId: 'sk-1', rawSkill: RAW },
        ],
      ] as const) {
        reset();
        arrange();
        // The handler captured acct-2's credentials; main is on acct-1.
        sk.credAccount = 'acct-2';
        mainAnswers(SHARED);
        await expect(share(channel, request, caller)).resolves.toMatchObject({
          ok: false,
          failure: {
            kind: 'authentication',
            stage: 'access',
            commitState: 'not-committed',
          },
        });
        expect(sent).toEqual([]);
        expect(cloud.json).not.toHaveBeenCalled();
        expect(link).not.toHaveBeenCalled();
      }
    },
  );

  it('update: under resource contexts the share is read in process just before the send, and its authorized bytes are sent', async () => {
    sk.lanes = true;
    sk.send = (): Promise<unknown> => Promise.resolve(SHARED);
    cloud.json.mockImplementation((path: string) => {
      sent.push(['in-process read', path]);
      return Promise.resolve(SHARED);
    });
    await expect(
      share(SKILLS_CHANNELS.SHARED_UPDATE, {
        sourceSkillId: SOURCE,
        skillId: 'sk-1',
        rawSkill: 'caller bytes',
      }),
    ).resolves.toEqual({ ok: true, value: SHARED });
    expect(sent.map(([op]) => op)).toEqual([
      'in-process read',
      'core.catalog.skill.shared.update',
    ]);
    expect(sent[0]?.[1]).toMatch(/\/skills\/sk-1$/);
    expect(sent[1]?.[1]).toMatchObject({ skillId: 'sk-1', rawSkill: RAW });
    expect(link).toHaveBeenCalledTimes(1);
  });

  it('keeps lanes, owner checks and installed copies in main; serves the IPC channels', async () => {
    sk.lanes = true;
    sk.send = (op): Promise<unknown> =>
      Promise.resolve(
        op.endsWith('.list')
          ? { page: PAGE, etag: '"e2"' }
          : op.endsWith('.get')
            ? DETAIL
            : { publicShare: PUBLIC },
      );
    // The handler imports the route when called: mocks apply in a registry.
    await jest.isolateModulesAsync(async () => {
      const ipc = (channel: string, arg: unknown): unknown =>
        (handlers.get(channel) as Handler)(WINDOW, arg);
      await expect(
        ipc(SKILLS_CHANNELS.SHARED_LIST, { createdBy: 'me' }),
      ).resolves.toEqual(PAGE);
      await expect(ipc(SKILLS_CHANNELS.SHARED_GET, 'sk-1')).resolves.toEqual({
        ...DETAIL,
        installedCopyIds: ['a', 'b'],
      });
      // A lane public-link change checks the share's context first.
      await expect(
        ipc(SKILLS_CHANNELS.SHARED_PUBLISH_PUBLIC, 'sk-1'),
      ).resolves.toEqual(PUBLIC);
      await ipc(SKILLS_CHANNELS.SHARED_REVOKE_PUBLIC, 'sk-1');
      // CAN-10540: skills:shared-delete sends core.catalog.skill.shared.delete
      // after the same check, then clears main's own links.
      await ipc(SKILLS_CHANNELS.SHARED_DELETE, { skillId: 'sk-1' });
    });
    expect(unlink).toHaveBeenCalledWith('sk-1');
    expect(sent.map(([op]) => op.split('.').pop())).toEqual([
      'list',
      'get',
      'get',
      'publishToPublic',
      'get',
      'revokePublic',
      'get',
      'delete',
    ]);
    expect(sent[0]?.[1]).toEqual({
      createdBy: 'me',
      shareScope: 'private',
      ifNoneMatch: '"e1"',
      _meta: { expectedCloudAccountId: 'acct-1' },
    });
    // A cloud refusal reaches main's callers as its cloud client error.
    sk.send = (): Promise<never> =>
      Promise.reject(
        new ClientError({
          kind: 'not_found',
          code: 'core.catalog.skill.shared.notFound',
          message: 'Skill not found',
          retry: { kind: 'never' },
          details: { httpStatus: 404, validatedServerError: true },
        }),
      );
    const refused = route['getSharedSkillViaDaemon'](WINDOW, 'sk-1');
    await expect(refused).rejects.toThrow('Skill not found');
    await expect(refused).rejects.toMatchObject({
      code: 'http-error',
      status: 404,
    });
  });
});

describe('skill residual reads through core-daemon (CAN-9911)', () => {
  const st = {
    platform: 'darwin' as PlatformOperatingSystem,
    down: false,
    lanes: false,
    account: false,
    reply: ((): Promise<unknown> => Promise.resolve(undefined)) as (
      op: string,
    ) => Promise<unknown>,
  };
  const initial = { ...st };
  const sent: Array<[string, unknown]> = [];
  const FRAME = {};
  const event = (id: number): unknown => ({
    sender: { id, mainFrame: FRAME, isDestroyed: (): boolean => false },
    senderFrame: FRAME,
  });
  const WINDOW = event(7);
  const REMOTE = event(98);
  const A = 'aaaaaaaa-0000-5000-8000-000000000001';
  const ROWS = [{ externalId: A, name: 'A', description: '', publisher: 'P' }];
  const RAW = '---\nname: Mine\n---\nBody\n';
  const COMMAND = {
    serverId: 'srv-1',
    transport: 'command',
    connectionStatus: 'unknown',
    reachability: 'unknown',
    configs: [{ configId: 'c1', authStatus: 'unsupported' }],
  };
  const READINESS = {
    status: 'ready',
    requirements: [
      {
        id: 'mcp-linear',
        kind: 'mcp',
        displayName: 'linear',
        required: false,
        affectedSteps: [],
        setupHint: 'Connect the linear MCP server in Settings.',
        status: 'unknown',
        detail: 'Availability could not be verified automatically.',
      },
    ],
  };
  const DEPS = { dependencies: [{ kind: 'mcp' as const, name: 'linear' }] };
  const actual = <T extends object>(path: string): T =>
    jest.requireActual<T>(path);
  const MOCKS: ReadonlyArray<[string, () => unknown]> = [
    [
      'electron',
      () => {
        const electron = actual<{ BrowserWindow: object }>('electron');
        Object.assign(electron.BrowserWindow, { fromWebContents: () => ({}) });
        return electron;
      },
    ],
    [
      '@canopy/core-platform',
      () => ({
        ...actual('@canopy/core-platform'),
        hostPlatformOperatingSystem: () => st.platform,
      }),
    ],
    [
      '../remote-control/host/bridge-window',
      () => ({
        ...actual('../remote-control/host/bridge-window'),
        isRemoteBridgeSender: ({ id }: { id: number }) => id === 98,
      }),
    ],
    [
      '../canopy-runtime/electron-daemon-health',
      () => ({
        getElectronDaemonHealth: () => ({
          isLatched: (): boolean => false,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }),
    ],
    [
      '../canopy-runtime/electron-daemon-access',
      () => {
        const { markUnreachable } = actual<{
          markUnreachable: (error: unknown, reason: string) => Error;
        }>('../canopy-runtime/electron-daemon-connection');
        const { getDataDir } = actual<{ getDataDir: () => string }>(
          '../lib/paths',
        );
        const { signal } = new AbortController();
        const client = {
          signal,
          query: (op: string, params: unknown): Promise<unknown> => {
            sent.push([op, params]);
            return st.reply(op);
          },
        };
        return {
          getElectronDaemonFilesContext: () =>
            Promise.resolve({
              canonicalDataRoot: getDataDir(),
              authorityId: 'a',
            }),
          getElectronDaemonConnections: () => ({
            get: () =>
              st.down
                ? Promise.reject(
                    markUnreachable(new Error('closed'), 'connection_lost'),
                  )
                : Promise.resolve({ signal, client }),
          }),
        };
      },
    ],
    [
      '../skills/resource-lanes',
      () => ({
        ...actual('../skills/resource-lanes'),
        skillResourceContextEnabled: () => st.lanes,
      }),
    ],
    [
      '../local-only/hosted-features',
      () => ({
        ...actual('../local-only/hosted-features'),
        accountMcpConnectionsAvailable: () => st.account,
      }),
    ],
    [
      '../canopy-cloud/publisher-skill-catalog',
      () => ({ listPublisherSkills: () => Promise.resolve(ROWS) }),
    ],
    [
      '../pipelines/pipeline-package-install-store',
      () => ({
        ...actual('../pipelines/pipeline-package-install-store'),
        listCapabilityPackageInstalls: () =>
          Promise.resolve([
            {
              owner: { kind: 'skill', localId: 'mine' },
              originExternalId: A,
              distributionMode: 'package',
              packageDigest: 'sha256:d',
            },
          ]),
      }),
    ],
    [
      '../skills/skill-install-context',
      () => ({
        ...actual('../skills/skill-install-context'),
        filterStoredSkillContexts: (rows: unknown) => Promise.resolve(rows),
      }),
    ],
    [
      '../skills/skill-service',
      () => ({
        ...actual('../skills/skill-service'),
        loadSkills: () => ({
          success: true,
          data: [{ name: 'mine', sourceId: 'custom:app' }],
        }),
        readRawSkill: () => Promise.resolve(RAW),
      }),
    ],
    [
      '../skills/skill-dependency-readiness',
      () => ({
        ...actual('../skills/skill-dependency-readiness'),
        getSkillDependencyReadiness: () => Promise.resolve(READINESS),
      }),
    ],
  ];

  type Route = typeof SkillCatalogRoute;
  let route: Route;
  let ClientError: typeof CanopyClientErrorType;
  let local: Record<string, Handler>;
  const declined = (): Promise<never> =>
    Promise.reject(
      new ClientError({
        kind: 'unavailable',
        code: 'core.catalog.skillsUnavailable',
        message: 'Skills cannot be read right now.',
        retry: { kind: 'same_request' },
        details: { reason: 'read_failed' },
      }),
    );
  const answers = (op: string): Promise<unknown> =>
    Promise.resolve(
      op.endsWith('publisher.list')
        ? { skills: ROWS }
        : op.endsWith('file.read')
          ? { entryId: 'e', content: RAW, binary: false, truncated: false }
          : { readiness: READINESS, mcpStatuses: [COMMAND] },
    );

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      for (const [path, factory] of MOCKS) jest.doMock(path, factory);
      route = await import('../lib/daemon-skill-catalog-route');
      ({ CanopyClientError: ClientError } =
        await import('@canopy/core-client'));
      (await import('../skills/skill-handlers')).registerSkillHandlers();
      local = Object.fromEntries(
        [
          SKILLS_CHANNELS.MARKETPLACE_LIST,
          SKILLS_CHANNELS.READ_RAW,
          SKILLS_CHANNELS.DEPENDENCY_READINESS,
        ].map((channel) => [channel, handlers.get(channel) as Handler]),
      );
    });
  });
  afterAll(() => {
    for (const [path] of MOCKS) jest.dontMock(path);
  });
  function reset(platform: PlatformOperatingSystem = 'darwin'): void {
    Object.assign(st, initial, { platform, reply: answers });
    sent.length = 0;
  }
  beforeEach(() => reset());

  describe.each(['darwin', 'linux', 'win32'] as const)('on %s', (platform) => {
    beforeEach(() => reset(platform));
    const inProcess = jest.fn();
    const CASES: ReadonlyArray<
      [string, string, () => Promise<unknown>, unknown, unknown]
    > = [
      [
        'publisher list',
        'core.catalog.skill.publisher.list',
        () => route.listWindowPublisherSkills(inProcess),
        {},
        ROWS,
      ],
      [
        'raw skill',
        'core.catalog.skill.file.read',
        () => route.readWindowRawSkill('mine', inProcess),
        {
          skill: { sourceId: 'custom:app', skillName: 'mine' },
          filePath: 'SKILL.md',
        },
        RAW,
      ],
      [
        'dependency readiness',
        'core.catalog.skill.dependencyReadiness.get',
        () => route.readWindowSkillDependencies(DEPS, inProcess),
        DEPS,
        READINESS,
      ],
    ];

    it.each(CASES)(
      '%s: the daemon answers; a decline or the context gate gets the same answer from main',
      async (_name, op, call, params, answer) => {
        inProcess.mockReset().mockResolvedValue(answer);
        const routed = await call();
        expect(sent).toEqual([[op, params]]);
        expect(inProcess).not.toHaveBeenCalled();
        reset(platform);
        st.reply = declined;
        expect(JSON.stringify(await call())).toBe(JSON.stringify(routed));
        expect(inProcess).toHaveBeenCalledTimes(1);
        reset(platform);
        st.lanes = true;
        await call();
        expect(sent).toEqual([]);
        expect(inProcess).toHaveBeenCalledTimes(2);
      },
    );

    it.each(CASES)(
      '%s: a window fails closed with the daemon down',
      async (_name, _op, call) => {
        inProcess.mockReset();
        st.down = true;
        await expect(call()).rejects.toThrow(
          'Skills cannot be read right now.',
        );
        expect(inProcess).not.toHaveBeenCalled();
      },
    );
  });

  it("keeps main's identity rule, binary files, and its own MCP state in main", async () => {
    const inProcess = jest.fn().mockResolvedValue('main');
    for (const id of ['../escape', 'github:x/y']) {
      await expect(route.readWindowRawSkill(id, inProcess)).resolves.toBe(
        'main',
      );
    }
    expect(sent).toEqual([]);
    st.reply = (): Promise<unknown> =>
      Promise.resolve({
        entryId: 'e',
        content: '',
        binary: true,
        truncated: false,
      });
    await expect(route.readWindowRawSkill('mine', inProcess)).resolves.toBe(
      'main',
    );
    const readiness = jest.fn().mockResolvedValue(READINESS);
    st.account = true;
    await route.readWindowSkillDependencies(DEPS, readiness);
    expect(sent).toHaveLength(1);
    st.account = false;
    for (const status of [
      { ...COMMAND, handler: 'account' },
      {
        ...COMMAND,
        transport: 'http',
        handler: 'canopy',
        configs: [{ configId: 'c1', authStatus: 'not_connected' }],
      },
    ]) {
      st.reply = (): Promise<unknown> =>
        Promise.resolve({ readiness: READINESS, mcpStatuses: [status] });
      await route.readWindowSkillDependencies(DEPS, readiness);
    }
    expect(readiness).toHaveBeenCalledTimes(3);
    expect(sent).toHaveLength(3);
  });

  it('serves the IPC channels to windows from the daemon and Remote Control in process', async () => {
    const overlaid = [
      {
        ...ROWS[0],
        installedSkillName: 'mine',
        installedPackageDigest: 'sha256:d',
      },
    ];
    // The handlers import the route when called: mocks apply in a registry.
    await jest.isolateModulesAsync(async () => {
      for (const from of [WINDOW, REMOTE]) {
        sent.length = 0;
        await expect(
          local[SKILLS_CHANNELS.MARKETPLACE_LIST](from),
        ).resolves.toEqual(overlaid);
        await expect(
          local[SKILLS_CHANNELS.READ_RAW](from, 'mine'),
        ).resolves.toBe(RAW);
        await expect(
          local[SKILLS_CHANNELS.DEPENDENCY_READINESS](from, DEPS),
        ).resolves.toEqual(READINESS);
        expect(sent.map(([op]) => op)).toEqual(
          from === WINDOW
            ? [
                'core.catalog.skill.publisher.list',
                'core.catalog.skill.file.read',
                'core.catalog.skill.dependencyReadiness.get',
              ]
            : [],
        );
      }
    });
    // Main's request check runs first, on either path.
    await expect(
      local[SKILLS_CHANNELS.DEPENDENCY_READINESS](WINDOW, { dependencies: 1 }),
    ).rejects.toThrow('Invalid skill dependency readiness request');
  });
});

describe('org project links on core-daemon (CAN-10302)', () => {
  // Pins what the `org-projects:links-list` and `org-projects:links-decide`
  // IPC channels answer once main routes them to `core.orgProject.links.list`
  // and `core.orgProject.links.decide` on the daemon. Parity notes: the
  // daemon reads the W5 index and manifests directly, leaving out what main's
  // sidebar read left out (unreadable manifests, single-repo workspaces
  // without an absolute path), and treats a malformed owner as not Personal.
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const PROJECT_ID = '22222222-2222-4222-8222-222222222222';
  const ORG_PROJECT = {
    id: PROJECT_ID,
    organizationId: ORG_ID,
    name: 'Repo',
    description: null,
    kind: 'CODE',
    purpose: 'project',
    visibility: 'organization',
    memberOwned: false,
    location: 'LOCAL',
    repository: {
      provider: 'github',
      host: 'github.com',
      owner: 'acme',
      name: 'repo',
      verification: 'VERIFIED',
      providerRepoId: '42',
    },
    state: 'ACTIVE',
    revision: 1,
    authorizationVersion: 1,
    defaultListed: true,
    preference: 'FOLLOW_DEFAULTS',
    listed: true,
    capabilities: { administer: false, use: true, manageCloud: false },
    instance: null,
  };
  const LINK = { projectId: PROJECT_ID, personalWorkspaceId: 'personal-1' };

  interface LinksHarness {
    readonly service: OrgProjectLinksService;
    readonly linksFile: string;
    readonly sets: unknown[];
  }

  function links(
    overrides: Partial<OrgProjectLinksDeps> & {
      organizations?: string[];
      selected?: 'org' | 'personal';
      accountId?: string | null;
    } = {},
  ): LinksHarness {
    const root = mkdtempSync(join(tmpdir(), 'org-links-'));
    const revision = 3;
    const sets: unknown[] = [];
    const organizations = overrides.organizations ?? [ORG_ID];
    const context: OrgProjectLinksDeps['context'] = {
      get: () =>
        Promise.resolve({
          context:
            overrides.selected === 'personal'
              ? { kind: 'personal' }
              : { kind: 'organization', organizationId: ORG_ID },
          revision,
          organizations: organizations.map((id) => ({ id, name: id })),
          accountEpoch: 1,
        } as never),
      set: (selection) => {
        sets.push(selection);
        return context.get();
      },
      accountId: () =>
        overrides.accountId === undefined ? 'acct-1' : overrides.accountId,
      organizationProjectsAvailable: () => true,
    };
    const linksFile = join(root, 'org-project-links.json');
    const service = createOrgProjectLinksService({
      context,
      peekCatalog: () => ({
        context: `org:${ORG_ID}`,
        revision: 'r1',
        projects: [ORG_PROJECT as never],
        fetchedAt: '2026-12-16T00:00:00.000Z',
        stale: false,
        error: null,
      }),
      workspaces: () =>
        Promise.resolve([
          { id: 'personal-1', type: 'single-repo', repoPath: '/repos/one' },
          {
            id: 'org-ws',
            type: 'single-repo',
            repoPath: '/repos/org',
            owner: {
              type: 'organization',
              organizationId: ORG_ID,
              projectId: PROJECT_ID,
            },
          },
        ]),
      readOriginUrl: () => Promise.resolve('git@github.com:acme/repo.git'),
      linksFile,
      ...overrides,
    });
    return { service, linksFile, sets };
  }

  it('links a Personal checkout of an organization repository, and only that', async () => {
    const { service } = links();
    await expect(service.list({})).resolves.toEqual({
      status: 'resolved',
      links: [LINK],
    });
    await expect(
      links({ selected: 'personal' }).service.list({}),
    ).resolves.toEqual({ status: 'ineligible' });
    await expect(
      links({ organizations: [] }).service.list({ organizationId: ORG_ID }),
    ).resolves.toEqual({ status: 'ineligible' });
  });

  it('answers unknown with the same reasons main did', async () => {
    await expect(links({ accountId: null }).service.list({})).resolves.toEqual({
      status: 'unknown',
      reason: 'credentials-unavailable',
    });
    await expect(
      links({ peekCatalog: () => null }).service.list({}),
    ).resolves.toEqual({ status: 'unknown', reason: 'catalog-unavailable' });
    await expect(
      links({
        workspaces: () => Promise.reject(new Error('unreadable')),
      }).service.list({}),
    ).resolves.toEqual({ status: 'unknown', reason: 'inventory-unavailable' });
    await expect(
      links({
        readOriginUrl: () => Promise.reject(new Error('git failed')),
      }).service.list({}),
    ).resolves.toEqual({ status: 'unknown', reason: 'remote-unavailable' });
  });

  it('the daemon writes the dismissal; list leaves it out, includeDismissed keeps it', async () => {
    const { service, linksFile } = links();
    await expect(
      service.decide({ ...LINK, decision: 'dismiss' }),
    ).resolves.toBeNull();
    expect(JSON.parse(readFileSync(linksFile, 'utf8'))).toEqual({
      version: 1,
      byAccount: { 'acct-1': { [`${PROJECT_ID}:personal-1`]: 'dismissed' } },
    });
    if (process.platform !== 'win32')
      expect(statSync(linksFile).mode & 0o777).toBe(0o600);
    await expect(service.list({})).resolves.toEqual({
      status: 'resolved',
      links: [],
    });
    await expect(service.list({ includeDismissed: true })).resolves.toEqual({
      status: 'resolved',
      links: [LINK],
    });
  });

  it('view selects the organization and opens its workspace; a stale link is refused', async () => {
    const { service, sets } = links();
    await expect(
      service.decide({ ...LINK, decision: 'view' }),
    ).resolves.toEqual({
      ok: true,
      organizationId: ORG_ID,
      projectId: PROJECT_ID,
      workspaceId: 'org-ws',
    });
    expect(sets).toEqual([{ kind: 'organization', organizationId: ORG_ID }]);
    await expect(
      service.decide({
        projectId: PROJECT_ID,
        personalWorkspaceId: 'other',
        decision: 'dismiss',
      }),
    ).rejects.toThrow('Project not available');
  });

  it('reads the W5 workspaces as main sidebar does', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'org-links-w5-'));
    const workspacesRoot = join(dataRoot, 'workspaces');
    const entries: Record<string, unknown>[] = [];
    const add = (id: string, manifest: Record<string, unknown>): void => {
      entries.push({ id, name: id, type: manifest.type, color: '#000000' });
      mkdirSync(join(workspacesRoot, id), { recursive: true });
      writeFileSync(
        join(workspacesRoot, id, 'workspace.json'),
        JSON.stringify({ version: 1, name: id, repos: [], ...manifest }),
      );
    };
    add('personal-1', { type: 'single-repo', repoPath: '/repos/one' });
    add('relative', { type: 'single-repo', repoPath: 'repos/two' });
    add('org-ws', {
      type: 'single-repo',
      repoPath: '/repos/org',
      owner: {
        type: 'organization',
        organizationId: ORG_ID,
        projectId: PROJECT_ID,
        instanceId: '33333333-3333-4333-8333-333333333333',
        bindingGeneration: 0,
      },
    });
    add('malformed', {
      type: 'single-repo',
      repoPath: '/repos/m',
      owner: { type: 'organization', organizationId: 42 },
    });
    writeFileSync(
      join(workspacesRoot, 'index.json'),
      JSON.stringify({ version: 1, workspaces: entries }),
    );
    await expect(
      createW5OrgProjectLinksWorkspaces(dataRoot)(),
    ).resolves.toEqual([
      { id: 'personal-1', type: 'single-repo', repoPath: '/repos/one' },
      {
        id: 'org-ws',
        type: 'single-repo',
        repoPath: '/repos/org',
        owner: {
          type: 'organization',
          organizationId: ORG_ID,
          projectId: PROJECT_ID,
        },
      },
      {
        id: 'malformed',
        type: 'single-repo',
        repoPath: '/repos/m',
        owner: { type: 'malformed' },
      },
    ]);
  });

  it("reads origin as main's getRemoteUrlStrict: exit 2 without an origin is null, any other failure rejects", async () => {
    // `git remote get-url` exits 2 for an unknown remote; only then are the
    // remotes listed. A timeout never establishes absence.
    const git = (
      origin: 'url' | 'none' | 'present' | 'timeout',
    ): { read: (read: { kind: string }) => Promise<string> } => ({
      read: (read: { kind: string }): Promise<string> =>
        read.kind === 'origin-url'
          ? origin === 'url'
            ? Promise.resolve('git@github.com:acme/repo.git\n')
            : Promise.reject(
                origin === 'timeout'
                  ? new GitRepositoryReadError('timeout', {})
                  : new GitRepositoryReadError('exit_status', { exitCode: 2 }),
              )
          : Promise.resolve(origin === 'none' ? 'upstream\n' : 'origin\n'),
    });
    await expect(
      readStrictOriginUrl(git('url') as never, '/r', 1_000),
    ).resolves.toBe('git@github.com:acme/repo.git');
    await expect(
      readStrictOriginUrl(git('none') as never, '/r', 1_000),
    ).resolves.toBeNull();
    await expect(
      readStrictOriginUrl(git('present') as never, '/r', 1_000),
    ).rejects.toBeInstanceOf(GitRepositoryReadError);
    await expect(
      readStrictOriginUrl(git('timeout') as never, '/r', 1_000),
    ).rejects.toBeInstanceOf(GitRepositoryReadError);
  });

  it('main answers from the daemon only: ineligible lists nothing, an outage is unknown, a decision is refused', async () => {
    const query = jest.fn();
    const instruction = jest.fn();
    let main: typeof RelationshipService | null = null;
    jest.isolateModules(() => {
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'a', canonicalDataRoot: '/x' }),
        getElectronDaemonConnections: (): unknown => ({
          get: (): Promise<unknown> =>
            Promise.resolve({
              client: { query, instruction },
              signal: new AbortController().signal,
            }),
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => false,
        }),
      }));
      jest.doMock('../local-only/hosted-features', () => ({
        organizationProjectsAvailable: (): boolean => true,
      }));
      main = jest.requireActual('../services/org-project-relationship-service');
    });
    if (main === null) throw new Error('main links client not loaded');
    const client: typeof RelationshipService = main;
    query.mockResolvedValueOnce({ status: 'ineligible' });
    await expect(client.listOrgProjectRelationships()).resolves.toEqual({
      status: 'resolved',
      links: [],
    });
    expect(query).toHaveBeenLastCalledWith('core.orgProject.links.list', {});
    query.mockResolvedValueOnce({ status: 'resolved', links: [LINK] });
    await expect(
      client.resolveOrgProjectRelationships(ORG_ID),
    ).resolves.toEqual({ status: 'resolved', links: [LINK] });
    expect(query).toHaveBeenLastCalledWith('core.orgProject.links.list', {
      organizationId: ORG_ID,
    });
    query.mockResolvedValueOnce({ status: 'resolved', links: [LINK] });
    await expect(
      client.hasPersonalOrgProjectRelationship(PROJECT_ID),
    ).resolves.toBe(true);
    expect(query).toHaveBeenLastCalledWith('core.orgProject.links.list', {
      includeDismissed: true,
    });
    query.mockRejectedValueOnce(new Error('daemon gone'));
    await expect(client.listOrgProjectRelationships()).resolves.toEqual({
      status: 'unknown',
      reason: 'catalog-unavailable',
    });
    instruction.mockRejectedValueOnce(new Error('daemon gone'));
    await expect(
      client.decideOrgProjectRelationship({ ...LINK, decision: 'dismiss' }),
    ).rejects.toThrow('Project not available');
  });
});

describe('Cloud endpoint read on core-daemon (CAN-9905)', () => {
  const URL_A = 'https://cloud.example.test';
  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  // `methods: false` is PR A's daemon: endpoint.get without signInMethods.get.
  const state = {
    latched: false,
    selected: true,
    advertised: true,
    methods: true,
  };
  // `stallMethods` answers endpoint.get and stalls only signInMethods.get.
  let reply: 'answer' | 'refuse' | 'stall' | 'stallMethods' = 'answer';
  // Settings' handlers registered against this describe's daemon fixture.
  const settingsHandlers = new Map<string, Handler>();
  let dispatch: (
    caller: CanopyCallerDescriptor,
    signal?: AbortSignal,
  ) => Promise<unknown> = () => Promise.reject(new Error('no daemon'));
  const warned = jest.fn<void, [string, { code: string; reason: string }]>();
  const codes = (): string[] =>
    warned.mock.calls.map(([, f]) => `${f.code}:${f.reason}`);
  let configuredUrl: string | null = URL_A;
  const configured = jest.fn((): string | null => configuredUrl);
  let queried: unknown[] = [];
  let stop: () => Promise<void> = () => Promise.resolve();
  let route: typeof CloudEndpointRoute;
  let connection: typeof DaemonConnection;
  let stalls: (() => void)[] = [];
  // The daemon's own fetch to its Cloud (sign-in methods only).
  const cloudFetch = jest.fn<Promise<Response>, [string, RequestInit]>();

  beforeAll(() => {
    jest.isolateModules(() => {
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({ get: mockGet }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'a', canonicalDataRoot: '/x' }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => state.latched,
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-runtime-client', () => ({
        DAEMON_DOMAIN_IDS: { cloudAccount: 'cloudAccount' },
        getDaemonDomainRoute: (): object | null => (state.selected ? {} : null),
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<object>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string => 'win32',
      }));
      jest.doMock('../lib/main-process-logging', () => ({
        logMainProcessWarn: warned,
      }));
      route = jest.requireActual('../canopy-cloud/daemon-cloud-endpoint-route');
      connection = jest.requireActual(
        '../canopy-runtime/electron-daemon-connection',
      );
      // Take this copy's handlers, and leave the suite's own in place.
      const suite = new Map(handlers);
      jest
        .requireActual<typeof SettingsModule>('../ipc/settings')
        .registerSettingsHandlers(settingsRuntime);
      for (const [channel, handler] of handlers)
        settingsHandlers.set(channel, handler);
      handlers.clear();
      for (const [channel, handler] of suite) handlers.set(channel, handler);
    });
  });

  async function daemon(baseUrl: string | null): Promise<void> {
    await stop();
    const memory = createMemoryVaultRepository();
    const services = createDaemonCloudAccountServices({
      repository: () => Promise.resolve(memory.repository),
      writer: () => Promise.resolve(memory.writer(CLOUD_ACCOUNT_VAULT_FAMILY)),
      cloud: baseUrl
        ? { baseUrl, wellKnownNamespace: 'canopy', apiNamespace: 'desktop-app' }
        : null,
      fetch: cloudFetch as unknown as typeof fetch,
    });
    const graph = createRuntimeProfileGraph({
      profile: 'core',
      modules: [services.module],
      identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
      phaseDeadlineMs: 1000,
      shutdownTimeoutMs: 50,
    });
    await graph.start();
    stop = async (): Promise<void> => {
      await graph.shutdown('test');
      await services.dispose();
    };
    const query = async (
      name: string,
      params: unknown,
      options?: { signal?: AbortSignal },
    ): Promise<unknown> => {
      queried.push({ name, params });
      if (reply === 'refuse') throw new Error('permission_denied');
      if (
        reply === 'stall' ||
        (reply === 'stallMethods' &&
          name === 'core.integration.cloudAccount.signInMethods.get')
      )
        // Settles on its caller's abort, or when the daemon finally answers.
        return new Promise((_, reject) => {
          options?.signal?.addEventListener('abort', () => reject(new Error()));
          stalls.push(() => reject(new Error('late')));
        });
      return graph.dispatcher.query(name, params, {
        caller: mockGet.mock.calls.at(-1)?.[0] as CanopyCallerDescriptor,
      });
    };
    dispatch = (caller, signal): Promise<unknown> =>
      graph.dispatcher.query(
        'core.integration.cloudAccount.signInMethods.get',
        {},
        { caller, ...(signal ? { signal } : {}) },
      );
    mockGet.mockResolvedValue({
      client: {
        manifest: {
          has: (_: string, name: string): boolean =>
            state.advertised &&
            (state.methods ||
              name !== 'core.integration.cloudAccount.signInMethods.get'),
        },
        query,
      },
    });
  }
  const read = (): string | null =>
    route.getCanopyCloudBaseUrlInDaemon(configured);
  /** Answers at once, then awaits the background verification it started. */
  const verified = async (): Promise<string | null> => {
    const value = read();
    await route.verifyCloudEndpointInDaemon(value);
    return value;
  };

  beforeEach(() => {
    Object.assign(state, {
      latched: false,
      selected: true,
      advertised: true,
      methods: true,
    });
    reply = 'answer';
    configuredUrl = URL_A;
    queried = [];
    configured.mockClear();
    warned.mockClear();
    mockGet.mockReset();
    cloudFetch.mockReset();
    mainRead.mockClear();
    stalls = [];
  });
  afterEach(() => stop());

  it('answers main’s Cloud and verifies it on the daemon with only the read grant', async () => {
    await daemon(URL_A);
    expect(await verified()).toBe(URL_A);
    expect(queried).toEqual([
      { name: 'core.integration.cloudAccount.endpoint.get', params: {} },
    ]);
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      interfaceKind: 'desktop',
      grants: ['core.integration.read'],
    });
    configuredUrl = `${URL_A}/`; // main's spelling of the same origin
    expect(await verified()).toBe(`${URL_A}/`);
    configuredUrl = null;
    await daemon(null);
    expect(await verified()).toBeNull();
    expect(codes()).toEqual([]);
    // Settings' handler answers this way (no daemon in this suite).
    expect(await invoke(IPC_CHANNELS.settingsGetCanopyCloudBaseUrl)).toBe(
      URL_A,
    );
  });

  it('logs a daemon built for another Cloud, and main’s Cloud stands', async () => {
    await daemon('https://other.example.test');
    configuredUrl = null; // a hosted daemon behind a local-only app
    expect(await verified()).toBeNull();
    configuredUrl = URL_A; // a self-host app on another Cloud's daemon
    expect(await verified()).toBe(URL_A);
    await daemon(null); // a development daemon without a Cloud
    configuredUrl = 'http://localhost:3000';
    expect(await verified()).toBe('http://localhost:3000');
    state.advertised = false; // a daemon without the read: not asked
    expect(await verified()).toBe('http://localhost:3000');
    state.selected = false; // an unselected composition: no session
    expect(read()).toBe('http://localhost:3000');
    expect(queried).toHaveLength(3);
    expect(mockGet).toHaveBeenCalledTimes(4);
    expect(codes()).toEqual([
      'endpoint_mismatch:other_cloud',
      'endpoint_mismatch:other_cloud',
      'endpoint_mismatch:no_cloud',
    ]);
  });

  it('logs a refusing, stalled, down or latched daemon without delaying the answer', async () => {
    await daemon(URL_A);
    reply = 'refuse';
    expect(await verified()).toBe(URL_A);
    jest.useFakeTimers();
    try {
      reply = 'stall';
      let attach = (): void => {};
      for (const session of [false, true]) {
        if (session)
          mockGet.mockReturnValue(
            new Promise((_, reject) => {
              attach = (): void => reject(new Error('late'));
            }),
          );
        expect(read()).toBe(URL_A); // at once, while the daemon stalls
        const pending = route.verifyCloudEndpointInDaemon(URL_A);
        await jest.advanceTimersByTimeAsync(
          route.DAEMON_CLOUD_ENDPOINT_DEADLINE_MS,
        );
        await pending;
      }
      // A wedged attach past its deadline queues no second admission, and
      // its late failure is not logged again.
      const calls = mockGet.mock.calls.length;
      await route.verifyCloudEndpointInDaemon(URL_A);
      expect(mockGet).toHaveBeenCalledTimes(calls);
      attach();
      await jest.advanceTimersByTimeAsync(0);
    } finally {
      jest.useRealTimers();
    }
    mockGet.mockRejectedValue(
      connection.markUnreachable(new Error('down'), 'connection_lost'),
    );
    expect(await verified()).toBe(URL_A);
    mockGet.mockClear();
    state.latched = true;
    expect(await verified()).toBe(URL_A);
    expect(mockGet).not.toHaveBeenCalled();
    expect(queried).toHaveLength(2);
    expect(codes()).toEqual(
      [
        'declined',
        'deadline_exceeded',
        'deadline_exceeded',
        'connection_lost',
        'health_latched',
      ].map((reason) => `daemon_unavailable:${reason}`),
    );
  });

  const OPTIONS = {
    version: 1,
    providers: ['github', 'google'],
    emailPassword: true,
    signUpClosed: false,
  } as const;
  const answer = (status: number, body: unknown = OPTIONS): Response =>
    new Response(JSON.stringify(body), { status });
  const MAIN_READ = { kind: 'legacy', main: true } as unknown as Awaited<
    ReturnType<typeof CloudEndpointRoute.getCanopyCloudSignInMethodsInDaemon>
  >;
  const mainRead = jest.fn(() => Promise.resolve(MAIN_READ));
  const methods = (): ReturnType<
    typeof CloudEndpointRoute.getCanopyCloudSignInMethodsInDaemon
  > => route.getCanopyCloudSignInMethodsInDaemon(configured, mainRead);

  it('answers the account screen from the daemon when its Cloud is main’s own', async () => {
    await daemon(URL_A);
    cloudFetch.mockResolvedValue(
      answer(200, { ...OPTIONS, providers: ['github', 'bogus', 'google'] }),
    );
    expect(await methods()).toEqual({ kind: 'direct', options: OPTIONS });
    expect(queried).toEqual([
      { name: 'core.integration.cloudAccount.endpoint.get', params: {} },
      { name: 'core.integration.cloudAccount.signInMethods.get', params: {} },
    ]);
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      grants: ['core.integration.read'],
    });
    // Credential-free: no Authorization, cookie or redirect.
    const [url, init] = cloudFetch.mock.calls[0] ?? [];
    expect(url).toBe(`${URL_A}/api/v1/desktop-auth/options`);
    expect(Object.keys(init ?? {}).sort()).toEqual([
      'headers',
      'redirect',
      'signal',
    ]);
    expect(init?.headers).toEqual({ Accept: 'application/json' });
    expect(init?.redirect).toBe('error');
    configuredUrl = `${URL_A}/`; // main's spelling of the same origin
    cloudFetch.mockReset().mockResolvedValue(answer(404));
    expect(await methods()).toEqual({ kind: 'legacy' }); // final, no retry
    expect(cloudFetch).toHaveBeenCalledTimes(1);
    cloudFetch
      .mockReset()
      .mockResolvedValueOnce(answer(503))
      .mockResolvedValueOnce(answer(200));
    expect(await methods()).toEqual({ kind: 'direct', options: OPTIONS });
    cloudFetch.mockReset().mockRejectedValue(new Error('offline'));
    expect(await methods()).toEqual({ kind: 'legacy' }); // tried twice
    expect(cloudFetch).toHaveBeenCalledTimes(2);
    cloudFetch.mockReset().mockResolvedValue(answer(200, { version: 2 }));
    expect(await methods()).toEqual({ kind: 'legacy' });
    // An oversized body is not an options body; an unused 503 body is
    // cancelled before the retry.
    cloudFetch
      .mockReset()
      .mockResolvedValue(
        answer(200, { ...OPTIONS, pad: 'x'.repeat(70 * 1024) }),
      );
    expect(await methods()).toEqual({ kind: 'legacy' });
    const cancelled = jest.fn();
    cloudFetch
      .mockReset()
      .mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel: cancelled }), {
          status: 503,
        }),
      )
      .mockResolvedValueOnce(answer(200));
    expect(await methods()).toEqual({ kind: 'direct', options: OPTIONS });
    expect(cancelled).toHaveBeenCalledTimes(1);
    // An attempt with no answer is bounded at 10 s, then tried once more.
    jest.useFakeTimers();
    try {
      cloudFetch
        .mockReset()
        .mockImplementationOnce(
          (_, request) =>
            new Promise((_resolve, reject) =>
              request.signal?.addEventListener('abort', () =>
                reject(new Error('timeout')),
              ),
            ),
        )
        .mockResolvedValueOnce(answer(200));
      const slow = methods();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(await slow).toEqual({ kind: 'direct', options: OPTIONS });
      expect(cloudFetch).toHaveBeenCalledTimes(2);
      // Headers then a stalled body: the same bound, then the retry.
      cloudFetch
        .mockReset()
        .mockImplementationOnce((_, request) =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                start(controller): void {
                  request.signal?.addEventListener('abort', () =>
                    controller.error(new Error('timeout')),
                  );
                },
              }),
              { status: 200 },
            ),
          ),
        )
        .mockResolvedValueOnce(answer(200));
      const stalledBody = methods();
      await jest.advanceTimersByTimeAsync(10_000);
      expect(await stalledBody).toEqual({ kind: 'direct', options: OPTIONS });
      expect(cloudFetch).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
    configuredUrl = null; // a build without a Cloud asks nothing
    await daemon(null);
    cloudFetch.mockReset();
    expect(await methods()).toEqual({ kind: 'legacy' });
    expect(cloudFetch).not.toHaveBeenCalled();
    expect(mainRead).not.toHaveBeenCalled();
    expect(codes()).toEqual([]);
  });

  it('reads main’s own Cloud only for a daemon built for another one', async () => {
    await daemon('https://other.example.test');
    cloudFetch.mockResolvedValue(answer(200));
    expect(await methods()).toBe(MAIN_READ);
    // The other Cloud's methods are never asked for.
    expect(queried).toEqual([
      { name: 'core.integration.cloudAccount.endpoint.get', params: {} },
    ]);
    expect(cloudFetch).not.toHaveBeenCalled();
    state.methods = false; // an endpoint-only daemon for another Cloud
    expect(await methods()).toBe(MAIN_READ);
    state.methods = true;
    await daemon(null); // a development daemon without a Cloud
    expect(await methods()).toBe(MAIN_READ);
    state.selected = false; // an unselected composition: main's read, no session
    const sessions = mockGet.mock.calls.length;
    expect(await methods()).toBe(MAIN_READ);
    expect(mockGet).toHaveBeenCalledTimes(sessions);
    expect(mainRead).toHaveBeenCalledTimes(4);
    // Main without a Cloud has nothing of its own to ask.
    state.selected = true;
    configuredUrl = null;
    await daemon(URL_A);
    expect(await methods()).toEqual({ kind: 'legacy' });
    expect(mainRead).toHaveBeenCalledTimes(4);
    expect(cloudFetch).not.toHaveBeenCalled();
    expect(codes()).toEqual([
      'endpoint_mismatch:other_cloud',
      'endpoint_mismatch:other_cloud',
      'endpoint_mismatch:no_cloud',
      'endpoint_mismatch:other_cloud',
    ]);
  });

  it('answers Settings’ channel from the daemon on main’s Cloud, and from main on another', async () => {
    const viaSettings = (): Promise<unknown> =>
      Promise.resolve(
        settingsHandlers.get(IPC_CHANNELS.settingsCanopyCloudSignInMethods)?.(
          {},
        ),
      );
    await daemon(URL_A); // main's configured Cloud in this suite
    cloudFetch.mockResolvedValue(answer(200));
    expect(await viaSettings()).toEqual({ kind: 'direct', options: OPTIONS });
    expect(cloudFetch).toHaveBeenCalledTimes(1);
    const MAIN = { ...OPTIONS, providers: ['sso-server'] };
    signInOptions = (): Response => Response.json(MAIN);
    await daemon('https://other.example.test');
    cloudFetch.mockClear();
    expect(await viaSettings()).toEqual({ kind: 'direct', options: MAIN });
    expect(cloudFetch).not.toHaveBeenCalled();
    // An unreachable daemon: the browser login, as for an unreachable server.
    mockGet.mockRejectedValue(
      connection.markUnreachable(new Error('down'), 'connection_lost'),
    );
    expect(await viaSettings()).toEqual({ kind: 'legacy' });
    expect(codes()).toEqual([
      'endpoint_mismatch:other_cloud',
      'daemon_unavailable:connection_lost',
    ]);
  });

  it('sends one options request at a time for every daemon caller', async () => {
    await daemon(URL_A);
    let answerCloud = (): void => {};
    cloudFetch.mockImplementation(
      () =>
        new Promise((resolve) => {
          answerCloud = (): void =>
            resolve(new Response(`\uFEFF${JSON.stringify(OPTIONS)}`));
        }),
    );
    const caller = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'another-reader',
      authorityId: 'a',
      interfaceKind: 'desktop',
      grants: ['core.integration.read'],
    } as unknown as CanopyCallerDescriptor;
    // The caller that started the read cancels: only its own wait ends.
    const first = new AbortController();
    const cancelled = dispatch(caller, first.signal);
    const reads = [dispatch(caller), dispatch(caller)];
    await new Promise((resolve) => setImmediate(resolve));
    first.abort();
    await expect(cancelled).rejects.toThrow();
    reads.push(dispatch(caller));
    await new Promise((resolve) => setImmediate(resolve));
    expect(cloudFetch).toHaveBeenCalledTimes(1);
    answerCloud(); // a body with a BOM still parses, as Response.json() did
    for (const read of reads)
      expect(await read).toEqual({ kind: 'direct', options: OPTIONS });
    // Waiters are bounded: past the cap a caller answers legacy at once.
    cloudFetch.mockClear();
    const starter = new AbortController();
    const dropped = dispatch(caller, starter.signal);
    const held = Array.from({ length: 31 }, () => dispatch(caller));
    await new Promise((resolve) => setImmediate(resolve));
    expect(await dispatch(caller)).toEqual({ kind: 'legacy' }); // 33rd
    // A cancelled waiter frees its slot at once, on the same fetch.
    starter.abort();
    await expect(dropped).rejects.toThrow();
    held.push(dispatch(caller));
    await new Promise((resolve) => setImmediate(resolve));
    expect(cloudFetch).toHaveBeenCalledTimes(1);
    answerCloud();
    for (const read of held)
      expect(await read).toEqual({ kind: 'direct', options: OPTIONS });
  });

  it('bounds each attempt even when both stall, then reads afresh', async () => {
    await daemon(URL_A);
    const caller = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'another-reader',
      authorityId: 'a',
      interfaceKind: 'desktop',
      grants: ['core.integration.read'],
    } as unknown as CanopyCallerDescriptor;
    jest.useFakeTimers();
    try {
      cloudFetch.mockImplementation(
        (_, request) =>
          new Promise((_resolve, reject) =>
            request.signal?.addEventListener('abort', () =>
              reject(new Error('timeout')),
            ),
          ),
      );
      let done = false;
      const stalled = dispatch(caller).finally(() => {
        done = true;
      });
      await jest.advanceTimersByTimeAsync(9_999);
      expect(cloudFetch).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(1); // the first attempt's 10 s
      expect(cloudFetch).toHaveBeenCalledTimes(2);
      await jest.advanceTimersByTimeAsync(9_999);
      expect(done).toBe(false);
      await jest.advanceTimersByTimeAsync(1); // the second attempt's 10 s
      expect(await stalled).toEqual({ kind: 'legacy' });
      expect(cloudFetch).toHaveBeenCalledTimes(2);
      cloudFetch.mockReset().mockResolvedValue(answer(200));
      expect(await dispatch(caller)).toEqual({
        kind: 'direct',
        options: OPTIONS,
      });
      expect(cloudFetch).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });

  it('bounds a slow session and the methods read by one 25 s deadline', async () => {
    await daemon(URL_A);
    const ready = mockGet.getMockImplementation();
    if (!ready) throw new Error('the daemon fixture sets the session');
    jest.useFakeTimers();
    try {
      // A 20 s attach, then main's Cloud and a methods read that stalls.
      mockGet.mockImplementation(
        (...args) =>
          new Promise((resolve) => {
            setTimeout(() => resolve(ready(...args)), 20_000);
          }),
      );
      reply = 'stallMethods';
      let done = false;
      const first = methods();
      void first.finally(() => {
        done = true;
      });
      await jest.advanceTimersByTimeAsync(24_999);
      expect(queried).toHaveLength(2);
      expect(done).toBe(false); // still waiting a millisecond before 25 s
      await jest.advanceTimersByTimeAsync(1);
      expect(await first).toEqual({ kind: 'legacy' }); // 25 s in total
      expect(methods()).toBe(first); // held while the daemon still works
      expect(mockGet).toHaveBeenCalledTimes(1);
      for (const late of stalls) late();
      await jest.advanceTimersByTimeAsync(0);
      reply = 'answer';
      cloudFetch.mockResolvedValue(answer(200));
      const fresh = methods();
      await jest.advanceTimersByTimeAsync(20_000);
      expect(await fresh).toEqual({ kind: 'direct', options: OPTIONS });
      expect(mockGet).toHaveBeenCalledTimes(2);
    } finally {
      jest.useRealTimers();
    }
    expect(codes()).toEqual(['daemon_unavailable:deadline_exceeded']);
  });

  it('refuses a caller without core.integration.read before any request', async () => {
    await daemon(URL_A);
    cloudFetch.mockResolvedValue(answer(200));
    await expect(
      dispatch({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:cloud-endpoint',
        authorityId: 'a',
        interfaceKind: 'desktop',
        grants: [],
      } as unknown as CanopyCallerDescriptor),
    ).rejects.toThrow();
    expect(cloudFetch).not.toHaveBeenCalled();
  });

  it('answers legacy for a refusing, stalled, down or latched daemon, one read at a time', async () => {
    await daemon(URL_A);
    state.advertised = false; // a daemon without the reads
    expect(await methods()).toEqual({ kind: 'legacy' });
    state.advertised = true;
    state.methods = false; // main's Cloud, but no methods read
    expect(await methods()).toEqual({ kind: 'legacy' });
    state.methods = true;
    reply = 'refuse';
    expect(await methods()).toEqual({ kind: 'legacy' });
    jest.useFakeTimers();
    try {
      reply = 'stallMethods'; // main's Cloud, then the daemon's fetch stalls
      const first = methods();
      expect(methods()).toBe(first); // concurrent calls share one read
      await jest.advanceTimersByTimeAsync(
        route.DAEMON_CLOUD_SIGN_IN_METHODS_DEADLINE_MS,
      );
      expect(await first).toEqual({ kind: 'legacy' });
      // The daemon is still working past main's deadline: no second query
      // until it answers.
      expect(methods()).toBe(first);
      expect(queried).toHaveLength(4);
      for (const late of stalls) late();
      await jest.advanceTimersByTimeAsync(0);
      reply = 'answer';
      // A wedged attach holds the guard past its deadline: no second
      // admission until it settles, then a fresh read.
      let attach = (): void => {};
      mockGet.mockReturnValue(
        new Promise((_, reject) => {
          attach = (): void => reject(new Error('late'));
        }),
      );
      const wedged = methods();
      await jest.advanceTimersByTimeAsync(
        route.DAEMON_CLOUD_SIGN_IN_METHODS_DEADLINE_MS,
      );
      expect(await wedged).toEqual({ kind: 'legacy' });
      const calls = mockGet.mock.calls.length;
      expect(methods()).toBe(wedged);
      expect(mockGet).toHaveBeenCalledTimes(calls);
      attach();
      await jest.advanceTimersByTimeAsync(0);
      mockGet.mockRejectedValue(
        connection.markUnreachable(new Error('down'), 'connection_lost'),
      );
      expect(await methods()).toEqual({ kind: 'legacy' });
      expect(mockGet).toHaveBeenCalledTimes(calls + 1);
    } finally {
      jest.useRealTimers();
    }
    mockGet.mockClear();
    state.latched = true;
    expect(await methods()).toEqual({ kind: 'legacy' });
    expect(mockGet).not.toHaveBeenCalled();
    expect(mainRead).not.toHaveBeenCalled();
    expect(codes()).toEqual(
      [
        'not_offered',
        'not_offered',
        'declined',
        'deadline_exceeded',
        'deadline_exceeded',
        'connection_lost',
        'health_latched',
      ].map((reason) => `daemon_unavailable:${reason}`),
    );
  });
});

describe('chat transfer list on core-daemon (CAN-9199 L2 T1)', () => {
  // Pins what main's session transfer host answers for the list once it goes
  // to core.chat.transfer.list on the daemon: only the daemon calls the
  // Cloud, pinned to the account main has signed in, and every unmet
  // precondition fails closed before a daemon call.
  const ct = {
    platform: 'linux' as PlatformOperatingSystem | null,
    latched: false,
    accountId: 'acct-1' as string | null,
    key: 'key-1',
    // Main holds no account snapshot yet: the stored state is read instead.
    cold: false,
    coldRead: 'ok' as 'ok' | 'unreadable' | 'reject',
    guest: false,
    admitted: 'acct-1' as string | undefined,
    otherRoot: false,
    reply: (): Promise<unknown> => Promise.resolve(undefined),
  };
  const initial = { ...ct };
  const callers: unknown[] = [];
  const sent: unknown[][] = [];
  const legacy = jest.fn();
  const actual = <T extends object>(path: string): T =>
    jest.requireActual<T>(path);
  interface Host {
    list: (request: unknown) => Promise<unknown>;
  }
  // Main's registered session transfer IPC handlers, and the in-process
  // runtime they dispatch on: the real dispatcher over the transfer adapter,
  // with a hook between the IPC's key derivation and the dispatch.
  const ipc: {
    handlers: Map<string, (event: unknown, request: unknown) => unknown>;
    instruction?: (
      name: string,
      params: unknown,
      options: unknown,
    ) => Promise<unknown>;
    beforeDispatch?: () => void;
  } = { handlers: new Map() };
  // Calls a daemon session stopped locally before forwarding them.
  const preForward = new WeakSet<object>();
  // The daemon idempotency key of the nth delete sent.
  const keyAt = (n: number): string => {
    const params = (sent[n] ?? [])[1];
    if (
      typeof params !== 'object' ||
      params === null ||
      !('_meta' in params) ||
      typeof params._meta !== 'object' ||
      params._meta === null ||
      !('idempotencyKey' in params._meta) ||
      typeof params._meta.idempotencyKey !== 'string'
    )
      throw new Error('Expected delete params with _meta.idempotencyKey');
    return params._meta.idempotencyKey;
  };

  const MOCKS: ReadonlyArray<[string, () => unknown]> = [
    [
      '../canopy-runtime/electron-daemon-connection',
      () => ({
        ...actual('../canopy-runtime/electron-daemon-connection'),
        isElectronDaemonPreForwardRefusal: (error: unknown): boolean =>
          typeof error === 'object' && error !== null && preForward.has(error),
      }),
    ],
    [
      '../ipc/register',
      () => ({
        registerIpcHandler: (
          channel: string,
          handler: (event: unknown, request: unknown) => unknown,
        ): void => {
          ipc.handlers.set(channel, handler);
        },
      }),
    ],
    [
      '../canopy-runtime/desktop-runtime',
      () => ({
        getActiveDesktopRuntime: () => ({
          instruction: (
            name: string,
            params: unknown,
            options: unknown,
          ): Promise<unknown> => {
            ipc.beforeDispatch?.();
            if (!ipc.instruction) throw new Error('No dispatcher.');
            return ipc.instruction(name, params, options);
          },
        }),
      }),
    ],
    [
      '@canopy/core-platform',
      () => ({
        ...actual('@canopy/core-platform'),
        hostPlatformOperatingSystem: () => {
          if (ct.platform === null) throw new Error('unknown host');
          return ct.platform;
        },
      }),
    ],
    [
      '../canopy-runtime/electron-daemon-health',
      () => ({
        getElectronDaemonHealth: () => ({
          isLatched: (): boolean => ct.latched,
          setConsumerEnabled: jest.fn(),
          noteFallback: jest.fn(),
        }),
      }),
    ],
    [
      '../canopy-runtime/electron-daemon-access',
      () => {
        const { getDataDir } = actual<{ getDataDir: () => string }>(
          '../lib/paths',
        );
        const { signal } = new AbortController();
        const call = (...args: unknown[]): Promise<unknown> => {
          sent.push(args);
          return ct.reply();
        };
        const client = { signal, query: call, instruction: call };
        return {
          getElectronDaemonFilesContext: () =>
            Promise.resolve({
              canonicalDataRoot: ct.otherRoot
                ? join(tmpdir(), 'another-data-root')
                : getDataDir(),
              authorityId: 'a',
            }),
          getElectronDaemonConnections: () => ({
            get: (caller: unknown) => {
              callers.push(caller);
              return Promise.resolve({ signal, client });
            },
          }),
        };
      },
    ],
    [
      '../canopy-runtime/electron-daemon-runtime-client',
      () => ({
        ...actual('../canopy-runtime/electron-daemon-runtime-client'),
        getDaemonDomainRoute: () => ({
          admissionIdentity: () => Promise.resolve(ct.admitted),
          admissionRefused: () => false,
        }),
      }),
    ],
    [
      '../lib/canopy-cloud-account-store',
      () => ({
        ...actual('../lib/canopy-cloud-account-store'),
        peekCanopyCloudAccountId: () => (ct.cold ? undefined : ct.accountId),
        peekCanopyCloudAccount: () =>
          ct.cold
            ? null
            : {
                account: ct.accountId === null ? null : { id: ct.accountId },
                apiKey: ct.key,
                authMode: ct.guest ? 'guest' : 'oauth',
              },
        loadCanopyCloudAccountPublicState: () =>
          ct.coldRead === 'reject'
            ? Promise.reject(new Error('account store unreadable'))
            : Promise.resolve({
                read: ct.coldRead,
                account:
                  ct.coldRead !== 'ok' || ct.accountId === null
                    ? null
                    : { id: ct.accountId },
                authMode: ct.guest ? 'guest' : 'oauth',
              }),
      }),
    ],
    [
      // Main's own session transfer must never serve the list or delete.
      '../lib/session-transfer',
      () => ({ listSessionExports: legacy, deleteSessionExport: legacy }),
    ],
  ];

  // The host loads its route on each call, so each test runs isolated.
  const withHost = (
    run: (
      host: Host,
      ClientError: typeof CanopyClientErrorType,
      dispatch: (params: object) => Promise<unknown>,
      remove: (
        transferId: string,
        key: string,
        principal?: string,
        signal?: AbortSignal,
        expectedCloudAccountId?: string,
      ) => Promise<unknown>,
      ipcDelete: (exportId: string) => Promise<unknown>,
    ) => Promise<void>,
  ): Promise<void> =>
    jest.isolateModulesAsync(async () => {
      for (const [path, factory] of MOCKS) jest.doMock(path, factory);
      const { createCoreChatTransferAdapter, createDesktopChatTransferHost } =
        await import('../canopy-runtime/core-chat-transfer-adapter');
      const { CanopyClientError } = await import('@canopy/core-client');
      const { LOCAL_DESKTOP_AUTHORITY_ID } =
        await import('../canopy-runtime/desktop-runtime-identity');
      const host = createDesktopChatTransferHost();
      // The dispatcher's handlers over the same host.
      const adapter = createCoreChatTransferAdapter(host);
      const handler = adapter.queries['core.chat.transfer.list'];
      const remove = (
        transferId: string,
        idempotencyKey: string,
        principalId = 'p1',
        signal: AbortSignal = new AbortController().signal,
        expectedCloudAccountId?: string,
      ): Promise<unknown> =>
        Promise.resolve(
          adapter.instructions['core.chat.transfer.delete'](
            { transferId, _meta: { idempotencyKey } },
            {
              caller: {
                principalId,
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                interfaceKind: 'desktop',
              },
              metadata: {
                idempotencyKey,
                ...(expectedCloudAccountId !== undefined && {
                  expectedCloudAccountId,
                }),
              },
              signal,
            } as never,
          ),
        );
      // The registered IPC channel, dispatched by the real dispatcher.
      const { createCanopyDispatcher } = await import('@canopy/core-runtime');
      const { CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS } =
        await import('@canopy/protocol/canopy-core');
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: {},
          instructions: {
            'core.chat.transfer.delete':
              CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS[
                'core.chat.transfer.delete'
              ],
          },
          streams: {},
        },
        handlers: {
          queries: {},
          instructions: {
            'core.chat.transfer.delete':
              adapter.instructions['core.chat.transfer.delete'],
          },
          streams: {},
        },
      } as never);
      ipc.instruction = (name, params, options): Promise<unknown> =>
        dispatcher.instruction(name as never, params, options as never);
      ipc.handlers.clear();
      const { registerSessionTransferHandlers } =
        await import('../ipc/session-transfer');
      registerSessionTransferHandlers(() => null);
      const ipcDelete = (exportId: string): Promise<unknown> => {
        const handler = ipc.handlers.get(
          IPC_CHANNELS.chatSessionCloudExportDelete,
        );
        if (!handler) throw new Error('No session transfer delete handler.');
        return Promise.resolve(handler({}, { exportId }));
      };
      const dispatch = (params: object): Promise<unknown> =>
        Promise.resolve(
          handler(
            params as never,
            {
              caller: {
                authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
                interfaceKind: 'desktop',
              },
            } as never,
          ),
        );
      await run(host as never, CanopyClientError, dispatch, remove, ipcDelete);
    });
  // jest hands an isolated require a mock instance already cached outside
  // isolation before it calls this block's factory, and doMock/dontMock do
  // not evict it. Earlier blocks leave such instances (another block's
  // daemon health latch, its logging stub), so drop them first.
  beforeAll(() => jest.resetModules());
  afterAll(() => {
    for (const [path] of MOCKS) jest.dontMock(path);
  });
  beforeEach(() => {
    Object.assign(ct, initial);
    callers.length = 0;
    sent.length = 0;
    ipc.beforeDispatch = undefined;
    legacy.mockReset();
  });

  it('lists through the daemon only, pinned to the signed-in account', () =>
    withHost(async (host, ClientError) => {
      ct.reply = (): Promise<unknown> =>
        Promise.resolve({
          transfers: [{ transferId: 'exp-1', title: 'T', repos: [] }],
          nextCursor: 'c2',
        });
      await expect(
        host.list({ q: 'a', cursor: 'c1', limit: 5 }),
      ).resolves.toEqual({
        data: [{ id: 'exp-1', title: 'T', repos: [] }],
        nextCursor: 'c2',
      });
      expect(sent[0]).toEqual([
        'core.chat.transfer.list',
        { query: 'a', cursor: 'c1', limit: 5 },
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1' },
        }),
      ]);
      expect(callers).toEqual([
        expect.objectContaining({
          clientInstanceId: 'electron-main:chat-transfer',
          grants: ['core.chat.read'],
        }),
      ]);
      // Another account signed in while the daemon read: its list is not shown.
      ct.reply = (): Promise<unknown> => {
        ct.accountId = 'acct-2';
        return Promise.resolve({ transfers: [], nextCursor: null });
      };
      await expect(host.list({})).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      // A late 401 for the previous account does not sign out the new one.
      Object.assign(ct, initial);
      ct.reply = (): Promise<unknown> => {
        ct.accountId = 'acct-2';
        return Promise.reject(
          new ClientError({
            kind: 'unauthenticated',
            message: 'Sign in to transfer chat sessions.',
            retry: { kind: 'never' },
          }),
        );
      };
      await expect(host.list({})).rejects.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      // Same account, key renewed while the daemon read: a late 401 for the
      // old key answers failed_precondition, not a sign-in prompt.
      Object.assign(ct, initial);
      const held401 = (): { reached: Promise<void>; release: () => void } => {
        let release = (): void => undefined;
        const reached = new Promise<void>((ok) => {
          ct.reply = (): Promise<unknown> =>
            new Promise((_, reject) => {
              release = (): void =>
                reject(
                  new ClientError({
                    kind: 'unauthenticated',
                    message: 'Sign in to transfer chat sessions.',
                    retry: { kind: 'never' },
                  }),
                );
              ok();
            });
        });
        return { reached, release: () => release() };
      };
      let pending = held401();
      const late = host.list({}).catch((error: unknown) => error);
      await pending.reached;
      ct.key = 'key-2';
      pending.release();
      const answer = await late;
      expect(answer).toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(answer).not.toMatchObject({
        payload: { kind: 'unauthenticated' },
      });
      // With the key unchanged, the same 401 still asks for sign-in.
      pending = held401();
      const unchanged = host.list({}).catch((error: unknown) => error);
      await pending.reached;
      pending.release();
      expect(await unchanged).toMatchObject({
        payload: { kind: 'unauthenticated' },
      });
      expect(legacy).not.toHaveBeenCalled();
    }));

  it('fails closed before any daemon call, and keeps the daemon error kind', () =>
    withHost(async (host, ClientError, dispatch) => {
      const refused: Array<[Partial<typeof ct>, string]> = [
        [{ platform: null }, 'unavailable'],
        [{ latched: true }, 'unavailable'],
        [{ accountId: null }, 'unauthenticated'],
        // A guest cannot transfer chat sessions, as in main's session transfer.
        [{ guest: true }, 'unauthenticated'],
        // Cold read: no cached account, the stored state is a guest.
        [{ cold: true, guest: true }, 'unauthenticated'],
        [{ otherRoot: true }, 'unavailable'],
        [{ admitted: 'acct-2' }, 'failed_precondition'],
        [{ admitted: undefined }, 'unavailable'],
      ];
      for (const [state, kind] of refused) {
        Object.assign(ct, initial, state);
        await expect(host.list({})).rejects.toMatchObject({
          payload: { kind },
        });
      }
      expect(sent).toHaveLength(0);
      Object.assign(ct, initial);
      ct.reply = (): Promise<unknown> =>
        Promise.reject(
          new ClientError({
            kind: 'permission_denied',
            message: 'This account cannot transfer chat sessions.',
            retry: { kind: 'never' },
          }),
        );
      await expect(host.list({})).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      // The dispatcher keeps the daemon's kind and retry for its callers.
      ct.reply = (): Promise<unknown> =>
        Promise.reject(
          new ClientError({
            kind: 'unavailable',
            message: 'Chat sessions in the cloud could not be reached.',
            retry: { kind: 'same_request' },
          }),
        );
      await expect(dispatch({})).rejects.toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
      });
      ct.reply = (): Promise<unknown> =>
        Promise.reject(new Error('socket closed'));
      await expect(host.list({})).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(legacy).not.toHaveBeenCalled();
    }));

  it('deletes through the daemon with the caller key, and an in-doubt delete runs again with it', () =>
    withHost(async (_host, ClientError, _dispatch, remove) => {
      const deleted = (): Promise<unknown> =>
        Promise.resolve({ deleted: true });
      ct.reply = deleted;
      await expect(remove('exp-1', 'k1')).resolves.toEqual({ deleted: true });
      const key = keyAt(0);
      expect(key).toMatch(/^chat-transfer-delete:[0-9a-f]{64}$/);
      expect(sent[0]).toEqual([
        'core.chat.transfer.delete',
        { transferId: 'exp-1', _meta: { idempotencyKey: key } },
        expect.objectContaining({
          metadata: { expectedCloudAccountId: 'acct-1', idempotencyKey: key },
        }),
      ]);
      expect(callers).toEqual([
        expect.objectContaining({
          clientInstanceId: 'electron-main:chat-transfer',
          grants: ['core.chat.write'],
        }),
      ]);
      // Main keeps no replay of its own: a repeat goes to the daemon, which
      // pins the account first, with the same key; another caller's same
      // key is its own.
      await expect(remove('exp-1', 'k1')).resolves.toEqual({ deleted: true });
      expect(keyAt(1)).toBe(key);
      await remove('exp-1', 'k1', 'p2');
      expect(keyAt(2)).not.toBe(key);
      // After an account switch the repeat never reaches a replay.
      ct.accountId = 'acct-2';
      ct.admitted = 'acct-2';
      await remove('exp-1', 'k1');
      expect(sent[3]?.[2]).toMatchObject({
        metadata: { expectedCloudAccountId: 'acct-2' },
      });
      Object.assign(ct, initial);
      ct.reply = deleted;
      // The daemon's in-doubt answer is kept, and the same key runs again.
      const inDoubt = {
        kind: 'unavailable',
        retry: { kind: 'same_idempotency_key' },
      };
      const doubtful = (): Promise<unknown> =>
        Promise.reject(
          new ClientError({
            kind: 'unavailable',
            message: 'Chat sessions in the cloud could not be reached.',
            retry: { kind: 'same_idempotency_key' },
          }),
        );
      ct.reply = doubtful;
      await expect(remove('exp-2', 'k2')).rejects.toMatchObject({
        payload: inDoubt,
      });
      ct.reply = deleted;
      await expect(remove('exp-2', 'k2')).resolves.toEqual({ deleted: true });
      expect(sent).toHaveLength(6);
      expect(sent[5]?.[1]).toEqual(sent[4]?.[1]);
      // A lost daemon call is in doubt too.
      ct.reply = (): Promise<unknown> =>
        Promise.reject(new Error('socket closed'));
      await expect(remove('exp-3', 'k3')).rejects.toMatchObject({
        payload: inDoubt,
      });
      // A key renewed while the delete ran does not hide its doubt.
      ct.reply = (): Promise<unknown> => {
        ct.key = 'key-2';
        return doubtful();
      };
      await expect(remove('exp-3', 'k3')).rejects.toMatchObject({
        payload: inDoubt,
      });
      // So does an account switch: only the same key and account settle it.
      ct.key = 'key-1';
      ct.reply = (): Promise<unknown> => {
        ct.accountId = 'acct-2';
        return doubtful();
      };
      await expect(remove('exp-3', 'k3')).rejects.toMatchObject({
        payload: inDoubt,
      });
      Object.assign(ct, initial);
      ct.reply = deleted;
      await expect(remove('exp-3', 'k3')).resolves.toEqual({ deleted: true });
      expect(sent).toHaveLength(10);
      // A caller that left before forwarding never starts the delete.
      const left = new AbortController();
      left.abort();
      await expect(
        remove('exp-4', 'k4', 'p1', left.signal),
      ).rejects.toMatchObject({ payload: { kind: 'cancelled' } });
      // A guest is refused before any daemon call.
      ct.guest = true;
      await expect(remove('exp-5', 'k5')).rejects.toMatchObject({
        payload: { kind: 'unauthenticated' },
      });
      expect(sent).toHaveLength(10);
      expect(legacy).not.toHaveBeenCalled();
    }));

  it('answers a delete the session stopped before forwarding as plainly unavailable, and only a lost reply as in doubt', () =>
    withHost(async (_host, ClientError, _dispatch, remove) => {
      // Stopped locally: the daemon never saw it, so nothing is in doubt.
      ct.reply = (): Promise<unknown> => {
        const error = new ClientError({
          kind: 'unavailable',
          message: "The app's background service is unavailable.",
          retry: { kind: 'same_request' },
        });
        preForward.add(error);
        return Promise.reject(error);
      };
      const local = await remove('exp-1', 'k1').catch((e: unknown) => e);
      expect(local).toMatchObject({
        payload: { kind: 'unavailable', retry: { kind: 'never' } },
      });
      expect(local).not.toMatchObject({
        payload: { retry: { kind: 'same_idempotency_key' } },
      });
      // Forwarded and lost: the delete may have landed.
      ct.reply = (): Promise<unknown> =>
        Promise.reject(new Error('socket closed'));
      await expect(remove('exp-1', 'k1')).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(sent).toHaveLength(2);
      expect(legacy).not.toHaveBeenCalled();
    }));

  it('refuses a delete whose caller derived its key under another account before any daemon call', () =>
    withHost(async (_host, _ClientError, _dispatch, remove) => {
      ct.reply = (): Promise<unknown> => Promise.resolve({ deleted: true });
      await expect(
        remove('exp-1', 'k1', 'p1', undefined, 'acct-2'),
      ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
      expect(callers).toHaveLength(0);
      expect(sent).toHaveLength(0);
      // The caller's own account forwards, named to the daemon.
      await expect(
        remove('exp-1', 'k1', 'p1', undefined, 'acct-1'),
      ).resolves.toEqual({ deleted: true });
      expect(sent[0]?.[2]).toMatchObject({
        metadata: { expectedCloudAccountId: 'acct-1' },
      });
    }));

  it.each(['darwin', 'linux', 'win32'] as const)(
    'the registered IPC delete forwards on %s under one account-scoped key, cold or warm, and never under a switched account',
    (platform) =>
      withHost(async (_host, _ClientError, _dispatch, _remove, ipcDelete) => {
        const deleted = (): Promise<unknown> =>
          Promise.resolve({ deleted: true });
        ct.platform = platform;
        ct.reply = deleted;
        await expect(ipcDelete('exp-1')).resolves.toEqual({ deleted: true });
        const key = keyAt(0);
        expect(key).toMatch(/^chat-transfer-delete:[0-9a-f]{64}$/);
        expect(sent[0]).toEqual([
          'core.chat.transfer.delete',
          { transferId: 'exp-1', _meta: { idempotencyKey: key } },
          expect.objectContaining({
            metadata: { expectedCloudAccountId: 'acct-1', idempotencyKey: key },
          }),
        ]);
        expect(callers).toEqual([
          expect.objectContaining({
            clientInstanceId: 'electron-main:chat-transfer',
            grants: ['core.chat.write'],
          }),
        ]);
        // Cold: no account cached; the stored one derives the same key.
        ct.cold = true;
        await expect(ipcDelete('exp-1')).resolves.toEqual({ deleted: true });
        expect(keyAt(1)).toBe(key);
        ct.cold = false;
        // Another transfer has its own key.
        await ipcDelete('exp-2');
        expect(keyAt(2)).not.toBe(key);
        // The account switches after the IPC derived acct-1's key and before
        // the route admits: refused, nothing opened or forwarded.
        ipc.beforeDispatch = (): void => {
          ct.accountId = 'acct-2';
          ct.admitted = 'acct-2';
          ipc.beforeDispatch = undefined;
        };
        const opened = callers.length;
        await expect(ipcDelete('exp-1')).rejects.toMatchObject({
          payload: { kind: 'failed_precondition' },
        });
        expect(callers).toHaveLength(opened);
        expect(sent).toHaveLength(3);
        // Back on acct-1, its key still deletes.
        Object.assign(ct, initial, { platform, reply: deleted });
        await expect(ipcDelete('exp-1')).resolves.toEqual({ deleted: true });
        expect(keyAt(3)).toBe(key);
        // Signed in as acct-2 throughout: its own key, named to the daemon.
        ct.accountId = 'acct-2';
        ct.admitted = 'acct-2';
        await expect(ipcDelete('exp-1')).resolves.toEqual({ deleted: true });
        expect(keyAt(4)).not.toBe(key);
        expect(sent[4]?.[2]).toMatchObject({
          metadata: { expectedCloudAccountId: 'acct-2' },
        });
        expect(legacy).not.toHaveBeenCalled();
      }),
  );

  it('the registered IPC delete distinguishes a cold public-state read error from signed-out and guest accounts before any daemon call (CAN-9908)', () =>
    withHost(async (_host, _ClientError, _dispatch, _remove, ipcDelete) => {
      // Cold public-state read errors must answer unavailable, never a sign-in prompt.
      for (const coldRead of ['unreadable', 'reject'] as const) {
        Object.assign(ct, initial, { cold: true, coldRead });
        const err = await ipcDelete('exp-1').catch((e: unknown) => e);
        expect(err).toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect(err).not.toMatchObject({
          payload: {
            kind: 'unauthenticated',
            message: 'Sign in to transfer chat sessions.',
          },
        });
      }
      // Signed-out and guest accounts still answer unauthenticated with the sign-in message.
      for (const state of [
        { cold: true, coldRead: 'ok' as const, accountId: null },
        { cold: true, coldRead: 'ok' as const, guest: true },
      ]) {
        Object.assign(ct, initial, state);
        await expect(ipcDelete('exp-1')).rejects.toMatchObject({
          payload: {
            kind: 'unauthenticated',
            message: 'Sign in to transfer chat sessions.',
          },
        });
      }
      expect(callers).toHaveLength(0);
      expect(sent).toHaveLength(0);
      expect(legacy).not.toHaveBeenCalled();
    }));
});

describe('org member folder inspection pure move and wire sanitization (CAN-9912)', () => {
  it('re-exports the moved inspector and sanitizes workspace names with slashes for the wire schema', async () => {
    const coreFolder =
      await import('@canopy/core-runtime/node/org-projects/folder-inspection');
    const desktopInspector =
      await import('../lib/org-member-folder-inspection');
    const desktopMultiRepo =
      await import('../lib/org-member-multi-repo-repositories');
    const desktopRelationships =
      await import('../lib/org-project-relationships');
    const {
      CoreOrgProjectFolderInspectResultSchema,
      toWireOrgProjectFolderInspectResult,
    } = await import('@canopy/protocol/canopy-core');

    expect(desktopInspector.createOrgMemberFolderInspector).toBe(
      coreFolder.createOrgMemberFolderInspector,
    );
    expect(desktopMultiRepo.resolveMultiRepoRepositories).toBe(
      coreFolder.resolveMultiRepoRepositories,
    );
    expect(desktopRelationships.holdsOrganizationRepository).toBe(
      coreFolder.holdsOrganizationRepository,
    );

    const makeInspector = (
      repos: readonly { name: string; repoPath: string }[],
    ): ReturnType<typeof coreFolder.createOrgMemberFolderInspector> =>
      coreFolder.createOrgMemberFolderInspector({
        realpath: (p) => Promise.resolve(p),
        dataDir: {
          root: () => '/app-data',
          defaultCloneRoot: () => '/app-data/repos',
        },
        catalog: {
          refresh: () =>
            Promise.resolve({
              context: 'org-1',
              revision: 'rev-1',
              projects: [],
              fetchedAt: '2026-12-17T00:00:00.000Z',
              stale: false,
              error: null,
            }),
        },
        sidebar: {
          list: () =>
            Promise.resolve([
              {
                id: 'ws-personal-multi',
                name: 'Tools / experiments',
                type: 'multi-repo' as const,
                sourceRepoPath: '/work/tools',
                repos,
                owner: { type: 'personal' },
              },
            ]),
          assertImportable: () => Promise.resolve(),
        },
        git: {
          topLevel: () =>
            Promise.resolve({
              kind: 'repository' as const,
              topLevel: '/work/tools',
            }),
          commonDir: () => Promise.resolve('/work/tools/.git'),
          remoteUrl: (repoPath) =>
            Promise.resolve(
              repoPath === '/work/tools'
                ? 'https://github.com/outside/root.git'
                : 'https://github.com/outside/child.git',
            ),
        },
        manifest: {
          rejectUnsafe: () => Promise.resolve(),
          hasMultipleRepos: () => Promise.resolve(false),
          repositories: () => Promise.resolve([]),
        },
      });

    // Legacy in-process output stays verbatim (pure move), while the wire
    // sanitizer preserves the outside-organization refusal instead of failing
    // schema validation.
    const slashOnly = await makeInspector([]).inspect('org-1', '/work/tools');
    expect(slashOnly).toEqual({
      kind: 'refused',
      reason: 'outside-organization',
      repositories: ['Tools / experiments'],
    });
    expect(
      CoreOrgProjectFolderInspectResultSchema.safeParse(slashOnly).success,
    ).toBe(false);
    const wireSlashOnly = toWireOrgProjectFolderInspectResult(slashOnly);
    expect(wireSlashOnly).toEqual({
      kind: 'refused',
      reason: 'outside-organization',
    });
    expect(
      CoreOrgProjectFolderInspectResultSchema.safeParse(wireSlashOnly).success,
    ).toBe(true);

    const mixed = await makeInspector([
      { name: 'ext-repo', repoPath: '/work/tools/ext' },
    ]).inspect('org-1', '/work/tools');
    const wireMixed = toWireOrgProjectFolderInspectResult(mixed);
    expect(wireMixed).toEqual({
      kind: 'refused',
      reason: 'outside-organization',
      repositories: ['ext-repo'],
    });
    expect(
      CoreOrgProjectFolderInspectResultSchema.safeParse(wireMixed).success,
    ).toBe(true);
  });
});

describe('org member folder inspection on core-daemon (CAN-9912)', () => {
  const ORG_ID = '11111111-1111-4111-8111-111111111111';
  const makeProject = (
    id: string,
    owner: string,
    name: string,
    use = true,
  ): Record<string, unknown> => ({
    id,
    organizationId: ORG_ID,
    name,
    description: null,
    kind: 'CODE',
    purpose: 'project',
    visibility: 'organization',
    memberOwned: false,
    location: 'LOCAL',
    repository: {
      provider: 'github',
      host: 'github.com',
      owner,
      name,
      verification: 'VERIFIED',
      providerRepoId: id,
    },
    state: 'ACTIVE',
    revision: 1,
    authorizationVersion: 1,
    defaultListed: true,
    preference: 'FOLLOW_DEFAULTS',
    listed: true,
    capabilities: { administer: false, use, manageCloud: false },
    instance: null,
  });

  const provenCaller = (
    grants: readonly CanopyCallerDescriptor['grants'][number][],
  ): CanopyCallerDescriptor => ({
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:org-project-links',
    authorityId: 'auth-1',
    interfaceKind: 'desktop',
    grants: [...grants],
  });

  it('serves org folder inspection parity, W5 overlaps, CAN-8418 clone/notGitRepository rules, multi-repo sanitization, and grant refusal', async () => {
    const { createCoreOrgProjectFolderInspectionModule, isQualifiedHostPath } =
      await import('@canopy/core-runtime/node/org-projects/folder-inspection');
    const { GitRepositoryReadError } =
      await import('@canopy/core-runtime/node/git/repository-reads');
    const { CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS } =
      await import('@canopy/protocol/canopy-core');

    const { realpathSync } = await import('node:fs');
    const base = realpathSync(
      mkdtempSync(join(tmpdir(), 'org-folder-daemon-')),
    );
    const dataRoot = join(base, 'data');
    const wsRoot = join(dataRoot, 'workspaces');
    const reposRoot = join(dataRoot, 'repos');
    const external = join(base, 'ext');
    mkdirSync(wsRoot, { recursive: true });
    mkdirSync(reposRoot, { recursive: true });
    mkdirSync(external, { recursive: true });

    const dirMatch = join(external, 'repo-match');
    const dirNew = join(external, 'repo-new');
    const dirNoAccess = join(external, 'repo-no-access');
    const dirAmbig = join(external, 'repo-ambig');
    const dirCowork = join(external, 'cowork-dir');
    const dirMultiOk = join(external, 'multi-ok');
    const dirMultiOut = join(external, 'multi-out');
    const dirOrgTracked = join(external, 'org-tracked');
    const dirOrgChild = join(dirOrgTracked, 'sub');
    const dirPersonalSingle = join(external, 'personal-single');
    const dirPersonalSlash = join(external, 'personal-slash');
    const dirCloneOk = join(reposRoot, 'cloned-repo');
    const dirCloneDubious = join(reposRoot, 'dubious-repo');
    const dirCloneStaging = join(reposRoot, '.canopy-setup-1', 'staged');
    const dirDataMisc = join(dataRoot, 'misc');
    for (const d of [
      dirMatch,
      dirNew,
      dirNoAccess,
      dirAmbig,
      dirCowork,
      dirMultiOk,
      dirMultiOut,
      dirOrgTracked,
      dirOrgChild,
      dirPersonalSingle,
      dirPersonalSlash,
      dirCloneOk,
      dirCloneDubious,
      dirCloneStaging,
      dirDataMisc,
    ]) {
      mkdirSync(d, { recursive: true });
    }
    for (const d of [
      dirMatch,
      dirNew,
      dirNoAccess,
      dirAmbig,
      dirMultiOk,
      dirMultiOut,
      dirPersonalSingle,
      dirPersonalSlash,
      dirCloneOk,
    ]) {
      mkdirSync(join(d, '.git'), { recursive: true });
    }

    const writeW5 = (
      id: string,
      name: string,
      type: 'single-repo' | 'multi-repo',
      manifest: Record<string, unknown>,
    ): Record<string, unknown> => {
      mkdirSync(join(wsRoot, id), { recursive: true });
      writeFileSync(
        join(wsRoot, id, 'workspace.json'),
        JSON.stringify({ version: 1, name, repos: [], ...manifest }),
      );
      return { id, name, type, color: '#000000' };
    };
    const w5Entries = [
      writeW5('org-ws', 'OrgRepo', 'single-repo', {
        type: 'single-repo',
        repoPath: dirOrgTracked,
        owner: {
          type: 'organization',
          organizationId: ORG_ID,
          projectId: '22222222-2222-4222-8222-222222222222',
          instanceId: '33333333-3333-4333-8333-333333333333',
          bindingGeneration: 0,
        },
      }),
      writeW5('personal-single', 'PersonalSingle', 'single-repo', {
        type: 'single-repo',
        repoPath: dirPersonalSingle,
      }),
      writeW5('personal-slash', 'Tools / experiments', 'multi-repo', {
        type: 'multi-repo',
        sourceRepoPath: dirPersonalSlash,
        repos: [],
      }),
    ];
    writeFileSync(
      join(wsRoot, 'index.json'),
      JSON.stringify({ version: 1, workspaces: w5Entries }),
    );

    const projects = [
      makeProject('p-match', 'acme', 'alpha', true),
      makeProject('p-beta', 'acme', 'beta', true),
      makeProject('p-no-access', 'acme', 'locked', false),
      makeProject('p-ambig-1', 'acme', 'dup', true),
      makeProject('p-ambig-2', 'acme', 'dup', true),
    ];

    const remotes = new Map<string, string>([
      [dirMatch, 'https://github.com/acme/alpha.git'],
      [dirNew, 'https://github.com/acme/fresh.git'],
      [dirNoAccess, 'https://github.com/acme/locked.git'],
      [dirAmbig, 'https://github.com/acme/dup.git'],
      [dirMultiOk, 'https://github.com/acme/alpha.git'],
      [dirMultiOut, 'https://github.com/acme/alpha.git'],
      [dirPersonalSingle, 'https://github.com/acme/alpha.git'],
      [dirPersonalSlash, 'https://github.com/outside/root.git'],
      [dirCloneOk, 'https://github.com/acme/fresh.git'],
    ]);
    let gitAvailable = true;
    let catalogStale = false;
    const unqualifiedGitTargets: string[] = [];
    const gitReader = {
      read: (
        read: { kind: string; directory?: string },
        cwd: string,
      ): Promise<string> => {
        const target = read.directory ?? cwd;
        if (!isQualifiedHostPath(target, process.platform === 'win32')) {
          unqualifiedGitTargets.push(target);
          return Promise.reject(new Error(`unqualified git path: ${target}`));
        }
        if (read.kind === 'git-dir') {
          if (target === dirCowork)
            return Promise.reject(
              new GitRepositoryReadError('exit_status', {
                exitCode: 128,
                notGitRepository: true,
              }),
            );
          if (target === dirCloneDubious)
            return Promise.reject(
              new GitRepositoryReadError('exit_status', {
                exitCode: 128,
                notGitRepository: false,
              }),
            );
          return Promise.resolve('.git\n');
        }
        if (read.kind === 'toplevel') return Promise.resolve(`${target}\n`);
        if (read.kind === 'common-dir') return Promise.resolve('.git\n');
        if (read.kind === 'origin-url') {
          const url = remotes.get(target);
          return url
            ? Promise.resolve(`${url}\n`)
            : Promise.reject(
                new GitRepositoryReadError('exit_status', { exitCode: 2 }),
              );
        }
        if (read.kind === 'remote-names') return Promise.resolve('');
        return Promise.reject(new Error(`unexpected git read ${read.kind}`));
      },
    };

    const canopyJson = {
      candidates: (dir: string): readonly string[] => [
        join(dir, 'canopy.json'),
      ],
      read: (
        dir: string,
      ): Promise<
        | { kind: 'absent' }
        | {
            kind: 'valid';
            file: { repos?: { id: string; name: string; url: string }[] };
          }
      > => {
        if (dir === dirMultiOk)
          return Promise.resolve({
            kind: 'valid',
            file: {
              repos: [
                {
                  id: 'r-beta',
                  name: 'beta',
                  url: 'https://github.com/acme/beta.git',
                },
              ],
            },
          });
        if (dir === dirMultiOut)
          return Promise.resolve({
            kind: 'valid',
            file: {
              repos: [
                {
                  id: 'r-ext',
                  name: 'ext-repo',
                  url: 'https://github.com/other/ext.git',
                },
              ],
            },
          });
        return Promise.resolve({ kind: 'absent' });
      },
    };

    const folderModule = createCoreOrgProjectFolderInspectionModule({
      catalog: {
        refresh: () =>
          Promise.resolve({
            context: ORG_ID,
            revision: 'rev-1',
            projects: projects as never,
            fetchedAt: '2026-12-17T00:00:00.000Z',
            stale: catalogStale,
            error: catalogStale ? ('unavailable' as const) : null,
          }),
      },
      dataRoot,
      git: () => (gitAvailable ? (gitReader as never) : undefined),
      gitTimeoutMs: 2_000,
      canopyJson: canopyJson as never,
      platform: process.platform,
    });
    const graph = createRuntimeProfileGraph({
      profile: 'core+worker',
      modules: [folderModule],
      identity: { runtimeId: 'rt', hostId: 'host', authorityId: 'auth-1' },
      phaseDeadlineMs: 1_000,
      shutdownTimeoutMs: 50,
    });
    await graph.start();
    try {
      const inspect = (
        path: string,
        grants: readonly CanopyCallerDescriptor['grants'][number][] = [
          CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS.read,
        ],
      ): Promise<unknown> =>
        graph.dispatcher.query(
          'core.orgProject.folder.inspect',
          { organizationId: ORG_ID, path },
          { caller: provenCaller(grants) },
        );

      // Org member code match, new repo, no-access, ambiguous, cowork
      await expect(inspect(dirMatch)).resolves.toEqual({
        kind: 'code',
        target: { projectId: 'p-match', projectName: 'alpha' },
        repository: { host: 'github.com', owner: 'acme', name: 'alpha' },
      });
      await expect(inspect(dirNew)).resolves.toEqual({
        kind: 'code',
        target: 'new',
        repository: { host: 'github.com', owner: 'acme', name: 'fresh' },
      });
      await expect(inspect(dirNoAccess)).resolves.toEqual({
        kind: 'refused',
        reason: 'no-access',
      });
      await expect(inspect(dirAmbig)).resolves.toEqual({
        kind: 'refused',
        reason: 'ambiguous',
      });
      await expect(inspect(dirCowork)).resolves.toEqual({ kind: 'cowork' });

      // Multi-repo match + outside-organization
      await expect(inspect(dirMultiOk)).resolves.toEqual({
        kind: 'multi-repo',
        repositoryCount: 2,
      });
      await expect(inspect(dirMultiOut)).resolves.toEqual({
        kind: 'refused',
        reason: 'outside-organization',
        repositories: ['ext-repo'],
      });

      // W5 tracked-root overlaps & Personal adoption + slash-name wire sanitization
      await expect(inspect(dirOrgTracked)).resolves.toEqual({
        kind: 'refused',
        reason: 'already-org-project',
      });
      await expect(inspect(dirOrgChild)).resolves.toEqual({
        kind: 'refused',
        reason: 'overlaps-project',
      });
      await expect(inspect(dirPersonalSingle)).resolves.toEqual({
        kind: 'code',
        target: { projectId: 'p-match', projectName: 'alpha' },
        repository: { host: 'github.com', owner: 'acme', name: 'alpha' },
        personalWorkspaceId: 'personal-single',
      });
      await expect(inspect(dirPersonalSlash)).resolves.toEqual({
        kind: 'refused',
        reason: 'outside-organization',
      });

      // CAN-8418 data-dir, app-clone exemption, staging, dubious ownership
      await expect(inspect(dirDataMisc)).resolves.toEqual({
        kind: 'refused',
        reason: 'app-data-folder',
      });
      await expect(inspect(dirCloneStaging)).resolves.toEqual({
        kind: 'refused',
        reason: 'app-data-folder',
      });
      await expect(inspect(dirCloneOk)).resolves.toEqual({
        kind: 'code',
        target: 'new',
        repository: { host: 'github.com', owner: 'acme', name: 'fresh' },
      });
      await expect(inspect(dirCloneDubious)).resolves.toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });

      // Invalid path, Windows & POSIX qualified path checks, stale catalog & split mode fail closed
      expect(isQualifiedHostPath('\\folder', true)).toBe(false);
      expect(isQualifiedHostPath('C:folder', true)).toBe(false);
      expect(isQualifiedHostPath('\\\\?\\C:\\folder', true)).toBe(false);
      expect(isQualifiedHostPath('C:\\folder', true)).toBe(true);
      expect(isQualifiedHostPath('\\\\server\\share\\folder', true)).toBe(true);
      expect(isQualifiedHostPath('/folder', false)).toBe(true);
      expect(isQualifiedHostPath('relative/folder', false)).toBe(false);
      expect(isQualifiedHostPath('\\folder', false)).toBe(false);
      const winMod = createCoreOrgProjectFolderInspectionModule({
        catalog: { refresh: () => Promise.reject(new Error('unused')) },
        dataRoot,
        git: () => undefined,
        gitTimeoutMs: 2_000,
        canopyJson: canopyJson as never,
        platform: 'win32',
      });
      const winInspect =
        winMod.handlers.queries['core.orgProject.folder.inspect'];
      const ctx = {
        caller: provenCaller([CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS.read]),
        signal: new AbortController().signal,
      } as never;
      await expect(
        winInspect({ organizationId: ORG_ID, path: '\\folder' }, ctx),
      ).resolves.toEqual({ kind: 'refused', reason: 'unreadable' });
      await expect(
        winInspect({ organizationId: ORG_ID, path: 'C:folder' }, ctx),
      ).resolves.toEqual({ kind: 'refused', reason: 'unreadable' });
      await expect(inspect('relative/path')).resolves.toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
      await expect(inspect(`${dirMatch}\0bad`)).resolves.toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
      catalogStale = true;
      await expect(inspect(dirMatch)).resolves.toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
      catalogStale = false;
      gitAvailable = false;
      await expect(inspect(dirMatch)).resolves.toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
      gitAvailable = true;

      // Proven-peer-only grant enforcement
      await expect(
        inspect(dirMatch, ['core.orgProject.links.read']),
      ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });

      // Persisted multi-repo with an unqualified child path must fail closed
      // even when its root matches an organization repository.
      const badChildEntry = writeW5(
        'personal-bad-child',
        'OrgRootBadChild',
        'multi-repo',
        {
          type: 'multi-repo',
          sourceRepoPath: dirMatch,
          repos: [
            { id: 'rel-child', name: 'rel-child', repoPath: 'relative/child' },
          ],
        },
      );
      writeFileSync(
        join(wsRoot, 'index.json'),
        JSON.stringify({
          version: 1,
          workspaces: [...w5Entries, badChildEntry],
        }),
      );
      await expect(inspect(dirMatch)).resolves.toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
      expect(unqualifiedGitTargets).toEqual([]);
    } finally {
      await graph.shutdown('test');
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('desktop route fails closed on latched or unreachable daemon with zero main fallback', async () => {
    const query = jest.fn();
    const getConn = jest.fn();
    let latched = false;
    let mod: typeof FolderInspection | null = null;
    jest.isolateModules(() => {
      jest.doMock('../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          Promise.resolve({ authorityId: 'auth-1', canonicalDataRoot: '/x' }),
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: CanopyCallerDescriptor): Promise<unknown> => {
            getConn(caller);
            return Promise.resolve({
              client: { query },
              signal: new AbortController().signal,
            });
          },
        }),
      }));
      jest.doMock('../canopy-runtime/electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          isLatched: (): boolean => latched,
        }),
      }));
      mod = jest.requireActual('../lib/org-member-folder-inspection');
    });
    if (mod === null) throw new Error('folder inspection module not loaded');
    const route: typeof FolderInspection = mod;

    expect(IPC_CHANNELS.orgProjectsInspectFolder).toBe(
      'org-projects:inspect-folder',
    );
    expect(route.DAEMON_ORG_PROJECT_FOLDER_INSPECTION_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });

    // Happy path routes to core.orgProject.folder.inspect with peer-only grant
    query.mockResolvedValueOnce({ kind: 'cowork' });
    await expect(
      route.inspectOrgMemberFolderInDaemon(ORG_ID, '/work/folder'),
    ).resolves.toEqual({ kind: 'cowork' });
    expect(query).toHaveBeenLastCalledWith('core.orgProject.folder.inspect', {
      organizationId: ORG_ID,
      path: '/work/folder',
    });
    expect(getConn).toHaveBeenLastCalledWith(
      expect.objectContaining({
        clientInstanceId: 'electron-main:org-project-links',
        grants: ['core.orgProject.folderInspection.read'],
      }),
    );

    // Daemon error fails closed to unreadable (no main fallback)
    query.mockRejectedValueOnce(new Error('daemon disconnected'));
    await expect(
      route.inspectOrgMemberFolderInDaemon(ORG_ID, '/work/folder'),
    ).resolves.toEqual({ kind: 'refused', reason: 'unreadable' });

    // Latched daemon fails closed without opening a session
    route.resetOrgMemberFolderInspectorForTests();
    getConn.mockClear();
    latched = true;
    await expect(
      route.inspectOrgMemberFolderInDaemon(ORG_ID, '/work/folder'),
    ).resolves.toEqual({ kind: 'refused', reason: 'unreadable' });
    expect(getConn).not.toHaveBeenCalled();
  });
});
