import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MCP_SERVER_CHANNELS } from '@canopy/desktop-shared/constants/mcp-server-channels';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { ProjectStartPage } from '@canopy/protocol/start-page';
import {
  CONTROLLER_SENT_BACK_URL_CHANNELS,
  controllerCredentialFreeUrl,
  mergeControllerUrl,
} from '../host/controller-remote-urls';
import {
  ControllerUrlWritebacks,
  CONTROLLER_START_PAGE_UNREADABLE,
  type StoredStartPageFields,
} from '../host/controller-url-writebacks';
import type { HostBridge } from '../host/bridge-window';
import { RemoteHostSession } from '../host/host-session';
import { RemoteUploadStore } from '../host/uploads';
import { REMOTE_METHODS, REMOTE_PROTOCOL_VERSION } from '../remote-protocol';
import { RpcPeer } from '../transport/rpc-peer';
import { flushRelay, InMemoryRelayHub } from './in-memory-relay';
import { createTestDevice, openControlSession } from './session-pair';

const CONTROLLER_URL_WRITEBACK_FIELDS: Readonly<
  Record<string, readonly string[]>
> = {
  [IPC_CHANNELS.projectsSave]: ['url'],
  [IPC_CHANNELS.workspaceSetStartPage]: ['url'],
  [IPC_CHANNELS.chatProjectUpdate]: ['url'],
  [IPC_CHANNELS.workspaceApplySourceChanges]: ['url'],
  [IPC_CHANNELS.projectApplySourceChanges]: ['url'],
  [MCP_SERVER_CHANNELS.SAVE_SERVER]: ['authorizationUrl', 'tokenUrl', 'url'],
};

const mockLogged: unknown[] = [];
jest.mock('../../observability', () => ({
  getObservabilityService: (): {
    recordAppDiagnostic: (entry: unknown) => number;
  } => ({
    recordAppDiagnostic: (entry: unknown): number => mockLogged.push(entry),
  }),
}));

const PROJECT = 'project-a';
const PAGE = 'https://pages.example.invalid/p';
const urlPage = (url: string): ProjectStartPage => ({ kind: 'url', url });

function pick(value: unknown, ...path: Array<string | number>): unknown {
  return path.reduce<unknown>(
    (current, key) =>
      typeof current === 'object' && current !== null
        ? Reflect.get(current, key)
        : undefined,
    value,
  );
}

const sidebar = (url: string): unknown[] => [
  {
    id: PROJECT,
    type: 'single-repo',
    name: 'Project',
    startPage: urlPage(url),
  },
];

const WRITES: ReadonlyArray<{
  channel: string;
  replaces: keyof StoredStartPageFields;
  request: (url: string) => unknown;
}> = [
  {
    channel: IPC_CHANNELS.projectsSave,
    replaces: 'local',
    request: sidebar,
  },
  {
    channel: IPC_CHANNELS.workspaceSetStartPage,
    replaces: 'local',
    request: (url) => ({ workspaceId: PROJECT, startPage: urlPage(url) }),
  },
  {
    channel: IPC_CHANNELS.chatProjectUpdate,
    replaces: 'cowork',
    request: (url) => ({ projectId: PROJECT, startPage: urlPage(url) }),
  },
  {
    channel: IPC_CHANNELS.workspaceApplySourceChanges,
    replaces: 'worktreeManifest',
    request: (url) => ({
      workspaceId: PROJECT,
      target: { mode: 'existing', worktreeId: 'worktree-1' },
      startPage: urlPage(url),
    }),
  },
  {
    channel: IPC_CHANNELS.projectApplySourceChanges,
    replaces: 'sourceManifest',
    request: (url) => ({
      projectId: PROJECT,
      target: { mode: 'new', existingWorktreeIds: [] },
      startPage: urlPage(url),
    }),
  },
];

const closers: Array<() => void> = [];
afterEach(() => {
  for (const close of closers.splice(0)) close();
  jest.restoreAllMocks();
});

async function pairedHost(canRead = true): Promise<{
  received: Array<{ channel: string; args: unknown[] }>;
  reads: Array<[string, string | undefined]>;
  replies: Record<string, unknown>;
  close: () => void;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
  revokePairing: () => Promise<unknown>;
  store: (page: string, fields?: (typeof WRITES)[number]['replaces'][]) => void;
  save: (write: (typeof WRITES)[number], url: string) => Promise<unknown>;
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
  const received: Array<{ channel: string; args: unknown[] }> = [];
  const reads: Array<[string, string | undefined]> = [];
  const replies: Record<string, unknown> = {};
  const stored: { fields: StoredStartPageFields } = { fields: {} };
  const session = new RemoteHostSession({
    session: responder,
    kind: 'desktop',
    attributedDeviceId: responder.peerDeviceId,
    createBridge: (): Promise<HostBridge> =>
      Promise.resolve({
        getChatInterest: () => undefined,
        window: null,
        invoke: (channel, args) => {
          received.push({ channel, args });
          return Promise.resolve(replies[channel] ?? null);
        },
        post: () => undefined,
        onPush: () => (): undefined => undefined,
        onClosed: () => (): undefined => undefined,
        destroy: () => undefined,
      }),
    mainWindowPushes: { subscribe: () => (): undefined => undefined },
    uploads: new RemoteUploadStore(join(tmpdir(), 'controller-writebacks')),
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
    revokeOwnPairing: (): Promise<void> => Promise.resolve(),
    ...(canRead
      ? {
          storedStartPages: (
            projectId,
            worktreeId,
          ): Promise<StoredStartPageFields> => {
            reads.push([projectId, worktreeId]);
            return Promise.resolve(stored.fields);
          },
        }
      : {}),
  });
  const controller = new RpcPeer(initiator, {
    onRequest: (): Promise<unknown> =>
      Promise.reject(new Error('unexpected request')),
    onEvent: (): undefined => undefined,
  });
  const close = (): void => {
    controller.close('closed');
    session.rpc.close('closed');
  };
  closers.push(close);
  await controller.request(REMOTE_METHODS.hello, { version });
  await session.start();
  const invoke = (channel: string, ...args: unknown[]): Promise<unknown> =>
    controller.request(REMOTE_METHODS.invoke, { channel, args });
  return {
    received,
    reads,
    replies,
    close,
    invoke,
    revokePairing: (): Promise<unknown> =>
      controller.request(REMOTE_METHODS.pairRevoke, {}),
    store: (
      page: string,
      fields = WRITES.map((write) => write.replaces),
    ): void => {
      stored.fields = Object.fromEntries(
        fields.map((field) => [field, urlPage(page)]),
      );
    },
    save: async (
      write: (typeof WRITES)[number],
      url: string,
    ): Promise<unknown> => {
      await invoke(write.channel, write.request(url));
      const saved = received.at(-1)?.args[0];
      return pick(Array.isArray(saved) ? saved[0] : saved, 'startPage', 'url');
    },
  };
}

describe('start page URLs a paired controller sends back', () => {
  it('keep the stored credential byte for byte when unchanged, and never log it', async () => {
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (name) => jest.spyOn(console, name).mockImplementation(() => undefined),
    );
    const host = await pairedHost();
    for (const form of [
      'https://user:s3cret@pages.example.invalid/p',
      `${PAGE}?token=s3cret`,
      `${PAGE}?token=t%2Fs3cret%3D`,
      `${PAGE}?ref=main&token=s3cret#frag`,
      'https://user:pa/s3cret@pages.example.invalid/p@q',
    ]) {
      host.store(form);
      host.replies[IPC_CHANNELS.projectsLoad] = { items: sidebar(form) };
      const got = pick(
        await host.invoke(IPC_CHANNELS.projectsLoad),
        'items',
        0,
        'startPage',
        'url',
      );
      expect(got).toBe(controllerCredentialFreeUrl(form));
      expect(got).not.toContain('s3cret');
      for (const write of WRITES)
        expect(await host.save(write, String(got))).toBe(form);
    }
    expect(
      JSON.stringify([mockLogged, consoles.map((spy) => spy.mock.calls)]),
    ).not.toContain('s3cret');
  });

  it('strip only start page URLs at every depth without changing main replies', async (): Promise<void> => {
    const host = await pairedHost();
    const form =
      'https://user:pa55word@pages.example.invalid/p?ref=main&token=t0k3n';
    const reply = (url: string): unknown => ({
      startPage: urlPage(url),
      items: [{ cowork: { startPage: urlPage(url) } }],
      file: { startPage: { kind: 'file', path: 'README.md' } },
      link: { url: form },
    });
    const channels = CONTROLLER_SENT_BACK_URL_CHANNELS.filter(
      (channel) => !channel.startsWith('mcp-servers:'),
    );
    expect(channels).not.toContain('standalone-chat:import-project');
    expect(channels).toHaveLength(20);
    const stripped = reply(controllerCredentialFreeUrl(form));
    for (const channel of channels) {
      host.replies[channel] = reply(form);
      expect(await host.invoke(channel)).toEqual(stripped);
      expect(host.replies[channel]).toEqual(reply(form));
    }
  });

  it('get back only the credential of the field they replace', async () => {
    const tokened = `${PAGE}?token=f1eld`;
    const fields = WRITES.map((write) => write.replaces);
    for (const write of WRITES)
      for (const [stored, saved] of [
        [fields.filter((field) => field === write.replaces), tokened],
        [fields.filter((field) => field !== write.replaces), PAGE],
      ] as const) {
        const host = await pairedHost();
        host.store(tokened, stored);
        expect(await host.save(write, PAGE)).toBe(saved);
        expect(host.reads).toEqual([
          [
            PROJECT,
            write.replaces === 'worktreeManifest' ? 'worktree-1' : undefined,
          ],
        ]);
      }
  });

  it('never carry the stored credential to a changed host, port, scheme, path or query', async () => {
    const consoles = (['log', 'info', 'warn', 'error', 'debug'] as const).map(
      (name) => jest.spyOn(console, name).mockImplementation(() => undefined),
    );
    const host = await pairedHost();
    const stored =
      'https://u:t0k3n@pages.example.invalid:8443/a?ref=main&token=t0k3n';
    host.store(stored);
    host.replies[IPC_CHANNELS.projectsLoad] = { items: sidebar(stored) };
    await host.invoke(IPC_CHANNELS.projectsLoad);
    for (const url of [
      'https://other.example.invalid:8443/a?ref=main',
      'https://PAGES.example.invalid:8443/a?ref=main',
      'https://pages.example.invalid.:8443/a?ref=main',
      'https://pages.example.invalid/a?ref=main',
      'https://pages.example.invalid:8444/a?ref=main',
      'http://pages.example.invalid:8443/a?ref=main',
      'https://pages.example.invalid:8443/a/?ref=main',
      'https://pages.example.invalid:8443/A?ref=main',
      'https://pages.example.invalid:8443/%61?ref=main',
      'https://pages.example.invalid:8443/a?ref=dev',
      'https://pages.example.invalid:8443/a',
    ])
      for (const write of WRITES) expect(await host.save(write, url)).toBe(url);
    expect(
      JSON.stringify([
        host.received,
        mockLogged,
        consoles.map((spy) => spy.mock.calls),
      ]),
    ).not.toContain('t0k3n');
  });

  it('are stored exactly as sent when the controller typed a credential', async () => {
    const host = await pairedHost();
    host.store('https://old:s3cret@pages.example.invalid/p?token=0ld');
    for (const url of [
      `${PAGE}?token=n3w`,
      'https://me:n3w@pages.example.invalid/p',
      'https://other.example.invalid/p?token=n3w',
    ])
      for (const write of WRITES) expect(await host.save(write, url)).toBe(url);
  });

  it('are refused before anything changes when the stored one cannot be read', async () => {
    const host = await pairedHost(false);
    for (const write of WRITES)
      await expect(host.save(write, PAGE)).rejects.toThrow(
        CONTROLLER_START_PAGE_UNREADABLE,
      );
    expect(host.received).toEqual([]);
    const request = {
      workspaceId: PROJECT,
      startPage: urlPage(`${PAGE}?token=n3w`),
    };
    const channel = IPC_CHANNELS.workspaceSetStartPage;
    await host.invoke(channel, request);
    expect(host.received).toEqual([{ channel, args: [request] }]);
  });

  it('come from the sidebar the controller last loaded or saved, until its session ends', async () => {
    const writebacks = new ControllerUrlWritebacks(() =>
      Promise.resolve({ local: urlPage('https://elsewhere.invalid/?token=x') }),
    );
    const { projectsLoad, projectsSave } = IPC_CHANNELS;
    const save = async (): Promise<unknown> =>
      pick(
        await writebacks.merge('main', projectsSave, [sidebar(PAGE)]),
        ...[0, 0, 'startPage', 'url'],
      );
    const older = writebacks.begin('main', projectsLoad);
    const newer = writebacks.begin('main', projectsLoad);
    const loaded = (token: string, load: number | undefined): void =>
      writebacks.record(
        'main',
        projectsLoad,
        [],
        { items: sidebar(`${PAGE}?token=${token}`) },
        load,
      );
    loaded('rotated', newer);
    loaded('0ld', older);
    expect(await save()).toBe(`${PAGE}?token=rotated`);
    const typed = sidebar(`${PAGE}?token=typed`);
    for (const [result, token] of [
      [{ preservedWorkspaceIds: [PROJECT] }, 'rotated'],
      [{ warnings: [{ workspaceId: PROJECT }] }, 'rotated'],
      [{ success: true }, 'typed'],
    ] as const) {
      writebacks.record('main', projectsSave, [typed], result);
      expect(await save()).toBe(`${PAGE}?token=${token}`);
    }
    writebacks.clear();
    expect(await save()).toBe(PAGE);

    const clear = jest.spyOn(ControllerUrlWritebacks.prototype, 'clear');
    const host = await pairedHost();
    host.close();
    await flushRelay();
    expect(clear).toHaveBeenCalled();
  });

  it('are forgotten once the controller revokes its pairing', async () => {
    const host = await pairedHost();
    const [write] = WRITES;
    const loaded = `${PAGE}?token=l0aded`;
    host.store('https://elsewhere.example.invalid/?token=x');
    host.replies[IPC_CHANNELS.projectsLoad] = { items: sidebar(loaded) };
    await host.invoke(IPC_CHANNELS.projectsLoad);
    expect(await host.save(write, PAGE)).toBe(loaded);
    await host.revokePairing();
    expect(await host.save(write, PAGE)).toBe(PAGE);
  });

  it('merge by one rule: only the exact shown form takes the first stored value it matches', () => {
    const stored = 'https://u:p@h.example.invalid/x?token=t';
    const shown = 'https://h.example.invalid/x';
    const other = 'https://h.example.invalid/y';
    for (const [sent, values, merged] of [
      [shown, [stored], { kind: 'carry', value: stored }],
      [shown, [shown, stored], { kind: 'as-sent' }],
      [shown, [], { kind: 'as-sent' }],
      [other, [stored], { kind: 'changed' }],
      [`${other}?token=n`, [stored], { kind: 'as-sent' }],
      [other, [shown], { kind: 'as-sent' }],
    ] as const)
      expect(mergeControllerUrl(sent, values)).toEqual(merged);
  });

  it('are merged for exactly the fields recorded in remote-url-fields.json', () => {
    const recorded: unknown = JSON.parse(
      readFileSync(join(__dirname, '..', 'remote-url-fields.json'), 'utf8'),
    );
    const written = pick(recorded, 'written');
    const merged: Record<string, string[]> = {};
    for (const group of Array.isArray(written) ? written : []) {
      const channels = pick(group, 'channels');
      if (pick(group, 'merge') === 'as-sent' || !Array.isArray(channels))
        continue;
      for (const channel of channels.map(String))
        (merged[channel] ??= []).push(String(pick(group, 'field')));
    }
    const sorted = (
      fields: Readonly<Record<string, readonly string[]>>,
    ): unknown =>
      Object.fromEntries(
        Object.entries(fields).map(([channel, names]) => [
          channel,
          [...names].sort(),
        ]),
      );
    expect(sorted(merged)).toEqual(sorted(CONTROLLER_URL_WRITEBACK_FIELDS));
  });
});

it('a controller starting an MCP sign-in gets only the OAuth request parameters', async () => {
  const host = await pairedHost();
  const allowed =
    'response_type=code&client_id=app&redirect_uri=http%3A%2F%2F127.0.0.1%3A5000%2Fcb&scope=read&state=st4te&code_challenge=ch&code_challenge_method=S256&resource=https%3A%2F%2Fmcp.example.invalid&access_type=offline&prompt=select_account%20consent';
  host.replies[MCP_SERVER_CHANNELS.START_ACCOUNT] = {
    authorizationUrl: `https://user:pw@auth.example.invalid/authorize?${allowed}&code=c0de&client_secret=s3cret&access_token=t&token=t&unknown=x&ref=main#frag`,
  };
  expect(
    await host.invoke(MCP_SERVER_CHANNELS.START_ACCOUNT, {
      customUrl: 'https://mcp.example.invalid',
    }),
  ).toEqual({
    authorizationUrl: `https://auth.example.invalid/authorize?${allowed}`,
  });
});
