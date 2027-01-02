import { standIn } from '@canopy/core-runtime/platform/testing';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { safeStorage } from 'electron';
import { dirname, basename, join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { BRAND } from '@canopy/brand/current';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type * as DaemonSignIn from '../../../../core-daemon/src/cloud-account-sign-in';
import type * as DaemonKeyValidate from '../../../../core-daemon/src/integration-credential-validate';
import type * as DaemonEgress from '../../../../core-daemon/src/egress-policy';
import type * as CloudConfig from '../canopy-cloud/config';
import type * as CloudSignInRoute from '../canopy-cloud/daemon-cloud-sign-in-route';
import type * as CloudKeyValidateRoute from '../canopy-cloud/daemon-cloud-key-validate-route';
import type * as FolderInspection from '../lib/org-member-folder-inspection';
import type * as DaemonConnection from '../canopy-runtime/electron-daemon-connection';
import type * as AppPaths from '../lib/paths';
import type * as Instrumentation from '@canopy/desktop-instrumentation/node';
import {
  createCanopyDispatcher,
  createRuntimeProfileGraph,
  DAEMON_LEASE_REQUIRED_MESSAGE,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { CanopyClientError } from '@canopy/core-client';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { SKILLS_CHANNELS } from '@canopy/desktop-shared/constants/skill-channels';
import { createMemoryVaultRepository } from '@canopy/core-runtime/vault/testing';
import {
  CLOUD_ACCOUNT_VAULT_FAMILY,
  createDaemonCloudAccountServices,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import {
  createOrgProjectCatalogService,
  type OrgProjectCatalogDeps,
  type OrgProjectCatalogService,
} from '@canopy/core-runtime/node/org-projects/catalog-service';
import type { OrgProjectCatalogService as MainOrgProjectCatalogService } from '../services/org-project-catalog-service';
import type * as RelationshipService from '../services/org-project-relationship-service';
import { GitRepositoryReadError } from '@canopy/core-runtime/node/git/repository-reads';
import {
  createOrgProjectLinksService,
  createW5OrgProjectLinksWorkspaces,
  readStrictOriginUrl,
  type OrgProjectLinksDeps,
} from '@canopy/core-runtime/node/org-projects/links-service';
import {
  createCoreOrgProjectFolderInspectionModule,
  isQualifiedHostPath,
} from '@canopy/core-runtime/node/org-projects/folder-inspection';
import {
  CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
  CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TRANSFER_QUERY_DEFINITIONS,
  CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS,
  CloudAccountCustodyViewSchema,
  CoreCloudAccountProvisionResultSchema,
  cloudAccountEndpointAuthority,
  type CanopyCallerDescriptor,
  type CloudAccountCustodyView,
  type CoreCloudAccountProvisionParams,
  type CoreCloudAccountProvisionResult,
  type CoreCloudAccountSignInStepParams,
  CoreIntegrationCredentialValidateResultSchema,
} from '@canopy/protocol/canopy-core';
import type { CoreOrgProjectCatalogSnapshot } from '@canopy/protocol/canopy-core';
import { createElectronDaemonConnectionService } from '../canopy-runtime/electron-daemon-connection';
import {
  createCloudAccountOwnerClaim,
  createDaemonCloudAccountRoute,
  ensureCloudAccountPeerSession,
  resetCloudAccountPeerReattachForTests,
  type DaemonCloudAccountClient,
  type DaemonCloudAccountSession,
} from '../canopy-cloud/daemon-account-route';
import type * as AccountTargeting from '../feature-flags/account-targeting';
import { buildDesktopFeatureFlagTargeting } from '../feature-flags/context';
import { getCanopyCloudAccountFilePath } from '../lib/paths';
import {
  clearCanopyCloudAccount,
  invalidateCanopyCloudAccountCache,
  saveCanopyCloudAccount,
  saveCanopyCloudAccountIfUnchanged,
  subscribeCanopyCloudAccountChanges,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import { resetCanopyCloudSessionCredential } from '../canopy-cloud/session-status';
import { requestDeviceRelayToken } from '../canopy-cloud/client';
import type * as CloudWrites from '../canopy-cloud/cloud-write-tracking';
import {
  installInProcessGatewayCustody,
  type InProcessGatewayCustody,
} from './helpers/in-process-gateway-custody';
import { startModelGatewayStaleKeyCleanup } from '../lib/model-gateway-stale-key-cleanup';
import { AI_GATEWAY_LIST_CAPABILITY } from '@canopy/protocol/canopy-server';
import { mintGuest } from '../canopy-cloud/guest-auth';
import { RemoteAccessStore } from '../remote-control/remote-access-store';
import {
  DESKTOP_IPC_CALLER,
  openDesktopCredentialRuntime,
  type DesktopCredentialRuntime,
} from './helpers/credential-validate-harness';
import { registerBackgroundMemorySuite } from './background-memory-suite';
import { registerMemorySyncAccountSuite } from './memory-sync-account-suite';
import { registerWorkspaceContextAccountSuite } from '../lib/__tests__/workspace-context-account-suite';
import { secretPaths } from './helpers/secret-evidence';
import type { OrgProjectLinksService } from '@canopy/core-runtime/node/org-projects/links-service';
import type { RuntimeModule } from '@canopy/core-runtime';

jest.setTimeout(30_000);
type Handler = (event: unknown, ...args: unknown[]) => unknown;
let handlers = new Map<string, Handler>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));
jest.mock('../lib/github-pat-env', () => ({
  initializeGitHubPatEnvRuntime: jest.fn(),
}));
jest.mock('../feature-flags/account-targeting', () => ({
  ...jest.requireActual<typeof AccountTargeting>(
    '../feature-flags/account-targeting',
  ),
  readGitHubTargetingInfo: (): Promise<object> =>
    Promise.resolve({ id: null, username: null, email: null }),
  readClaudeTargetingInfo: (): Promise<object> =>
    Promise.resolve({ email: null, accountLabel: null }),
  readCodexTargetingInfo: (): Promise<object> =>
    Promise.resolve({ email: null, accountLabel: null }),
}));
let baseUrlError: Error | null = null;
jest.mock('../canopy-cloud/config', () => ({
  ...jest.requireActual<typeof CloudConfig>('../canopy-cloud/config'),
  getCanopyCloudBaseUrl: (): string => {
    if (baseUrlError) throw baseUrlError;
    return 'https://cloud.example.test';
  },
}));
let keyCheckUnavailable = false;
jest.mock('../canopy-cloud/daemon-cloud-key-validate-route', () => ({
  ...jest.requireActual<typeof CloudKeyValidateRoute>(
    '../canopy-cloud/daemon-cloud-key-validate-route',
  ),
  validateCanopyCloudApiKeyInDaemon: (
    expected: string,
    secret: string,
    signal: AbortSignal,
  ): Promise<unknown> =>
    keyCheckUnavailable
      ? Promise.resolve({ unavailable: 'daemon_unavailable' })
      : validateKeyInDaemon(expected, secret, signal),
}));
let signInUnavailable = false;
jest.mock('../canopy-cloud/daemon-cloud-sign-in-route', () => {
  const actual = jest.requireActual<typeof CloudSignInRoute>(
    '../canopy-cloud/daemon-cloud-sign-in-route',
  );
  return {
    ...actual,
    runCloudSignInStepInDaemon: (
      params: CoreCloudAccountSignInStepParams,
      signal?: AbortSignal,
    ): Promise<unknown> =>
      signInUnavailable
        ? Promise.reject(
            new actual.DaemonCloudSignInUnavailableError('route_off'),
          )
        : signInStepInDaemon(params, signal),
  };
});
const enforced: unknown[] = [];
jest.mock('../services/org-enforced-settings', () => ({
  applyEnforcedSettings: (state: {
    hasApiKey: boolean;
    enforcedSettings: { organizationId: string }[];
  }): void => {
    enforced.push([
      state.hasApiKey,
      ...state.enforcedSettings.map((setting) => setting.organizationId),
    ]);
  },
}));
const accessLost: unknown[] = [];
jest.mock('../services/organization-access-loss-service', () => ({
  getOrganizationAccessLossService: (): object => ({
    process: (
      records: readonly { organizationId: string }[],
    ): Promise<object> => {
      accessLost.push(...records.map((record) => record.organizationId));
      return Promise.resolve({ outcomes: [], incomplete: false });
    },
    onOwnershipChanged: (): (() => void) => () => undefined,
  }),
}));
const reports: unknown[] = [];
jest.mock('@canopy/desktop-instrumentation/node', () => ({
  ...jest.requireActual<typeof Instrumentation>(
    '@canopy/desktop-instrumentation/node',
  ),
  reportMainAppError: (...args: unknown[]): void => {
    reports.push(args);
  },
}));
let relayStore: RemoteAccessStore | null = null;
const holds: Partial<Record<'relay' | 'key' | 'identity', Promise<void>>> = {};
let holding = 0;
const passHold = async (name: keyof typeof holds): Promise<void> => {
  holding += 1;
  await holds[name];
};
jest.mock('../remote-control/electron-remote-control', () => ({
  savedRelayDeviceId: async (): Promise<string | null> => {
    if (holds.identity) await passHold('identity');
    return (await relayStore?.savedIdentity())?.deviceId ?? null;
  },
}));
const browserOpens: string[] = [];
let onBrowserOpen: ((url: string) => void) | null = null;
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
const THEN = '2026-11-16T00:00:00.000Z';
const CAPABILITIES = [
  'pipelines-crud-v1',
  'account-v1',
  'organizations-v1',
  'teams-v1',
];
const OUTAGE =
  "The app's background service is unavailable. Try again in a moment.";
const endpoint = {
  baseUrl: BASE,
  wellKnownNamespace: BRAND.web.wellKnownNamespace,
  apiNamespace: BRAND.web.apiNamespace,
};
const desktopCaller = (
  ...grants: CanopyCallerDescriptor['grants'][number][]
): CanopyCallerDescriptor => ({ ...DESKTOP_IPC_CALLER, grants });

interface FakeAccount {
  readonly id: string;
  readonly organizations: readonly string[];
  readonly extra?: Record<string, unknown>;
}
const KEYS: Readonly<Record<string, FakeAccount>> = {
  csk_manual_one: { id: 'account-one', organizations: [ORG_A] },
  csk_manual_two: { id: 'account-two', organizations: [ORG_B] },
  csk_oauth_one: { id: 'account-one', organizations: [ORG_A, ORG_B] },
  csk_guest: { id: 'guest-account', organizations: [] },
};
const person = (
  id: string,
): NonNullable<CanopyCloudAccountEntry['account']> => ({
  id,
  name: `Name ${id}`,
  email: `${id}@example.test`,
  role: 'DEVELOPER',
});
const organization = (
  id: string,
): NonNullable<CanopyCloudAccountEntry['organizations']>[number] => ({
  id,
  name: `Org ${id.slice(0, 4)}`,
  role: 'MEMBER',
  createdAt: THEN,
  updatedAt: THEN,
});
const accountBody = (account: FakeAccount): object => ({
  account: person(account.id),
  capabilities: CAPABILITIES,
  organizations: account.organizations.map(organization),
  teams: [],
  enforcedSettings: account.organizations.map((organizationId) => ({
    organizationId,
    organizationName: `Org ${organizationId.slice(0, 4)}`,
    policies: [],
  })),
  ...account.extra,
});
const entryFor = (
  apiKey: string,
  source: 'manual' | 'oauth_desktop' | 'guest' = 'manual',
): CanopyCloudAccountEntry => ({
  apiKey,
  authMode:
    source === 'manual' ? 'api_key' : source === 'guest' ? 'guest' : 'oauth',
  credentialSource: source,
  capabilities: CAPABILITIES,
  ...(source === 'oauth_desktop' && {
    serverApiKeyId: 'server-key-oauth',
    account: person('account-one'),
    organizations: [ORG_A, ORG_B].map(organization),
  }),
  createdAt: THEN,
  updatedAt: THEN,
});
const OAUTH = entryFor('csk_oauth_one', 'oauth_desktop');

const accounts = new Map<string, FakeAccount>();
const refusals = new Map<string, () => Promise<Response>>();
const refuse = (status: number) => (): Promise<Response> =>
  Promise.resolve(new Response('Refused', { status }));
let wellKnown: (() => Response) | null = null;
let tokenResponse: (() => Response) | null = null;
let signInOptions: (() => Response) | null = null;
let directStep: (
  path: string,
  body: Record<string, unknown>,
) => Response = () => Response.json({ error: 'failed' }, { status: 400 });
let flowStartUrl = `${BASE}/api/v1/desktop-auth/flows/start?flow=f1`;
let relayRefuses = false;
const requests: string[] = [];
const bodies: { path: string; body: Record<string, unknown> }[] = [];
const sentTo = (path: string): Record<string, unknown>[] =>
  bodies.filter((sent) => sent.path.endsWith(path)).map(({ body }) => body);

async function fakeCloud(
  input: Parameters<typeof fetch>[0],
  init?: RequestInit,
): Promise<Response> {
  const { origin, pathname } = new URL(
    input instanceof Request ? input.url : input,
  );
  const key =
    new Headers(init?.headers)
      .get('authorization')
      ?.replace(/^Bearer\s+/i, '') ?? '';
  const known = accounts.get(key) ?? KEYS[key];
  requests.push(`${init?.method ?? 'GET'} ${pathname} ${key}`.trim());
  if (typeof init?.body === 'string') {
    const body: unknown = JSON.parse(init.body);
    bodies.push({
      path: pathname,
      body: { ...(typeof body === 'object' && body) },
    });
  }
  if (origin !== BASE) throw new TypeError('Unexpected origin');
  if (pathname.startsWith('/.well-known/'))
    return wellKnown?.() ?? Response.json({ capabilities: CAPABILITIES });
  if (pathname === `${API}/account`)
    return (
      refusals.get(key)?.() ??
      (known
        ? Response.json(accountBody(known))
        : Response.json({ error: 'Invalid API key' }, { status: 401 }))
    );
  const signedIn = (apiKey: string, serverKey: string): Response =>
    Response.json({
      token: apiKey,
      userApiKey: { id: serverKey },
      ...accountBody(KEYS[apiKey]),
    });
  switch (pathname) {
    case `${API}/desktop-auth/token`:
      return tokenResponse?.() ?? signedIn('csk_oauth_one', 'server-key-oauth');
    case `${API}/desktop-auth/guest`:
      return signedIn('csk_guest', 'server-key-guest');
    case `${API}/desktop-auth/guest-link-ticket`:
      return Response.json({ ticket: 'glt_ticket' });
    case `${API}/desktop-auth/current-key`:
      await passHold('key');
      requests.push('key revoked');
      return new Response(null, { status: 204 });
    case `${API}/auth-link`:
      return Response.json({ url: `${BASE}/auth/consume?code=one-time` });
    case '/api/v1/device-relay/revocations':
      await passHold('relay');
      return relayRefuses
        ? Response.json({ error: 'Too many devices' }, { status: 429 })
        : new Response(null, { status: 204 });
    case '/api/v1/device-relay/token':
      return Response.json({ token: 'relay-token' });
    case '/api/v1/desktop-auth/options':
      if (signInOptions) return signInOptions();
      break;
    case '/api/v1/desktop-auth/flows':
      return Response.json({
        startUrl: flowStartUrl,
        flowId: 'f1',
        expiresAt: '2026-12-11T00:10:00.000Z',
      });
  }
  return pathname.startsWith('/api/v1/desktop-auth/')
    ? directStep(
        pathname.slice('/api/v1/desktop-auth/'.length),
        bodies.at(-1)?.body ?? {},
      )
    : new Response('Not found', { status: 404 });
}

const daemonModules = (): Promise<
  [typeof DaemonSignIn, typeof DaemonKeyValidate, typeof DaemonEgress]
> =>
  Promise.all([
    import('../../../../core-daemon/src/cloud-account-sign-in'),
    import('../../../../core-daemon/src/integration-credential-validate'),
    import('../../../../core-daemon/src/egress-policy'),
  ]);
const send: typeof fetch = (input, init) => globalThis.fetch(input, init);
const keyFetch = jest.fn(send);

async function openSignIn(): Promise<
  (
    params: CoreCloudAccountSignInStepParams,
    signal?: AbortSignal,
  ) => Promise<unknown>
> {
  const [{ createDaemonCloudAccountSignIn }, , { createDaemonEgressPolicy }] =
    await daemonModules();
  const { definitions, handlers: served } = createDaemonCloudAccountSignIn({
    cloud: endpoint,
    dataRoot: tmpdir(),
    egressPolicy: createDaemonEgressPolicy('default'),
    send,
  });
  const dispatcher = createCanopyDispatcher({
    profile: 'core',
    definitions,
    handlers: served,
  });
  return (params, signal) =>
    dispatcher.instruction(
      'core.integration.cloudAccount.signIn.step',
      params,
      {
        caller: desktopCaller(
          'core.integration.read',
          'core.integration.write',
          CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
        ),
        ...(signal && { signal }),
      },
    );
}
let signInDaemon: ReturnType<typeof openSignIn> | null = null;
async function signInStepInDaemon(
  params: CoreCloudAccountSignInStepParams,
  signal?: AbortSignal,
): Promise<unknown> {
  return (await (signInDaemon ??= openSignIn()))(params, signal);
}
async function validateKeyInDaemon(
  expected: string,
  secret: string,
  signal: AbortSignal,
): Promise<unknown> {
  const [
    ,
    { createDaemonIntegrationCredentialValidate },
    { createDaemonEgressPolicy },
  ] = await daemonModules();
  const { definitions, handlers: served } =
    createDaemonIntegrationCredentialValidate({
      dataRoot: tmpdir(),
      egressPolicy: createDaemonEgressPolicy('default'),
      cloud: { ...endpoint, baseUrl: expected.replace(/\/+$/, '') },
      cloudDisplayName: `${BRAND.displayName} Cloud`,
      send: keyFetch,
    });
  const verdict = CoreIntegrationCredentialValidateResultSchema.parse(
    await createCanopyDispatcher({
      profile: 'core',
      definitions,
      handlers: served,
    }).instruction(
      'core.integration.credential.validate',
      {
        credentialKind: 'canopyCloud.apiKey',
        secret,
        includeCloudStatus: true,
      },
      {
        caller: desktopCaller(
          'core.integration.read',
          'core.integration.write',
        ),
        signal,
      },
    ),
  );
  return verdict.cloudStatus && (!verdict.valid || verdict.cloudStatus.snapshot)
    ? verdict
    : { unavailable: 'no_status' };
}

const SEALED = 'sealed:';
const seal = (value: string): Buffer =>
  Buffer.from(`${SEALED}${Buffer.from(value).toString('base64')}`);
const unseal = (value: Buffer): string => {
  const text = value.toString();
  if (!text.startsWith(SEALED)) throw new Error('Unable to decrypt');
  return Buffer.from(text.slice(SEALED.length), 'base64').toString();
};

const scratchDirs: string[] = [];
const scratch = (): string => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cloud-account-')));
  scratchDirs.push(dir);
  return dir;
};
const until = async (done: () => boolean, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !done() && Date.now() < end;)
    await new Promise((resolve) => setTimeout(resolve, 5));
};
const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));
const manyTurns = async (): Promise<void> => {
  for (let turn = 0; turn < 50; turn += 1) await settle();
};
const failed = (call: Promise<unknown>): Promise<unknown> =>
  call.then(
    () => new Error('expected a refusal'),
    (error: unknown) => error,
  );
async function invoke(channel: string, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing handler ${channel}`);
  return await handler({}, ...args);
}
const saveKey = (apiKey: string): Promise<unknown> =>
  invoke(IPC_CHANNELS.settingsSaveCanopyCloudApiKey, { apiKey });
const loadKey = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.settingsLoadCanopyCloudApiKey);
const accountState = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.settingsLoadCanopyCloudAccount);
const disconnect = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.settingsDisconnectCanopyCloudAccount);
const refresh = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.settingsRefreshCanopyCloudEnforcedSettings);
const browserSignIn = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.settingsStartCanopyCloudOAuthLogin);
const signInStep = (step: object): Promise<unknown> =>
  invoke(IPC_CHANNELS.settingsCanopyCloudSignInStep, step);
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);
const SIGNED_OUT = { hasApiKey: false, read: 'ok', organizations: [] };

const changes: unknown[] = [];
const resetTrace = (): void => {
  for (const list of [requests, bodies, changes, enforced, accessLost])
    list.length = 0;
};
const callbacks: Promise<number | undefined>[] = [];
function answerBrowser(query: Record<string, string>): void {
  onBrowserOpen = (url): void => {
    const asked = new URL(url).searchParams;
    const flow = sentTo('/flows').at(-1) ?? {};
    const redirect = new URL(
      asked.get('redirect_uri') ?? String(flow.redirectUri),
    );
    for (const [name, value] of Object.entries({
      state: asked.get('state') ?? String(flow.state),
      ...query,
    }))
      redirect.searchParams.set(name, value);
    callbacks.push(
      new Promise((resolve, reject) => {
        httpRequest(redirect, (response) => {
          response.resume().on('end', (): void => resolve(response.statusCode));
        })
          .on('error', reject)
          .end();
      }),
    );
  };
}

let credentialRuntime: DesktopCredentialRuntime;
let fetchSpy: jest.SpiedFunction<typeof fetch>;
const accountFile = getCanopyCloudAccountFilePath();
const accountFiles = (): string[] =>
  existsSync(dirname(accountFile))
    ? readdirSync(dirname(accountFile)).filter((name) =>
        name.startsWith(basename(accountFile)),
      )
    : [];
const writeAccountFile = (bytes: Buffer): void => {
  mkdirSync(dirname(accountFile), { recursive: true, mode: 0o700 });
  writeFileSync(accountFile, bytes);
  invalidateCanopyCloudAccountCache();
};

beforeAll(async () => {
  for (const name of [
    '@canopy/protocol/canopy-core',
    '@canopy/protocol/canopy-core/core',
    '@canopy/core-client',
    '@canopy/core-runtime',
    '@canopy/core-runtime/runtime/errors',
  ]) {
    const shared = jest.requireActual<object>(name);
    jest.doMock(name, () => shared);
  }
  jest.spyOn(safeStorage, 'encryptString').mockImplementation(seal);
  jest.spyOn(safeStorage, 'decryptString').mockImplementation(unseal);
  const { registerSettingsHandlers } = await import('../ipc/settings');
  credentialRuntime = await openDesktopCredentialRuntime();
  registerSettingsHandlers(credentialRuntime.settings);
  subscribeCanopyCloudAccountChanges((account) => {
    changes.push(account?.account?.id ?? null);
  });
});
beforeEach(async () => {
  fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(fakeCloud);
  await clearCanopyCloudAccount();
  resetCanopyCloudSessionCredential();
  for (const name of accountFiles())
    rmSync(join(dirname(accountFile), name), { force: true });
  invalidateCanopyCloudAccountCache();
  resetTrace();
  accounts.clear();
  refusals.clear();
  browserOpens.length = 0;
  onBrowserOpen = tokenResponse = signInOptions = wellKnown = null;
  baseUrlError = signInDaemon = null;
  keyCheckUnavailable = signInUnavailable = false;
});
afterEach(async () => {
  await Promise.all(callbacks.splice(0));
  fetchSpy.mockRestore();
});
afterAll(async () => {
  await credentialRuntime.close();
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
});

const SECRET_OR_POLICY_LOST = /csk_|EnforcementUnavailable":true/;

const ADVISOR_WINDOW = {
  getMainWindow: (): null => null,
  revealOllamaSettings: (): Promise<void> => Promise.resolve(),
};

describe('the signed-in account', () => {
  it('saves a typed key encrypted, shows its account without the key, switches accounts and signs out', async () => {
    expect(await accountState()).toMatchObject(SIGNED_OUT);
    for (const [key, error, credentialRejected] of [
      ['   ', `${BRAND.displayName} Cloud API key is required.`, undefined],
      ['csk_rejected', 'Invalid API key', true],
    ] as const)
      expect(await saveKey(key)).toMatchObject({
        account: SIGNED_OUT,
        status: {
          authenticated: false,
          error,
          ...(credentialRejected && { credentialRejected }),
        },
      });
    expect([await loadKey(), changes, enforced]).toEqual(['', [], []]);

    const shown = (id: string, org: string): object => ({
      hasApiKey: true,
      authMode: 'api_key',
      credentialSource: 'manual',
      account: person(id),
      capabilities: CAPABILITIES,
      organizations: [{ id: org }],
      enforcedSettings: [{ organizationId: org }],
    });
    expect(await saveKey('csk_manual_one')).toMatchObject({
      account: shown('account-one', ORG_A),
      status: { authenticated: true, account: { id: 'account-one' } },
    });
    const state = await accountState();
    expect(state).toMatchObject(shown('account-one', ORG_A));
    expect(JSON.stringify(state)).not.toMatch(SECRET_OR_POLICY_LOST);
    expect(await loadKey()).toBe('csk_manual_one');
    expect(statSync(dirname(accountFile)).mode & 0o777).toBe(0o700);
    const raw = readFileSync(accountFile);
    expect(raw.toString()).toMatch(/^sealed:(?!.*(?:csk_|account-one))/);
    expect(JSON.parse(unseal(raw))).toMatchObject({ apiKey: 'csk_manual_one' });

    expect(await saveKey('csk_manual_two')).toMatchObject({
      account: shown('account-two', ORG_B),
    });
    expect(
      await invoke(IPC_CHANNELS.settingsClearCanopyCloudApiKey),
    ).toMatchObject(SIGNED_OUT);
    expect(await disconnect()).toMatchObject(SIGNED_OUT);
    expect(await loadKey()).toBe('');
    expect(changes).toEqual(['account-one', 'account-two', null, null]);
    expect(enforced).toEqual([[true, ORG_A], [true, ORG_B], [false], [false]]);
  });

  it('keeps a guest session through a disconnect and a typed key', async () => {
    await mintGuest();
    const guest = { hasApiKey: true, authMode: 'guest' };
    expect(await disconnect()).toMatchObject(guest);
    expect(await saveKey('csk_manual_one')).toMatchObject({
      account: guest,
      status: {
        error:
          'A manual API key cannot replace a guest session. Log in with your browser to keep your guest work.',
      },
    });
    expect([await loadKey(), changes]).toEqual(['', ['guest-account']]);
  });

  it.each([
    ['cannot be decrypted', Buffer.from('x'), 'SECURE_STORAGE_DECRYPT_FAILED'],
    ['is not an account', seal('not an account'), undefined],
  ])(
    'reports a saved account that %s, and moves it to a backup once when reset',
    async (_case, bytes, code) => {
      writeAccountFile(bytes);
      expect(await accountState()).toMatchObject({
        hasApiKey: false,
        read: 'error',
        ...(code && { secureStorageFailure: { code } }),
      });
      const reset = (): Promise<unknown> =>
        invoke(IPC_CHANNELS.settingsResetUnreadableCanopyCloudAccount);
      const answer = await reset();
      expect(answer).toMatchObject({ status: 'reset', account: SIGNED_OUT });
      expect(await reset()).toMatchObject({ status: 'not-needed' });
      const [backup, ...others] = accountFiles();
      expect(others).toEqual([]);
      expect(answer).toMatchObject({ backupFileName: backup });
      expect(readFileSync(join(dirname(accountFile), backup))).toEqual(bytes);
    },
  );

  it('keeps naming the last account to the background service while the saved one cannot be read, until a sign-out', async () => {
    const named = async (): Promise<unknown> =>
      (await buildDesktopFeatureFlagTargeting()).custodyAccountId;
    expect(await named()).toBeNull();
    await saveCanopyCloudAccount(OAUTH);
    expect(await named()).toBe('account-one');
    writeAccountFile(seal('not an account'));
    expect(await named()).toBe('account-one');
    await clearCanopyCloudAccount();
    writeAccountFile(seal('not an account'));
    expect(await named()).toBeNull();
  });

  it('refuses to save, read or reset while the system cipher is unavailable', async () => {
    await saveCanopyCloudAccount(entryFor('csk_manual_one'));
    const before = readFileSync(accountFile);
    await jest.isolateModulesAsync(async () => {
      const electron = await import('electron');
      jest
        .spyOn(electron.safeStorage, 'isEncryptionAvailable')
        .mockReturnValue(false);
      const kept = handlers;
      handlers = new Map();
      try {
        (await import('../ipc/settings')).registerSettingsHandlers(
          credentialRuntime.settings,
        );
        const unavailable = {
          hasApiKey: false,
          read: 'unavailable',
          storageAvailable: false,
        };
        const answers = [await accountState(), await saveKey('csk_manual_two')];
        expect(answers).toMatchObject([
          unavailable,
          {
            account: unavailable,
            status: {
              error: `Secure storage is unavailable for ${BRAND.displayName} Cloud credentials.`,
            },
          },
        ]);
        expect(JSON.stringify(answers)).not.toContain('csk_');
        await expect(
          invoke(IPC_CHANNELS.settingsResetUnreadableCanopyCloudAccount),
        ).rejects.toThrow('Secure storage unavailable');
      } finally {
        handlers = kept;
      }
    });
    expect(accountFiles()).toEqual([basename(accountFile)]);
    expect(readFileSync(accountFile)).toEqual(before);
  });

  it('applies each organization’s settings on a refresh, and hands off one the account lost', async () => {
    await saveCanopyCloudAccount(OAUTH);
    resetTrace();
    expect(await refresh()).toMatchObject({
      accountProbeApplied: true,
      enforcedSettings: [{ organizationId: ORG_A }, { organizationId: ORG_B }],
    });
    accounts.set('csk_oauth_one', KEYS.csk_manual_one);
    expect(await refresh()).toMatchObject({ organizations: [{ id: ORG_A }] });
    await settle();
    expect(enforced).toEqual([
      [true, ORG_A, ORG_B],
      [true, ORG_A],
    ]);
    expect(accessLost).toEqual([ORG_B]);
    const state = await accountState();
    expect(state).toMatchObject({ organizations: [{ id: ORG_A }] });
    expect(JSON.stringify(state)).not.toContain('organizationAccessLoss');
  });

  it('links unsent messages of a key without a known account to that account only when a refresh of the same key names it', async () => {
    const keyOnly = { ...OAUTH, account: undefined };
    const original = await saveCanopyCloudAccount(keyOnly);
    const owners: (string | undefined)[] = [];
    const stop = subscribeCanopyCloudAccountChanges(
      (_entry, owner) => owners.push(owner),
      { includeOwnerTransition: true },
    );
    try {
      await expect(
        saveCanopyCloudAccountIfUnchanged(OAUTH, original),
      ).resolves.toMatchObject({ status: 'saved' });
      expect(owners).toEqual([`account:${OAUTH.serverApiKeyId}`]);
      await saveCanopyCloudAccount(keyOnly);
      await saveCanopyCloudAccount(OAUTH);
      expect(owners.slice(1)).toEqual([undefined, undefined]);
    } finally {
      stop();
    }
  });

  it('tells every window when an App Advisor action changes the account, and only then', async () => {
    const { broadcastCanopyCloudAccountChanges } =
      await import('../canopy-cloud/account-change-broadcast');
    const { mainAdvisorCredentialActionHost } =
      await import('../app-advisor/advisor-credential-actions-host');
    const advisor = mainAdvisorCredentialActionHost(ADVISOR_WINDOW);
    const told: string[] = [];
    const stop = broadcastCanopyCloudAccountChanges((channel) => {
      told.push(channel);
    });
    const save = (apiKey: string) => (): Promise<unknown> =>
      advisor.saveCloudApiKey({ apiKey });
    answerBrowser({ code: 'auth-code' });
    try {
      for (const [act, tells] of [
        [save('csk_manual_one'), 1],
        [save('csk_manual_one'), 0],
        [(): Promise<unknown> => advisor.startCloudOAuthLogin(), 1],
        [save('csk_manual_one'), 1],
        [save('csk_rejected'), 0],
        [(): Promise<unknown> => advisor.disconnectCloudAccount(), 1],
      ] as const) {
        told.length = 0;
        await act();
        expect(told).toEqual(
          Array(tells).fill(IPC_CHANNELS.canopyCloudAccountChanged),
        );
      }
    } finally {
      stop();
    }
  });

  it('opens a cloud page signed in when there is an account, and never one on another site', async () => {
    const open = (path: string): Promise<unknown> =>
      invoke(IPC_CHANNELS.settingsOpenAuthenticatedCloudPage, path);
    await open('/settings/billing');
    await saveKey('csk_manual_one');
    await open('/settings/billing');
    await expect(open('//evil.example.test/settings')).rejects.toThrow(
      'same-origin path',
    );
    expect(browserOpens).toEqual([
      `${BASE}/settings/billing`,
      `${BASE}/auth/consume?code=one-time`,
    ]);
    expect(requests.at(-1)).toBe(`POST ${API}/auth-link csk_manual_one`);
  });
});

describe('browser sign-in', () => {
  it.each([null, 'glt_ticket'])(
    'signs in through a loopback callback, carrying guest work over (%s)',
    async (ticket) => {
      if (ticket) await mintGuest();
      answerBrowser({ code: 'auth-code' });
      const result = await browserSignIn();
      expect(result).toMatchObject({
        account: {
          hasApiKey: true,
          authMode: 'oauth',
          account: { id: 'account-one' },
        },
        status: { authenticated: true },
      });
      expect(JSON.stringify([result, await accountState()])).not.toMatch(
        SECRET_OR_POLICY_LOST,
      );
      expect(await loadKey()).toBe('');
      const { origin, pathname, searchParams } = new URL(browserOpens[0]);
      expect([origin, pathname]).toEqual([BASE, '/desktop-auth']);
      const [exchange] = sentTo('/token');
      expect(exchange).toMatchObject({
        clientName: `${BRAND.displayName} Desktop`,
        clientDeviceId: matching(/./),
        clientHostname: hostname(),
      });
      expect(await Promise.all(callbacks)).toEqual([200]);
      expect([...searchParams.keys()].sort()).toEqual([
        'client_device_id',
        'client_hostname',
        'client_name',
        'client_version',
        'code_challenge',
        'code_challenge_method',
        ...(ticket ? ['guest_link_ticket'] : []),
        'redirect_uri',
        'state',
      ]);
      expect(Object.fromEntries(searchParams)).toMatchObject({
        code_challenge_method: 'S256',
        code_challenge: createHash('sha256')
          .update(String(exchange?.codeVerifier))
          .digest('base64url'),
        client_name: exchange?.clientName,
        client_device_id: exchange?.clientDeviceId,
        client_hostname: hostname(),
        redirect_uri: matching(/^http:\/\/127\.0\.0\.1:\d+\/desktop-connect$/),
      });
      expect(searchParams.get('guest_link_ticket')).toBe(ticket);
    },
  );

  it.each([
    [
      'a callback with a forged state',
      { code: 'auth-code', state: 'forged' },
      'OAuth callback state did not match.',
      0,
    ],
    ['a provider error', { error: 'access_denied' }, 'access_denied', 0],
    ['an expired code', { code: 'auth-code' }, 'Code expired', 1],
  ])('stays signed out after %s', async (_case, query, message, exchanges) => {
    tokenResponse = (): Response =>
      Response.json({ error: 'Code expired' }, { status: 400 });
    answerBrowser(query);
    await expect(browserSignIn()).rejects.toThrow(message);
    expect(sentTo('/token')).toHaveLength(exchanges);
    expect(await accountState()).toMatchObject(SIGNED_OUT);
  });

  it('ends a waiting sign-in when it is cancelled or started again', async () => {
    for (const [end, message] of [
      [
        (): Promise<unknown> =>
          invoke(IPC_CHANNELS.settingsCancelCanopyCloudOAuthLogin),
        'OAuth login cancelled.',
      ],
      [
        (): Promise<unknown> => {
          answerBrowser({ code: 'auth-code' });
          return browserSignIn();
        },
        'OAuth login replaced.',
      ],
    ] as const) {
      browserOpens.length = 0;
      const waiting = failed(browserSignIn());
      await until(() => browserOpens.length > 0);
      await end();
      expect(await waiting).toMatchObject({ message });
    }
    expect(await accountState()).toMatchObject({ hasApiKey: true });
  });
});

describe('sign-in inside the app', () => {
  const google = { method: 'provider', provider: 'google' };
  const signedIn = {
    outcome: 'signed_in',
    status: { authenticated: true },
    account: { hasApiKey: true, authMode: 'oauth' },
  };
  const expired = { outcome: 'refused', error: 'flow_expired' };
  const proves = (
    sent?: Record<string, unknown>,
    asked?: Record<string, unknown>,
  ): boolean =>
    createHash('sha256')
      .update(String(sent?.codeVerifier))
      .digest('base64url') === asked?.codeChallenge;

  it('goes straight to the chosen provider and exchanges the code with its own verifier', async () => {
    await mintGuest();
    resetTrace();
    answerBrowser({ code: 'auth-code' });
    const result = await signInStep(google);
    expect(result).toMatchObject(signedIn);
    expect(JSON.stringify(result)).not.toContain('csk_');
    expect(browserOpens).toEqual([flowStartUrl]);
    const [flow] = sentTo('/flows');
    expect(flow).toMatchObject({
      provider: 'google',
      codeChallengeMethod: 'S256',
      guestLinkTicket: 'glt_ticket',
      redirectUri: matching(/^http:\/\/127\.0\.0\.1:\d+\/desktop-connect$/),
    });
    const [exchange] = sentTo('/token');
    expect(exchange).toMatchObject({
      code: 'auth-code',
      redirectUri: flow.redirectUri,
    });
    expect(proves(exchange, flow)).toBe(true);
  });

  it('opens no start page of another site, asks nothing for a malformed step, and reports a refusal', async () => {
    const own = flowStartUrl;
    flowStartUrl = own.replace(BASE, 'https://elsewhere.example.test');
    try {
      await expect(signInStep(google)).rejects.toThrow();
    } finally {
      flowStartUrl = own;
    }
    await expect(
      signInStep({ method: 'provider', provider: 'apple' }),
    ).rejects.toThrow();
    expect([browserOpens, sentTo('/flows').length]).toEqual([[], 1]);
    answerBrowser({ error: 'account_pending' });
    expect(await signInStep(google)).toEqual({
      outcome: 'refused',
      error: 'account_pending',
    });
    expect(sentTo('/token')).toEqual([]);
    expect(await accountState()).toMatchObject(SIGNED_OUT);
  });

  it('finishes a second factor once, and forgets one that is cancelled', async () => {
    answerBrowser({ two_factor_challenge: 'challenge-1' });
    directStep = (path, body): Response =>
      path !== 'two-factor'
        ? Response.json({ result: 'ok' })
        : body.challenge === 'challenge-1' && body.code === '123456'
          ? Response.json({ result: 'code', code: 'auth-code' })
          : Response.json({ error: 'invalid_code' }, { status: 400 });
    const code = (value: string): Promise<unknown> =>
      signInStep({ method: 'two-factor', code: value });
    expect(await signInStep(google)).toEqual({
      outcome: 'two_factor_required',
    });
    expect(await code('000000')).toEqual({
      outcome: 'refused',
      error: 'invalid_code',
    });
    expect(sentTo('/token')).toEqual([]);
    expect(await code('123456')).toMatchObject(signedIn);
    expect(proves(sentTo('/two-factor')[0], sentTo('/flows')[0])).toBe(true);
    expect(await code('123456')).toEqual(expired);

    await signInStep(google);
    await invoke(IPC_CHANNELS.settingsCancelCanopyCloudOAuthLogin);
    expect(await code('123456')).toEqual(expired);
    await until(() => sentTo('/flows/cancel').length > 0);
    const [cancel] = sentTo('/flows/cancel');
    expect(cancel?.challenge).toBe('challenge-1');
    expect(proves(cancel, sentTo('/flows').at(-1))).toBe(true);
    expect(sentTo('/two-factor')).toHaveLength(2);
  });

  it('signs in with an email and password without a browser', async () => {
    directStep = (_path, body): Response =>
      body.password === 'right'
        ? Response.json({ result: 'code', code: 'email-code' })
        : Response.json({ error: 'invalid_credentials' }, { status: 401 });
    const email = (password: string): Promise<unknown> =>
      signInStep({
        method: 'email-sign-in',
        email: 'person@example.test',
        password,
      });
    expect(await email('wrong')).toEqual({
      outcome: 'refused',
      error: 'invalid_credentials',
    });
    expect(await email('right')).toMatchObject(signedIn);
    const asked = sentTo('/email/sign-in').at(-1);
    expect(asked?.codeChallengeMethod).toBe('S256');
    expect(asked).not.toHaveProperty('codeVerifier');
    const [exchange] = sentTo('/token');
    expect(exchange).toMatchObject({
      code: 'email-code',
      redirectUri: 'urn:x-desktop-auth:direct',
    });
    expect(proves(exchange, asked)).toBe(true);
    expect(browserOpens).toEqual([]);
  });

  it('ends an abandoned second factor without ending a newer one', async () => {
    let issued = 0;
    directStep = (path, body): Response =>
      path === 'email/sign-in'
        ? Response.json({
            result: 'two_factor_required',
            challenge: `challenge-${++issued}`,
          })
        : path !== 'two-factor'
          ? Response.json({ result: 'ok' })
          : body.challenge === 'challenge-2'
            ? Response.json({ result: 'code', code: 'auth-code' })
            : Response.json({ error: 'flow_expired' }, { status: 400 });
    const start = async (n: number): Promise<string> => {
      const step = await signInStepInDaemon({
        action: 'email',
        state: `state-${n}-0123456789abcdef`,
        correlationId: `${n}123456789abcdef`,
        request: {
          method: 'email-sign-in',
          email: 'person@example.test',
          password: 'pw',
        },
        client: {
          name: 'Desktop',
          deviceId: 'device-1',
          version: null,
          hostname: null,
        },
      });
      if (!step || typeof step !== 'object' || !('challengeId' in step))
        throw new Error('Expected a challenge.');
      return String(step.challengeId);
    };
    const [first, second] = [await start(1), await start(2)];
    await signInStepInDaemon({
      action: 'two-factor.cancel',
      challengeId: first,
    });
    expect(sentTo('/flows/cancel')).toMatchObject([
      { challenge: 'challenge-1' },
    ]);
    const finish = (challengeId: string): Promise<unknown> =>
      signInStepInDaemon({ action: 'two-factor', challengeId, code: '123456' });
    expect(await finish(second)).toMatchObject({ outcome: 'signed_in' });
    for (const spent of [first, second])
      expect(await finish(spent)).toEqual(expired);
  });

  it('says so when the background service cannot sign in, and never signs in without it', async () => {
    signInUnavailable = true;
    for (const step of [
      google,
      { method: 'email-sign-in', email: 'a@example.test', password: 'pw' },
      { method: 'email-request-reset', email: 'a@example.test' },
    ])
      await expect(signInStep(step)).rejects.toThrow(
        "The background service is unavailable, so you couldn't log in",
      );
    expect([requests, browserOpens]).toEqual([[], []]);
    expect(await accountState()).toMatchObject(SIGNED_OUT);
  });
});

describe('signing out revokes', () => {
  async function onThisComputer(
    entry: CanopyCloudAccountEntry,
    run: (deviceId: string) => Promise<void>,
  ): Promise<void> {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const dir = scratch();
    const options = {
      settingsPath: join(dir, 'remote-control.json'),
      identityPath: join(dir, 'remote-control-identity.key'),
      secretStorage: {
        getStatus: (): never => {
          throw new Error('Not used by the relay key store.');
        },
        isWriteAvailable: (): boolean => true,
        nativeEncryptionAvailable: (): boolean => true,
        assertCanRead: (): void => undefined,
        assertCanWrite: (): void => undefined,
        encrypt: seal,
        decrypt: unseal,
      },
    };
    try {
      await saveCanopyCloudAccount(entry);
      const { deviceId } = await new RemoteAccessStore(options).identity();
      expect(readFileSync(options.identityPath, 'utf8')).toMatch(
        /^safe-storage:/,
      );
      relayStore = new RemoteAccessStore(options);
      resetTrace();
      holding = 0;
      await run(deviceId);
    } finally {
      relayStore = null;
      relayRefuses = false;
      for (const name of ['relay', 'key', 'identity'] as const)
        delete holds[name];
      if (platform) Object.defineProperty(process, 'platform', platform);
    }
  }
  const REVOKE = `DELETE ${API}/desktop-auth/current-key csk_oauth_one`;

  it('the browser key when a typed key replaces it, and with this computer’s relay access on sign-out', async () => {
    await saveCanopyCloudAccount(OAUTH);
    expect(await saveKey('csk_manual_two')).toMatchObject({
      account: { account: { id: 'account-two' } },
    });
    expect(requests).toContain(REVOKE);
    await onThisComputer(OAUTH, async (relayDeviceId) => {
      expect(await disconnect()).toMatchObject(SIGNED_OUT);
      expect(requests).toEqual([REVOKE, 'key revoked']);
      expect(sentTo('/current-key')).toEqual([{ relayDeviceId }]);
    });
  });

  it('only this computer’s relay access for a typed key, and signs out even when that is refused', () =>
    onThisComputer(entryFor('csk_manual_one'), async (deviceId) => {
      relayRefuses = true;
      expect(await disconnect()).toMatchObject(SIGNED_OUT);
      expect(sentTo('/revocations')).toEqual([
        { deviceId, idempotencyKey: matching(/^[0-9a-f-]{36}$/) },
      ]);
      expect(requests).toEqual([
        'POST /api/v1/device-relay/revocations csk_manual_one',
      ]);
      expect(await loadKey()).toBe('');
    }));

  it.each(['identity', 'relay'] as const)(
    'and keeps an account signed in while the sign-out waits for the %s',
    (name) =>
      onThisComputer(entryFor('csk_manual_one'), async () => {
        let release = (): void => undefined;
        holds[name] = new Promise((resolve) => {
          release = resolve;
        });
        const leaving = disconnect();
        await until(() => holding > 0);
        expect(holding).toBe(1);
        enforced.length = 0;
        const arriving = saveKey('csk_manual_two');
        await until(() => enforced.length > 0, 500);
        release();
        await Promise.all([leaving, arriving]);
        expect(enforced.at(-1)).toEqual([true, ORG_B]);
        expect(await loadKey()).toBe('csk_manual_two');
      }),
  );

  it.each([
    ['answers', true],
    ['fails', false],
  ])(
    'and gives the next sign-in a relay token only once the key revoke %s',
    (_case, answers) =>
      onThisComputer(OAUTH, async () => {
        let end = (): void => undefined;
        const held = new Promise<void>((resolve, reject) => {
          end = answers
            ? resolve
            : (): void => reject(new TypeError('network down'));
        });
        const settled = answers
          ? expect(held).resolves.toBeUndefined()
          : expect(held).rejects.toThrow(new TypeError('network down'));
        holds.key = held;
        const leaving = disconnect();
        await until(() => holding > 0);
        await saveKey('csk_manual_two');
        requests.length = 0;
        const minting = requestDeviceRelayToken('{}');
        await manyTurns();
        expect(requests).toEqual([]);
        end();
        await settled;
        await expect(minting).resolves.toEqual({ token: 'relay-token' });
        await leaving;
        expect(requests).toEqual([
          ...(answers ? ['key revoked'] : []),
          'POST /api/v1/device-relay/token csk_manual_two',
        ]);
      }),
  );
});

describe('AI gateway keys after an account refresh', () => {
  const PERSONAL = '33333333-3333-4333-8333-333333333333';
  const FIRST = { gatewayId: ORG_A, baseUrl: 'https://first.example.test' };
  const SECOND = { gatewayId: ORG_B, baseUrl: 'https://second.example.test' };
  type Gateway = { gatewayId?: string; baseUrl: string };
  let gateway: InProcessGatewayCustody;
  let stop = (): void => undefined;
  let passes = 0;
  let owned: { organizationId: string; gateways: (typeof FIRST)[] };
  beforeEach(async () => {
    gateway = await installInProcessGatewayCustody();
    passes = 0;
    owned = { organizationId: PERSONAL, gateways: [FIRST, SECOND] };
  });
  afterEach(() => {
    stop();
    gateway.dispose();
  });

  const shows = (
    gateways: Gateway[],
    configured: string | null = gateways[0]?.baseUrl ?? null,
    organizations = [ORG_A, ORG_B],
  ): FakeAccount => {
    const routes = gateways.map((one) => ({
      organizationId: PERSONAL,
      kind: 'model-gateway',
      ...one,
      models: [],
      enforced: false,
      promptCachePassthrough: true,
    }));
    return {
      id: 'account-one',
      organizations,
      extra: {
        personalOrganizationId: PERSONAL,
        ...(routes[0] && { personalModelGateway: routes[0] }),
        ...(gateways[0]?.gatewayId && {
          capabilities: [...CAPABILITIES, AI_GATEWAY_LIST_CAPABILITY],
          personalModelGateways: routes,
        }),
        personalModelGatewayConfig: {
          organizationId: PERSONAL,
          enabled: routes.length > 0,
          baseUrl: configured,
        },
        organizationModelGatewayConfigs: [],
      },
    };
  };
  const refreshAs = async (account: FakeAccount): Promise<void> => {
    const next = passes + 1;
    accounts.set('csk_oauth_one', account);
    await refresh();
    await until(() => passes >= next, 5_000);
    expect(passes).toBeGreaterThanOrEqual(next);
  };
  const start = async (gateways: Gateway[]): Promise<void> => {
    await saveCanopyCloudAccount(OAUTH);
    accounts.set('csk_oauth_one', shows(gateways));
    await refresh();
    for (const { baseUrl, gatewayId } of gateways)
      expect(
        await gateway.custody.save({
          organizationId: PERSONAL,
          apiKey: `key for ${baseUrl}`,
          baseUrlAtSave: baseUrl,
          ...(gatewayId && { gatewayId }),
        }),
      ).toEqual({ kind: 'saved' });
    stop = startModelGatewayStaleKeyCleanup({
      readPersonalGatewayList: () => Promise.resolve(owned),
      onPassSettled: () => {
        passes += 1;
      },
    });
    await until(() => passes > 0, 5_000);
  };
  const keeps = (...gateways: Gateway[]): Promise<boolean[]> =>
    Promise.all(
      gateways.map(
        async ({ baseUrl, gatewayId }) =>
          (await gateway.storedKey(PERSONAL, baseUrl, gatewayId)) ===
          `key for ${baseUrl}`,
      ),
    );

  it('keeps the only gateway’s key while it is off, and deletes it once it is removed', async () => {
    const only = { baseUrl: FIRST.baseUrl };
    await start([only]);
    await refreshAs(shows([], only.baseUrl));
    expect(await keeps(only)).toEqual([true]);
    await refreshAs(shows([]));
    expect(await keeps(only)).toEqual([false]);
  });

  it('deletes a gateway’s key only once its owner’s own list no longer has it', async () => {
    await start([FIRST, SECOND]);
    await refreshAs(shows([FIRST]));
    expect(await keeps(FIRST, SECOND)).toEqual([true, true]);
    owned = { organizationId: ORG_A, gateways: [FIRST] };
    await refreshAs(shows([FIRST, SECOND]));
    await refreshAs(shows([FIRST]));
    expect(await keeps(FIRST, SECOND)).toEqual([true, true]);
    owned = { organizationId: PERSONAL, gateways: [FIRST] };
    await refreshAs(shows([FIRST], undefined, [ORG_A]));
    expect(await keeps(FIRST, SECOND)).toEqual([true, false]);
  });

  it('keeps every key with its gateway when another device changes the default', async () => {
    await start([FIRST, SECOND]);
    const slots = async (): Promise<unknown> =>
      Object.fromEntries(
        Object.entries((await gateway.accountDocument())?.records ?? {})
          .filter(([, { gatewayId }]) => gatewayId)
          .map(([slot, { gatewayId }]) => [slot, gatewayId]),
      );
    const filed = (first: string, other: string): object => ({
      [JSON.stringify(['account-one', PERSONAL])]: first,
      [JSON.stringify(['account-one', PERSONAL, 'gateway', other])]: other,
    });
    expect(await slots()).toEqual(filed(FIRST.gatewayId, SECOND.gatewayId));
    await refreshAs(shows([SECOND, FIRST]));
    expect(await slots()).toEqual(filed(SECOND.gatewayId, FIRST.gatewayId));
    expect(await keeps(FIRST, SECOND)).toEqual([true, true]);
  });
});

describe('checking a key', () => {
  const noSecrets = (status?: unknown): void => {
    expect(
      secretPaths(
        [
          status,
          credentialRuntime.validations,
          credentialRuntime.rejections,
          reports,
        ],
        'csk_',
      ),
    ).toEqual([]);
    expect(reports).toEqual([]);
  };
  const check = async (request?: unknown): Promise<[unknown, unknown]> => {
    noSecrets();
    keyFetch.mockClear();
    credentialRuntime.validations.length = 0;
    requests.length = 0;
    const status = await invoke(
      IPC_CHANNELS.settingsValidateCanopyCloudApiKey,
      request,
    );
    noSecrets(status);
    return [status, credentialRuntime.validations[0]?.settled];
  };
  const expectDaemonProbe = (key: string): void => {
    expect(requests).toEqual([
      `GET /.well-known/${endpoint.wellKnownNamespace}`,
      `GET ${API}/account ${key}`,
    ]);
    expect(keyFetch).toHaveBeenCalledTimes(2);
  };
  const wrong = (errorKind: string): object => ({
    result: { valid: false, errorKind },
  });
  beforeEach(() => {
    credentialRuntime.validations.length = 0;
    credentialRuntime.rejections.length = 0;
    reports.length = 0;
  });
  afterEach((): void => noSecrets());

  it('tells a good key, a refused key and an unreachable Cloud apart, in Settings and in App Advisor', async () => {
    const { mainAdvisorCredentialActionHost } =
      await import('../app-advisor/advisor-credential-actions-host');
    const advisor = mainAdvisorCredentialActionHost(ADVISOR_WINDOW);
    const dispatch = jest.spyOn(credentialRuntime.dispatcher, 'instruction');
    accounts.set('csk_partial', {
      ...KEYS.csk_manual_one,
      extra: { capabilities: ['account-v1', 'organizations-v1'] },
    });
    const missing = ['pipelines-crud-v1', 'teams-v1'];
    refusals.set('csk_forbidden', refuse(403));
    refusals.set('csk_limited', refuse(429));
    refusals.set('csk_down', refuse(503));
    refusals.set('csk_garbled', refuse(200));
    refusals.set('csk_offline', () =>
      Promise.reject(new TypeError('fetch failed')),
    );
    const table: [string, object, object][] = [
      [
        'csk_manual_one',
        {
          authenticated: true,
          missingCapabilities: [],
          error: null,
          account: person('account-one'),
          capabilities: CAPABILITIES,
          organizations: [organization(ORG_A)],
          teams: [],
          enforcedSettings: [
            {
              organizationId: ORG_A,
              organizationName: 'Org 1111',
              policies: [],
            },
          ],
          modelGatewayEnforcementUnavailable: false,
          organizationsRefreshed: true,
          personalOrganizationId: null,
        },
        { result: { valid: true } },
      ],
      [
        'csk_partial',
        { authenticated: true, missingCapabilities: missing },
        { result: { valid: true, missingCapabilities: missing } },
      ],
      [
        'csk_rejected',
        { authenticated: false, credentialRejected: true },
        wrong('unauthorized'),
      ],
      ['csk_forbidden', { authenticated: false }, wrong('unauthorized')],
      ...['limited', 'down', 'garbled', 'offline'].map(
        (name): [string, object, object] => [
          `csk_${name}`,
          { authenticated: false },
          wrong('unreachable'),
        ],
      ),
    ];
    for (const [apiKey, status, typed] of table) {
      const [shown, verdict] = await check({ apiKey });
      expectDaemonProbe(apiKey);
      expect({ apiKey, shown }).toMatchObject({ apiKey, shown: status });
      expect({ apiKey, verdict }).toEqual({ apiKey, verdict: typed });
      if (!('credentialRejected' in status))
        expect(shown).not.toMatchObject({ credentialRejected: true });
      expect(JSON.stringify(shown)).not.toContain('csk_');
      keyFetch.mockClear();
      requests.length = 0;
      expect(await advisor.validateCloudApiKey({ apiKey })).toEqual(shown);
      expectDaemonProbe(apiKey);
      expect(dispatch.mock.lastCall).toMatchObject([
        'core.integration.credential.validate',
        { credentialKind: 'canopyCloud.apiKey' },
        {
          caller: {
            clientInstanceId: 'electron-main-credential-validate',
            grants: ['core.integration.write'],
          },
        },
      ]);
    }
    dispatch.mockRestore();
    wellKnown = (): Response => new Response('Unavailable', { status: 500 });
    expect((await check({ apiKey: 'csk_manual_one' }))[1]).toEqual(
      wrong('unreachable'),
    );
    expect(await accountState()).toMatchObject(SIGNED_OUT);
  });

  it('asks nothing for a blank or oversized key', async () => {
    for (const request of [undefined, {}, { apiKey: '  ' }, { apiKey: null }])
      expect(await check(request)).toMatchObject([
        {
          authenticated: false,
          account: null,
          capabilities: [],
          missingCapabilities: CAPABILITIES,
          organizations: [],
          teams: [],
          error: `${BRAND.displayName} Cloud API key is required.`,
        },
        wrong('invalid'),
      ]);
    expect(await check({ apiKey: 'k'.repeat(16385) })).toMatchObject([
      { error: `${BRAND.displayName} Cloud API key is too long.` },
      undefined,
    ]);
    expect(requests).toEqual([]);
  });

  it('checks the saved key of whoever is signed in now', async () => {
    for (const [key, id] of [
      ['csk_manual_one', 'account-one'],
      ['csk_manual_two', 'account-two'],
    ]) {
      await saveCanopyCloudAccount(entryFor(key));
      expect(await check({})).toMatchObject([
        { account: { id } },
        { result: { valid: true } },
      ]);
      expectDaemonProbe(key);
    }
    await clearCanopyCloudAccount();
    expect((await check({}))[1]).toEqual(wrong('invalid'));
    expect(requests).toEqual([]);
  });

  it('says why a key could not be checked, without asking the Cloud itself', async () => {
    await saveCanopyCloudAccount(entryFor('csk_manual_one'));
    keyCheckUnavailable = true;
    for (const request of [{ apiKey: 'csk_manual_two' }, {}]) {
      const [shown, verdict] = await check(request);
      expect(shown).toMatchObject({
        authenticated: false,
        account: null,
        error: `The background service is unavailable, so the ${BRAND.displayName} Cloud API key could not be checked. Try again.`,
      });
      expect(verdict).toEqual(wrong('unreachable'));
      expect(requests).toEqual([]);
    }
    keyCheckUnavailable = false;

    invalidateCanopyCloudAccountCache();
    const decrypt = jest
      .spyOn(safeStorage, 'decryptString')
      .mockImplementation(() => {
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
      expect(await check({})).toMatchObject([
        {
          authenticated: false,
          error: `Secure storage is unavailable for ${BRAND.displayName} Cloud credentials.`,
        },
        {
          error: { code: 'core.integration.credential.storageUnavailable' },
        },
      ]);
    } finally {
      decrypt.mockImplementation(unseal);
    }

    baseUrlError = new Error('Cloud base URL is not configured.');
    expect(await check({ apiKey: 'csk_manual_one' })).toMatchObject([
      { authenticated: false, error: baseUrlError.message },
      { error: { kind: 'capability_unavailable' } },
    ]);
    baseUrlError = null;

    writeAccountFile(seal('not an account'));
    await expect(check({})).rejects.toThrow();
    expect(requests).toEqual([]);
  });

  it('refuses a caller without write access, and stops asking once the caller cancels', async () => {
    const validate = (
      caller: CanopyCallerDescriptor,
      signal?: AbortSignal,
    ): Promise<unknown> =>
      failed(
        credentialRuntime.dispatcher.instruction(
          'core.integration.credential.validate',
          { credentialKind: 'canopyCloud.apiKey', secret: 'csk_manual_one' },
          { caller, ...(signal && { signal }) },
        ),
      );
    expect(
      await validate(desktopCaller('core.integration.read')),
    ).toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(requests).toEqual([]);
    const caller = new AbortController();
    let asked: AbortSignal | null | undefined;
    wellKnown = (): Response => {
      asked = fetchSpy.mock.calls.at(-1)?.[1]?.signal;
      caller.abort();
      return Response.json({ capabilities: CAPABILITIES });
    };
    expect(
      await validate(desktopCaller('core.integration.write'), caller.signal),
    ).toMatchObject({ payload: { kind: 'cancelled' } });
    await settle();
    expect(asked?.aborted).toBe(true);
    expect(requests).toHaveLength(1);

    const { desktopCoreIntegrationHost } =
      await import('../canopy-runtime/core-integration-adapter');
    const port = desktopCoreIntegrationHost.cloudAccount;
    if (!port) throw new Error('Missing Cloud port');
    const probe = jest.spyOn(port, 'validate');
    try {
      wellKnown = null;
      for (const honoursAbort of [true, false]) {
        probe.mockClear();
        requests.length = 0;
        const controller = new AbortController();
        const held = Promise.withResolvers<Response>();
        let signal: AbortSignal | null | undefined;
        refusals.set('csk_manual_one', (): Promise<Response> => {
          signal = fetchSpy.mock.calls.at(-1)?.[1]?.signal;
          if (honoursAbort)
            signal?.addEventListener('abort', (): void =>
              held.reject(new DOMException('Aborted', 'AbortError')),
            );
          return held.promise;
        });
        const call = validate(
          desktopCaller('core.integration.write'),
          controller.signal,
        );
        try {
          await until((): boolean => !!signal);
          controller.abort();
          expect(await call).toMatchObject({ payload: { kind: 'cancelled' } });
          expect(signal?.aborted).toBe(true);
        } finally {
          held.resolve(Response.json(accountBody(KEYS.csk_manual_one)));
        }
        expect(probe).toHaveBeenCalledTimes(1);
        const pending: unknown = probe.mock.results[0].value;
        await expect(pending).rejects.toBeDefined();
        expect(requests).toEqual([
          `GET /.well-known/${endpoint.wellKnownNamespace}`,
          `GET ${API}/account csk_manual_one`,
        ]);
        expect(reports).toEqual([]);
      }
    } finally {
      probe.mockRestore();
    }
  });
});

type Vault = ReturnType<typeof createMemoryVaultRepository>;
const closers: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0)) await close();
});
async function cloudAccountDaemon({
  vault = createMemoryVaultRepository(),
  locked = (): boolean => false,
  cloud = endpoint,
  cloudFetch = (): Promise<Response> =>
    Promise.resolve(new Response(null, { status: 503 })),
}: {
  vault?: Vault;
  locked?: () => boolean;
  cloud?: typeof endpoint | null;
  cloudFetch?: typeof fetch;
}): Promise<{
  services: ReturnType<typeof createDaemonCloudAccountServices>;
  dispatcher: ReturnType<typeof createRuntimeProfileGraph>['dispatcher'];
}> {
  const blocked = { kind: 'blocked', reason: 'locked' } as const;
  const writer = vault.writer(CLOUD_ACCOUNT_VAULT_FAMILY);
  const services = createDaemonCloudAccountServices({
    repository: () =>
      Promise.resolve({
        ...vault.repository,
        get: (ref) =>
          locked() ? Promise.resolve(blocked) : vault.repository.get(ref),
      }),
    writer: () =>
      Promise.resolve({
        ...writer,
        put: (request) =>
          locked() ? Promise.resolve(blocked) : writer.put(request),
      }),
    cloud,
    fetch: cloudFetch,
  });
  const graph = createRuntimeProfileGraph({
    profile: 'core',
    modules: [services.module],
    identity: { runtimeId: 'runtime', hostId: 'host', authorityId: null },
    phaseDeadlineMs: 1000,
    shutdownTimeoutMs: 50,
  });
  await graph.start();
  closers.push(async () => {
    await graph.shutdown('test');
    await services.dispose();
  });
  return { services, dispatcher: graph.dispatcher };
}

describe('the app that launched the daemon', () => {
  type Deps = Parameters<typeof ensureCloudAccountPeerSession>[1];
  type Claim = 'claimed' | 'refused' | 'lost';
  const PROVISION = 'core.integration.cloudAccount.provision';
  const client = (
    offered = false,
    daemonEpoch?: string,
  ): {
    manifest: { has: (_kind: 'operations', name: string) => boolean };
    identity?: { daemonEpoch: string } | undefined;
  } => ({
    ...(daemonEpoch && { identity: { daemonEpoch } }),
    manifest: {
      has: (_kind: 'operations', name: string): boolean =>
        offered && name === PROVISION,
    },
  });
  const on = (
    daemonEpoch: string,
  ): {
    client: {
      manifest: { has: (_kind: 'operations', name: string) => boolean };
      identity?: { daemonEpoch: string } | undefined;
    };
  } => ({ client: client(false, daemonEpoch) });
  interface DesktopApp {
    launching: boolean;
    offered: boolean;
    recovering: boolean;
    failures: number;
    unready: number;
    claims: number;
    warnings: number;
    answers: (Claim | Promise<Claim>)[];
    owner: AbortController;
    owners: AbortSignal[];
    lives: AbortController[];
    delay: () => void;
    ask: (
      session?: Parameters<typeof ensureCloudAccountPeerSession>[0],
    ) => Promise<string>;
  }
  function desktop(answers: DesktopApp['answers'] = []): DesktopApp {
    const owner = new AbortController();
    const owners: AbortSignal[] = [];
    const lives: AbortController[] = [];
    const app = {
      launching: false,
      offered: true,
      recovering: false,
      failures: 0,
      unready: 0,
      claims: 0,
      warnings: 0,
      answers,
      owner,
      owners,
      lives,
      delay: (): void => undefined,
    };
    const deps: Deps = {
      claimOwnership: async () => {
        app.claims += 1;
        const answer = await (answers.shift() ?? 'claimed');
        if (answer === 'lost') throw new Error('owner session unreachable');
        if (answer === 'claimed') app.launching = app.offered = true;
        return answer;
      },
      isLaunchingPeer: () => app.launching,
      openCustodySession: (signal) => {
        if (signal) owners.push(signal);
        if (app.failures > 0) {
          app.failures -= 1;
          return Promise.reject(new Error('attach failed'));
        }
        const ready = app.unready === 0;
        if (!ready) app.unready -= 1;
        const life = new AbortController();
        lives.push(life);
        return Promise.resolve({
          get client() {
            if (app.recovering) throw new Error('lease recovering');
            return client(ready && app.offered);
          },
          signal: life.signal,
        });
      },
      signal: owner.signal,
      delay: () => Promise.resolve(app.delay()),
      warn: () => {
        app.warnings += 1;
      },
    };
    const ask = (
      session: Parameters<typeof ensureCloudAccountPeerSession>[0] = {
        client: client(),
      },
    ): Promise<string> => ensureCloudAccountPeerSession(session, deps);
    return Object.assign(app, { ask });
  }
  beforeEach(() => resetCloudAccountPeerReattachForTests());

  it('leaves a trusted session alone, and shares one account session between all others', async () => {
    const app = desktop();
    let current = client(true);
    const session = {
      get client(): {
        manifest: { has: (_kind: 'operations', name: string) => boolean };
        identity?: { daemonEpoch: string } | undefined;
      } {
        return current;
      },
    };
    expect(await app.ask(session)).toBe('peer');
    expect(app.claims).toBe(0);
    current = client();
    expect(await Promise.all([app.ask(session), app.ask(), app.ask()])).toEqual(
      Array(3).fill('custody_open'),
    );
    expect(await app.ask()).toBe('custody_open');
    expect([app.claims, app.owners.length, app.warnings]).toEqual([1, 1, 0]);
  });

  it('rides out passing trouble, and otherwise warns once and tries again for the next session', async () => {
    const claiming = desktop(['lost', 'lost', 'lost']);
    expect(await claiming.ask()).toBe('custody_open');
    resetCloudAccountPeerReattachForTests();
    const opening = Object.assign(desktop(), { failures: 1, unready: 2 });
    expect(await opening.ask()).toBe('custody_open');
    expect([claiming.warnings, opening.warnings]).toEqual([0, 0]);
    resetCloudAccountPeerReattachForTests();
    const app = Object.assign(desktop(), { failures: 8 });
    expect(await app.ask()).toBe('unavailable');
    expect(app.owners).toHaveLength(4);
    expect([await app.ask(), await app.ask()]).toEqual([
      'unavailable',
      'custody_open',
    ]);
    expect(app.warnings).toBe(1);
  });

  it.each([false, true])(
    'takes a repeated refusal as final and warns once (its launch record says %s)',
    async (launching) => {
      const app = Object.assign(desktop(['refused', 'refused']), { launching });
      for (let asked = 0; asked < 3; asked += 1)
        expect(await app.ask()).toBe('not_peer');
      expect([app.claims, app.owners.length, app.warnings]).toEqual([2, 0, 1]);
    },
  );

  it('reopens a lost account session by itself, and never calls a lost one open', async () => {
    const app = desktop();
    await app.ask();
    app.lives[0]?.abort();
    await until(() => app.lives.length === 2);
    expect(await app.ask()).toBe('custody_open');
    expect(app.owners).toHaveLength(2);
    app.failures = 100;
    app.lives[1]?.abort();
    await until(() => app.owners.length === 6);
    await settle();
    expect(await app.ask()).toBe('unavailable');
    app.failures = 0;
    expect(await app.ask()).toBe('custody_open');
  });

  it('stops trying when the app closes, and answers closed while a session recovers', async () => {
    const closing = Object.assign(desktop(), { failures: 10 });
    closing.delay = (): void => closing.owner.abort();
    expect(await closing.ask()).toBe('unavailable');
    expect(closing.owners).toHaveLength(1);
    resetCloudAccountPeerReattachForTests();
    const app = desktop();
    await app.ask();
    app.recovering = true;
    expect(await app.ask()).toBe('closed');
    app.recovering = false;
    expect(await app.ask()).toBe('custody_open');
    expect([app.claims, app.warnings]).toEqual([1, 0]);
    expect(
      await app.ask({
        get client(): never {
          throw new Error('lease recovering');
        },
      }),
    ).toBe('closed');
  });

  it('takes over a replaced daemon with a session of its own, until one refuses', async () => {
    const app = desktop();
    await app.ask();
    app.launching = false;
    expect(await app.ask()).toBe('custody_open');
    app.offered = false;
    expect(await app.ask()).toBe('custody_open');
    expect(app.claims).toBe(3);
    expect(app.owners.map(({ aborted }) => aborted)).toEqual([
      true,
      true,
      false,
    ]);
    app.owner.abort();
    expect(app.owners[2]?.aborted).toBe(true);
    app.launching = false;
    resetCloudAccountPeerReattachForTests();
    const refused = desktop(['claimed', 'refused', 'refused']);
    await refused.ask();
    refused.launching = false;
    expect(await refused.ask()).toBe('not_peer');
  });

  it('holds a refusal only against the daemon that gave it', async () => {
    const app = desktop(['refused', 'refused']);
    for (let asked = 0; asked < 2; asked += 1)
      expect(await app.ask(on('a'))).toBe('not_peer');
    expect(app.claims).toBe(2);
    expect(await app.ask(on('b'))).toBe('custody_open');
    expect(app.claims).toBe(3);
    resetCloudAccountPeerReattachForTests();
    let answer: (claim: Claim) => void = () => undefined;
    const late = desktop([
      new Promise<Claim>((resolve) => {
        answer = resolve;
      }),
      'refused',
    ]);
    const older = late.ask(on('a'));
    const replacement = on('b');
    const newer = late.ask(replacement);
    answer('refused');
    expect([await older, await newer]).toEqual(['not_peer', 'custody_open']);
    expect(await late.ask(replacement)).toBe('custody_open');
    expect(late.claims).toBe(3);
  });

  it.each([false, true])(
    'asks a replacement daemon itself, not a refusal the old one gave another caller (still pending: %s)',
    async (pending) => {
      class Refused extends Error {}
      let running = 'old';
      let release = (): void => undefined;
      let gate = pending
        ? new Promise<void>((resolve) => {
            release = resolve;
          })
        : undefined;
      const attached: string[] = [];
      const service = createElectronDaemonConnectionService<never>({
        enabled: true,
        authorityId: DESKTOP_IPC_CALLER.authorityId,
        attach: async (): Promise<never> => {
          const daemon = running;
          attached.push(daemon);
          const wait = gate;
          gate = undefined;
          await wait;
          throw daemon === 'old'
            ? new Refused('owner proof refused')
            : new Error('still starting');
        },
      });
      const { signal } = new AbortController();
      const owner = desktopCaller();
      const other = expect(service.get(owner, signal)).rejects.toThrow(
        new Refused('owner proof refused'),
      );
      if (pending) await until(() => attached.length > 0);
      else await other;
      expect(attached).toEqual(['old']);
      running = 'new';
      const replacement = on('new');
      const ask = (): Promise<string> =>
        ensureCloudAccountPeerSession(replacement, {
          claimOwnership: createCloudAccountOwnerClaim({
            getOwnerSession: (options) => service.get(owner, signal, options),
            isRefusedForGood: (error) => error instanceof Refused,
          }),
          isLaunchingPeer: () => false,
          openCustodySession: () => Promise.reject(new Error('not reached')),
          signal,
          delay: () => Promise.resolve(),
          warn: () => undefined,
        });
      const first = ask();
      release();
      await other;
      expect([await first, await ask()]).not.toContain('not_peer');
      expect(attached).toContain('new');
    },
  );
});

describe('the daemon’s copy of the sign-in', () => {
  const endpointAuthority = cloudAccountEndpointAuthority(endpoint);
  type Entry = { apiKey: string } | null;
  const signedIn = (
    apiKey: string,
    more = {},
  ): {
    apiKey: string;
    createdAt: string;
    updatedAt: string;
    organizationAccessLossState: { version: number; pending: never[] };
  } => ({
    ...{ organizationAccessLossState: { version: 1, pending: [] } },
    apiKey,
    createdAt: THEN,
    updatedAt: 'now',
    ...more,
  });
  const GUEST = { authMode: 'guest', credentialSource: 'guest' };
  const BROWSER = { authMode: 'oauth', credentialSource: 'oauth_desktop' };
  const never = new AbortController().signal;
  const typed = (apiKey: string): string[] => [apiKey, 'api_key', 'manual'];

  interface OpenDaemon {
    reachable: boolean;
    leases: number;
    session: DaemonCloudAccountSession;
    sent: CoreCloudAccountProvisionParams[];
    vault: Vault;
    held: () => Promise<unknown>;
    reconnect: () => void;
    provisionFromCli: (apiKey: string) => Promise<void>;
  }
  async function openDaemon(
    options: { vault?: Vault; locked?: () => boolean } = {},
  ): Promise<OpenDaemon> {
    const vault = options.vault ?? createMemoryVaultRepository();
    const { services, dispatcher } = await cloudAccountDaemon({
      ...options,
      vault,
    });
    const caller = (clientInstanceId: string): CanopyCallerDescriptor => ({
      ...desktopCaller(
        'core.integration.read',
        'core.integration.write',
        CLOUD_ACCOUNT_TRUSTED_CONNECTION_GRANT,
      ),
      clientInstanceId,
    });
    const custody = async (by: string): Promise<CloudAccountCustodyView> =>
      CloudAccountCustodyViewSchema.parse(
        await dispatcher.query(
          'core.integration.cloudAccount.custody.get',
          { endpointAuthority },
          { caller: caller(by) },
        ),
      );
    const provision = async (
      params: CoreCloudAccountProvisionParams,
      by: string,
    ): Promise<CoreCloudAccountProvisionResult> =>
      CoreCloudAccountProvisionResultSchema.parse(
        await dispatcher.instruction(
          'core.integration.cloudAccount.provision',
          params,
          { caller: caller(by) },
        ),
      );
    const sent: CoreCloudAccountProvisionParams[] = [];
    const lease = { state: 'active', lease: { leaseId: 'lease-0' } };
    const daemon = { reachable: true, leases: 0 };
    const reach = (): void => {
      if (!daemon.reachable) throw new Error('The daemon is unreachable.');
    };
    const client: DaemonCloudAccountClient = {
      signal: never,
      query: async () => {
        reach();
        return custody('desktop');
      },
      instruction: async (_name, params) => {
        reach();
        sent.push(params);
        return provision(params, 'desktop');
      },
    };
    const session: DaemonCloudAccountSession = { signal: never, client, lease };
    return Object.assign(daemon, {
      session,
      sent,
      vault,
      held: async (): Promise<unknown> => {
        const read = await services.authority.read();
        if (read.kind !== 'ok') throw new Error(`Custody is ${read.kind}.`);
        return (
          read.record && [
            read.record.apiKey,
            read.record.authMode,
            read.record.credentialSource,
          ]
        );
      },
      reconnect: (): void => {
        daemon.leases += 1;
        lease.lease = { leaseId: `lease-${daemon.leases}` };
      },
      provisionFromCli: async (apiKey: string): Promise<void> => {
        const view = await custody('cli');
        await provision(
          {
            endpointAuthority,
            entry: signedIn(apiKey),
            expectedCredentialDigest: view.credentialDigest,
            expectedCredentialGeneration: view.credentialGeneration ?? 0,
          },
          'cli',
        );
      },
    });
  }
  function launch(
    app: { entry: Entry },
    warn?: (message: string) => void,
  ): {
    route: ReturnType<typeof createDaemonCloudAccountRoute>;
    meet: (session: DaemonCloudAccountSession) => Promise<void>;
    become: (entry: Entry) => Promise<void>;
  } {
    const route = createDaemonCloudAccountRoute({
      endpointAuthority: () => endpointAuthority,
      selected: true,
      current: () => Promise.resolve(app.entry),
      ...(warn && { warn }),
    });
    return {
      route,
      meet: (session: DaemonCloudAccountSession): Promise<void> => {
        route.observe(session);
        return route.idle();
      },
      become: (entry: Entry): Promise<void> => {
        app.entry = entry;
        route.changed(entry);
        return route.idle();
      },
    };
  }

  it('follows every sign-in and sign-out in the app, guest work included, through a fence', async () => {
    const daemon = await openDaemon();
    const app = launch({ entry: signedIn('csk-one') });
    await app.meet(daemon.session);
    expect(await daemon.held()).toEqual(typed('csk-one'));
    await app.become(signedIn('csk-two'));
    await daemon.provisionFromCli('csk-from-cli');
    daemon.reconnect();
    await app.meet(daemon.session);
    expect(await daemon.held()).toEqual(typed('csk-two'));
    for (const [key, kind] of [
      ['csk-guest', GUEST],
      ['csk-browser', BROWSER],
      [null, null],
      ['csk-guest-two', GUEST],
    ] as const) {
      await app.become(key && signedIn(key, kind));
      expect(await daemon.held()).toEqual(key && [key, ...Object.values(kind)]);
    }
    for (const params of daemon.sent)
      expect(params.expectedCredentialGeneration).toEqual(expect.any(Number));
    expect(JSON.stringify(daemon.sent)).not.toContain('AccessLoss');
    await app.become(null);
    expect(app.route.provisioned()).toBe(false);
  });

  it.each(['same app', 'next launch'])(
    'clears the daemon after a sign-out it could not hear, from the %s',
    async (from) => {
      const daemon = await openDaemon();
      const state: { entry: Entry } = { entry: signedIn('csk-one', GUEST) };
      const app = launch(state);
      await app.meet(daemon.session);
      daemon.reachable = false;
      const browser = app.become(signedIn('csk-browser', BROWSER));
      await Promise.all([browser, app.become(null)]);
      expect(await daemon.held()).toEqual(['csk-one', 'guest', 'guest']);
      daemon.reachable = true;
      daemon.reconnect();
      const later = from === 'same app' ? app : launch(state);
      await later.meet(daemon.session);
      expect(await daemon.held()).toBeNull();
      expect(later.route.provisioned()).toBe(false);
    },
  );

  it('survives a daemon restart, refills an emptied one, and is never written over custody the daemon cannot read', async () => {
    const state = { entry: signedIn('csk-one') };
    const first = await openDaemon();
    await launch(state).meet(first.session);
    const restarted = await openDaemon({ vault: first.vault });
    const emptied = await openDaemon();
    const app = launch(state);
    for (const daemon of [restarted, emptied]) {
      await app.meet(daemon.session);
      expect(await daemon.held()).toEqual(typed('csk-one'));
      expect(app.route.provisioned(daemon.session.client)).toBe(true);
    }

    let locked = true;
    const warnings: string[] = [];
    const later = launch(state, (message) => warnings.push(message));
    const daemon = await openDaemon({
      vault: first.vault,
      locked: () => locked,
    });
    const notOffered = (): Promise<never> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'capability_unavailable',
          message: 'Not available on this connection.',
          retry: { kind: 'never' },
        }),
      );
    for (let tries = 0; tries < 3; tries += 1) {
      await later.meet(daemon.session);
      daemon.reconnect();
      await later.meet({
        signal: never,
        client: { signal: never, query: notOffered, instruction: notOffered },
        lease: { state: 'active', lease: { leaseId: `no-custody-${tries}` } },
      });
    }
    expect(daemon.sent).toEqual([]);
    expect(later.route.provisioned(daemon.session.client)).toBe(false);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain('csk-one');
    locked = false;
    await later.meet(daemon.session);
    expect(await daemon.held()).toEqual(typed('csk-one'));
    expect(later.route.provisioned(daemon.session.client)).toBe(true);
  });

  describe('admits the app', () => {
    const mine = { ...signedIn('csk-mine'), serverApiKeyId: 'key-mine' };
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
    const holding = (apiKey: string, id: string): CloudAccountCustodyView =>
      view({
        state: 'active',
        credentialGeneration: 1,
        credentialDigest: createHash('sha256').update(apiKey).digest('hex'),
        entry: { serverApiKeyId: id, createdAt: THEN, updatedAt: 'now' },
      });
    const admission = async (
      entry: Entry,
      custody: () => Promise<CloudAccountCustodyView>,
      answer: CoreCloudAccountProvisionResult = {
        status: 'unchanged',
        custody: holding('csk-mine', 'key-mine'),
      },
      state = 'active',
    ): Promise<unknown> => {
      const client: DaemonCloudAccountClient = {
        signal: never,
        query: custody,
        instruction: () => Promise.resolve(answer),
      };
      const { route } = launch({ entry });
      route.observe({
        signal: never,
        client,
        lease: { state, lease: { leaseId: 'lease-1' } },
      });
      return [
        await route.admissionIdentity(client),
        route.admissionRefused(client),
      ];
    };
    const held = (): Promise<CloudAccountCustodyView> =>
      Promise.resolve(holding('csk-mine', 'key-mine'));

    it('only under the sign-in the daemon holds, refusing one another client replaced or a signed-out app', async () => {
      expect(await admission(mine, held)).toEqual(['key-mine', false]);
      const empty = (): Promise<CloudAccountCustodyView> =>
        Promise.resolve(view());
      expect(
        await admission(mine, empty, {
          status: 'superseded',
          custody: holding('csk-other', 'key-other'),
        }),
      ).toEqual([undefined, true]);
      expect(await admission(null, empty)).toEqual([undefined, true]);
    });

    it('and calls nothing refused while it cannot tell yet', async () => {
      const unsettled = [undefined, false];
      expect(
        await admission(mine, () => Promise.reject(new Error('read failed'))),
      ).toEqual(unsettled);
      expect(
        await admission(mine, () =>
          Promise.resolve(view({ state: 'unavailable' })),
        ),
      ).toEqual(unsettled);
      expect(await admission(mine, held, undefined, 'recovering')).toEqual(
        unsettled,
      );
      const budget = new AbortController();
      const timeout = jest
        .spyOn(AbortSignal, 'timeout')
        .mockImplementationOnce(() => budget.signal);
      try {
        const slow = admission(mine, () => new Promise(() => undefined));
        await settle();
        expect(timeout).toHaveBeenCalledWith(10_000);
        budget.abort();
        expect(await slow).toEqual(unsettled);
      } finally {
        timeout.mockRestore();
      }
    });
  });
});

const PROJECT_ID = '44444444-4444-4444-8444-444444444444';
const project = (
  id: string,
  name: string,
  use = true,
): CoreOrgProjectCatalogSnapshot['projects'][number] => ({
  id,
  organizationId: ORG_A,
  name,
  description: null,
  kind: 'CODE' as const,
  purpose: 'project' as const,
  visibility: 'organization' as const,
  memberOwned: false,
  location: 'LOCAL' as const,
  repository: {
    provider: 'github' as const,
    host: 'github.com',
    owner: 'acme',
    name,
    verification: 'VERIFIED' as const,
    providerRepoId: id,
    defaultBranch: null,
  },
  state: 'ACTIVE' as const,
  revision: 1,
  authorizationVersion: 1,
  defaultListed: true,
  preference: 'FOLLOW_DEFAULTS' as const,
  listed: true,
  capabilities: { administer: false, use, manageCloud: false },
  instance: null,
});
const snapshotOf = (
  projects: CoreOrgProjectCatalogSnapshot['projects'],
): CoreOrgProjectCatalogSnapshot => ({
  context: `org:${ORG_A}`,
  revision: 'r1',
  projects,
  fetchedAt: THEN,
  stale: false,
  error: null,
});
const ORG = { kind: 'organization', organizationId: ORG_A } as const;
const LINK = { projectId: PROJECT_ID, personalWorkspaceId: 'personal-1' };
function writeWorkspaces(
  dataRoot: string,
  manifests: Record<string, { type: string } & Record<string, unknown>>,
): void {
  const root = join(dataRoot, 'workspaces');
  const workspaces = Object.entries(manifests).map(([id, manifest]) => {
    mkdirSync(join(root, id), { recursive: true });
    writeFileSync(
      join(root, id, 'workspace.json'),
      JSON.stringify({ version: 1, name: id, repos: [], ...manifest }),
    );
    return { id, name: id, color: '#000000', ...manifest };
  });
  writeFileSync(
    join(root, 'index.json'),
    JSON.stringify({
      version: 1,
      workspaces: workspaces.map(({ id, name, color, type }) => ({
        id,
        name,
        color,
        type,
      })),
    }),
  );
}
const OWNED = {
  type: 'organization',
  organizationId: ORG_A,
  projectId: PROJECT_ID,
  instanceId: '33333333-3333-4333-8333-333333333333',
  bindingGeneration: 0,
};

describe('organization projects', () => {
  type PortRequest = Parameters<
    OrgProjectCatalogDeps['requests']['request']
  >[0];
  interface Answer {
    status: number;
    body: unknown;
    etag?: string;
  }
  const PAGE: Answer = {
    status: 200,
    body: {
      data: [project(PROJECT_ID, 'repo')],
      nextCursor: null,
      revision: 'r1',
    },
    etag: '"e1"',
  };
  interface Catalog {
    accountId: string;
    answer: (input: PortRequest) => Answer | Promise<Answer>;
    root: string;
    asked: PortRequest[];
    events: unknown[];
    service: OrgProjectCatalogService;
    switchAccount: (id: string) => void;
  }
  async function catalog(capabilities = ['org-projects-v1']): Promise<Catalog> {
    const root = scratch();
    const asked: PortRequest[] = [];
    const events: unknown[] = [];
    const listeners = new Set<() => void>();
    const cloud: Pick<Catalog, 'accountId' | 'answer'> = {
      accountId: 'acct-1',
      answer: () => PAGE,
    };
    const service: OrgProjectCatalogService = createOrgProjectCatalogService({
      root,
      requests: {
        current: () =>
          Promise.resolve({
            kind: 'ready',
            accountId: cloud.accountId,
            credentialGeneration: 1,
          }),
        request: async (input) => {
          asked.push(input);
          return {
            kind: 'response',
            credentialGeneration: 1,
            accountId: cloud.accountId,
            ...(await cloud.answer(input)),
          };
        },
        onAccountChanged: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      capabilities: () => Promise.resolve(capabilities),
      available: () => true,
      currentContext: () => Promise.resolve(ORG),
      subscribeContext: () => () => undefined,
    });
    service.subscribe((snapshot) => {
      events.push(snapshot);
    });
    await service.initialize();
    closers.push(() => Promise.resolve(service.dispose()));
    return Object.assign(cloud, {
      root,
      asked,
      events,
      service,
      switchAccount: (id: string): void => {
        cloud.accountId = id;
        listeners.forEach((listener) => listener());
      },
    });
  }

  it('are listed for the signed-in account, kept through an unchanged answer, and dropped with the account', async () => {
    const h = await catalog();
    const listed = {
      revision: 'r1',
      stale: false,
      error: null,
      projects: [{ id: PROJECT_ID }],
    };
    expect(await h.service.list(ORG)).toMatchObject(listed);
    expect(h.asked).toMatchObject([
      {
        path: `/api/v1/projects/catalog?context=org%3A${ORG_A}`,
        expectedAccountId: 'acct-1',
        audience: { operation: 'core.orgProject.catalog.list' },
      },
    ]);
    expect(readdirSync(join(h.root, 'acct-1'))).toEqual([
      `organization-${ORG_A}.json`,
    ]);
    h.answer = (): { status: number; body: null; etag: string } => ({
      status: 304,
      body: null,
      etag: '"e1"',
    });
    expect(await h.service.refresh(ORG)).toMatchObject(listed);
    expect(h.asked.at(-1)?.ifNoneMatch).toBe('"e1"');
    h.answer = (): Answer => PAGE;
    h.service.setInstallId('install-1');
    await h.service.setPreference(ORG, PROJECT_ID, 'ADDED');
    expect(h.asked.find(({ method }) => method === 'PUT')).toMatchObject({
      path: `/api/v1/projects/${PROJECT_ID}/preference`,
      body: { preference: 'ADDED', deviceId: 'install-1' },
    });
    expect(h.asked.at(-1)?.path).toContain('deviceId=install-1');
    expect(h.asked.at(-1)?.ifNoneMatch).toBeUndefined();
    h.answer = (): { status: number; body: null } => ({
      status: 403,
      body: null,
    });
    expect(await h.service.refresh(ORG)).toMatchObject({
      error: 'access-changed',
    });
    h.switchAccount('acct-2');
    await until(() => h.events.includes(null));
    expect(readdirSync(h.root)).not.toContain('acct-1');
    expect(h.events).toContain(null);
    await until(() => h.asked.at(-1)?.expectedAccountId === 'acct-2');
    expect(h.asked.at(-1)?.expectedAccountId).toBe('acct-2');
  });

  it('are not read without the capability, or for an organization id that leaves their folder', async () => {
    const without = await catalog([]);
    const unavailable = { error: 'unavailable' };
    expect(await without.service.list(ORG)).toMatchObject(unavailable);
    const h = await catalog();
    const victim = join(dirname(h.root), `${basename(h.root)}-victim.json`);
    writeFileSync(victim, '{"keep":true}');
    scratchDirs.push(victim);
    const name = basename(victim, '.json');
    for (const organizationId of [
      `x/../../../${name}`,
      `x\\..\\..\\..\\${name}`,
      '../../escape',
    ])
      for (const { service } of [without, h]) {
        const context = { kind: 'organization', organizationId } as const;
        expect(await service.list(context)).toMatchObject(unavailable);
        expect(await service.refresh(context)).toMatchObject(unavailable);
        expect(service.peek(context)).toMatchObject(unavailable);
      }
    expect([...h.asked, ...without.asked]).toEqual([]);
    expect(readdirSync(h.root)).toEqual([]);
    expect(readFileSync(victim, 'utf8')).toBe('{"keep":true}');
  });

  it('let a caller stop waiting without losing the list or sending a cancelled change', async () => {
    const h = await catalog();
    const release: (() => void)[] = [];
    h.answer = (input): Promise<Answer> =>
      new Promise((resolve, reject) => {
        input.signal?.addEventListener('abort', () =>
          reject(new Error('aborted')),
        );
        release.push(() =>
          resolve(input.method === 'PUT' ? { ...PAGE, body: {} } : PAGE),
        );
      });
    const cancelled = { payload: { kind: 'cancelled' } };
    const listing = new AbortController();
    const listed = failed(h.service.list(ORG, listing.signal));
    await until(() => h.asked.length === 1);
    listing.abort();
    expect(await listed).toMatchObject(cancelled);
    release[0]?.();
    expect(await h.service.list(ORG)).toMatchObject({ revision: 'r1' });
    expect(
      await failed(
        h.service.setPreference(ORG, PROJECT_ID, 'ADDED', AbortSignal.abort()),
      ),
    ).toMatchObject(cancelled);
    expect(h.asked).toHaveLength(1);
    const change = new AbortController();
    const changing = failed(
      h.service.setPreference(ORG, PROJECT_ID, 'ADDED', change.signal),
    );
    await until(() => h.asked.length === 2);
    change.abort();
    expect(await changing).toMatchObject(cancelled);
    await until(() => h.asked.length === 3);
    expect(h.asked[2]?.method ?? 'GET').toBe('GET');
    release.forEach((done) => done());
    await h.service.list(ORG);
  });

  function links(
    over: Partial<OrgProjectLinksDeps> = {},
    { personal = false, member = true, accountId = 'acct-1' } = {},
  ): {
    service: OrgProjectLinksService;
    linksFile: string;
    selected: unknown[];
  } {
    const selected: unknown[] = [];
    const linksFile = join(scratch(), 'org-project-links.json');
    const context: OrgProjectLinksDeps['context'] = {
      get: () =>
        Promise.resolve({
          context: personal ? { kind: 'personal' } : ORG,
          revision: 3,
          organizations: member
            ? [{ id: ORG_A, name: 'Org', role: 'MEMBER' }]
            : [],
          accountEpoch: 1,
          ready: true,
        }),
      set: (selection) => {
        selected.push(selection);
        return context.get();
      },
      accountId: () => accountId || null,
      organizationProjectsAvailable: () => true,
    };
    const service = createOrgProjectLinksService({
      context,
      peekCatalog: () => snapshotOf([project(PROJECT_ID, 'repo')]),
      workspaces: () =>
        Promise.resolve([
          { id: 'personal-1', type: 'single-repo', repoPath: '/repos/one' },
          {
            id: 'org-ws',
            type: 'single-repo',
            repoPath: '/repos/org',
            owner: {
              type: 'organization',
              organizationId: ORG_A,
              projectId: PROJECT_ID,
            },
          },
        ]),
      readOriginUrl: () => Promise.resolve('git@github.com:acme/repo.git'),
      linksFile,
      ...over,
    });
    return { service, linksFile, selected };
  }

  it('link a member’s personal checkout of their repository, and say why when they cannot tell', async () => {
    const found = { status: 'resolved', links: [LINK] };
    expect(await links().service.list({})).toEqual(found);
    const ineligible = { status: 'ineligible' };
    expect(await links({}, { personal: true }).service.list({})).toEqual(
      ineligible,
    );
    expect(
      await links({}, { member: false }).service.list({
        organizationId: ORG_A,
      }),
    ).toEqual(ineligible);
    const fails = (): Promise<never> => Promise.reject(new Error('failed'));
    for (const [{ service }, reason] of [
      [links({}, { accountId: '' }), 'credentials-unavailable'],
      [links({ peekCatalog: () => null }), 'catalog-unavailable'],
      [links({ workspaces: fails }), 'inventory-unavailable'],
      [links({ readOriginUrl: fails }), 'remote-unavailable'],
    ] as const)
      expect(await service.list({})).toEqual({ status: 'unknown', reason });
  });

  it('remember a dismissed link privately, open a viewed one, and refuse a stale one', async () => {
    const { service, linksFile, selected } = links();
    expect(await service.decide({ ...LINK, decision: 'view' })).toEqual({
      ok: true,
      organizationId: ORG_A,
      projectId: PROJECT_ID,
      workspaceId: 'org-ws',
    });
    expect(selected).toEqual([ORG]);
    expect(await service.decide({ ...LINK, decision: 'dismiss' })).toBeNull();
    expect(JSON.parse(readFileSync(linksFile, 'utf8'))).toEqual({
      version: 1,
      byAccount: { 'acct-1': { [`${PROJECT_ID}:personal-1`]: 'dismissed' } },
    });
    expect(statSync(linksFile).mode & 0o777).toBe(0o600);
    expect(await service.list({})).toMatchObject({ links: [] });
    expect(await service.list({ includeDismissed: true })).toMatchObject({
      links: [LINK],
    });
    await expect(
      service.decide({
        projectId: PROJECT_ID,
        personalWorkspaceId: 'other',
        decision: 'dismiss',
      }),
    ).rejects.toThrow('Project not available');
  });

  it('read their workspaces and remotes strictly, so a broken owner or git failure never looks personal', async () => {
    const dataRoot = scratch();
    const repo = (
      repoPath: string,
      owner?: object,
    ): { owner?: object | undefined; type: string; repoPath: string } => ({
      type: 'single-repo',
      repoPath,
      ...(owner && { owner }),
    });
    writeWorkspaces(dataRoot, {
      'personal-1': repo('/repos/one'),
      relative: repo('repos/two'),
      'org-ws': repo('/repos/org', OWNED),
      malformed: repo('/repos/m', { type: 'organization', organizationId: 42 }),
    });
    const { type, organizationId, projectId } = OWNED;
    expect(await createW5OrgProjectLinksWorkspaces(dataRoot)()).toEqual([
      { id: 'personal-1', ...repo('/repos/one') },
      {
        id: 'org-ws',
        ...repo('/repos/org', { type, organizationId, projectId }),
      },
      { id: 'malformed', ...repo('/repos/m', { type: 'malformed' }) },
    ]);
    const origin = (
      url: string | GitRepositoryReadError,
      names = 'origin\n',
    ): Promise<string | null> =>
      readStrictOriginUrl(
        {
          read: ({ kind }: { kind: string }) =>
            kind !== 'origin-url'
              ? Promise.resolve(names)
              : typeof url === 'string'
                ? Promise.resolve(url)
                : Promise.reject(url),
        },
        '/r',
        1_000,
      );
    const none = new GitRepositoryReadError('exit_status', { exitCode: 2 });
    expect(await origin('git@github.com:acme/repo.git\n')).toBe(
      'git@github.com:acme/repo.git',
    );
    expect(await origin(none, 'upstream\n')).toBeNull();
    for (const error of [none, new GitRepositoryReadError('timeout', {})])
      await expect(origin(error)).rejects.toBe(error);
  });

  it('accept a folder only when it is safe to share with the organization', async () => {
    const base = scratch();
    const data = join(base, 'data');
    const code = (name: string, target: string, more = {}): object => ({
      kind: 'code',
      target:
        target === 'new' ? 'new' : { projectId: target, projectName: name },
      repository: { host: 'github.com', owner: 'acme', name },
      ...more,
    });
    const no = (reason: string, more = {}): object => ({
      kind: 'refused',
      reason,
      ...more,
    });
    const folders: [string, string | null, object][] = [
      ['ext/match', 'acme/alpha', code('alpha', 'p-match')],
      ['ext/new', 'acme/fresh', code('fresh', 'new')],
      ['ext/no-access', 'acme/locked', no('no-access')],
      ['ext/ambiguous', 'acme/dup', no('ambiguous')],
      ['ext/cowork', null, { kind: 'cowork' }],
      ['ext/multi', 'acme/alpha', { kind: 'multi-repo', repositoryCount: 2 }],
      [
        'ext/multi-out',
        'acme/alpha',
        no('outside-organization', { repositories: ['ext-repo'] }),
      ],
      ['ext/tracked', null, no('already-org-project')],
      ['ext/tracked/sub', null, no('overlaps-project')],
      [
        'ext/personal',
        'acme/alpha',
        code('alpha', 'p-match', { personalWorkspaceId: 'personal' }),
      ],
      ['ext/slash', 'outside/root', no('outside-organization')],
      ['ext/attached', null, no('overlaps-project')],
      ['ext/attached/sub', null, no('overlaps-project')],
      [
        'ext/attached-own',
        'acme/alpha',
        code('alpha', 'p-match', { personalWorkspaceId: 'attached-own' }),
      ],
      ['ext/around', null, no('overlaps-project')],
      ['data/misc', null, no('app-data-folder')],
      ['data/repos/.canopy-setup-1/staged', null, no('app-data-folder')],
      ['data/repos/cloned', 'acme/fresh', code('fresh', 'new')],
      ['data/repos/dubious', null, no('unreadable')],
      ['ext/manifest', 'acme/alpha', no('unreadable')],
    ];
    const at = (path: string): string => join(base, path);
    const remotes = new Map<string, string>();
    for (const [path, remote] of folders) {
      mkdirSync(remote ? join(at(path), '.git') : at(path), {
        recursive: true,
      });
      if (remote) remotes.set(at(path), `https://github.com/${remote}.git\n`);
    }
    mkdirSync(at('ext/manifest/canopy.json'));
    const workspaces = {
      tracked: {
        type: 'single-repo',
        repoPath: at('ext/tracked'),
        owner: OWNED,
      },
      personal: { type: 'single-repo', repoPath: at('ext/personal') },
      slash: {
        name: 'Tools / experiments',
        type: 'multi-repo',
        sourceRepoPath: at('ext/slash'),
      },
      'attached-own': { type: 'single-repo', repoPath: at('ext/attached-own') },
      around: { type: 'single-repo', repoPath: at('ext/around') },
      work: {
        type: 'cowork',
        externalPath: at('ext/around/cowork'),
        repos: ['ext/attached', 'ext/attached-own', 'ext/attached-own/sub'].map(
          (path, index) => ({
            id: `r${String(index)}`,
            name: `r${String(index)}`,
            repoPath: at(path),
          }),
        ),
      },
    };
    for (const path of ['ext/around/cowork', 'ext/attached-own/sub'])
      mkdirSync(at(path), { recursive: true });
    writeWorkspaces(data, workspaces);
    const state = { git: true, stale: false };
    const unqualified: string[] = [];
    const exits = (exitCode: number, more = {}): Promise<never> =>
      Promise.reject(
        new GitRepositoryReadError('exit_status', { exitCode, ...more }),
      );
    const read = (
      { kind, directory }: { kind: string; directory?: string },
      cwd: string,
    ): Promise<string> => {
      const target = directory ?? cwd;
      if (!isQualifiedHostPath(target, false)) unqualified.push(target);
      if (kind === 'git-dir' && target === at('ext/cowork'))
        return exits(128, { notGitRepository: true });
      if (kind === 'git-dir' && target === at('data/repos/dubious'))
        return exits(128, { notGitRepository: false });
      if (kind === 'toplevel') return Promise.resolve(`${target}\n`);
      if (kind === 'remote-names') return Promise.resolve('');
      if (kind !== 'origin-url') return Promise.resolve('.git\n');
      const url = remotes.get(target);
      return url ? Promise.resolve(url) : exits(2);
    };
    const repos: Record<string, [string, string]> = {
      [at('ext/multi')]: ['beta', 'acme/beta'],
      [at('ext/multi-out')]: ['ext-repo', 'other/ext'],
    };
    const inspector = (platform: NodeJS.Platform): RuntimeModule =>
      createCoreOrgProjectFolderInspectionModule({
        catalog: {
          refresh: () =>
            Promise.resolve({
              ...snapshotOf([
                project('p-match', 'alpha'),
                project('p-beta', 'beta'),
                project('p-locked', 'locked', false),
                project('p-dup-1', 'dup'),
                project('p-dup-2', 'dup'),
              ]),
              stale: state.stale,
              error: state.stale ? 'unavailable' : null,
            }),
        },
        dataRoot: data,
        git: () => (state.git ? standIn({ read }) : undefined),
        gitTimeoutMs: 2_000,
        canopyJson: standIn({
          candidates: (dir: string) => [join(dir, 'canopy.json')],
          read: (dir: string) => {
            const repo = repos[dir];
            return Promise.resolve(
              repo
                ? {
                    kind: 'valid',
                    file: {
                      repos: [
                        {
                          id: repo[0],
                          name: repo[0],
                          url: `https://github.com/${repo[1]}.git`,
                        },
                      ],
                    },
                  }
                : { kind: 'absent' },
            );
          },
        }),
        platform,
      });
    const opened = async (platform: NodeJS.Platform) => {
      const graph = createRuntimeProfileGraph({
        profile: 'core+worker',
        modules: [inspector(platform)],
        identity: { runtimeId: 'rt', hostId: 'host', authorityId: 'auth-1' },
        phaseDeadlineMs: 1_000,
        shutdownTimeoutMs: 50,
      });
      await graph.start();
      closers.push(() => graph.shutdown('test'));
      return (
        path: string,
        grant: CanopyCallerDescriptor['grants'][number] = CORE_ORG_PROJECT_FOLDER_INSPECTION_GRANTS.read,
      ): Promise<unknown> =>
        graph.dispatcher.query(
          'core.orgProject.folder.inspect',
          { organizationId: ORG_A, path },
          { caller: desktopCaller(grant) },
        );
    };
    const inspect = await opened(process.platform);
    for (const [path, , expected] of folders)
      expect({ path, answer: await inspect(at(path)) }).toEqual({
        path,
        answer: expected,
      });

    const unreadable = no('unreadable');
    const onWindows = await opened('win32');
    for (const path of ['\\folder', 'C:folder'])
      expect(await onWindows(path)).toEqual(unreadable);
    for (const path of ['\\\\?\\C:\\folder', 'C:folder', '\\folder'])
      expect(isQualifiedHostPath(path, true)).toBe(false);
    for (const path of ['C:\\folder', '\\\\server\\share\\folder'])
      expect(isQualifiedHostPath(path, true)).toBe(true);
    const match = at('ext/match');
    for (const path of ['relative/path', '\\folder', `${match}\0bad`])
      expect(await inspect(path)).toEqual(unreadable);
    state.stale = true;
    expect(await inspect(match)).toEqual(unreadable);
    Object.assign(state, { stale: false, git: false });
    expect(await inspect(match)).toEqual(unreadable);
    state.git = true;
    await expect(
      inspect(match, 'core.orgProject.links.read'),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    writeWorkspaces(data, {
      ...workspaces,
      broken: {
        type: 'multi-repo',
        sourceRepoPath: match,
        repos: [{ id: 'rel', name: 'rel', repoPath: 'relative/child' }],
      },
    });
    expect(await inspect(match)).toEqual(unreadable);
    expect(unqualified).toEqual([]);
  });
});

describe('the app asks its background service', () => {
  const FRAME = {};
  const from = (id: number): object => ({
    sender: { id, mainFrame: FRAME, isDestroyed: (): boolean => false },
    senderFrame: FRAME,
  });
  const WINDOW = from(7);
  const REMOTE = from(99);
  type Payload = ConstructorParameters<typeof CanopyClientError>[0];
  const refusal = (
    kind: Payload['kind'],
    more: Partial<Payload> = {},
  ): CanopyClientError =>
    new CanopyClientError({
      kind,
      message: 'declined',
      retry: { kind: 'never' },
      ...more,
    });
  const LAPSED = refusal('not_found', {
    message: DAEMON_LEASE_REQUIRED_MESSAGE,
  });
  type Reply = (
    op: string,
    params: unknown,
    caller: CanopyCallerDescriptor,
  ) => Promise<unknown>;
  interface App {
    platform: PlatformOperatingSystem | null;
    latched: boolean;
    hostDown: boolean;
    down: boolean | 'read';
    dataRoot: string | null;
    offers: (op: string) => boolean;
    connecting: () => Promise<void>;
    reply: Reply;
    domain: object | null;
    account: string | null;
    credentialAccount: string;
    key: string;
    guest: boolean;
    cold: boolean;
    coldRead: 'ok' | 'unreadable' | 'reject';
    admitted: string | undefined;
    lanes: boolean;
    capable: boolean;
    accountMcp: boolean;
  }
  const fresh = (): App => ({
    platform: 'darwin',
    latched: false,
    hostDown: false,
    down: false,
    dataRoot: null,
    offers: () => true,
    connecting: () => Promise.resolve(),
    reply: () => Promise.resolve(undefined),
    domain: null,
    account: 'acct-1',
    credentialAccount: 'acct-1',
    key: 'key-1',
    guest: false,
    cold: false,
    coldRead: 'ok',
    admitted: 'acct-1',
    lanes: false,
    capable: true,
    accountMcp: false,
  });
  let app = fresh();
  let connection: typeof DaemonConnection;
  let writes: typeof CloudWrites;
  let runtime: object | null = null;
  const sent: [op: string, params: unknown, metadata?: object][] = [];
  const callers: CanopyCallerDescriptor[] = [];
  const sessions: AbortController[] = [];
  const frames: unknown[] = [];
  let wake = (): void => undefined;
  const lost = (): Error =>
    connection.markUnreachable(new Error('closed'), 'connection_lost');
  const endSessions = (reason: Error): void =>
    sessions.splice(0).forEach((session) => session.abort(reason));

  const inMain = jest.fn<void, [string]>();
  const json = jest.fn<Promise<unknown>, unknown[]>();
  const conditional = jest.fn<Promise<unknown>, unknown[]>();
  const noContent = jest.fn<Promise<unknown>, unknown[]>();
  const linked = jest.fn<Promise<void>, unknown[]>();
  const unlinked = jest.fn<Promise<void>, unknown[]>();
  const reconciled = jest.fn<Promise<void>, unknown[]>();

  function openSession(caller: CanopyCallerDescriptor): object {
    const life = new AbortController();
    const { signal } = life;
    sessions.push(life);
    const call = async (
      op: string,
      params: unknown,
      options?: { metadata?: object },
    ): Promise<unknown> => {
      signal.throwIfAborted();
      sent.push(
        options?.metadata ? [op, params, options.metadata] : [op, params],
      );
      return app.reply(op, params, caller);
    };
    async function* items(): AsyncGenerator<object> {
      for (;;) {
        while (frames.length > 0) yield { kind: 'item', item: frames.shift() };
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    }
    return {
      signal,
      lease: { register: () => (): void => undefined },
      client: {
        signal,
        manifest: {
          has: (_kind: string, op: string): boolean => app.offers(op),
          schemaRevisions: new Map([['core.catalog.skill.list', 2]]),
        },
        query: call,
        instruction: call,
        openStream: (op: string, params: unknown): Promise<object> => {
          sent.push([op, params]);
          return Promise.resolve({
            close: (): void => undefined,
            frames: items(),
          });
        },
      },
    };
  }

  const freshImports = (): {
    project: object;
    saved: object;
    shown: unknown[];
    setups: object[];
    warnings: unknown[];
    creates: unknown[];
    steps: unknown[];
  } => ({
    project: { id: 'space', type: 'single-repo', repoPath: '/repo' },
    saved: {},
    shown: [],
    setups: [],
    warnings: [],
    creates: [],
    steps: [],
  });
  let imports = freshImports();

  const RAW = '---\nname: review\n---\nReview the diff.\n';
  const CONTEXT = {
    accountId: 'acct-1',
    revision: 4,
    context: { kind: 'organization', organizationId: ORG_A },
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
  const MAIN_READINESS = { ...READINESS, status: 'answered by main' };
  const SKILL_ID = 'aaaaaaaa-0000-5000-8000-000000000001';
  const publisherSkill = (name: string): object => ({
    externalId: SKILL_ID,
    name,
    description: '',
    publisher: 'P',
  });
  const nothing = (): Promise<void> => Promise.resolve();
  const answers =
    <T>(value: T) =>
    (): Promise<T> =>
      Promise.resolve(value);
  const extend = (path: string, over: () => object): [string, () => object] => [
    path,
    (): object => ({ ...jest.requireActual<object>(path), ...over() }),
  ];
  const MOCKS = [
    extend('@canopy/core-platform', () => ({
      hostPlatformOperatingSystem: (): PlatformOperatingSystem => {
        if (app.platform === null) throw new Error('unknown host');
        return app.platform;
      },
    })),
    extend('../remote-control/host/bridge-window', () => ({
      isRemoteBridgeSender: ({ id }: { id: number }): boolean => id === 99,
    })),
    extend('../canopy-runtime/electron-daemon-health', () => ({
      getElectronDaemonHealth: (): {
        isLatched: () => boolean;
        setConsumerEnabled: () => undefined;
        noteFallback: () => undefined;
      } => ({
        isLatched: (): boolean => app.latched,
        setConsumerEnabled: (): undefined => undefined,
        noteFallback: (): undefined => undefined,
      }),
    })),
    extend('../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<{
        canonicalDataRoot: string;
        authorityId: string;
      }> =>
        app.hostDown
          ? Promise.reject(new Error('host down'))
          : Promise.resolve({
              canonicalDataRoot:
                app.dataRoot ??
                jest
                  .requireActual<typeof AppPaths>('../lib/paths')
                  .getDataDir(),
              authorityId: 'local-desktop',
            }),
      getElectronDaemonConnections: (): {
        get: (caller: CanopyCallerDescriptor) => Promise<object>;
      } => ({
        get: async (caller: CanopyCallerDescriptor): Promise<object> => {
          callers.push(caller);
          await app.connecting();
          if (
            app.down === true ||
            (app.down && caller.clientInstanceId.endsWith(app.down))
          )
            throw lost();
          return openSession(caller);
        },
      }),
    })),
    extend('../canopy-runtime/electron-daemon-runtime-client', () => ({
      getDaemonDomainRoute: (): object | null => app.domain,
    })),
    extend('../canopy-runtime/desktop-runtime', () => ({
      getActiveDesktopRuntime: (): object | null => runtime,
    })),
    extend('../lib/canopy-cloud-account-store', () => ({
      peekCanopyCloudAccountId: (): string | null | undefined =>
        app.cold ? undefined : app.account,
      loadCanopyCloudAccount: (): Promise<{ account: { id: string } } | null> =>
        Promise.resolve(app.account ? { account: { id: app.account } } : null),
      peekCanopyCloudAccount: (): {
        account: '' | { id: string } | null;
        apiKey: string;
        authMode: string;
      } | null =>
        app.cold
          ? null
          : {
              account: app.account && { id: app.account },
              apiKey: app.key,
              authMode: app.guest ? 'guest' : 'oauth',
            },
      loadCanopyCloudAccountPublicState: (): Promise<{
        read: 'ok' | 'unreadable';
        account: { id: string } | null;
        authMode: string;
      }> =>
        app.coldRead === 'reject'
          ? Promise.reject(new Error('account store unreadable'))
          : Promise.resolve({
              read: app.coldRead,
              account:
                app.coldRead === 'ok' && app.account
                  ? { id: app.account }
                  : null,
              authMode: app.guest ? 'guest' : 'oauth',
            }),
    })),
    extend('../canopy-cloud/client', () => ({
      assertCanopyCloudCapability: (): Promise<void> => {
        inMain('capability');
        return app.capable
          ? Promise.resolve()
          : Promise.reject(new Error('unsupported'));
      },
      requestCanopyCloudJson: json,
      requestCanopyCloudJsonConditional: conditional,
      requestCanopyCloudNoContent: noContent,
      resolveCanopyCloudCredentialContext: (): Promise<{
        baseUrl: string;
        apiKey: string;
        account: { id: string };
      }> =>
        Promise.resolve({
          baseUrl: BASE,
          apiKey: 'k',
          account: { id: app.credentialAccount },
        }),
      runWithCanopyCloudAccountBinding: (
        _account: unknown,
        _changed: unknown,
        run: () => Promise<unknown>,
      ): Promise<unknown> => {
        inMain('request');
        return run();
      },
    })),
    extend('../plugins/workspace-template-authoring', () => ({
      reviewedSharedPluginRef: (ref: unknown): Promise<unknown> =>
        Promise.resolve(ref),
      pluginShareLinkUpToDate: answers(true),
    })),
    extend('../lib/resource-context', () => ({
      resourceContextEnabled: (): boolean => app.lanes,
      resourceContextSnapshot: answers('snapshot-1'),
      assertResourceContextSnapshot: nothing,
      assertResourceContext: nothing,
    })),
    extend('../lib/workspace-context-service', () => ({
      getWorkspaceContextService: (): object => ({
        accountEpoch: (): number => 1,
        personalOrganizationId: (): null => null,
        getState: (): {
          context: { kind: string };
          revision: number;
          organizations: never[];
          ready: boolean;
        } => ({
          context: { kind: 'personal' },
          revision: 1,
          organizations: [],
          ready: true,
        }),
      }),
    })),
    extend('../skills/resource-lanes', () => ({
      skillResourceContextEnabled: (): boolean => app.lanes,
      skillExpectedContext: (): Promise<
        | {
            accountId: string;
            revision: number;
            context: { kind: string; organizationId: string };
          }
        | undefined
      > => Promise.resolve(app.lanes ? CONTEXT : undefined),
      skillContextSnapshot: answers('snap'),
      assertSkillContext: nothing,
      assertSkillContextSnapshot: nothing,
      listSkillLanes: async (
        _request: unknown,
        read: (...lane: unknown[]) => Promise<{ body?: unknown }>,
      ): Promise<unknown> =>
        (await read({ kind: 'personal' }, undefined, '"e1"')).body,
    })),
    extend('../skills/skill-install-context', () => ({
      getSharedSkillInstallIds: answers(new Set(['b', 'a'])),
      assertStoredSkillContext: nothing,
      assertSkillShareOrigin: nothing,
      filterStoredSkillContexts: (rows: unknown): Promise<unknown> =>
        Promise.resolve(rows),
    })),
    extend('../skills/skill-service', () => ({
      loadSkills: (): {
        success: boolean;
        data: { name: string; sourceId: string }[];
      } => ({
        success: true,
        data: [{ name: 'mine', sourceId: 'custom:app' }],
      }),
      readRawSkill: answers(RAW),
      writeSkillRemoteMetadata: async (...args: unknown[]): Promise<void> => {
        await linked(...args);
      },
      clearSkillRemoteMetadataByRemoteId: async (
        ...args: unknown[]
      ): Promise<void> => {
        await unlinked(...args);
      },
    })),
    extend('../local-only/hosted-features', () => ({
      accountMcpConnectionsAvailable: (): boolean => app.accountMcp,
      organizationProjectsAvailable: (): boolean => true,
    })),
    extend('../canopy-cloud/publisher-skill-catalog', () => ({
      listPublisherSkills: answers([publisherSkill('From main')]),
    })),
    extend('../pipelines/pipeline-package-install-store', () => ({
      listCapabilityPackageInstalls: answers([
        {
          owner: { kind: 'skill', localId: 'mine' },
          originExternalId: SKILL_ID,
          distributionMode: 'package',
          packageDigest: 'sha256:d',
        },
      ]),
    })),
    extend('../skills/skill-dependency-readiness', () => ({
      getSkillDependencyReadiness: answers(MAIN_READINESS),
    })),
    extend('../lib/install-identity', () => ({
      getInstallId: answers('install-1'),
    })),
    extend('../services/org-project-private-memory-reconcile', () => ({
      reconcileOrgProjectPrivateMemory: async (
        ...args: unknown[]
      ): Promise<void> => {
        await reconciled(...args);
      },
    })),
  ];

  let kept = handlers;
  beforeAll(async () => {
    jest.resetModules();
    for (const [path, factory] of MOCKS) jest.doMock(path, factory);
    kept = handlers;
    handlers = new Map();
    connection = await import('../canopy-runtime/electron-daemon-connection');
    writes = await import('../canopy-cloud/cloud-write-tracking');
    const electron = await import('electron');
    Object.assign(electron.BrowserWindow, { fromWebContents: () => ({}) });
    (await import('../plugins/plugin-handlers')).registerPluginHandlers();
    (await import('../skills/skill-handlers')).registerSkillHandlers();
    (await import('../ipc/settings')).registerSettingsHandlers(
      credentialRuntime.settings,
    );
    (await import('../ipc/session-transfer')).registerSessionTransferHandlers(
      () => null,
    );
  });
  afterAll(() => {
    handlers = kept;
    for (const [path] of MOCKS) jest.dontMock(path);
  });
  const clear = (): void => {
    app = fresh();
    imports = freshImports();
    for (const list of [sent, callers, sessions, frames, requests])
      list.length = 0;
    for (const spy of [inMain, linked, unlinked, reconciled]) spy.mockReset();
    for (const spy of [json, conditional, noContent])
      spy.mockReset().mockRejectedValue(new Error('in-process cloud call'));
  };
  beforeEach(clear);
  const ask = async (
    channel: string,
    arg?: unknown,
    event = WINDOW,
  ): Promise<unknown> => {
    const handler = handlers.get(channel);
    if (!handler) throw new Error(`Missing handler ${channel}`);
    return await handler(event, arg);
  };
  const ops = (): string[] => sent.map(([op]) => op.split('.').at(-1) ?? '');
  const pinned = (account = 'acct-1'): object => ({
    _meta: { expectedCloudAccountId: account },
  });

  describe('for shared plugins and skills', () => {
    const REF = {
      type: 'plugin',
      marketplace: { type: 'github', repo: 'acme/plugins' },
      plugin_name: 'alpha',
    };
    const PLUGIN = {
      externalId: 'p1',
      refKey: 'github:acme/plugins::alpha',
      ref: REF,
      name: 'alpha',
      description: null,
      marketplaceOrigin: 'github:acme/plugins',
      shareScope: 'private',
      owner: { type: 'user', id: 'user-1', name: 'Alice' },
      createdBy: { id: 'user-1', name: 'Alice' },
      createdAt: THEN,
      updatedAt: THEN,
    };
    const PUBLIC = {
      externalId: 'pub-1',
      pinnedRefKey: 'main',
      upToDate: true,
      sharePath: '/s/1',
      createdAt: THEN,
      updatedAt: THEN,
    };
    const SKILL = {
      id: 'sk-1',
      owner: { type: 'user', id: 'u1' },
      name: 'review',
      description: 'Review the diff.',
      contentHash: 'h1',
      shareScope: 'organization',
      createdBy: { id: 'u1', name: 'Alice', email: null },
      createdAt: THEN,
      updatedAt: THEN,
      canUpdate: true,
      canDelete: true,
      publicShare: null,
      rawSkill: RAW,
    };
    const SOURCE = 'custom:app/review';
    const CREATE = { sourceSkillId: SOURCE, rawSkill: RAW };
    const UPDATE = { ...CREATE, skillId: 'sk-1' };
    const PAGE = { skills: [SKILL], nextCursor: 'c2' };
    const remote = { remoteId: 'p1' };
    const plugin = { ref: REF, name: 'alpha' };
    const OPS: [op: string, channel: string, arg: unknown, reply: unknown][] = [
      ['plugin.list', PLUGINS_CHANNELS.SHARED_LIST, {}, { data: [PLUGIN] }],
      ['plugin.get', PLUGINS_CHANNELS.SHARED_GET, remote, PLUGIN],
      ['plugin.create', PLUGINS_CHANNELS.SHARED_CREATE, plugin, PLUGIN],
      [
        'plugin.update',
        PLUGINS_CHANNELS.SHARED_UPDATE,
        { ...remote, ...plugin },
        PLUGIN,
      ],
      ['plugin.delete', PLUGINS_CHANNELS.SHARED_DELETE, remote, null],
      [
        'plugin.publishToPublic',
        PLUGINS_CHANNELS.SHARED_PUBLIC_PUBLISH,
        'p1',
        { publicShare: PUBLIC },
      ],
      [
        'plugin.revokePublic',
        PLUGINS_CHANNELS.SHARED_PUBLIC_REVOKE,
        'p1',
        null,
      ],
      [
        'skill.list',
        SKILLS_CHANNELS.SHARED_LIST,
        { limit: 5 },
        { page: PAGE, etag: null },
      ],
      ['skill.get', SKILLS_CHANNELS.SHARED_GET, 'sk-1', SKILL],
      ['skill.create', SKILLS_CHANNELS.SHARED_CREATE, CREATE, SKILL],
      ['skill.update', SKILLS_CHANNELS.SHARED_UPDATE, UPDATE, SKILL],
      [
        'skill.delete',
        SKILLS_CHANNELS.SHARED_DELETE,
        { skillId: 'sk-1' },
        null,
      ],
      [
        'skill.publishToPublic',
        SKILLS_CHANNELS.SHARED_PUBLISH_PUBLIC,
        'sk-1',
        { publicShare: PUBLIC },
      ],
      [
        'skill.revokePublic',
        SKILLS_CHANNELS.SHARED_REVOKE_PUBLIC,
        'sk-1',
        null,
      ],
    ];
    const isRead = (op: string): boolean => /\.(list|get)$/.test(op);
    let mayHaveWritten = false;
    const outcome = async (
      channel: string,
      arg: unknown,
      event = WINDOW,
    ): Promise<string> => {
      const tracked = writes.trackCloudWrites(() => ask(channel, arg, event));
      const answer = await tracked.result.then(
        (value) => JSON.stringify(value) ?? 'done',
        String,
      );
      mayHaveWritten = tracked.writeSent();
      return answer;
    };
    const expectOutage = (op: string, answer: string): void => {
      expect({ op, answer }).toEqual({
        op,
        answer: matching(
          /background service is unavailable|"kind":"connection"/,
        ),
      });
      if (/\.(create|update)$/.test(op)) {
        expect(answer).toContain('"commitState":"not-committed"');
        expect(answer).toContain('"retryable":true');
      }
    };
    const requestsFromMain = (): unknown[] => [
      ...inMain.mock.calls.filter(([what]) => what === 'request'),
      ...[json, conditional, noContent].flatMap(({ mock }) => mock.calls),
      ...requests,
    ];

    it.each<[string, () => void]>([
      ['it is latched off', (): void => void (app.latched = true)],
      ['its host is down', (): void => void (app.hostDown = true)],
      ['its connection is down', (): void => void (app.down = true)],
      [
        'its lease lapsed',
        (): void => void (app.reply = () => Promise.reject(LAPSED)),
      ],
    ])(
      'and refuses a window, doing nothing itself, when %s',
      async (_case, arrange) => {
        for (const platform of ['darwin', 'linux', 'win32'] as const)
          for (const [op, channel, arg] of OPS) {
            clear();
            arrange();
            app.platform = platform;
            expectOutage(op, await outcome(channel, arg));
            expect({ op, mayHaveWritten }).toEqual({
              op,
              mayHaveWritten: false,
            });
            expect(requestsFromMain()).toEqual([]);
            if (sent.length === 0 && !/^skill.(create|update)$/.test(op))
              expect(inMain).not.toHaveBeenCalledWith('capability');
          }
      },
    );

    it('but works without it for Remote Control, a call with no window, or when it cannot serve this app, and deletes nothing for a call with no window', async () => {
      const declines = (kind: Payload['kind'], reason: string) => (): void => {
        app.reply = (op): Promise<unknown> =>
          Promise.reject(
            refusal(kind, {
              code: `core.${op.split('.').slice(1, -1).join('.')}.${reason}`,
            }),
          );
      };
      const down = (): void => void (app.down = true);
      const cases: [string, object, () => void][] = [
        ['Remote Control', REMOTE, down],
        [
          'another account',
          WINDOW,
          declines('failed_precondition', 'accountMismatch'),
        ],
        [
          'no host',
          WINDOW,
          declines('capability_unavailable', 'hostUnattached'),
        ],
        ['signed out', WINDOW, (): void => void (app.account = null)],
        [
          'another data root',
          WINDOW,
          (): void => void (app.dataRoot = '/elsewhere'),
        ],
        ['not offered', WINDOW, (): void => void (app.offers = () => false)],
      ];
      for (const [name, event, arrange] of cases)
        for (const [op, channel, arg] of OPS) {
          clear();
          arrange();
          await outcome(channel, arg, event);
          const main: unknown = expect.arrayContaining([['request']]);
          expect({ name, op, main: inMain.mock.calls }).toEqual({
            name,
            op,
            main,
          });
        }
      for (const [op, channel, arg] of OPS.slice(0, 7)) {
        clear();
        down();
        const answer = await outcome(channel, arg, {});
        if (op === 'plugin.delete') {
          expect(answer).toContain('TypeError');
          expect(requestsFromMain()).toEqual([]);
        } else expect(inMain).toHaveBeenCalledWith('request');
      }
    });

    it('under the signed-in account with only the grant the call needs, once the Cloud supports sharing', async () => {
      for (const [op, channel, arg, reply] of OPS) {
        clear();
        app.reply = answers(reply);
        const answer = await outcome(channel, arg);
        const succeeded: unknown = expect.not.stringMatching(
          /"(success|ok)":false|Error/,
        );
        expect({ op, answer }).toEqual({ op, answer: succeeded });
        if (reply) expect(answer).toMatch(/"(p1|sk-1|pub-1)"/);
        if (op === 'skill.list') expect(JSON.parse(answer)).toEqual(PAGE);
        expect({ op, mayHaveWritten }).toEqual({
          op,
          mayHaveWritten: !isRead(op),
        });
        const [family, name] = op.split('.');
        const access = isRead(op) ? 'read' : 'write';
        expect(sent).toMatchObject([
          [`core.catalog.${family}.shared.${name}`, pinned()],
        ]);
        expect(callers).toMatchObject([
          {
            clientInstanceId: `electron-main:${family}-shared-${access}`,
            grants: [`core.catalog.${family}.shared.${access}`],
          },
        ]);
        expect(requestsFromMain()).toEqual([]);
        clear();
        app.capable = false;
        expect(await outcome(channel, arg)).toMatch(
          /unsupported|"commitState":"not-committed"/,
        );
        expect(sent).toEqual([]);
      }
    });

    it('and never sends a write again that may have arrived, nor trusts a read whose session ended', async () => {
      for (const [op, channel, arg] of OPS) {
        clear();
        app.reply = (): Promise<unknown> => {
          if (isRead(op)) endSessions(lost());
          return Promise.reject(new Error('socket reset'));
        };
        const answer = await outcome(channel, arg);
        if (isRead(op)) expectOutage(op, answer);
        else expect(answer).toMatch(/socket reset|"ok":false/);
        expect({ op, mayHaveWritten }).toEqual({
          op,
          mayHaveWritten: !isRead(op),
        });
        expect(sent).toHaveLength(1);
        expect(requestsFromMain()).toEqual([]);
      }
    });

    it('without answering a window from a Remote Control list still under way', async () => {
      Object.assign(app, { lanes: true, down: true });
      const release = Promise.withResolvers<void>();
      conditional.mockImplementation(async () => {
        await release.promise;
        return { status: 'fresh', etag: null, body: { data: [PLUGIN] } };
      });
      const list = PLUGINS_CHANNELS.SHARED_LIST;
      const [remoteList, windowList] = [ask(list, {}, REMOTE), ask(list, {})];
      expect(await windowList).toMatchObject({ success: false, error: OUTAGE });
      release.resolve();
      expect(await remoteList).toMatchObject({ success: true });
    });

    it('and writes nothing when it cannot first check access to the shared plugin or skill', async () => {
      app.lanes = true;
      app.reply = (op): Promise<unknown> =>
        op.endsWith('.get') ? Promise.reject(LAPSED) : Promise.resolve({});
      expect(
        await ask(PLUGINS_CHANNELS.SHARED_UPDATE, { ...remote, ...plugin }),
      ).toMatchObject({
        success: false,
        error: OUTAGE,
        failure: {
          kind: 'connection',
          stage: 'access',
          commitState: 'not-committed',
        },
      });
      expect([ops(), requestsFromMain()]).toEqual([['get'], []]);

      const unshare = (event: object): Promise<string> =>
        outcome(SKILLS_CHANNELS.SHARED_DELETE, { skillId: 'sk-1' }, event);
      const arrange = (more: Partial<App>): void => {
        clear();
        Object.assign(app, { lanes: true, ...more });
        json.mockResolvedValue(SKILL);
        noContent.mockResolvedValue(undefined);
      };
      const drops = (): Promise<void> => {
        if (callers.at(-1)?.clientInstanceId.endsWith('read'))
          endSessions(lost());
        return Promise.resolve();
      };
      for (const more of [
        { down: 'read', reply: (): Promise<never> => Promise.reject(LAPSED) },
        { down: 'read', connecting: drops },
      ] as const) {
        arrange(more);
        await unshare(REMOTE);
        expect(noContent.mock.calls).toEqual([
          [
            expect.stringMatching(/\/skills\/sk-1$/),
            expect.objectContaining({ method: 'DELETE' }),
          ],
        ]);
        arrange(more);
        expect(await unshare(WINDOW)).toContain(OUTAGE);
        expect([sent, noContent.mock.calls]).toEqual([[], []]);
      }
      for (const event of [REMOTE, WINDOW]) {
        arrange({
          reply: (): Promise<unknown> => {
            endSessions(connection.electronDaemonRefusal());
            return Promise.resolve(SKILL);
          },
        });
        expect(await unshare(event)).toContain(
          'Desktop daemon is not accepting this call now.',
        );
        expect([ops(), noContent.mock.calls]).toEqual([['get'], []]);
      }
    });

    it('to share exactly the skill the person checked, and links the local copy only once it is shared', async () => {
      app.reply = answers(SKILL);
      const shared = { ok: true, value: SKILL };
      const create = {
        ...CREATE,
        expectedSourceSha256: createHash('sha256').update(RAW).digest('hex'),
        shareScope: 'organization',
        organizationId: ORG_A,
        committedPackageUploadId: 'up-1',
        expectedAudience: 'organization',
      };
      expect(
        await ask(SKILLS_CHANNELS.SHARED_CREATE, { ...create, teamId: 't-1' }),
      ).toEqual(shared);
      const fence = {
        expectedContentHash: 'h0',
        expectedCurrentPackageDigest: null,
      };
      expect(
        await ask(SKILLS_CHANNELS.SHARED_UPDATE, {
          ...UPDATE,
          ...fence,
          preservePackage: false,
        }),
      ).toEqual(shared);
      const { sourceSkillId, expectedSourceSha256, ...body } = create;
      expect([sourceSkillId, expectedSourceSha256.length]).toEqual([
        SOURCE,
        64,
      ]);
      expect(sent.map(([, params]) => params)).toEqual([
        { ...body, ...pinned() },
        { skillId: 'sk-1', rawSkill: RAW, ...fence, ...pinned() },
      ]);
      expect(linked.mock.calls.map(([id, link]) => [id, link])).toEqual(
        Array(2).fill([
          SOURCE,
          {
            accountId: 'acct-1',
            remoteId: 'sk-1',
            contentHash: 'h1',
            shareScope: 'organization',
            sharedAt: THEN,
          },
        ]),
      );
      clear();
      app.reply = answers(SKILL);
      expect(
        await ask(SKILLS_CHANNELS.SHARED_CREATE, {
          ...CREATE,
          shareScope: 'private',
          expectedAudience: 'private',
        }),
      ).toMatchObject({
        ok: false,
        failure: { httpStatus: 409, serverCode: 'audience_changed' },
      });
      expect(linked).not.toHaveBeenCalled();
      clear();
      app.down = true;
      json.mockResolvedValue(SKILL);
      for (const [channel, arg] of [
        [SKILLS_CHANNELS.SHARED_CREATE, { ...CREATE, shareScope: 'private' }],
        [SKILLS_CHANNELS.SHARED_UPDATE, UPDATE],
      ] as const) {
        expect(await ask(channel, arg, REMOTE)).toEqual(shared);
        expect(json.mock.calls.at(-1)?.[1]).toMatchObject({
          credentialContext: { account: { id: 'acct-1' } },
        });
      }
      clear();
      app.lanes = true;
      app.reply = answers(SKILL);
      json.mockResolvedValue(SKILL);
      expect(
        await ask(SKILLS_CHANNELS.SHARED_UPDATE, {
          ...UPDATE,
          rawSkill: 'caller bytes',
        }),
      ).toEqual(shared);
      expect(sent).toMatchObject([
        [
          'core.catalog.skill.shared.update',
          { skillId: 'sk-1', rawSkill: RAW },
        ],
      ]);
      expect(linked).toHaveBeenCalledTimes(1);
    });

    it('and shares or links nothing for another account, a secret in the skill, or an incomplete answer', async () => {
      const secret = `gh${'p'}_${'Q'.repeat(30)}`;
      const other = { credentialAccount: 'acct-2' };
      const leaks = { rawSkill: `Use ${secret}.\n` };
      const incomplete = { ...SKILL, rawSkill: undefined };
      const cases: [Partial<App>, object, object, string, number][] = [
        [other, WINDOW, {}, 'authentication', 0],
        [{ ...other, offers: () => false }, WINDOW, {}, 'authentication', 0],
        [{ ...other, down: true }, REMOTE, {}, 'authentication', 0],
        [{}, WINDOW, { sourceSkillId: undefined, ...leaks }, 'unavailable', 0],
        [{ reply: answers(incomplete) }, WINDOW, {}, 'unknown', 1],
      ];
      for (const [more, event, request, kind, count] of cases)
        for (const [channel, arg] of [
          [SKILLS_CHANNELS.SHARED_CREATE, { ...CREATE, shareScope: 'private' }],
          [SKILLS_CHANNELS.SHARED_UPDATE, UPDATE],
        ] as const) {
          clear();
          Object.assign(app, { reply: answers(SKILL), ...more });
          const result = await ask(channel, { ...arg, ...request }, event);
          expect(result).toMatchObject({
            ok: false,
            failure: {
              kind,
              stage: count ? 'publish' : 'access',
              commitState: count ? 'unknown' : 'not-committed',
            },
          });
          expect(JSON.stringify(result)).not.toContain(secret);
          expect(sent).toHaveLength(count);
          expect(json).not.toHaveBeenCalled();
          expect(linked).not.toHaveBeenCalled();
        }
    });

    it('checking access before each change, and showing installed copies and a missing skill', async () => {
      app.lanes = true;
      app.reply = (op): Promise<unknown> =>
        Promise.resolve(
          op.endsWith('.list')
            ? { page: PAGE, etag: '"e2"' }
            : op.endsWith('.get')
              ? SKILL
              : { publicShare: PUBLIC },
        );
      expect(
        await ask(SKILLS_CHANNELS.SHARED_LIST, { createdBy: 'me' }),
      ).toEqual(PAGE);
      expect(sent[0]?.[1]).toEqual({
        createdBy: 'me',
        shareScope: 'private',
        ifNoneMatch: '"e1"',
        ...pinned(),
      });
      expect(await ask(SKILLS_CHANNELS.SHARED_GET, 'sk-1')).toEqual({
        ...SKILL,
        installedCopyIds: ['a', 'b'],
      });
      expect(await ask(SKILLS_CHANNELS.SHARED_PUBLISH_PUBLIC, 'sk-1')).toEqual(
        PUBLIC,
      );
      await ask(SKILLS_CHANNELS.SHARED_REVOKE_PUBLIC, 'sk-1');
      await ask(SKILLS_CHANNELS.SHARED_DELETE, { skillId: 'sk-1' });
      expect(unlinked).toHaveBeenCalledWith('sk-1');
      expect(ops().slice(2)).toEqual(
        ['publishToPublic', 'revokePublic', 'delete'].flatMap((op) => [
          'get',
          op,
        ]),
      );
      app.reply = (): Promise<unknown> =>
        Promise.reject(
          refusal('not_found', {
            code: 'core.catalog.skill.shared.notFound',
            message: 'Skill not found',
            details: { httpStatus: 404, validatedServerError: true },
          }),
        );
      const missing = await failed(ask(SKILLS_CHANNELS.SHARED_GET, 'sk-1'));
      expect(String(missing)).toContain('Skill not found');
      expect(missing).toMatchObject({ code: 'http-error', status: 404 });
    });
  });

  describe('to read installed skills', () => {
    const DEPS = { dependencies: [{ kind: 'mcp', name: 'linear' }] };
    const COMMAND = {
      serverId: 'srv-1',
      transport: 'command',
      connectionStatus: 'unknown',
      reachability: 'unknown',
      configs: [{ configId: 'c1', authStatus: 'unsupported' }],
    };
    const file = (
      over = {},
    ): {
      entryId: string;
      content: string;
      binary: boolean;
      truncated: boolean;
    } => ({
      entryId: 'e',
      content: 'from the service',
      binary: false,
      truncated: false,
      ...over,
    });
    const serve =
      (mcp: object = COMMAND, content: object = file()): Reply =>
      (op) =>
        Promise.resolve(
          op.endsWith('publisher.list')
            ? { skills: [publisherSkill('Listed')] }
            : op.endsWith('file.read')
              ? content
              : { readiness: READINESS, mcpStatuses: [mcp] },
        );
    const listed = (name: string): object[] => [
      {
        ...publisherSkill(name),
        installedSkillName: 'mine',
        installedPackageDigest: 'sha256:d',
      },
    ];
    const readAll = async (event = WINDOW): Promise<unknown[]> => [
      await ask(SKILLS_CHANNELS.MARKETPLACE_LIST, undefined, event),
      await ask(SKILLS_CHANNELS.READ_RAW, 'mine', event),
      await ask(SKILLS_CHANNELS.DEPENDENCY_READINESS, DEPS, event),
    ];

    it('in the selected organization’s context, and reads them itself only for Remote Control or when declined', async () => {
      const skill = { sourceId: 'custom:app', skillName: 'mine' };
      for (const lanes of [false, true]) {
        clear();
        Object.assign(app, { lanes, reply: serve() });
        expect(await readAll()).toEqual([
          listed('Listed'),
          'from the service',
          READINESS,
        ]);
        expect(sent.map(([op, params]) => [op, params])).toEqual([
          ['core.catalog.skill.publisher.list', {}],
          [
            'core.catalog.skill.file.read',
            {
              skill,
              filePath: 'SKILL.md',
              ...(lanes && { expectedContext: CONTEXT }),
            },
          ],
          ['core.catalog.skill.dependencyReadiness.get', DEPS],
        ]);
      }
      const own = [listed('From main'), RAW, MAIN_READINESS];
      clear();
      app.reply = (): Promise<unknown> =>
        Promise.reject(
          refusal('unavailable', {
            code: 'core.catalog.skillsUnavailable',
            details: { reason: 'read_failed' },
          }),
        );
      expect(await readAll()).toEqual(own);
      clear();
      expect(await readAll(REMOTE)).toEqual(own);
      expect(sent).toEqual([]);
      app.down = true;
      for (const [channel, arg] of [
        [SKILLS_CHANNELS.MARKETPLACE_LIST, undefined],
        [SKILLS_CHANNELS.READ_RAW, 'mine'],
        [SKILLS_CHANNELS.DEPENDENCY_READINESS, DEPS],
      ] as const)
        await expect(ask(channel, arg)).rejects.toThrow(
          'Skills cannot be read right now.',
        );
    });

    it('but keeps unusual names, binary files and its own MCP connections to itself', async () => {
      app.reply = serve();
      await failed(ask(SKILLS_CHANNELS.READ_RAW, '../escape'));
      expect(await ask(SKILLS_CHANNELS.READ_RAW, 'github:x/y')).toBe(RAW);
      expect(sent).toEqual([]);
      app.reply = serve(COMMAND, file({ content: '', binary: true }));
      expect(await ask(SKILLS_CHANNELS.READ_RAW, 'mine')).toBe(RAW);
      const readiness = (): Promise<unknown> =>
        ask(SKILLS_CHANNELS.DEPENDENCY_READINESS, DEPS);
      app.accountMcp = true;
      sent.length = 0;
      expect(await readiness()).toEqual(MAIN_READINESS);
      expect(sent).toEqual([]);
      app.accountMcp = false;
      for (const mcp of [
        { ...COMMAND, handler: 'account' },
        {
          ...COMMAND,
          transport: 'http',
          handler: 'canopy',
          configs: [{ configId: 'c1', authStatus: 'not_connected' }],
        },
      ]) {
        app.reply = serve(mcp);
        expect(await readiness()).toEqual(MAIN_READINESS);
      }
      await expect(
        ask(SKILLS_CHANNELS.DEPENDENCY_READINESS, { dependencies: 1 }),
      ).rejects.toThrow('Invalid skill dependency readiness request');
    });
  });

  describe('for organization projects', () => {
    it('and shows the last list it was sent while the service is gone', async () => {
      const { createOrgProjectCatalogService: open } =
        await import('../services/org-project-catalog-service');
      const catalog: MainOrgProjectCatalogService = open();
      await catalog.initialize();
      expect(sent).toEqual([
        ['core.orgProject.catalog.events', { installId: 'install-1' }],
      ]);
      expect(catalog.peek(ORG)).toBeNull();
      const seen: unknown[] = [];
      catalog.subscribe(() => {
        seen.push(catalog.peek(ORG)?.revision);
      });
      const emit = async (snapshot: object | null): Promise<void> => {
        frames.push({ snapshot });
        wake();
        await manyTurns();
      };
      await emit(snapshotOf([]));
      expect(seen).toEqual(['r1']);
      expect(reconciled).toHaveBeenCalledWith(snapshotOf([]));
      app.reply = (): Promise<unknown> =>
        Promise.reject(new Error('daemon gone'));
      expect(await catalog.list(ORG)).toMatchObject({
        revision: 'r1',
        stale: true,
        error: 'offline',
      });
      await emit(null);
      expect(catalog.peek(ORG)).toBeNull();
      catalog.dispose();
    });

    it('and neither invents links nor accepts a folder without it', async () => {
      const links: typeof RelationshipService =
        await import('../services/org-project-relationship-service');
      const folders: typeof FolderInspection =
        await import('../lib/org-member-folder-inspection');
      const found = { status: 'resolved', links: [LINK] };
      app.reply = answers({ status: 'ineligible' });
      expect(await links.listOrgProjectRelationships()).toEqual({
        status: 'resolved',
        links: [],
      });
      app.reply = answers(found);
      expect(await links.resolveOrgProjectRelationships(ORG_A)).toEqual(found);
      expect(await links.hasPersonalOrgProjectRelationship(PROJECT_ID)).toBe(
        true,
      );
      expect(sent.map(([, params]) => params)).toEqual([
        {},
        { organizationId: ORG_A },
        { includeDismissed: true },
      ]);
      const inspect = (): Promise<unknown> =>
        folders.inspectOrgMemberFolderInDaemon(ORG_A, '/work/folder');
      app.reply = answers({ kind: 'cowork' });
      expect(await inspect()).toEqual({ kind: 'cowork' });
      expect(sent.at(-1)?.slice(0, 2)).toEqual([
        'core.orgProject.folder.inspect',
        { organizationId: ORG_A, path: '/work/folder' },
      ]);
      expect(callers.at(-1)?.grants).toEqual([
        'core.orgProject.folderInspection.read',
      ]);

      app.reply = (): Promise<unknown> =>
        Promise.reject(new Error('daemon gone'));
      expect(await links.listOrgProjectRelationships()).toEqual({
        status: 'unknown',
        reason: 'catalog-unavailable',
      });
      await expect(
        links.decideOrgProjectRelationship({ ...LINK, decision: 'dismiss' }),
      ).rejects.toThrow('Project not available');
      const unreadable = { kind: 'refused', reason: 'unreadable' };
      expect(await inspect()).toEqual(unreadable);
      folders.resetOrgMemberFolderInspectorForTests();
      callers.length = 0;
      app.latched = true;
      expect(await inspect()).toEqual(unreadable);
      expect(callers).toEqual([]);
    });
  });

  describe('which ways to sign in there are', () => {
    const OPTIONS = {
      version: 1,
      providers: ['github', 'google'],
      emailPassword: true,
      signUpClosed: false,
    };
    const MAIN = { ...OPTIONS, providers: ['sso-server'] };
    const direct = { kind: 'direct', options: OPTIONS };
    const legacyLogin = { kind: 'legacy' };
    const METHODS = 'core.integration.cloudAccount.signInMethods.get';
    const cloudFetch = jest.fn<
      ReturnType<typeof fetch>,
      Parameters<typeof fetch>
    >();
    const answer = (status: number, body: unknown = OPTIONS): Response =>
      new Response(JSON.stringify(body), { status });
    const stalls: typeof fetch = (_url, init) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () =>
          reject(new Error('timeout')),
        ),
      );
    const methods = (): Promise<unknown> =>
      ask(IPC_CHANNELS.settingsCanopyCloudSignInMethods);
    let dispatch: (signal?: AbortSignal, granted?: boolean) => Promise<unknown>;
    const serve = async (baseUrl: string | null): Promise<void> => {
      const { dispatcher } = await cloudAccountDaemon({
        cloud: baseUrl ? { ...endpoint, baseUrl } : null,
        cloudFetch,
      });
      app.reply = (op, params, caller): Promise<unknown> =>
        dispatcher.query(op, params, { caller });
      dispatch = (signal, granted = true): Promise<unknown> =>
        dispatcher.query(
          METHODS,
          {},
          {
            caller: granted
              ? desktopCaller('core.integration.read')
              : desktopCaller(),
            ...(signal && { signal }),
          },
        );
    };
    const onFakeTimers = async (run: () => Promise<void>): Promise<void> => {
      jest.useFakeTimers();
      try {
        await run();
      } finally {
        jest.useRealTimers();
      }
    };
    const pass = (ms: number): Promise<void> =>
      jest.advanceTimersByTimeAsync(ms);
    beforeEach(async () => {
      app.domain = {};
      cloudFetch.mockReset();
      signInOptions = (): Response => Response.json(MAIN);
      await serve(BASE);
    });

    it('from the Cloud’s own answer, trying once more, and else the browser login', async () => {
      const offline = new Error('offline');
      const endless = (): Response =>
        new Response(new ReadableStream(), { status: 503 });
      const extra = { ...OPTIONS, providers: ['github', 'bogus', 'google'] };
      const cases: [(Response | Error)[], object][] = [
        [[answer(200, extra)], direct],
        [[answer(404)], legacyLogin],
        [[answer(503), answer(200)], direct],
        [[endless(), answer(200)], direct],
        [[offline, offline], legacyLogin],
        [[answer(200, { version: 2 })], legacyLogin],
        [[answer(200, { ...OPTIONS, pad: 'x'.repeat(70_000) })], legacyLogin],
      ];
      for (const [replies, expected] of cases) {
        cloudFetch.mockReset();
        for (const reply of replies)
          if (reply instanceof Error) cloudFetch.mockRejectedValueOnce(reply);
          else cloudFetch.mockResolvedValueOnce(reply);
        expect(await methods()).toEqual(expected);
        expect(cloudFetch).toHaveBeenCalledTimes(replies.length);
      }
      const signal: unknown = expect.any(AbortSignal);
      expect(cloudFetch.mock.calls[0]).toEqual([
        `${BASE}/api/v1/desktop-auth/options`,
        {
          headers: { Accept: 'application/json' },
          redirect: 'error',
          signal,
        },
      ]);
      expect(callers[0]?.grants).toEqual(['core.integration.read']);
      expect(requests).toEqual([]);
      cloudFetch.mockReset();
      await serve(null);
      expect(await dispatch()).toEqual(legacyLogin);
      expect(cloudFetch).not.toHaveBeenCalled();
    });

    it('giving each try 10 seconds, and starting afresh afterwards', () =>
      onFakeTimers(async () => {
        const stalledBody: typeof fetch = (_url, init) =>
          Promise.resolve(
            new Response(
              new ReadableStream({
                start: (body): void =>
                  init?.signal?.addEventListener('abort', () =>
                    body.error(new Error('timeout')),
                  ),
              }),
            ),
          );
        for (const [second, expected] of [
          [(): Promise<Response> => Promise.resolve(answer(200)), direct],
          [stalls, legacyLogin],
        ] as const)
          for (const first of [stalls, stalledBody]) {
            cloudFetch
              .mockReset()
              .mockImplementationOnce(first)
              .mockImplementationOnce(second);
            const reading = methods();
            await pass(9_999);
            expect(cloudFetch).toHaveBeenCalledTimes(1);
            await pass(1);
            expect(cloudFetch).toHaveBeenCalledTimes(2);
            await pass(10_000);
            expect(await reading).toEqual(expected);
          }
        cloudFetch.mockReset().mockResolvedValue(answer(200));
        expect(await methods()).toEqual(direct);
      }));

    it('itself only when the service was built for another Cloud, and never when the service just fails', async () => {
      const baseUrl = (): Promise<unknown> =>
        ask(IPC_CHANNELS.settingsGetCanopyCloudBaseUrl);
      const main = { kind: 'direct', options: MAIN };
      for (const other of ['https://other.example.test', null]) {
        await serve(other);
        expect(await methods()).toEqual(main);
        expect(await baseUrl()).toBe(BASE);
      }
      await serve(BASE);
      app.domain = null;
      expect(await methods()).toEqual(main);
      expect(cloudFetch).not.toHaveBeenCalled();
      const { getCanopyCloudBaseUrlInDaemon } =
        await import('../canopy-cloud/daemon-cloud-endpoint-route');
      expect(getCanopyCloudBaseUrlInDaemon(() => null)).toBeNull();
      const failures: Partial<App>[] = [
        { offers: () => false },
        { offers: (op) => op !== METHODS },
        { reply: () => Promise.reject(new Error('permission_denied')) },
        { down: true },
        { latched: true },
      ];
      for (const failure of failures) {
        clear();
        app.domain = {};
        await serve(BASE);
        Object.assign(app, failure);
        expect(await methods()).toEqual(legacyLogin);
        expect(await baseUrl()).toBe(BASE);
        expect(requests).toEqual([]);
      }
      clear();
      app.domain = {};
      await serve(BASE);
      app.reply = (): Promise<unknown> => new Promise(() => undefined);
      expect(await baseUrl()).toBe(BASE);
    });

    it('with one request for everyone waiting, up to 32, whoever stops waiting', async () => {
      let answerCloud = (): void => undefined;
      cloudFetch.mockImplementation(
        () =>
          new Promise((resolve) => {
            answerCloud = (): void =>
              resolve(new Response(`\uFEFF${JSON.stringify(OPTIONS)}`));
          }),
      );
      const starter = new AbortController();
      const dropped = failed(dispatch(starter.signal));
      const waiting = Array.from({ length: 31 }, () => dispatch());
      await settle();
      expect(await dispatch()).toEqual(legacyLogin);
      starter.abort();
      expect(await dropped).toMatchObject({ payload: { kind: 'cancelled' } });
      waiting.push(dispatch());
      await settle();
      answerCloud();
      for (const read of waiting) expect(await read).toEqual(direct);
      expect(cloudFetch).toHaveBeenCalledTimes(1);
      cloudFetch.mockClear();
      await expect(dispatch(undefined, false)).rejects.toMatchObject({
        payload: { kind: 'permission_denied' },
      });
      expect(cloudFetch).not.toHaveBeenCalled();
    });

    it('within 25 seconds however slow the service is, one read at a time', () =>
      onFakeTimers(async () => {
        const served = app.reply;
        let release = (): void => undefined;
        app.connecting = (): Promise<void> =>
          new Promise((resolve) => {
            setTimeout(resolve, 20_000);
          });
        app.reply = (op, params, caller): Promise<unknown> =>
          op === METHODS
            ? new Promise((_resolve, reject) => {
                release = (): void => reject(new Error('late'));
              })
            : served(op, params, caller);
        let done = false;
        const first = methods().finally(() => {
          done = true;
        });
        await pass(24_999);
        expect(done).toBe(false);
        await pass(1);
        expect(await first).toEqual(legacyLogin);
        expect(await methods()).toEqual(legacyLogin);
        expect(callers).toHaveLength(1);
        release();
        await pass(0);
        app.reply = served;
        cloudFetch.mockResolvedValue(answer(200));
        const again = methods();
        await pass(20_000);
        expect(await again).toEqual(direct);
        expect(callers).toHaveLength(2);
      }));
  });

  describe('for chats saved in the Cloud', () => {
    const { list: LIST, remove: DELETE } = {
      list: 'core.chat.transfer.list',
      remove: 'core.chat.transfer.delete',
    } as const;
    const IMPORT = 'core.chat.transfer.import';
    const deleted = answers({ deleted: true });
    const signInAgain = refusal('unauthenticated', {
      message: 'Sign in to transfer chat sessions.',
    });
    const inDoubt = {
      kind: 'unavailable',
      retry: { kind: 'same_idempotency_key' },
    } as const;
    let remove: (
      transferId: string,
      key: string,
      more?: { principalId?: string; account?: string; signal?: AbortSignal },
    ) => Promise<unknown>;
    const importMocks: [string, () => object][] = [
      extend('../services/chat-state-construction-gate', () => ({
        isChatStateConstructionAdmitted: (): boolean => false,
      })),
      [
        '../services/session-chat-scope-reads',
        (): object => ({
          readSessionChatScope: (): Promise<object> =>
            Promise.resolve({ tabsFile: imports.saved }),
        }),
      ],
      [
        '../lib/sidebar-items',
        (): object => ({
          readAllSidebarItems: (): Promise<object> =>
            Promise.resolve({ items: [imports.project] }),
        }),
      ],
      extend('../lib/window-send', () => ({
        sendToWindowDetailed: (
          _window: unknown,
          ...event: unknown[]
        ): { delivered: boolean } => {
          imports.shown.push(event);
          return { delivered: true };
        },
      })),
      [
        '../lib/main-window-focus',
        (): object => ({
          getMainWindow: (): null => null,
        }),
      ],
      extend('../lib/main-process-logging', () => ({
        logMainProcessWarn: (...line: unknown[]): void => {
          imports.warnings.push(line);
        },
      })),
      [
        '../lib/project-worktree-runtime',
        (): object => ({
          startProjectWorktreePostCreateSetup: (
            setup: object,
          ): Promise<never> => {
            imports.setups.push(setup);
            return new Promise(() => undefined);
          },
        }),
      ],
      [
        '../lib/workspace-worktree-runtime',
        (): object => ({
          startWorkspaceWorktreePostCreateSetup: (): Promise<void> => nothing(),
        }),
      ],
      [
        '../lib/workspace-lifecycle-host',
        (): object => ({
          withUnannouncedWorktreeCreate: (
            create: () => Promise<unknown>,
          ): Promise<unknown> => create(),
          announceWorkspaceChange: (id: string): void => {
            imports.steps.push(`announced ${id}`);
          },
        }),
      ],
      [
        '../lib/worktree-service',
        (): object => ({
          archiveMultiRepoWorktree: (removal: object): Promise<object> => {
            imports.steps.push(removal);
            return Promise.resolve({});
          },
        }),
      ],
      [
        '../lib/failed-automation-worktree',
        (): object => ({
          readWorktreeStart: answers({ expectedCreatedAt: THEN }),
        }),
      ],
    ];
    let importAs: (key: string, more?: object) => Promise<unknown>;
    let beforeDispatch = (): void => undefined;
    let create = (): Promise<unknown> => Promise.resolve();
    afterAll(() => {
      for (const [path] of importMocks) jest.dontMock(path);
    });
    beforeAll(async () => {
      for (const [path, factory] of importMocks) jest.doMock(path, factory);
      const { createCoreChatTransferAdapter } =
        await import('../canopy-runtime/core-chat-transfer-adapter');
      const adapter = createCoreChatTransferAdapter();
      const dispatcher = createCanopyDispatcher({
        profile: 'core',
        definitions: {
          queries: { [LIST]: CORE_CHAT_TRANSFER_QUERY_DEFINITIONS[LIST] },
          instructions: CORE_CHAT_TRANSFER_INSTRUCTION_DEFINITIONS,
          streams: {},
        },
        handlers: {
          queries: { [LIST]: adapter.queries[LIST] },
          instructions: adapter.instructions,
          streams: {},
        },
      });
      runtime = {
        query: dispatcher.query.bind(dispatcher),
        instruction: (
          ...args: Parameters<typeof dispatcher.instruction>
        ): Promise<unknown> => {
          const [op, params] = args;
          if (String(op) === 'core.worktree.create') {
            imports.creates.push(params);
            return create();
          }
          beforeDispatch();
          return dispatcher.instruction(...args);
        },
      };
      importAs = (idempotencyKey, more = {}): Promise<unknown> =>
        dispatcher.instruction(
          IMPORT,
          {
            transferId: 'exp-1',
            workspaceId: 'space',
            ...more,
            _meta: { idempotencyKey },
          },
          {
            caller: desktopCaller('core.chat.write'),
            metadata: { idempotencyKey },
          },
        );
      remove = (
        transferId,
        idempotencyKey,
        more = {},
      ): Promise<{ deleted: true }> =>
        dispatcher.instruction(
          DELETE,
          { transferId, _meta: { idempotencyKey } },
          {
            caller: {
              ...desktopCaller('core.chat.write'),
              ...(more.principalId && { principalId: more.principalId }),
            },
            metadata: {
              idempotencyKey,
              ...(more.account && { expectedCloudAccountId: more.account }),
            },
            ...(more.signal && { signal: more.signal }),
          },
        );
    });
    const start = (more: Partial<App> = {}): void => {
      app = Object.assign(fresh(), {
        platform: 'linux',
        reply: deleted,
        domain: {
          admissionIdentity: () => Promise.resolve(app.admitted),
          admissionRefused: () => false,
        },
        ...more,
      });
    };
    const other = { account: 'acct-2', admitted: 'acct-2' };
    beforeEach(() => {
      start();
      beforeDispatch = (): void => undefined;
      create = answers({ worktreeId: 'made', status: 'completed' });
    });
    const list = (request: object = {}): Promise<unknown> =>
      ask(IPC_CHANNELS.chatSessionCloudExportList, request);
    const removeHere = (exportId: string): Promise<unknown> =>
      ask(IPC_CHANNELS.chatSessionCloudExportDelete, { exportId });
    const refuses = async (
      call: Promise<unknown>,
      payload: object,
    ): Promise<void> => {
      expect(await failed(call)).toMatchObject({ payload });
    };
    const keys = (): (string | undefined)[] =>
      sent.map(
        ([, params]) =>
          /"idempotencyKey":"(chat-transfer-delete:[0-9a-f]{64})"/.exec(
            JSON.stringify(params),
          )?.[1],
      );

    it('and lists them for the signed-in account only', async () => {
      const saved = {
        title: 'T',
        workspaceName: 'W',
        workspaceType: 'single-repo',
        repos: [],
        sizeBytes: 1,
        createdAt: THEN,
        updatedAt: THEN,
      };
      app.reply = answers({
        transfers: [{ transferId: 'exp-1', ...saved }],
        nextCursor: 'c2',
      });
      expect(await list({ q: 'a', cursor: 'c1', limit: 5 })).toEqual({
        data: [{ id: 'exp-1', ...saved }],
        nextCursor: 'c2',
      });
      expect(sent).toMatchObject([
        [
          LIST,
          { query: 'a', cursor: 'c1', limit: 5 },
          { expectedCloudAccountId: 'acct-1' },
        ],
      ]);
      expect(callers).toMatchObject([
        {
          clientInstanceId: 'electron-main:chat-transfer',
          grants: ['core.chat.read'],
        },
      ]);
      const empty = { transfers: [], nextCursor: null };
      const changed = { kind: 'failed_precondition' };
      for (const [change, result, payload] of [
        [{ account: 'acct-2' }, empty, changed],
        [{ account: 'acct-2' }, signInAgain, changed],
        [{ key: 'key-2' }, signInAgain, changed],
        [{}, signInAgain, { kind: 'unauthenticated' }],
      ] as const) {
        start({
          reply: () => {
            Object.assign(app, change);
            return result === signInAgain
              ? Promise.reject(signInAgain)
              : Promise.resolve(result);
          },
        });
        await refuses(list(), payload);
      }
    });

    it('and asks nothing when it cannot tell whose chats they are, keeping the service’s own refusals', async () => {
      const cases: [Partial<App>, string][] = [
        [{ platform: null }, 'unavailable'],
        [{ latched: true }, 'unavailable'],
        [{ account: null }, 'unauthenticated'],
        [{ guest: true }, 'unauthenticated'],
        [{ cold: true, guest: true }, 'unauthenticated'],
        [{ dataRoot: join(tmpdir(), 'elsewhere') }, 'unavailable'],
        [{ admitted: 'acct-2' }, 'failed_precondition'],
        [{ admitted: undefined }, 'unavailable'],
      ];
      for (const [state, kind] of cases) {
        start(state);
        await refuses(list(), { kind });
      }
      for (const [state, kind] of [
        [{ cold: true, coldRead: 'unreadable' }, 'unavailable'],
        [{ cold: true, coldRead: 'reject' }, 'unavailable'],
        [{ cold: true, account: null }, 'unauthenticated'],
        [{ cold: true, guest: true }, 'unauthenticated'],
      ] as const) {
        start(state);
        await refuses(removeHere('exp-1'), { kind });
      }
      expect(sent).toEqual([]);
      for (const [error, payload] of [
        [refusal('permission_denied'), { kind: 'permission_denied' }],
        [
          refusal('unavailable', { retry: { kind: 'same_request' } }),
          { kind: 'unavailable', retry: { kind: 'same_request' } },
        ],
        [new Error('socket closed'), { kind: 'unavailable' }],
      ] as const) {
        start({ reply: () => Promise.reject(error) });
        await refuses(list(), payload);
      }
    });

    it('and deletes one under a key that stays the same per person, account and chat', async () => {
      await removeHere('exp-1');
      expect(sent).toMatchObject([
        [
          DELETE,
          { transferId: 'exp-1', _meta: { idempotencyKey: keys()[0] } },
          { expectedCloudAccountId: 'acct-1', idempotencyKey: keys()[0] },
        ],
      ]);
      expect(callers).toMatchObject([{ grants: ['core.chat.write'] }]);
      app.cold = true;
      await removeHere('exp-1');
      app.cold = false;
      await removeHere('exp-2');
      beforeDispatch = (): void => {
        Object.assign(app, other);
      };
      await refuses(removeHere('exp-1'), { kind: 'failed_precondition' });
      expect(sent).toHaveLength(3);
      beforeDispatch = (): void => undefined;
      await removeHere('exp-1');
      expect(sent.at(-1)?.[2]).toMatchObject({
        expectedCloudAccountId: 'acct-2',
      });
      const [first, again, another, switched] = keys();
      expect(first).toBeDefined();
      expect(again).toBe(first);
      expect(new Set([first, another, switched]).size).toBe(3);
      start();
      sent.length = 0;
      await remove('exp-1', 'k1');
      await remove('exp-1', 'k1', { account: 'acct-1' });
      await remove('exp-1', 'k1', { principalId: 'someone-else' });
      const [mine, same, theirs] = keys();
      expect(same).toBe(mine);
      expect(theirs).not.toBe(mine);
      await refuses(remove('exp-1', 'k1', { account: 'acct-2' }), {
        kind: 'failed_precondition',
      });
      await refuses(remove('exp-4', 'k4', { signal: AbortSignal.abort() }), {
        kind: 'cancelled',
      });
      expect(sent).toHaveLength(3);
    });

    it('and says a delete may have happened only when its answer was lost, so it can be sent again', async () => {
      const doubtful = refusal('unavailable', { retry: inDoubt.retry });
      for (const [error, change] of [
        [doubtful, {}],
        [new Error('socket closed'), {}],
        [doubtful, { key: 'key-2' }],
        [doubtful, { account: 'acct-2' }],
      ] as const) {
        sent.length = 0;
        start({
          reply: () => {
            Object.assign(app, change);
            return Promise.reject(error);
          },
        });
        await refuses(remove('exp-1', 'k1'), inDoubt);
        start();
        expect(await remove('exp-1', 'k1')).toEqual({ deleted: true });
        expect(sent).toHaveLength(2);
        const [first, retry] = keys();
        expect(first).toBeDefined();
        expect(retry).toBe(first);
        expect(sent[1][1]).toEqual(sent[0][1]);
      }
      const unsent = jest
        .spyOn(connection, 'isElectronDaemonPreForwardRefusal')
        .mockReturnValue(true);
      try {
        start({ reply: () => Promise.reject(refusal('unavailable')) });
        await refuses(remove('exp-1', 'k1'), {
          kind: 'unavailable',
          retry: { kind: 'never' },
        });
      } finally {
        unsent.mockRestore();
      }
    });

    it('and saves, checks, imports and discards one for that account only, and never without the service', async () => {
      const saved = { workspaceId: 'space', exportId: 'exp-1' };
      for (const [channel, op, request] of [
        [
          IPC_CHANNELS.chatSessionExport,
          'core.chat.transfer.export',
          { projectId: 'space', worktreeId: 'task', chatId: 'chat' },
        ],
        [
          IPC_CHANNELS.chatSessionImportInspect,
          'core.chat.transfer.import.inspect',
          saved,
        ],
        [
          IPC_CHANNELS.chatSessionImport,
          IMPORT,
          { ...saved, installMissing: true },
        ],
        [
          IPC_CHANNELS.chatSessionImportDiscard,
          'core.chat.transfer.import.discard',
          { exportId: 'exp-1' },
        ],
      ] as const) {
        sent.length = 0;
        start({
          platform: 'win32',
          reply: () => Promise.reject(refusal('permission_denied')),
        });
        const failure = async (): Promise<unknown> => {
          const error = await failed(ask(channel, request));
          return error instanceof Error && error.message;
        };
        expect(await failure()).toBe('declined');
        expect(sent).toMatchObject([
          [op, {}, { expectedCloudAccountId: 'acct-1' }],
        ]);
        app.admitted = 'acct-2';
        expect(await failure()).toBe(
          'The signed-in account changed. Try again.',
        );
        app.admitted = 'acct-1';
        app.latched = true;
        expect(await failure()).toBe(OUTAGE);
        expect(sent).toHaveLength(1);
      }
    });

    const importedInto = (worktreeId: string, chatId: string): object => {
      imports.saved = {
        revision: 7,
        tabs: [{ id: chatId, messages: [], transcriptLoaded: false }],
      };
      return {
        projectId: 'space',
        worktreeId,
        chatId,
        warnings: [],
        stagingRetained: false,
        revision: 7,
      };
    };

    it('and shows an imported chat once, without waiting for the set-up of its worktree', async () => {
      app.reply = answers(importedInto('task', 'chat-1'));
      for (let time = 0; time < 2; time += 1)
        await expect(
          ask(IPC_CHANNELS.chatSessionImport, {
            workspaceId: 'space',
            exportId: 'exp-1',
          }),
        ).resolves.toMatchObject({ chatId: 'chat-1' });
      expect(imports.shown).toMatchObject([
        [
          IPC_CHANNELS.chatSessionImported,
          {
            projectId: 'space',
            worktreeId: 'task',
            chatId: 'chat-1',
            activateTab: true,
            tab: { id: 'chat-1', messages: [], transcriptLoaded: false },
          },
        ],
      ]);
      expect(imports.setups).toMatchObject([
        { projectId: 'space', worktreeId: 'task' },
      ]);
      expect(imports.warnings).toEqual([]);
    });

    describe('into a worktree the app must create itself', () => {
      const code = 'core.chat.transfer.failed';
      const answering = (
        second: () => Promise<unknown>,
        existingBranch?: string,
      ): void => {
        imports.project = {
          id: 'space',
          type: 'multi-repo',
          repos: [{ id: 'app' }, { id: 'lib' }],
        };
        app.reply = (_op, params): Promise<unknown> => {
          if (JSON.stringify(params).includes('"worktreeId":"made"')) {
            imports.steps.push('sent');
            return second();
          }
          return Promise.reject(
            refusal('capability_unavailable', {
              code,
              details: {
                reason: 'desktop-destination-required',
                ...(existingBranch && { existingBranch }),
                warnings: ['Origin could not be refreshed.'],
              },
            }),
          );
        };
      };
      const removed = (deleteBranch: boolean): object => ({
        archiveTrigger: 'import',
        sourceAdmission: 'untouched',
        workspaceId: 'space',
        worktreeId: 'made',
        expectedCreatedAt: THEN,
        allowMissingRow: true,
        retainAsArchivedContainer: false,
        deleteBranch,
      });
      const refused = refusal('failed_precondition', { code });
      const used = refusal('failed_precondition', {
        code,
        details: { reason: 'destination-in-use' },
      });

      it.each<[string, Error, string | undefined, object[], object]>([
        [
          'removes it with its new branch when the import is refused',
          refused,
          undefined,
          [removed(true)],
          { message: 'declined' },
        ],
        [
          'removes it but keeps a branch it reused when the import is refused',
          refused,
          'feature/both',
          [removed(false)],
          { message: 'declined' },
        ],
        [
          'keeps it when somebody used it before the import reached it',
          used,
          undefined,
          [],
          { message: 'declined' },
        ],
        [
          'keeps it when the answer is lost',
          new Error('socket closed'),
          undefined,
          [],
          inDoubt,
        ],
        [
          'keeps it when the service stops before it answers',
          refusal('cancelled'),
          undefined,
          [],
          inDoubt,
        ],
      ])('%s', async (_what, error, branch, removals, payload) => {
        answering(() => Promise.reject(error), branch);
        await refuses(importAs('one'), payload);
        expect(imports.steps).toEqual(['sent', ...removals, 'announced space']);
      });

      it('finds it again when the import is sent again after a lost answer', async () => {
        answering(() => Promise.reject(new Error('socket closed')));
        await refuses(importAs('one'), inDoubt);
        answering(answers(importedInto('made', 'chat-2')));
        await expect(importAs('one')).resolves.toMatchObject({
          worktreeId: 'made',
          warnings: ['Origin could not be refreshed.'],
        });
        expect(imports.creates).toHaveLength(2);
        expect(imports.creates[1]).toEqual(imports.creates[0]);
        expect(imports.shown).toHaveLength(1);
      });

      it('never shows the password in a Git failure, and lets no caller name a worktree', async () => {
        answering(answers(importedInto('made', 'chat-3')));
        create = (): Promise<never> =>
          Promise.reject(
            new Error('fatal: https://user:example-password@example.org'),
          );
        const error = await failed(importAs('one'));
        expect(error).toMatchObject({
          payload: {
            message: 'The worktree for this session could not be created.',
          },
        });
        expect(error).not.toHaveProperty('runtimeCause.message');
        expect(JSON.stringify([error, imports.warnings])).not.toContain(
          'example-password',
        );
        await refuses(importAs('two', { worktreeId: 'someone-elses' }), {
          kind: 'invalid_argument',
        });
        expect(sent).toHaveLength(1);
      });
    });
  });
});

registerWorkspaceContextAccountSuite();
registerBackgroundMemorySuite();
registerMemorySyncAccountSuite(handlers);
