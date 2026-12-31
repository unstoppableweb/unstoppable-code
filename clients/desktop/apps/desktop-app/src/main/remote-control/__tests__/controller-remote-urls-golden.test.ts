import { z } from 'zod';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import type { LookupAddress } from 'node:dns';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serialize } from 'node:v8';
import type {
  GetRemoteUrlResponse,
  WorkspaceReferenceRepoStatus,
  WorkspaceReferenceRepoStatusEvent,
} from '@canopy/desktop-shared/types';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { PLUGINS_CHANNELS } from '@canopy/desktop-shared/constants/plugin-channels';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
jest.mock('../../observability', () => ({
  getObservabilityService: (): { recordAppDiagnostic: () => void } => ({
    recordAppDiagnostic: (): void => undefined,
  }),
}));
import type { HostBridge } from '../host/bridge-window';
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
import {
  installPluginForPrincipal,
  type PluginSourceInstall,
} from '../../plugins/remote-install-source-gate';
import { RemoteHostSession } from '../host/host-session';
import { RemoteUploadStore } from '../host/uploads';
import {
  REMOTE_EVENTS,
  REMOTE_METHODS,
  REMOTE_PROTOCOL_VERSION,
} from '../remote-protocol';
import { RpcPeer } from '../transport/rpc-peer';
import { sanitizeRemoteUrl } from '../../lib/plan-share-repos';
import { createWorkspace } from '../../lib/workspace-creation';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, openControlSession } from './session-pair';

jest.mock('node:dns/promises', () => ({
  lookup: (): Promise<LookupAddress[]> =>
    Promise.resolve([{ address: '140.82.112.3', family: 4 }]),
}));

const VERSION = {
  protocolVersion: REMOTE_PROTOCOL_VERSION,
  appVersion: '1.4.0',
};

const TOKEN_URL = 'https://x-access-token:secret@example.invalid/org/repo.git';
const STRIPPED_URL = 'https://example.invalid/org/repo.git';
const SCP_URL = 'deploy@example.invalid:org/scp.git';
const SCP_STRIPPED = 'example.invalid:org/scp.git';
const PLAIN_URL = 'https://example.invalid/org/plain.git';
const LOCAL_PATH = '/Users/someone/origins/private.git';
const FILE_URL = 'file:///Users/someone/origins/private.git';

function referenceStatus(remoteUrl: string): WorkspaceReferenceRepoStatus {
  return {
    referenceRepoPath: '/data/reference',
    healthy: true,
    warnings: [],
    lastCheckedAt: '2026-11-17T00:00:00.000Z',
    remoteUrl,
  };
}

function cloneJob(
  id: string,
  remoteUrl: string,
): { id: string; remoteUrl: string } {
  return { id, remoteUrl };
}
const exportList = {
  data: [
    {
      id: 'export-1',
      repos: [
        { name: 'token', branchName: 'main', remoteUrl: TOKEN_URL },
        { name: 'local', branchName: 'main', remoteUrl: FILE_URL },
        { name: 'none', branchName: 'main' },
      ],
    },
  ],
  nextCursor: null,
};

const inspection = {
  exportId: 'export-1',
  manifestSummary: {
    repos: [
      { name: 'token', remoteUrl: TOKEN_URL },
      { name: 'scp', remoteUrl: SCP_URL },
    ],
  },
  workspaceSummary: {
    repos: [{ name: 'local', remoteUrl: LOCAL_PATH }],
  },
  missingRepos: [{ name: 'token', remoteUrl: TOKEN_URL }],
};

const SECRET = 'tok-0123456789';
const CREDENTIAL_GIT_URL = `https://x-access-token:${SECRET}@example.invalid/org/repo.git?private_token=${SECRET}&ref=main#${SECRET}`;
const CREDENTIAL_FREE_GIT_URL = 'https://example.invalid/org/repo.git?ref=main';
const CREDENTIAL_SCP_URL = `${SECRET}@example.invalid:org/repo.git`;
const CREDENTIAL_FREE_SCP_URL = 'example.invalid:org/repo.git';
const CREDENTIAL_PAGE_URL = `https://user:${SECRET}@example.invalid/mcp?api_key=${SECRET}&tab=tools&Token=${SECRET}&key=${SECRET}#access_token=${SECRET}`;
const CREDENTIAL_FREE_PAGE_URL = 'https://example.invalid/mcp?tab=tools';

const recorded = z
  .object({ projected: z.record(z.string(), z.array(z.string())) })
  .parse(
    JSON.parse(
      readFileSync(join(__dirname, '..', 'remote-url-fields.json'), 'utf8'),
    ),
  ).projected;
const EXTERNAL_SOURCE_CHANNELS = Object.keys(recorded).filter((channel) =>
  recorded[channel]?.includes('sourceUrl'),
);
const OUT_ONLY_PUSHES: readonly string[] = [
  'resource-monitor:snapshot',
  'model-registry:updated',
];

type Field = readonly [string, string, string];
const OUT_ONLY = new Map<string, Field[]>();
for (const [channel, fields] of Object.entries(recorded)) {
  if (
    channel.startsWith('chat-project:') ||
    channel === 'start-page:resolve' ||
    fields.includes('authorizationUrl')
  )
    continue;
  const entries: Field[] = [];
  for (const field of fields) {
    if (
      field === 'remoteUrl' ||
      (field === 'url' && fields.includes('manifestUrl'))
    )
      continue;
    const git = field === 'sourceUrl' || field === 'manifestUrl';
    entries.push(
      git
        ? [field, CREDENTIAL_GIT_URL, CREDENTIAL_FREE_GIT_URL]
        : [field, CREDENTIAL_PAGE_URL, CREDENTIAL_FREE_PAGE_URL],
    );
  }
  if (entries.length) OUT_ONLY.set(channel, entries);
}

function outOnlyPayload(
  fields: readonly Field[],
  pick: 1 | 2,
): Record<string, unknown> {
  const values = Object.fromEntries(
    fields.map((entry): [string, string] => [entry[0], entry[pick]]),
  );
  return { ...values, note: 'unchanged', entries: [{ ...values, id: 'a' }] };
}

const OUT_ONLY_RESULTS: Readonly<Record<string, unknown>> = {
  [IPC_CHANNELS.cloneJobsList]: [
    cloneJob('token', TOKEN_URL),
    cloneJob('local', LOCAL_PATH),
  ],
  [IPC_CHANNELS.chatSessionCloudExportList]: exportList,
  [IPC_CHANNELS.chatSessionImportInspect]: inspection,
  ...Object.fromEntries(
    [...OUT_ONLY].map(([channel, fields]): [string, unknown] => [
      channel,
      outOnlyPayload(fields, 1),
    ]),
  ),
  [IPC_CHANNELS.workspaceReadSettingsData]: {
    referenceRepoStatus: referenceStatus(SCP_URL),
    repos: [{ manifestUrl: CREDENTIAL_SCP_URL }],
  },
  [IPC_CHANNELS.repoGetRemoteUrl]: { remoteUrl: CREDENTIAL_GIT_URL },
};

interface Harness {
  controller: RpcPeer;
  pushes: Array<{ channel: string; args: unknown[] }>;
  mainPush: (channel: string, args: unknown[]) => void;
  close: () => void;
}

type BridgeHandler = (args: readonly unknown[]) => Promise<unknown>;

async function harness(
  overrides: Readonly<Record<string, unknown>> = {},
  handlers: Readonly<Record<string, BridgeHandler>> = {},
  kind: 'desktop' | 'mobile' = 'desktop',
): Promise<Harness> {
  const results = { ...OUT_ONLY_RESULTS, ...overrides };
  const hub = new InMemoryRelayHub();
  const laptop = createTestDevice(hub, 'Laptop');
  const studio = createTestDevice(hub, 'Studio');
  await flushRelay();
  const { initiator, responder } = await openControlSession(laptop, studio);
  const mainListeners = new Set<(channel: string, args: unknown[]) => void>();
  const bridge: HostBridge = {
    getChatInterest: (): undefined => undefined,
    window: null,
    invoke: (channel: string, args: unknown[]): Promise<unknown> =>
      handlers[channel]?.(args) ?? Promise.resolve(results[channel] ?? null),
    post: (): void => undefined,
    onPush: (): (() => void) => (): void => undefined,
    onClosed: (): (() => void) => (): void => undefined,
    destroy: (): void => undefined,
  };
  const session = new RemoteHostSession({
    session: responder,
    kind,
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<HostBridge> => Promise.resolve(bridge),
    mainWindowPushes: {
      subscribe: (listener): (() => void) => {
        mainListeners.add(listener);
        return (): void => {
          mainListeners.delete(listener);
        };
      },
    },
    uploads: new RemoteUploadStore(join(tmpdir(), 'controller-urls-uploads')),
    readFile: (): Promise<never> =>
      Promise.reject(new Error('no reads in this test')),
    disposition: (): 'tunnel' => 'tunnel',
    isAuthorized: (): boolean => true,
    version: VERSION,
    hello: (): { name: string; platform: 'darwin' } => ({
      name: 'Studio',
      platform: 'darwin',
    }),
    onClose: (): void => undefined,
  });
  const pushes: Array<{ channel: string; args: unknown[] }> = [];
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<never> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: (name, payload): void => {
      if (name === REMOTE_EVENTS.push)
        pushes.push(
          z
            .object({ channel: z.string(), args: z.array(z.unknown()) })
            .parse(payload),
        );
    },
  });
  await controller.request(REMOTE_METHODS.hello, {
    version: VERSION,
    ...(kind === 'mobile'
      ? {
          controller: { kind: 'mobile', minVersion: REMOTE_PROTOCOL_VERSION },
        }
      : {}),
  });
  await session.start();
  return {
    controller,
    pushes,
    mainPush: (channel, args): void => {
      for (const listener of Array.from(mainListeners)) listener(channel, args);
    },
    close: (): void => {
      controller.close('closed');
      session.rpc.close('closed');
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await flushRelay();
}

let current: Harness | null = null;
afterEach(() => {
  current?.close();
  current = null;
});

const invoke = (channel: string, args: unknown[] = []): Promise<unknown> => {
  if (!current) throw new Error('no harness');
  return current.controller.request(REMOTE_METHODS.invoke, { channel, args });
};

describe('remote URLs a paired controller receives (CAN-7030)', () => {
  it('sends a clone job its source as an empty URL', async () => {
    current = await harness();
    expect(await invoke(IPC_CHANNELS.cloneJobsList)).toEqual([
      cloneJob('token', ''),
      cloneJob('local', ''),
    ]);
  });

  it('redacts every repo URL in the session export and import channels', async () => {
    current = await harness();
    expect(await invoke(IPC_CHANNELS.chatSessionCloudExportList)).toEqual({
      ...exportList,
      data: [
        {
          ...exportList.data[0],
          repos: [
            { name: 'token', branchName: 'main', remoteUrl: STRIPPED_URL },
            { name: 'local', branchName: 'main' },
            { name: 'none', branchName: 'main' },
          ],
        },
      ],
    });
    expect(await invoke(IPC_CHANNELS.chatSessionImportInspect)).toEqual({
      ...inspection,
      manifestSummary: {
        ...inspection.manifestSummary,
        repos: [
          { name: 'token', remoteUrl: STRIPPED_URL },
          { name: 'scp', remoteUrl: SCP_STRIPPED },
        ],
      },
      workspaceSummary: {
        ...inspection.workspaceSummary,
        repos: [{ name: 'local' }],
      },
      missingRepos: [{ name: 'token', remoteUrl: STRIPPED_URL }],
    });
  });

  it('redacts pushes and leaves the values the main window holds unchanged', async () => {
    current = await harness();
    const statusEvent: WorkspaceReferenceRepoStatusEvent = {
      workspaceId: 'workspace-1',
      status: referenceStatus(TOKEN_URL),
    };
    const localStatusEvent: WorkspaceReferenceRepoStatusEvent = {
      workspaceId: 'workspace-2',
      status: referenceStatus(LOCAL_PATH),
    };
    const jobs = [cloneJob('plain', PLAIN_URL)];
    current.mainPush(IPC_CHANNELS.workspaceReferenceRepoStatusEvent, [
      statusEvent,
    ]);
    current.mainPush(IPC_CHANNELS.workspaceReferenceRepoStatusEvent, [
      localStatusEvent,
    ]);
    current.mainPush(IPC_CHANNELS.cloneJobsChanged, [jobs]);
    await settle();

    const localWithout = Object.fromEntries(
      Object.entries(referenceStatus(LOCAL_PATH)).filter(
        ([key]) => key !== 'remoteUrl',
      ),
    );
    expect(current.pushes).toEqual([
      {
        channel: IPC_CHANNELS.workspaceReferenceRepoStatusEvent,
        args: [{ ...statusEvent, status: referenceStatus(STRIPPED_URL) }],
      },
      {
        channel: IPC_CHANNELS.workspaceReferenceRepoStatusEvent,
        args: [{ ...localStatusEvent, status: localWithout }],
      },
      {
        channel: IPC_CHANNELS.cloneJobsChanged,
        args: [[cloneJob('plain', '')]],
      },
    ]);
    expect(statusEvent.status?.remoteUrl).toBe(TOKEN_URL);
    expect(jobs[0]?.remoteUrl).toBe(PLAIN_URL);
  });

  it("refuses a controller's retry with the empty source before any effect", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'controller-urls-')));
    const destinationDir = join(dir, 'code');
    mkdirSync(destinationDir);
    const originalDataDir = process.env.CANOPY_DATA_DIR;
    process.env.CANOPY_DATA_DIR = join(dir, 'data');
    const cwdBefore = readdirSync(process.cwd()).sort();
    try {
      await expect(
        createWorkspace({
          source: 'remote',
          variant: { kind: 'remote-clone', remoteUrl: '', destinationDir },
        }),
      ).rejects.toMatchObject({
        name: 'WorkspaceCreationRefusedError',
        reason: 'invalid-remote',
      });
      expect(readdirSync(destinationDir)).toEqual([]);
      expect(readdirSync(process.cwd()).sort()).toEqual(cwdBefore);
      expect(existsSync(join(dir, 'data'))).toBe(false);
    } finally {
      if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = originalDataDir;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('records exactly the projected fields in remote-url-fields.json', () => {
    expect(recorded).toEqual(
      Object.fromEntries(
        Object.entries(CONTROLLER_REMOTE_URL_PROJECTIONS)
          .map(([channel, { fields }]): [string, string[]] => [
            channel,
            [...fields].sort(),
          ])
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
  });

  const invokes = [...OUT_ONLY].filter(
    ([channel]) =>
      !OUT_ONLY_PUSHES.includes(channel) &&
      channel !== IPC_CHANNELS.workspaceReadSettingsData &&
      channel !== IPC_CHANNELS.botWorkRead,
  );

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

  it.each(invokes)(
    '%s reaches the controller without userinfo, fragments or unlisted query values',
    async (channel, fields) => {
      const before = JSON.stringify(OUT_ONLY_RESULTS[channel]);
      const phoneRequest = PHONE_REQUESTS[channel];
      current = await harness({}, {}, phoneRequest ? 'mobile' : 'desktop');
      const received = await invoke(
        channel,
        phoneRequest ? [phoneRequest] : [],
      );
      expect(received).toEqual(outOnlyPayload(fields, 2));
      expect(JSON.stringify(received)).not.toContain(SECRET);
      expect(JSON.stringify(OUT_ONLY_RESULTS[channel])).toBe(before);
    },
  );

  it.each(OUT_ONLY_PUSHES)(
    '%s pushes reach the controller credential-free and main keeps its copy',
    async (channel) => {
      const fields = OUT_ONLY.get(channel) ?? [];
      current = await harness();
      const pushed = outOnlyPayload(fields, 1);
      const before = JSON.stringify(pushed);
      current.mainPush(channel, [pushed, 'second']);
      await settle();
      expect(current.pushes.filter((push) => push.channel === channel)).toEqual(
        [{ channel, args: [outOnlyPayload(fields, 2), 'second'] }],
      );
      expect(JSON.stringify(current.pushes)).not.toContain(SECRET);
      expect(JSON.stringify(pushed)).toBe(before);
    },
  );

  const CUT_SHORT_SHAPES = [
    'https://user:sekA:123/sekB@sekC?ref=sekD@example.invalid/x',
    'https://sekA:1234/sekB@sekC/x',
    'https://user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
    'https://user:sekA\\sekB@sekC?ref=sekD@example.invalid/x',
    'https://user:sekA?sekB@sekC#sekD@example.invalid/x',
    'ssh://user:sekA/sekB@sekC/sekD@example.invalid/x',
    '//user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
  ];
  function callerPayload(channel: string, url: string): unknown {
    if (channel === MCP_SERVER_CHANNELS.START_ACCOUNT)
      return { authorizationUrl: url };
    if (
      channel === MCP_SERVER_CHANNELS.LOAD_SERVER ||
      channel === MCP_SERVER_CHANNELS.SAVE_SERVER
    )
      return {
        server: {
          definition: {
            url,
            oauth: { authorizationUrl: url, tokenUrl: url },
          },
        },
      };
    const repos = [{ name: 'r', remoteUrl: url }];
    const byChannel: Record<string, object> = {
      [IPC_CHANNELS.repoGetRemoteUrl]: { remoteUrl: url },
      [IPC_CHANNELS.workspaceReferenceRepoStatusEvent]: {
        status: { remoteUrl: url },
      },
      [IPC_CHANNELS.workspaceReadSettingsData]: {
        referenceRepoStatus: { remoteUrl: url },
        repos: [{ manifestUrl: url }],
      },
      [IPC_CHANNELS.cloneJobsList]: [{ id: 'j', remoteUrl: url }],
      [IPC_CHANNELS.cloneJobsChanged]: [{ id: 'j', remoteUrl: url }],
      [IPC_CHANNELS.chatSessionCloudExportList]: { data: [{ repos }] },
      [IPC_CHANNELS.chatSessionImportInspect]: {
        manifestSummary: { repos },
        workspaceSummary: { repos },
        missingRepos: repos,
      },
    };
    const fields = OUT_ONLY.get(channel) ?? [];
    const values = Object.fromEntries(
      fields.map(([field]) => [field, url] satisfies [string, string]),
    );
    const external = EXTERNAL_SOURCE_CHANNELS.includes(channel);
    const payload = byChannel[channel] ?? {
      ...values,
      ...(external ? { externalSource: url } : {}),
      entries: [
        { ...values, ...(external ? { externalSource: { url } } : {}) },
      ],
    };
    return CONTROLLER_SENT_BACK_URL_CHANNELS.includes(channel)
      ? { ...payload, startPage: { kind: 'url', url } }
      : payload;
  }

  const PUSH_CHANNELS: readonly string[] = [
    IPC_CHANNELS.workspaceReferenceRepoStatusEvent,
    IPC_CHANNELS.cloneJobsChanged,
    ...OUT_ONLY_PUSHES,
  ];
  it.each(Object.keys(CONTROLLER_REMOTE_URL_PROJECTIONS).sort())(
    '%s gives a controller no piece of a cut-short password beside an @',
    (channel) => {
      for (const url of CUT_SHORT_SHAPES) {
        const payload = callerPayload(channel, url);
        expect(JSON.stringify(payload)).toContain('sekC');
        const projected = PUSH_CHANNELS.includes(channel)
          ? projectControllerPush(channel, [payload])
          : projectControllerResult(channel, payload);
        expect(JSON.stringify(projected)).not.toMatch(/sek[A-D]/);
      }
    },
  );

  it('replaces a quoted URL with its controller form, whatever `$` it holds', () => {
    const url = 'https://user:pw@example.invalid/a$&b/c.git';
    expect(
      controllerCredentialFreeText(`fatal: unable to access ${url}`, url),
    ).toBe('fatal: unable to access https://example.invalid/a$&b/c.git');
  });

  it('leaves text with no stored URL to replace as it is, still stripping any URL in it', () => {
    expect(controllerCredentialFreeText('fatal: clone failed', '')).toBe(
      'fatal: clone failed',
    );
    expect(
      controllerCredentialFreeText(
        'fatal: unable to access https://user:pw@example.invalid/x',
        '',
      ),
    ).toBe('fatal: unable to access https://example.invalid/x');
  });

  it('gives an error quoting a cut-short shape whole none of its secret pieces', () => {
    for (const url of CUT_SHORT_SHAPES)
      expect(
        controllerCredentialFreeText(`fatal: unable to access '${url}'`, url),
      ).not.toMatch(/sek[A-D]/);
  });

  it('strips an scp-style manifest URL beside the redacted reference repository', async () => {
    current = await harness();
    expect(await invoke(IPC_CHANNELS.workspaceReadSettingsData)).toEqual({
      referenceRepoStatus: referenceStatus(SCP_STRIPPED),
      repos: [{ manifestUrl: CREDENTIAL_FREE_SCP_URL }],
    });
  });

  it.each([
    [CREDENTIAL_GIT_URL, CREDENTIAL_FREE_GIT_URL],
    [
      'ssh://DOMAIN\\user:pw@example.invalid/org/repo.git',
      'ssh://example.invalid/org/repo.git',
    ],
  ])(
    'redacts %s through Git remote invoke and push',
    async (remoteUrl, clean) => {
      current = await harness({
        [IPC_CHANNELS.repoGetRemoteUrl]: { remoteUrl },
      });
      const expected: GetRemoteUrlResponse = { remoteUrl: clean };
      expect(await invoke(IPC_CHANNELS.repoGetRemoteUrl)).toEqual(expected);
      const channel = IPC_CHANNELS.workspaceReferenceRepoStatusEvent;
      const event = (url: string): WorkspaceReferenceRepoStatusEvent => ({
        workspaceId: 'workspace-1',
        status: referenceStatus(url),
      });
      current.mainPush(channel, [event(remoteUrl)]);
      await settle();
      expect(current.pushes).toEqual([{ channel, args: [event(clean)] }]);
      expect(JSON.stringify(current.pushes)).not.toContain(SECRET);
    },
  );
  it('reads a class instance, a URL object or a Map as the wire carries it', async () => {
    class Holder {
      public readonly url = CREDENTIAL_PAGE_URL;
      public readonly sourceUrl = CREDENTIAL_GIT_URL;
    }
    current = await harness({
      [PLUGINS_CHANNELS.LOAD]: {
        holder: new Holder(),
        link: { url: new URL(CREDENTIAL_PAGE_URL) },
        map: new Map([['entry', { url: CREDENTIAL_PAGE_URL }]]),
      },
    });
    const received = await invoke(PLUGINS_CHANNELS.LOAD);
    expect(received).toEqual({
      holder: {
        url: CREDENTIAL_FREE_PAGE_URL,
        sourceUrl: CREDENTIAL_FREE_GIT_URL,
      },
      link: { url: CREDENTIAL_FREE_PAGE_URL },
      map: {},
    });
    expect(JSON.stringify(received)).not.toContain(SECRET);
  });

  it('refuses a frame the wire cannot carry instead of passing it unwalked', async () => {
    current = await harness({
      [PLUGINS_CHANNELS.LOAD]: { url: CREDENTIAL_PAGE_URL, size: BigInt(1) },
    });
    await expect(invoke(PLUGINS_CHANNELS.LOAD)).rejects.toThrow();
  });

  it.each([
    'https:///user:secret@example.invalid/mcp?api_key=secret',
    'https:////user:secret@example.invalid/mcp',
    'https:\\\\user:secret@example.invalid\\mcp',
    'https:/\\user:secret@example.invalid/mcp',
    'https:user:secret@example.invalid/mcp',
    'ssh://DOMAIN\\user:pw@example.invalid/repo',
    'git+ssh://DOMAIN\\user:pw@example.invalid/repo',
    'ssh://user:p\\w@example.invalid/repo',
    '//user:pw@example.invalid/x',
    '\\\\user:pw@example.invalid/x',
    ' https://user:pw@example.invalid/x',
    '\thttps://user:pw@example.invalid/x',
    'ht\ttps://user:pw@example.invalid/x',
    'https://us\ner:pw@example.invalid/x',
    '\u0000https://user:pw@example.invalid/x',
  ])(
    'strips detected MCP credentials including normalized userinfo from %j',
    async (url) => {
      const base = /^[a-z]/.test(url) ? undefined : 'https://base.invalid/';
      const local = { url, note: 'unchanged' };
      current = await harness({
        [MCP_SERVER_CHANNELS.LIST_DETECTED]: local,
      });
      const received = await invoke(MCP_SERVER_CHANNELS.LIST_DETECTED);
      expect(JSON.stringify(received)).not.toMatch(/secret|pw|user/);
      const parsed = new URL(
        z.object({ url: z.string() }).parse(received).url,
        base,
      );
      expect([parsed.username, parsed.password]).toEqual(['', '']);
      expect(parsed.hostname).toBe('example.invalid');
      expect(local).toEqual({ url, note: 'unchanged' });
    },
  );

  describe('a plugin install from a paired controller', () => {
    const STORED_SOURCE = `https://github.com/acme/plugin.git?token=${SECRET}`;
    const SEEN_SOURCE = 'https://github.com/acme/plugin.git';
    const loaded = (externalSource: unknown): unknown => ({
      success: true,
      data: {
        marketplaces: [
          {
            id: 'acme',
            plugins: [{ name: 'p', marketplaceId: 'acme', externalSource }],
          },
        ],
      },
    });

    it.each([
      ['object', 'p', SEEN_SOURCE, true],
      ['string', 'p', SEEN_SOURCE, true],
      ['empty', 'p', '', true],
      ['unknown', 'unknown', '', false],
      ['another repository', 'p', 'https://github.com/acme/other.git', false],
      [
        'new credential',
        'p',
        'https://github.com/acme/plugin.git?token=new',
        false,
      ],
      ['failed clone', 'p', SEEN_SOURCE, false],
    ] satisfies Array<[string, string, string, boolean]>)(
      'installs only from a stored source and protects it for %s',
      async (form, plugin, sent, success) => {
        const clones: string[] = [];
        const install: PluginSourceInstall = (_id, _name, sourceUrl) => {
          clones.push(sourceUrl);
          return Promise.resolve({
            success: false,
            error:
              "fatal: unable to access '" +
              sourceUrl +
              "/': The requested URL returned error: 403",
          });
        };
        const source = (url: string): unknown =>
          loaded(form === 'object' ? { url } : url);
        const result = (url: string): unknown => ({
          success: true,
          data: { name: 'p', externalSource: { url } },
        });
        current = await harness(
          { [PLUGINS_CHANNELS.LOAD]: source(STORED_SOURCE) },
          {
            [PLUGINS_CHANNELS.INSTALL_PLUGIN]: async ([
              id,
              name,
              url,
            ]): Promise<unknown> => {
              const response = await installPluginForPrincipal(
                {
                  remote: true,
                  marketplaceId: String(id),
                  pluginName: String(name),
                  sourceUrl: String(url),
                },
                install,
                (marketplace, requested) =>
                  Promise.resolve(
                    marketplace === 'acme' && requested === 'p'
                      ? STORED_SOURCE
                      : undefined,
                  ),
              );
              return form !== 'failed clone' && clones.at(-1) === STORED_SOURCE
                ? result(STORED_SOURCE)
                : response;
            },
          },
        );
        if (form === 'object' || form === 'string')
          expect(await invoke(PLUGINS_CHANNELS.LOAD)).toEqual(
            source(SEEN_SOURCE),
          );
        const installed = await invoke(PLUGINS_CHANNELS.INSTALL_PLUGIN, [
          'acme',
          plugin,
          sent,
        ]);
        expect(clones).toEqual(
          success || form === 'failed clone' ? [STORED_SOURCE] : [],
        );
        if (success) expect(installed).toEqual(result(SEEN_SOURCE));
        else expect(installed).toMatchObject({ success: false });
        expect(JSON.stringify(installed)).not.toContain(SECRET);
      },
    );
    it('loads an scp-style source without its userinfo, in every form and facet', async () => {
      const scp = `${SECRET}@git.example.org:org/plugin.git`;
      current = await harness({
        [PLUGINS_CHANNELS.LOAD]: {
          success: true,
          data: {
            marketplaces: [
              {
                id: 'acme',
                plugins: [
                  { name: 'string', externalSource: scp },
                  { name: 'object', externalSource: { url: scp, sha: 'abc' } },
                  {
                    name: 'facet',
                    facets: { claude: { externalSource: { url: scp } } },
                  },
                ],
              },
            ],
          },
        },
      });
      const received = await invoke(PLUGINS_CHANNELS.LOAD);
      expect(JSON.stringify(received)).not.toContain(SECRET);
      expect(JSON.stringify(received)).toContain('git.example.org');
    });

    it('loads a string-form source with userinfo redacted', async () => {
      current = await harness({
        [PLUGINS_CHANNELS.LOAD]: loaded(
          `https://user:${SECRET}@github.com/acme/plugin.git`,
        ),
      });
      const received = await invoke(PLUGINS_CHANNELS.LOAD);
      expect(received).toEqual(loaded(SEEN_SOURCE));
    });
  });

  describe('controllerCredentialFreeUrl', () => {
    it('strips the userinfo curl reads after a backslash in a web URL', () => {
      const url = 'https://example.invalid\\user:pw@other.invalid/x';
      expect(controllerCredentialFreeUrl(url)).toBe('https://other.invalid/x');
      for (const value of [
        'https://DOMAIN\\user:pw@example.invalid/repo.git',
        'http://DOMAIN\\user:pa/ss@example.invalid/x',
        'https:DOMAIN\\user:pw@example.invalid/x',
      ]) {
        expect(controllerCredentialFreeUrl(value)).not.toMatch(/pw|pa|user/);
      }
      expect(controllerCredentialFreeUrl('https://example.invalid\\x')).toBe(
        'https://example.invalid\\x',
      );
    });

    it("ends a special scheme's authority at a backslash, and no other scheme's", () => {
      expect(
        controllerCredentialFreeUrl('https://user:pw@example.invalid\\x'),
      ).toBe('https://example.invalid\\x');
      expect(
        controllerCredentialFreeUrl('ssh://DOMAIN\\user:pw@example.invalid/x'),
      ).toBe('ssh://example.invalid/x');
      expect(
        controllerCredentialFreeUrl('ssh://user:pa/s@D\\s@example.invalid/x'),
      ).toBe('ssh://example.invalid/x');
      expect(controllerCredentialFreeUrl('ssh://example.invalid\\x')).toBe(
        'ssh://example.invalid\\x',
      );
      expect(
        controllerCredentialFreeUrl('ssh:\\\\user:pw@example.invalid/x'),
      ).toBe('ssh:\\\\example.invalid/x');
    });

    it.each(['/', '\\', '?', '#'])(
      "strips userinfo cut short by a raw '%s', leaving no part of it",
      (separator) => {
        const out = controllerCredentialFreeUrl(
          `https://user:pa${separator}ss@example.invalid/x`,
        );
        expect(out).toBe('https://example.invalid/x');
      },
    );

    it('names every secret part of a URL, as written and decoded, and no allowlisted value', () => {
      const parts = controllerCredentialParts(
        'https://me:pa%40ss@example.invalid/x?ref=main&token=t%2F1&sig=s2#frag3',
      );
      for (const part of [
        'me',
        'pa%40ss',
        'pa@ss',
        't%2F1',
        't/1',
        's2',
        'frag3',
      ])
        expect(parts).toContain(part);
      expect(parts).not.toContain('main');
      expect(
        controllerCredentialParts('https://DOMAIN\\user:pw@example.invalid/x'),
      ).toEqual(expect.arrayContaining(['DOMAIN\\user', 'pw']));
      expect(controllerCredentialParts('https://example.invalid/x')).toEqual(
        [],
      );
    });

    it('redacts a secret part quoted outside a URL in either hex case', () => {
      const url =
        'https://me%2Fteam:pa%2Bss%2Fword@example.invalid/x?token=t%3A1';
      const out = controllerCredentialFreeText(
        'login me%2fteam rejected; password pa%2bss%2fword expired; token t%3a1',
        url,
      );
      for (const part of ['me%2fteam', 'pa%2bss%2fword', 't%3a1'])
        expect(out).not.toContain(part);
      expect(out).toContain('rejected');
      expect(
        controllerCredentialFreeText('password pa%2Bss%2Fword', url),
      ).not.toContain('pa%2Bss%2Fword');
    });

    it('redacts the form-decoded form of a secret part quoted outside a URL', () => {
      const url =
        'https://example.invalid/x?ref=main&token=tok+secret&sig=a+b%2Fc#fr+ag';
      const out = controllerCredentialFreeText(
        'remote: token tok secret rejected; tok+secret; signature a b/c; fr ag',
        url,
      );
      for (const part of ['tok secret', 'tok+secret', 'a b/c', 'fr ag'])
        expect(out).not.toContain(part);
      expect(out).toContain('rejected');
    });

    it('strips a cut-short password that also held a raw @, in one bounded re-pass', () => {
      expect(
        controllerCredentialFreeUrl('https://user:pa/s@s@example.invalid/x'),
      ).toBe('https://example.invalid/x');
    });

    it('redacts a cut-short URL whole when an @ still remains after the re-pass', () => {
      const out = controllerCredentialFreeUrl(
        'https://user:p/a@b/c@example.invalid/x',
      );
      expect(out).toBe('');
    });

    it.each([
      'https://user:secret]/tail@example.invalid/x',
      'https://user:secret]?tail@example.invalid/x',
      'https://user:secret]#tail@example.invalid/x',
      'ssh://user:secret]/tail@example.invalid/x',
      '//user:secret]/tail@example.invalid/x',
      'https://user:[secret]/tail@example.invalid/x',
    ])('finds and strips the credential of %s', (url) => {
      expect(
        controllerCredentialParts(url).some((part) => part.includes('secret')),
      ).toBe(true);
      for (const strip of [
        controllerCredentialFreeUrl,
        controllerCredentialFreeGitUrl,
      ]) {
        const out = strip(url);
        expect(out).not.toContain('secret');
        expect(out).not.toContain('tail');
      }
    });

    it.each([
      'https://user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
      'https://user:sekA/sekB@sekC/sekD@example.invalid/x',
      'ssh://user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
      '//user:sekA/sekB@sekC?ref=sekD@example.invalid/x',
      'https://user:sekA/sekB@sekC?ref=main#sekD@example.invalid/x',
    ])('fails closed on %s, an @ after a cut-short password', (url) => {
      expect(controllerCredentialFreeUrl(url)).toBe('');
      expect(controllerCredentialFreeGitUrl(url)).toBe('');
      expect(controllerCredentialParts(url)).toContain('sekA/sekB');
    });

    it.each(
      ['/', '?', '#']
        .map(
          (cut) =>
            `https://user:sekA:123${cut}sekB@example.invalid/org/repo.git`,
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

    it('keeps a host with a port, and strips the userinfo before one', () => {
      for (const value of [
        'https://example.invalid:8443/x',
        'https://example.invalid:8443/x?ref=main',
        'ssh://git.example.invalid:2222/org/repo.git',
        'https://192.0.2.7:8443/x',
        'https://[::1]:8443/org/repo.git',
        'https://[fe80::1%25eth0]:8443/x',
      ])
        expect(controllerCredentialFreeUrl(value)).toBe(value);
      expect(
        controllerCredentialFreeUrl('https://user:pw@[::1]:8443/org/repo.git'),
      ).toBe('https://[::1]:8443/org/repo.git');
      expect(
        controllerCredentialFreeUrl('https://user:pw@example.invalid:8443/x'),
      ).toBe('https://example.invalid:8443/x');
      expect(
        controllerCredentialFreeGitUrl(
          'https://user:pw@example.invalid:8443/x',
        ),
      ).toBe('https://example.invalid:8443/x');
    });

    it('keeps safe query values and path or query @ signs, never credentials, fragments or unknown keys', () => {
      const host = 'https://example.invalid';
      const path = host + '/p';
      for (const [url, clean] of [
        [
          path + '?tab=tools&token=a&ref=main&sig=b&page=2',
          path + '?tab=tools&ref=main&page=2',
        ],
        [path + '?harmless=1', path],
        [path + '?X-Amz-Signature=a', path],
        ['https://user:pw@example.invalid/x?ref=a@b', host + '/x?ref=a@b'],
        [host + '/x?ref=a@b', host + '/x?ref=a@b'],
        [host + '/x?ref=main#a@b', host + '/x?ref=main'],
        [
          'https://user:pw@example.invalid/@scope/pkg?ref=v1#secret',
          host + '/@scope/pkg?ref=v1',
        ],
      ] satisfies Array<[string, string]>)
        expect(controllerCredentialFreeUrl(url)).toBe(clean);
    });
    it('strips credentials from scheme-less authorities', () => {
      for (const prefix of ['//', '\\\\', '///']) {
        const query = prefix === '///' ? '?token=a' : '';
        expect(
          controllerCredentialFreeUrl(
            prefix + 'user:pw@example.invalid/x' + query,
          ),
        ).toBe(prefix + 'example.invalid/x');
      }
    });
  });

  describe('credential shapes', () => {
    const SCHEMES = [
      'https://',
      'http://',
      'wss://',
      'ssh://',
      'git+ssh://',
      '//',
      '\\\\',
      'https:///',
      'https:',
      'https:\\\\',
    ];
    const shapes = SCHEMES.flatMap((scheme) => [
      `${scheme}me@corp.com:sekA/sekB@example.invalid/x?token=sekC#sekD`,
      `${scheme}sekA@example.invalid/org/repo.git`,
      `${scheme}DOMAIN\\user:sekA@sekB@example.invalid:8443/@scope/pkg`,
      `${scheme}:sekA'sekB@[::1]:8080/x?ref=main&token=sekC`,
    ]);
    it.each([
      ['controllerCredentialFreeUrl', controllerCredentialFreeUrl],
      ['controllerCredentialFreeGitUrl', controllerCredentialFreeGitUrl],
    ])('%s leaves no secret piece in any case', (_name, strip) => {
      for (const url of [...shapes, ...CUT_SHORT_SHAPES])
        expect(strip(url)).not.toMatch(/sek[A-D]/);
    });

    function quotedForms(part: string): string[] {
      const lowerHex = (text: string): string =>
        text.replace(/%[0-9A-F]{2}/g, (escape) => escape.toLowerCase());
      const percent = decodeURIComponent(part);
      const form = decodeURIComponent(part.replaceAll('+', ' '));
      const forms = [
        part,
        percent,
        form,
        encodeURIComponent(percent),
        encodeURIComponent(form),
      ];
      return [...new Set([...forms, ...forms.map(lowerHex)])];
    }

    it('controllerCredentialFreeText leaves no secret piece of any quoted form', () => {
      for (const scheme of SCHEMES) {
        const url =
          scheme +
          'user:sekA%2BsekB@example.invalid/x?ref=main&token=sekC+sekC#sekD%2fsekD';
        for (const part of ['sekA%2BsekB', 'sekC+sekC', 'sekD%2fsekD']) {
          for (const form of quotedForms(part))
            expect(
              controllerCredentialFreeText(
                'remote: ' + form + ' rejected',
                url,
              ),
            ).not.toMatch(/sek[A-D]/);
        }
      }
    });

    it('strips an scp-style Git remote whose userinfo is a token', () => {
      for (const host of ['git.example.org', 'github.com'])
        expect(
          controllerCredentialFreeGitUrl(`sekA@${host}:org/plugin.git`),
        ).not.toContain('sekA');
    });
  });

  it('the shared container preview strips userinfo and token query values at the source', () => {
    for (const remote of [
      TOKEN_URL,
      STRIPPED_URL + '?access_token=' + SECRET,
      STRIPPED_URL + '?token=' + SECRET,
    ])
      expect(sanitizeRemoteUrl(remote)).toBe(STRIPPED_URL);
  });
});

describe("a phone's chat reads fit what it reads at once (CAN-10193)", () => {
  const PHONE_MAX = 12 * 1024 * 1024;
  const MiB = 1024 * 1024;
  const scope = { projectId: 'project', worktreeId: 'worktree' };
  const read = async (
    kind: 'desktop' | 'mobile',
    channel: string,
    result: unknown,
  ): Promise<unknown> => {
    current = await harness({ [channel]: result }, {}, kind);
    return invoke(channel, [{ ...scope, chatId: 'chat-1' }]);
  };

  const tab = {
    id: 'chat-1',
    title: 'Fleet',
    turnEnds: { turn: { outcome: 'completed', endedAt: 1 } },
  };
  const state = {
    schemaVersion: 1,
    ...scope,
    revision: 7,
    tabsFile: {
      activeTabId: 'chat-1',
      tabs: [
        {
          ...tab,
          inputDelivery: {
            version: 1,
            epoch: 1,
            rows: Array.from({ length: 200 }, (_, index) => ({
              id: `send-${index}`,
              text: 'x'.repeat(64 * 1024),
            })),
          },
          messages: [{ id: 'm', role: 'assistant', timestamp: 1, blocks: [] }],
        },
      ],
    },
    archives: [],
    runtimeByChatId: {},
    queue: [],
  };

  const toolMessage = (index: number): Record<string, unknown> => ({
    id: `m${index}`,
    role: 'system',
    timestamp: index,
    blocks: [
      {
        type: 'tool_result',
        toolUseId: `t${index}`,
        toolName: 'Bash',
        output: 'o'.repeat(512 * 1024),
        isError: false,
      },
    ],
  });

  it('a phone opens a chat whose state passes its limit, with the fields it reads', async () => {
    expect(serialize(state).byteLength).toBeGreaterThan(PHONE_MAX);
    const reply = await read('mobile', IPC_CHANNELS.chatGetState, state);
    expect(serialize(reply).byteLength).toBeLessThan(PHONE_MAX);
    expect(reply).toEqual({
      ...state,
      tabsFile: { activeTabId: 'chat-1', tabs: [tab] },
    });
  });

  it('a phone reads the newest messages of a page past its limit, then the rest', async () => {
    const messages = Array.from({ length: 40 }, (_, index) =>
      toolMessage(index),
    );
    messages.push({
      id: 'report',
      role: 'assistant',
      timestamp: 40,
      blocks: [{ type: 'text', text: 'r'.repeat(3 * MiB) }],
    });
    const page = {
      messages,
      totalMessages: 541,
      transcriptRevision: 3,
      before: 500,
    };
    expect(serialize(page).byteLength).toBeGreaterThan(PHONE_MAX);
    const reply = await read(
      'mobile',
      IPC_CHANNELS.chatGetTranscriptPage,
      page,
    );
    expect(serialize(reply).byteLength).toBeLessThan(PHONE_MAX);
    expect(reply).toMatchObject({ totalMessages: 541, transcriptRevision: 3 });
    const kept = z
      .object({ messages: z.array(z.unknown()) })
      .parse(reply).messages;
    const left = messages.length - kept.length;
    expect(left).toBeGreaterThan(0);
    expect(reply).toMatchObject({ before: 500 + left });
    expect(kept[0]).toEqual(messages[left]);
    expect(kept[kept.length - 1]).toEqual({
      id: 'report',
      role: 'assistant',
      timestamp: 40,
      blocks: [{ type: 'text', text: `${'r'.repeat(16 * 1024)}…` }],
    });
  });

  it('a desktop controller still reads the whole state and page', async () => {
    expect(await read('desktop', IPC_CHANNELS.chatGetState, state)).toEqual(
      state,
    );
    current?.close();
    const page = {
      messages: Array.from({ length: 30 }, (_, index) => toolMessage(index)),
      totalMessages: 30,
      transcriptRevision: 1,
    };
    expect(
      await read('desktop', IPC_CHANNELS.chatGetTranscriptPage, page),
    ).toEqual(page);
  });
});
