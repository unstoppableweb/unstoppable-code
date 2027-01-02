import type { LookupAddress } from 'node:dns';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { sanitizeRemoteUrl } from '../../lib/plan-share-repos';
import { createWorkspace } from '../../lib/workspace-creation';
import { installPluginForPrincipal } from '../../plugins/remote-install-source-gate';
import {
  CONTROLLER_REMOTE_URL_PROJECTIONS,
  CONTROLLER_SENT_BACK_URL_CHANNELS,
  controllerCredentialFreeGitUrl,
  controllerCredentialFreeText,
  controllerCredentialFreeUrl,
  controllerCredentialParts,
  projectControllerPush,
  projectControllerResult,
} from '../host/controller-remote-urls';
import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import { RemoteUploadStore } from '../host/uploads';
import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-protocol';
import { RpcPeer } from '../transport/rpc-peer';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, openControlSession } from './session-pair';
import type { IPCResult } from '@canopy/pipeline-interop/stored-pipelines';
import type { PluginInfo } from '@canopy/protocol';

jest.mock('../../observability', () => ({
  getObservabilityService: (): { recordAppDiagnostic: () => undefined } => ({
    recordAppDiagnostic: (): undefined => undefined,
  }),
}));
jest.mock('node:dns/promises', () => ({
  lookup: (): Promise<LookupAddress[]> =>
    Promise.resolve([{ address: '140.82.112.3', family: 4 }]),
}));

const SECRET = /sek[A-D]/;
const DIRTY =
  'https://user:sekA@example.invalid/org/repo.git?private_token=sekB&ref=main&key=sekC#sekD';
const CLEAN = 'https://example.invalid/org/repo.git?ref=main';
const SCP = 'sekA@example.invalid:org/repo.git';
const SCP_CLEAN = 'example.invalid:org/repo.git';
const LOCAL = [
  '/Users/someone/origins/private.git',
  'file:///Users/someone/origins/private.git',
];

const CUT_SHORT = [
  'https://user:sekA:123/sekB@sekC?ref=sekD@example.invalid/x',
  'https://sekA:1234/sekB@sekC/x',
  'https://user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
  'https://user:sekA\\sekB@sekC?ref=sekD@example.invalid/x',
  'https://user:sekA?sekB@sekC#sekD@example.invalid/x',
  'ssh://user:sekA/sekB@sekC/sekD@example.invalid/x',
  '//user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordedFields(): Array<[string, string[]]> {
  const file: unknown = JSON.parse(
    readFileSync(join(__dirname, '..', 'remote-url-fields.json'), 'utf8'),
  );
  const projected = isRecord(file) ? file.projected : undefined;
  if (!isRecord(projected)) throw new Error('No projected fields recorded.');
  return Object.entries(projected).map(([channel, fields]) => [
    channel,
    Array.isArray(fields) ? fields.map(String) : [],
  ]);
}

const PUSHES: readonly string[] = [
  IPC_CHANNELS.workspaceReferenceRepoStatusEvent,
  IPC_CHANNELS.cloneJobsChanged,
  IPC_CHANNELS.resourceMonitorSnapshot,
  IPC_CHANNELS.modelRegistryUpdated,
];

function payload(channel: string, fields: string[], url: string): unknown {
  const selection = { name: 'r', path: '/r', origin: { kind: 'network', url } };
  const repos = [{ name: 'r', remoteUrl: url }];
  const jobs = [{ id: 'job', remoteUrl: url === CLEAN ? '' : url }];
  const server = {
    server: {
      definition: { url, oauth: { authorizationUrl: url, tokenUrl: url } },
    },
  };
  const own: Record<string, unknown> = {
    [IPC_CHANNELS.repoAddLocal]: selection,
    [IPC_CHANNELS.repoBrowse]: selection,
    [IPC_CHANNELS.repoGetRemoteUrl]: { remoteUrl: url },
    [IPC_CHANNELS.workspaceReferenceRepoStatusEvent]: {
      status: { healthy: true, remoteUrl: url },
    },
    [IPC_CHANNELS.workspaceReadSettingsData]: {
      referenceRepoStatus: { healthy: true, remoteUrl: url },
      repos: [{ manifestUrl: url }],
      startPage: { kind: 'url', url },
    },
    [IPC_CHANNELS.cloneJobsList]: jobs,
    [IPC_CHANNELS.cloneJobsChanged]: jobs,
    [IPC_CHANNELS.chatSessionCloudExportList]: { data: [{ repos }] },
    [IPC_CHANNELS.chatSessionImportInspect]: {
      manifestSummary: { repos },
      workspaceSummary: { repos },
      missingRepos: repos,
    },
    [MCP_SERVER_CHANNELS.LOAD_SERVER]: server,
    [MCP_SERVER_CHANNELS.SAVE_SERVER]: server,
    [MCP_SERVER_CHANNELS.START_ACCOUNT]: {
      authorizationUrl: url === CLEAN ? url.replace('?ref=main', '') : url,
    },
  };
  if (channel in own) return own[channel];
  const startPage = CONTROLLER_SENT_BACK_URL_CHANNELS.includes(channel);
  const values = Object.fromEntries(
    fields
      .filter((field) => !startPage || field !== 'url')
      .map((field) => [field, url]),
  );
  const plugin = fields.includes('sourceUrl');
  const page = startPage ? { startPage: { kind: 'url', url } } : {};
  return {
    ...values,
    ...page,
    ...(plugin ? { externalSource: url } : {}),
    note: 'unchanged',
    entries: [
      { ...values, ...page, ...(plugin ? { externalSource: { url } } : {}) },
    ],
  };
}

const project = (channel: string, value: unknown): unknown =>
  PUSHES.includes(channel)
    ? projectControllerPush(channel, [value])[0]
    : projectControllerResult(channel, value);

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
});

async function pairedHost(
  kind: 'desktop' | 'mobile' = 'desktop',
  invoke?: HostBridge['invoke'],
): Promise<{
  pushes: unknown[];
  push: (channel: string, args: unknown[]) => Promise<void>;
  read: (
    channel: string,
    result: unknown,
    args?: unknown[],
  ) => Promise<unknown>;
}> {
  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const version = {
    protocolVersion: REMOTE_PROTOCOL_VERSION,
    appVersion: '1.4.0',
  };
  const results: Record<string, unknown> = {};
  const listeners = new Set<(channel: string, args: unknown[]) => void>();
  const session = new RemoteHostSession({
    session: responder,
    kind,
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<HostBridge> =>
      Promise.resolve({
        getChatInterest: () => undefined,
        window: null,
        invoke:
          invoke ?? ((channel) => Promise.resolve(results[channel] ?? null)),
        post: () => undefined,
        onPush: () => (): undefined => undefined,
        onClosed: () => (): undefined => undefined,
        destroy: () => undefined,
      }),
    mainWindowPushes: {
      subscribe: (listener) => {
        listeners.add(listener);
        return (): boolean => listeners.delete(listener);
      },
    },
    uploads: new RemoteUploadStore(join(tmpdir(), 'controller-urls-uploads')),
    readFile: (): Promise<{
      fileName: string;
      sizeBytes: number;
      modifiedAtMs: number;
      bytes: Uint8Array<ArrayBuffer>;
    }> => Promise.reject(new Error('no reads in this test')),
    disposition: (): 'tunnel' => 'tunnel',
    isAuthorized: (): true => true,
    version,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: (): undefined => undefined,
  });
  const pushes: unknown[] = [];
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<unknown> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: (name, event): void => {
      if (name === REMOTE_EVENTS.push) pushes.push(event);
    },
  });
  closers.push(() => {
    controller.close('closed');
    session.rpc.close('closed');
  });
  await controller.request(REMOTE_METHODS.hello, {
    version,
    ...(kind === 'mobile'
      ? { controller: { kind, minVersion: REMOTE_PROTOCOL_VERSION } }
      : {}),
  });
  await session.start();
  return {
    pushes,
    push: async (channel: string, args: unknown[]): Promise<void> => {
      for (const listener of Array.from(listeners)) listener(channel, args);
      for (let turn = 0; turn < 5; turn += 1) await flushRelay();
    },
    read: (
      channel,
      result,
      args = [
        { projectId: 'project', worktreeId: 'worktree', chatId: 'chat-1' },
      ],
    ): Promise<unknown> => {
      results[channel] = result;
      return controller.request(REMOTE_METHODS.invoke, { channel, args });
    },
  };
}

describe('URLs a paired controller receives', () => {
  it('redacts exactly the fields recorded in remote-url-fields.json', () => {
    expect(
      Object.fromEntries(
        Object.entries(CONTROLLER_REMOTE_URL_PROJECTIONS).map(
          ([channel, { fields }]) => [channel, [...fields].sort()],
        ),
      ),
    ).toEqual(Object.fromEntries(recordedFields()));
  });

  it('redacts recorded replies and pushes over the paired session', async () => {
    const PHONE_REQUESTS: Readonly<Record<string, unknown>> = {
      [IPC_CHANNELS.botDecisionsList]: { status: 'all' },
      [IPC_CHANNELS.botDecisionsAnswer]: {
        botId: 'app_advisor',
        decisionId: 'bot_decision_11111111-1111-4111-8111-111111111111',
        expectedRevision: 1,
        requestKey: '22222222-2222-4222-8222-222222222222',
        answer: { kind: 'hold' },
      },
    };
    const desktop = await pairedHost();
    const mobile = await pairedHost('mobile');
    const channels = recordedFields().filter(
      ([channel, fields]) =>
        !channel.startsWith('chat-project:') &&
        channel !== 'start-page:resolve' &&
        channel !== IPC_CHANNELS.botWorkRead &&
        !fields.includes('authorizationUrl') &&
        !fields.includes('remoteUrl'),
    );
    expect(channels.length).toBeGreaterThan(0);
    for (const [channel, fields] of channels) {
      const value = payload(channel, fields, DIRTY);
      const clean = payload(channel, fields, CLEAN);
      if (PUSHES.includes(channel)) {
        const before = desktop.pushes.length;
        await desktop.push(channel, [value, 'second']);
        expect(desktop.pushes.slice(before)).toEqual([
          { channel, args: [clean, 'second'] },
        ]);
      } else {
        const request = PHONE_REQUESTS[channel];
        const host = request ? mobile : desktop;
        expect(
          await host.read(channel, value, request ? [request] : []),
        ).toEqual(clean);
      }
      expect(value).toEqual(payload(channel, fields, DIRTY));
    }
  });

  it('hold no userinfo, fragment or unlisted query value on any channel, while this computer keeps its own copy', () => {
    const sent = recordedFields().map(([channel, fields]) => {
      const value = payload(channel, fields, DIRTY);
      const received = project(channel, value);
      expect(value).toEqual(payload(channel, fields, DIRTY));
      return [channel, received];
    });
    expect(sent).toEqual(
      recordedFields().map(([channel, fields]) => [
        channel,
        payload(channel, fields, CLEAN),
      ]),
    );
  });

  it('hold no piece of a password that a separator cuts short, on any channel', () => {
    const leaks = recordedFields().flatMap(([channel, fields]) =>
      CUT_SHORT.filter((url) =>
        SECRET.test(
          JSON.stringify(project(channel, payload(channel, fields, url))),
        ),
      ).map((url) => `${channel}: ${url}`),
    );
    expect(leaks).toEqual([]);
  });

  it('withhold a local repository path', () => {
    for (const local of LOCAL) {
      const received = (channel: string): unknown =>
        project(channel, payload(channel, [], local));
      const repos = [{ name: 'r' }];
      expect(received(IPC_CHANNELS.repoGetRemoteUrl)).toEqual({
        remoteUrl: null,
      });
      expect(received(IPC_CHANNELS.workspaceReferenceRepoStatusEvent)).toEqual({
        status: { healthy: true },
      });
      expect(received(IPC_CHANNELS.workspaceReadSettingsData)).toMatchObject({
        referenceRepoStatus: { healthy: true },
      });
      expect(received(IPC_CHANNELS.cloneJobsList)).toEqual([
        { id: 'job', remoteUrl: '' },
      ]);
      expect(received(IPC_CHANNELS.chatSessionCloudExportList)).toEqual({
        data: [{ repos }],
      });
      expect(received(IPC_CHANNELS.chatSessionImportInspect)).toEqual({
        manifestSummary: { repos },
        workspaceSummary: { repos },
        missingRepos: repos,
      });
    }
  });

  it('hold no userinfo of an scp-style Git remote, in any form a plugin or repository stores it', () => {
    const plugins = (source: string): unknown => ({
      sourceUrl: source,
      plugins: [
        { externalSource: source },
        { externalSource: { url: source, sha: 'abc' } },
        { facets: { claude: { externalSource: { url: source } } } },
      ],
    });
    const settings = (source: string): unknown => ({
      referenceRepoStatus: { remoteUrl: source },
      repos: [{ manifestUrl: source }],
    });
    for (const [channel, value] of [
      [PLUGINS_CHANNELS.LOAD, plugins],
      [IPC_CHANNELS.workspaceReadSettingsData, settings],
      [
        IPC_CHANNELS.repoGetRemoteUrl,
        (remoteUrl: string): { remoteUrl: string } => ({ remoteUrl }),
      ],
    ] as const)
      expect(project(channel, value(SCP))).toEqual(value(SCP_CLEAN));
  });

  it('are redacted in replies and pushes over the session, whatever object held them', async () => {
    const host = await pairedHost();
    class Holder {
      public readonly url = DIRTY;
    }
    expect(
      await host.read(PLUGINS_CHANNELS.LOAD, {
        holder: new Holder(),
        link: { url: new URL(DIRTY) },
        map: new Map([['entry', { url: DIRTY }]]),
      }),
    ).toEqual({ holder: { url: CLEAN }, link: { url: CLEAN }, map: {} });
    await expect(
      host.read(PLUGINS_CHANNELS.LOAD, { url: DIRTY, size: BigInt(1) }),
    ).rejects.toThrow();
    const channel = IPC_CHANNELS.modelRegistryUpdated;
    await host.push(channel, [{ baseUrl: DIRTY }, 'second']);
    expect(host.pushes).toEqual([
      { channel, args: [{ baseUrl: CLEAN }, 'second'] },
    ]);
  });

  it('refuses to clone from the empty source a controller sees, before any effect', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'controller-urls-')));
    const destinationDir = join(dir, 'code');
    mkdirSync(destinationDir);
    const dataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = join(dir, 'data');
    try {
      await expect(
        createWorkspace({
          source: 'remote',
          variant: { kind: 'remote-clone', remoteUrl: '', destinationDir },
        }),
      ).rejects.toMatchObject({ reason: 'invalid-remote' });
      expect(readdirSync(destinationDir)).toEqual([]);
      expect(existsSync(join(dir, 'data'))).toBe(false);
    } finally {
      if (dataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = dataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('a plugin install from a paired controller', () => {
  const STORED = 'https://github.com/acme/plugin.git?token=sekA';
  const SEEN = 'https://github.com/acme/plugin.git';

  it.each([
    { sends: 'the source it was shown', url: SEEN, clones: [STORED] },
    { sends: 'no source', url: '', clones: [STORED] },
    { sends: 'no source', name: 'unknown', url: '', clones: [] },
    { sends: 'another repository', url: `${SEEN}x`, clones: [] },
    { sends: 'a new credential', url: `${SEEN}?token=new`, clones: [] },
  ])(
    'that sends $sends for plugin $name clones only the stored source: $clones',
    async ({ name = 'p', url, clones }) => {
      const cloned: string[] = [];
      const install = (
        fails: boolean,
        marketplaceId = 'acme',
        pluginName = name,
        sourceUrl = url,
      ): Promise<IPCResult<PluginInfo>> =>
        installPluginForPrincipal(
          {
            remote: true,
            marketplaceId,
            pluginName,
            sourceUrl,
          },
          (_id, _name, source) => {
            cloned.push(source);
            return Promise.resolve(
              fails
                ? {
                    success: false,
                    error: `fatal: unable to access '${source}/': error: 403`,
                  }
                : { success: true },
            );
          },
          (id, plugin) =>
            Promise.resolve(
              id === 'acme' && plugin === 'p' ? STORED : undefined,
            ),
        );
      expect(await install(false)).toMatchObject({
        success: clones.length > 0,
      });
      expect(cloned).toEqual(clones);
      cloned.length = 0;
      const result = (url: string): object => ({
        success: true,
        data: { name: 'p', externalSource: { url } },
      });
      const host = await pairedHost(
        'desktop',
        async (channel, args): Promise<unknown> => {
          if (channel !== PLUGINS_CHANNELS.INSTALL_PLUGIN)
            throw new Error(channel);
          const [id, plugin, source] = args;
          const response = await install(
            false,
            String(id),
            String(plugin),
            String(source),
          );
          return response.success ? result(STORED) : response;
        },
      );
      const installed = await host.read(PLUGINS_CHANNELS.INSTALL_PLUGIN, null, [
        'acme',
        name,
        url,
      ]);
      if (clones.length > 0) expect(installed).toEqual(result(SEEN));
      expect(JSON.stringify(installed)).not.toMatch(SECRET);
      expect(installed).toMatchObject({
        success: clones.length > 0,
      });
      expect(cloned).toEqual(clones);
      const failed = await install(true);
      expect(failed).toMatchObject({ success: false });
      expect(JSON.stringify(failed)).not.toMatch(SECRET);
    },
  );
});

describe('removing credentials from one URL', () => {
  const STRIPS = [controllerCredentialFreeUrl, controllerCredentialFreeGitUrl];

  it('keeps a URL, path or text that holds none as it is', () => {
    for (const value of [
      'https://Example.invalid:8443/a%20b?ref=main',
      'https://example.invalid/@scope/pkg',
      'https://example.invalid/p?ref=a@b',
      'https://example.invalid\\x',
      'http://[::1]:8080/@scope/pkg',
      'https://[fe80::1%25eth0]:8443/x',
      'https://192.0.2.7:8443/x',
      'ssh://[2001:db8::7]/org/repo.git',
      'ssh://git.example.invalid:2222/org/repo.git',
      'ssh://example.invalid\\x',
      '//example.invalid/x',
      '\\\\server\\share\\dir',
      '/Users/someone/origins/private.git',
      '/a@b/c',
      'owner/repo',
      '',
    ])
      expect(controllerCredentialFreeUrl(value)).toBe(value);
  });

  it('removes userinfo, fragments and unlisted query values, and keeps the rest', () => {
    const rows = [
      [
        'https://example.invalid/p?tab=tools&token=a&ref=main&sig=b&page=2',
        'https://example.invalid/p?tab=tools&ref=main&page=2',
      ],
      ['https://example.invalid/p?harmless=1', 'https://example.invalid/p'],
      [
        'https://user:pw@example.invalid/@scope/pkg?ref=a@b#a@b',
        'https://example.invalid/@scope/pkg?ref=a@b',
      ],
      ['https://user:pw@[::1]:8443/x', 'https://[::1]:8443/x'],
      [
        'https://user:pw@example.invalid:8443/x',
        'https://example.invalid:8443/x',
      ],
      ['//user:pw@example.invalid/x', '//example.invalid/x'],
      ['\\\\user:pw@example.invalid/x', '\\\\example.invalid/x'],
      ['///user:pw@example.invalid/x?token=a', '///example.invalid/x'],
    ];
    expect(
      rows.map(([url = '']) => [url, controllerCredentialFreeUrl(url)]),
    ).toEqual(rows);
  });

  it('removes userinfo wherever a browser, curl or Git would read it', () => {
    const rows = [
      ['https://t0ken@example.invalid/x', 'https://example.invalid/x'],
      ['https:///user:pw@example.invalid/x', 'https:///example.invalid/x'],
      ['https:/\\user:pw@example.invalid/x', 'https:/\\example.invalid/x'],
      ['https:\\\\user:pw@example.invalid\\x', 'https:\\\\example.invalid\\x'],
      ['https:user:pw@example.invalid/x', 'https:example.invalid/x'],
      [' https://user:pw@example.invalid/x', 'https://example.invalid/x'],
      ['ht\ttps://user:pw@example.invalid/x', 'https://example.invalid/x'],
      ['https://us\ner:pw@example.invalid/x', 'https://example.invalid/x'],
      ['\u0000https://user:pw@example.invalid/x', 'https://example.invalid/x'],
      [
        'https://example.invalid\\user:pw@other.invalid/x',
        'https://other.invalid/x',
      ],
      ['https:DOMAIN\\user:pw@example.invalid/x', 'https:example.invalid/x'],
      ['ssh://DOMAIN\\user:pw@example.invalid/x', 'ssh://example.invalid/x'],
      ['git+ssh://user:p\\w@example.invalid/x', 'git+ssh://example.invalid/x'],
      ['ssh:\\\\user:pw@example.invalid/x', 'ssh:\\\\example.invalid/x'],
    ];
    for (const strip of STRIPS)
      expect(rows.map(([url = '']) => [url, strip(url)])).toEqual(rows);
  });

  it('removes a password whole when a separator cuts it short', () => {
    for (const userinfo of [
      'user:pa/ss',
      'user:pa\\ss',
      'user:pa?ss',
      'user:pa#ss',
      'user:pa/s@s',
      'user:pa]/ss',
      'user:pa]?ss',
      'user:[pa]/ss',
      'user:pa:123/ss',
      'user:pa:123#ss',
      'me@corp.com:pa/ss',
    ])
      for (const scheme of ['https://', 'http://'])
        for (const strip of STRIPS)
          expect([
            userinfo,
            strip(`${scheme}${userinfo}@example.invalid/x`),
          ]).toEqual([userinfo, `${scheme}example.invalid/x`]);
    for (const url of [
      'ssh://user:pa]/ss@example.invalid/x',
      '//user:pa:123/ss@example.invalid/x',
    ])
      expect(controllerCredentialFreeUrl(url)).toMatch(
        /^(ssh:)?\/\/example\.invalid\/x$/,
      );
  });

  it('gives nothing when it cannot tell where a cut-short password ends', () => {
    const afterCut = ['/', '?', '#', '\\'].flatMap((cut) =>
      ['/p', '?ref=p', '#p'].map(
        (where) => `https://user:p${cut}p@p${where}@example.invalid/x`,
      ),
    );
    for (const url of [
      ...afterCut,
      ...CUT_SHORT,
      'https://user:p/a@b/c@example.invalid/x',
      'https://user:pa/ss@example.invalid/@scope/pkg',
      'https://user:pa/ss@example.invalid/x?ref=a@b',
      'https://user:1234/p@example.invalid/x',
      'https://user:1234?p@example.invalid/x',
      'ssh://user:1234/p@example.invalid/x',
      '//user:1234/p@example.invalid/x',
      'https://user:pw@p:1234/p@example.invalid/x',
      'https://example.invalid:8443/@scope/pkg',
    ])
      for (const strip of STRIPS) expect([url, strip(url)]).toEqual([url, '']);
  });

  it('shows no credential in the container preview', () => {
    for (const url of [
      'https://user:sekA@example.invalid/org/repo.git',
      'https://example.invalid/org/repo.git?access_token=sekA',
      'https://example.invalid/org/repo.git?token=sekA',
    ])
      expect(sanitizeRemoteUrl(url)).toBe(
        'https://example.invalid/org/repo.git',
      );
  });
});

describe('removing a URL’s credentials from text that quotes it', () => {
  it('names every secret part, as written and decoded, and no listed query value', () => {
    const parts = controllerCredentialParts(
      'https://me:pa%40ss@example.invalid/x?ref=main&token=t%2F1&sig=s2#frag3',
    );
    expect(parts).toEqual(
      expect.arrayContaining('me,pa%40ss,pa@ss,t%2F1,t/1,s2,frag3'.split(',')),
    );
    expect(parts).not.toContain('main');
    expect(controllerCredentialParts('https://example.invalid/x')).toEqual([]);
    expect(
      controllerCredentialParts('https://DOMAIN\\user:pw@example.invalid/x'),
    ).toEqual(expect.arrayContaining(['DOMAIN\\user', 'pw']));
    for (const url of [
      'https://user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
      'https://user:sekA/sekB@sekC/sekD@example.invalid/x',
      'ssh://user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
      '//user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
      'https://user:sekA/sekB@sekC?ref=main#sekD@example.invalid/x',
    ])
      expect(controllerCredentialParts(url)).toContain('sekA/sekB');
  });

  it('replaces the URL with the form a controller sees, and strips any other URL', () => {
    const url = 'https://user:pw@example.invalid/a$&b/c.git';
    expect(controllerCredentialFreeText(`cannot access ${url}`, url)).toBe(
      'cannot access https://example.invalid/a$&b/c.git',
    );
    expect(controllerCredentialFreeText(`cannot access ${url}`, '')).toBe(
      'cannot access https://example.invalid/a$&b/c.git',
    );
    expect(controllerCredentialFreeText('clone failed', '')).toBe(
      'clone failed',
    );
    for (const cut of CUT_SHORT)
      expect(
        controllerCredentialFreeText(`cannot access '${cut}'`, cut),
      ).not.toMatch(SECRET);
  });

  it.each(
    ['/', '?', '#']
      .map(
        (cut) => `https://user:sekA:123${cut}sekB@example.invalid/org/repo.git`,
      )
      .concat([
        'ssh://user:sekA:123/sekB@example.invalid/org/repo.git',
        '//user:sekA:123/sekB@example.invalid/org/repo.git',
      ]),
  )('finds and strips a password ending in digits: %s', (url) => {
    expect(
      controllerCredentialParts(url).some((part) => part.includes('sekA')),
    ).toBe(true);
    for (const strip of [
      controllerCredentialFreeUrl,
      controllerCredentialFreeGitUrl,
    ])
      expect(strip(url)).not.toMatch(/sek[A-D]|:123/);
    expect(
      controllerCredentialFreeText(`fatal: unable to access '${url}'`, url),
    ).not.toMatch(/sek[A-D]|:123/);
  });

  it.each([
    'https://user:1234/sekB@example.invalid/x',
    'https://sekA:1234/sekB@example.invalid/x',
    'https://user:1234?sekB@example.invalid/x',
    'https://user:1234#sekB@example.invalid/x',
    'ssh://user:1234/sekB@example.invalid/x',
    '//user:1234/sekB@example.invalid/x',
    'https://user:pw@sekA:1234/sekB@example.invalid/x',
  ])('fails closed on a name and port with an @ after it: %s', (url) => {
    expect(controllerCredentialFreeUrl(url)).toBe('');
    expect(controllerCredentialFreeGitUrl(url)).toBe('');
    expect(
      controllerCredentialFreeText(`fatal: unable to access '${url}'`, url),
    ).not.toMatch(/sek[A-D]|1234/);
  });

  it('redacts a secret quoted alone, percent-encoded in either case or form-decoded', () => {
    const url =
      'https://me%2Fteam:pa%2Bss%2Fword@example.invalid/x?ref=main&token=tok+secret&sig=a+b%2Fc#fr+ag';
    expect(
      controllerCredentialFreeText(
        'me%2fteam, pa%2bss%2fword, pa%2Bss%2Fword, tok secret, tok+secret, a b/c, fr ag rejected on main',
        url,
      ),
    ).toBe(`${'[redacted], '.repeat(6)}[redacted] rejected on main`);
  });
});

describe('every combination of scheme, username and password', () => {
  const SCHEMES = [
    'https://',
    ' https://',
    '\thttp://',
    'wss://',
    'ssh://',
    'git+ssh://',
    '//',
    '\\\\',
    'https:///',
    'https:',
    'https:\\\\',
  ];
  const USERS = ['user', 'me@corp.com', 'DOMAIN\\user', '', 'x-access-token'];
  const PASSWORDS = [
    'sekA',
    'sekA/sekB',
    'sekA\\sekB',
    'sekA?sekB',
    'sekA#sekB',
    'sekA@sekB',
    "sekA'sekB",
    'sekA"sekB',
    'sekA%2FsekB',
    'sekA:sekB',
    'sekA]/sekB',
    'sekA]?sekB',
    'sekA]#sekB',
    '[sekA]/sekB',
    'sekA:123',
    'sekA:123/sekB',
    '1234/sekB',
    '1234?sekB',
    '1234#sekB',
  ];
  const TAILS = [
    'example.invalid/org/repo.git',
    "example.invalid?ref=team's&token=sekC#sekD",
    'example.invalid/@scope/pkg?token=sekC',
    'example.invalid:8443/org/repo.git?ref=a@b&token=sekC#sekD',
    '[::1]:8080/x?ref=main&token=sekC#sekD@example.invalid',
  ];
  const CUT_TAILS = [
    'sekC/sekD@example.invalid/x',
    'sekC?ref=sekD@example.invalid/x',
    'sekC#sekD@example.invalid/x',
  ];

  it('leaves no piece of a secret in the URL', () => {
    const leaks: string[] = [];
    for (const scheme of SCHEMES)
      for (const user of USERS)
        for (const password of PASSWORDS) {
          const cut =
            /[/?#]/.test(password) ||
            (password.includes('\\') && /http|wss/.test(scheme));
          for (const tail of [...TAILS, ...(cut ? CUT_TAILS : [])]) {
            const url = `${scheme}${user}:${password}@${tail}`;
            for (const strip of [
              controllerCredentialFreeUrl,
              controllerCredentialFreeGitUrl,
            ])
              if (SECRET.test(strip(url)))
                leaks.push(`${url} -> ${strip(url)}`);
          }
        }
    expect(leaks.slice(0, 10)).toEqual([]);
  });

  it('leaves no piece of a secret in text that quotes one, in any encoding', () => {
    const parts = [
      ...['sekA', 'sekA+sekB', 'sekA%2BsekB', 'sekA%2fsekB', 'sekA/sekB'],
      ...["sekA'sekB", 'sekA@sekB', 'sekA%20sekB'],
    ];
    const leaks: string[] = [];
    for (const scheme of SCHEMES)
      for (const user of USERS)
        for (const part of parts)
          for (const url of [
            `${scheme}${user}:${part}@example.invalid:8443/x?ref=main`,
            `${scheme}${user}:pw@example.invalid/@scope/x?token=${part}`,
            `${scheme}example.invalid/x#${part}`,
          ]) {
            const plain = [
              decodeURIComponent(part),
              decodeURIComponent(part.replaceAll('+', ' ')),
            ];
            const encoded = [part, ...plain.map(encodeURIComponent)];
            for (const form of [
              ...plain,
              ...encoded,
              ...encoded.map((text) =>
                text.replace(/%../g, (escape) => escape.toLowerCase()),
              ),
            ]) {
              const out = controllerCredentialFreeText(`got ${form} back`, url);
              if (SECRET.test(out)) leaks.push(`${url} quoting ${form}`);
            }
          }
    expect(leaks.slice(0, 10)).toEqual([]);
  });
});

describe('a phone reading a chat over Remote Control', () => {
  const MIB = 1024 * 1024;
  const PHONE_MAX = 12 * MIB;
  const size = (value: unknown): number => serialize(value).byteLength;
  const chat = {
    id: 'chat-1',
    title: 'Fleet',
    turnEnds: { turn: { outcome: 'completed', endedAt: 1 } },
  };
  const state = {
    schemaVersion: 1,
    projectId: 'project',
    worktreeId: 'worktree',
    revision: 7,
    tabsFile: {
      activeTabId: 'chat-1',
      tabs: [
        {
          ...chat,
          inputDelivery: { rows: ['x'.repeat(13 * MIB)] },
          messages: [{ id: 'm', role: 'assistant', timestamp: 1, blocks: [] }],
        },
      ],
    },
    archives: [],
    runtimeByChatId: {},
    queue: [],
  };
  const page = {
    messages: [
      ...Array.from({ length: 40 }, (_, index) => ({
        id: `m${index}`,
        role: 'system',
        timestamp: index,
        blocks: [
          {
            type: 'tool_result',
            toolUseId: `t${index}`,
            toolName: 'Bash',
            output: 'o'.repeat(MIB / 2),
            isError: false,
          },
        ],
      })),
      {
        id: 'report',
        role: 'assistant',
        timestamp: 40,
        blocks: [{ type: 'text', text: 'r'.repeat(3 * MIB) }],
      },
    ],
    totalMessages: 541,
    transcriptRevision: 3,
    before: 500,
  };

  it('opens one larger than it can read at once, with only the fields it uses', async () => {
    const phone = await pairedHost('mobile');
    const reply = await phone.read(IPC_CHANNELS.chatGetState, state);
    expect(size(reply)).toBeLessThan(PHONE_MAX);
    expect(reply).toEqual({
      ...state,
      tabsFile: { activeTabId: 'chat-1', tabs: [chat] },
    });
  });

  it('gets the newest messages of a page that is too large, and where to read the rest', async () => {
    const phone = await pairedHost('mobile');
    const reply = await phone.read(IPC_CHANNELS.chatGetTranscriptPage, page);
    expect(size(reply)).toBeLessThan(PHONE_MAX);
    const kept =
      isRecord(reply) && Array.isArray(reply.messages) ? reply.messages : [];
    const left = page.messages.length - kept.length;
    expect(left).toBeGreaterThan(0);
    expect(left).toBeLessThan(40);
    expect(reply).toEqual({
      ...page,
      before: 500 + left,
      messages: page.messages.slice(left),
    });
  });

  it('gets a shortened output that alone is too large, and where its whole text is kept', async () => {
    const phone = await pairedHost('mobile');
    const result = {
      type: 'tool_result',
      toolUseId: 't',
      toolName: 'Bash',
      output: 'o'.repeat(9 * MIB),
      isError: false,
      fullOutputRef: { version: 1, artifactId: 'a'.repeat(MIB / 2) },
    };
    const message = { id: 'm', role: 'system', timestamp: 1 };
    const large = {
      messages: [{ ...message, blocks: [result] }],
      totalMessages: 1,
      transcriptRevision: 1,
    };
    const output = `${'o'.repeat(MIB / 4)}…`;
    expect(await phone.read(IPC_CHANNELS.chatGetTranscriptPage, large)).toEqual(
      {
        ...large,
        messages: [
          {
            ...message,
            blocks: [{ ...result, output, outputTruncated: true }],
          },
        ],
      },
    );
  });

  it('is limited, while a desktop controller still reads everything', async () => {
    const desktop = await pairedHost();
    expect(await desktop.read(IPC_CHANNELS.chatGetState, state)).toEqual(state);
    expect(
      await desktop.read(IPC_CHANNELS.chatGetTranscriptPage, page),
    ).toEqual(page);
  });
});
