import type * as CoreClientNodeModule from '@canopy/core-client/node';
import type * as ElectronDaemonHostModule from '../../canopy-runtime/electron-daemon-host';
import type * as MainProcessLoggingModule from '../../lib/main-process-logging';

type Attach = Parameters<
  typeof CoreClientNodeModule.attachOrStartCanopyDaemon
>[0]['attach'];

const mockService = {
  attach: jest.fn<Promise<unknown>, [Attach, AbortSignal]>(),
  host: jest.fn<Promise<unknown>, []>(),
  warn: jest.fn<void, unknown[]>(),
};

jest.mock('@canopy/core-client/node', () => ({
  ...jest.requireActual<typeof CoreClientNodeModule>(
    '@canopy/core-client/node',
  ),
  attachOrStartCanopyDaemon: async (options: {
    attach: Attach;
    signal: AbortSignal;
  }): Promise<unknown> => ({
    started: false,
    value: await mockService.attach(options.attach, options.signal),
  }),
}));
jest.mock('../../canopy-runtime/electron-daemon-host', () => ({
  ...jest.requireActual<typeof ElectronDaemonHostModule>(
    '../../canopy-runtime/electron-daemon-host',
  ),
  createElectronDaemonHost: (): Promise<unknown> => mockService.host(),
}));
jest.mock('../../lib/w5-flip-gate', () => ({
  isW5DaemonFlipCompiled: (): boolean => false,
}));
jest.mock('../../lib/main-process-logging', () => ({
  ...jest.requireActual<typeof MainProcessLoggingModule>(
    '../../lib/main-process-logging',
  ),
  logMainProcessWarn: (...args: unknown[]): void => mockService.warn(...args),
}));

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CanopyClientError } from '@canopy/core-client';
import { mcpOAuthTokenLegacyPaths } from '@canopy/core-runtime/node/mcp-oauth';
import {
  createFakeSecretProtection,
  type FakeSecretProtection,
} from '@canopy/core-runtime/platform/testing';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import type { VaultMcpOAuthSubject } from '@canopy/protocol/canopy-core';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../../core-daemon/src/daemon';
import { disposeElectronDaemonConnections } from '../../canopy-runtime/electron-daemon-access';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../../canopy-runtime/electron-daemon-host';
import {
  clearMcpOAuthTokenInDaemon,
  completeMcpSignInInDaemon,
  startMcpSignInInDaemon,
} from '../../lib/daemon-mcp-server-route';
import {
  readMcpOAuthAuthStatusForDefinition,
  setMcpOAuthFactsChangedListener,
  type McpOAuthFactsChange,
} from '../oauth-facts-cache';

const EVENTS = 'core.integration.mcpOAuth.events';
const NOW = '2026-12-01T00:00:00.000Z';
const posix = process.platform === 'win32' ? describe.skip : describe;

type Declared = Extract<VaultMcpOAuthSubject, { kind: 'declared' }>;

async function until(
  done: () => boolean | Promise<boolean>,
  what: string,
): Promise<void> {
  for (let left = 500; left > 0; left -= 1) {
    if (await done()) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

posix('live MCP sign-in status from the background service', () => {
  const ownerSecret = randomBytes(32);
  const clients = new Set<ElectronDaemonClient>();
  const changes: McpOAuthFactsChange[] = [];
  const inherited = {
    data: process.env.CANOPY_DATA_DIR,
    secure: process.env.CANOPY_SECURE_DATA_DIR,
  };
  let root: string;
  let dataRoot: string;
  let keys: FakeSecretProtection;
  let daemon: RunningCanopyDaemon | undefined;
  let provider: Server;
  let origin: string;
  let offersEvents: boolean;

  const startService = async (): Promise<void> => {
    daemon = await startCanopyDaemon({
      dataRoot,
      runtimeMode: 'dev',
      buildVersion: getDesktopInstrumentationConfig().appVersion ?? 'test',
      brandId: 'canopy',
      secureDataRoot: join(root, 'secure'),
      coworkManagedDirName: '.canopy',
      environment: process.env,
      ownerSecret,
      secretProtectionFor: () => keys.port,
      githubCredentialIdentity: { brandId: 'canopy', build: 'development' },
      legacyMcpOAuthTokenPaths: mcpOAuthTokenLegacyPaths({
        dataRoot,
        environment: {},
      }),
    });
  };
  const stopService = async (): Promise<void> => {
    const stopping = daemon;
    daemon = undefined;
    await stopping?.stop('test');
  };

  const connect = async (
    signal?: AbortSignal,
  ): Promise<ElectronDaemonClient> => {
    if (!daemon)
      throw new CanopyClientError({
        kind: 'unavailable',
        message: 'The background service is not running.',
        retry: { kind: 'same_request' },
      });
    const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
    const { connectCanopyClient } = jest.requireActual<
      typeof CoreClientNodeModule
    >('@canopy/core-client/node');
    const client = await connectCanopyClient({
      endpoint: {
        kind: 'socket',
        path: daemon.descriptor.endpoint.path,
        auth: {
          secret: await readFile(daemon.descriptor.tokenRef, 'utf8'),
          dataRootHash,
        },
      },
      ...(signal && { signal }),
      clientName: 'desktop',
      clientVersion: 'test',
      definitions: ELECTRON_DAEMON_DEFINITIONS,
      desktopPeerProof: (connectionId) =>
        createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
    });
    clients.add(client);
    if (offersEvents) return client;
    const { manifest } = client;
    const older = {
      ...manifest,
      has: (...[kind, name]: Parameters<typeof manifest.has>): boolean =>
        name !== EVENTS && manifest.has(kind, name),
    };
    return new Proxy(client, {
      get: (target, key): unknown => {
        if (key === 'manifest') return older;
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  const server = (id: string): Declared => ({
    kind: 'declared',
    definition: {
      id,
      name: 'Local server',
      description: '',
      type: 'http',
      url: `${origin}/mcp`,
      oauth: {
        clientId: 'client',
        authorizationUrl: `${origin}/authorize`,
        tokenUrl: `${origin}/token`,
      },
      createdAt: NOW,
      updatedAt: NOW,
    },
    config: {
      id: 'c'.repeat(32),
      name: 'Default',
      description: '',
      enabled: true,
      envVars: {},
      extraArgs: [],
      extraHeaders: {},
      createdAt: NOW,
      updatedAt: NOW,
    },
  });
  const status = async ({ definition, config }: Declared): Promise<string> =>
    (await readMcpOAuthAuthStatusForDefinition(definition, config)).status;
  const signIn = async (subject: Declared): Promise<void> => {
    const started = await startMcpSignInInDaemon(
      { subject, proxyPort: 4321 },
      randomUUID(),
    );
    if (started.status !== 'started') throw new Error('No sign-in started');
    await expect(
      completeMcpSignInInDaemon({
        flowId: started.flowId,
        callback: { code: 'code' },
      }),
    ).resolves.toMatchObject({ success: true });
  };
  const changed = (id: string): boolean =>
    changes.some(({ serverIds }) => serverIds.includes(id));
  const resynced = (): boolean => changes.some(({ resync }) => resync);
  const refusals = (): unknown[] =>
    mockService.warn.mock.calls
      .map(([, details]) => details)
      .filter((details) => {
        const text = JSON.stringify(details ?? null);
        return (
          text.includes(EVENTS) && text.includes('operation_not_advertised')
        );
      });
  const signOutElsewhere = async ({
    definition,
    config,
  }: Declared): Promise<void> => {
    const other = await connect();
    await other.instruction('core.client.lease.acquire', {
      clientInstanceId: `desktop:${randomUUID()}`,
      interfaceKind: 'desktop',
      label: 'Another client',
      interactive: false,
      foreground: false,
      renewalIntervalMs: 15_000,
      _meta: { idempotencyKey: randomUUID() },
    });
    await other.instruction('core.integration.mcpOAuth.token.clear', {
      serverId: definition.id,
      configId: config.id,
    });
  };

  beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'mcp-live-')));
    dataRoot = join(root, 'data');
    await mkdir(dataRoot, { mode: 0o700 });
    process.env.CANOPY_DATA_DIR = dataRoot;
    process.env.CANOPY_SECURE_DATA_DIR = join(root, 'secure');
    keys = createFakeSecretProtection({ backend: 'macos_keychain' });
    provider = createServer((request, response) => {
      request.resume();
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          access_token: 'access',
          refresh_token: 'refresh',
          token_type: 'Bearer',
          expires_in: 3600,
        }),
      );
    });
    provider.listen(0, '127.0.0.1');
    await once(provider, 'listening');
    const address = provider.address();
    if (address === null || typeof address === 'string')
      throw new Error('The sign-in server has no port.');
    origin = `http://127.0.0.1:${address.port}`;
    offersEvents = false;
    await startService();
    const { authorityId } = (await connect()).identity;
    mockService.host.mockImplementation(() =>
      Promise.resolve({
        authorityId,
        canonicalDataRoot: dataRoot,
        launch: { ports: { supervisor: {} } },
        connect: ({ signal }: { signal?: AbortSignal }) => connect(signal),
        dispose: () => Promise.resolve(),
        owner: { hasSpawned: () => false },
      }),
    );
    mockService.attach.mockImplementation((attach, signal) => {
      if (!daemon) return connect();
      const { path } = daemon.descriptor.endpoint;
      return attach(
        { kind: 'socket', path, auth: { secret: '', dataRootHash: '' } },
        { timeoutMs: 10_000, signal },
      );
    });
  }, 60_000);

  beforeEach(() => {
    changes.length = 0;
    setMcpOAuthFactsChangedListener((change) => changes.push(change));
  });

  afterAll(async () => {
    setMcpOAuthFactsChangedListener(null);
    await disposeElectronDaemonConnections();
    for (const client of clients) await client.close();
    await stopService();
    provider.close();
    if (inherited.data === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = inherited.data;
    if (inherited.secure === undefined)
      delete process.env.CANOPY_SECURE_DATA_DIR;
    else process.env.CANOPY_SECURE_DATA_DIR = inherited.secure;
    await rm(root, { recursive: true, force: true });
  }, 60_000);

  it('keeps sign-in and status reads working with a service that has no live updates', async () => {
    const subject = server('a'.repeat(32));
    expect(await status(subject)).toBe('not_connected');
    await until(() => refusals().length > 0, 'the refused open');
    await signIn(subject);
    expect(await status(subject)).toBe('connected');
    await clearMcpOAuthTokenInDaemon(subject.definition.id, subject.config.id);
    expect(await status(subject)).toBe('not_connected');
    expect(changes).toEqual([]);
  }, 60_000);

  it('hears a sign-in and a sign-out as they happen', async () => {
    offersEvents = true;
    await stopService();
    mockService.warn.mockClear();
    await startService();
    const subject = server('b'.repeat(32));
    await until(async () => {
      await status(subject);
      return resynced() || refusals().length > 0;
    }, 'the live updates to open');
    expect(refusals()).toEqual([]);

    expect(await status(subject)).toBe('not_connected');
    await signIn(subject);
    expect(await status(subject)).toBe('connected');
    await until(() => changed(subject.definition.id), 'the sign-in');

    changes.length = 0;
    await signOutElsewhere(subject);
    await until(() => changed(subject.definition.id), 'the sign-out');
    expect(await status(subject)).toBe('not_connected');
  }, 60_000);

  it('hears changes again after the service restarts, with nothing else asking', async () => {
    const subject = server('d'.repeat(32));
    await signIn(subject);
    expect(await status(subject)).toBe('connected');

    await stopService();
    changes.length = 0;
    await startService();
    await until(resynced, 'the resync after the restart');

    changes.length = 0;
    await signOutElsewhere(subject);
    await until(() => changed(subject.definition.id), 'the sign-out');
    expect(await status(subject)).toBe('not_connected');
  }, 60_000);
});
