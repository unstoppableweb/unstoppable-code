import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import { registerHookDaemonOutageSuite } from '../canopy-runtime/__tests__/hook-daemon-outage-suite';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../canopy-runtime/desktop-runtime';
import {
  deriveDesktopIpcCaller,
  type DesktopIpcEvent,
  type DesktopIpcSender,
} from '../canopy-runtime/desktop-ipc-caller';
import { registerLifecycleJournalHandlers } from '../ipc/lifecycle-journal';
import { registerRepoHandlers } from '../ipc/repos';

type Handler = (event: DesktopIpcEvent, request?: unknown) => Promise<unknown>;
const mockHandlers = new Map<string, Handler>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    mockHandlers.set(channel, handler);
  },
}));
const mockBridges = new Set<number>();
const mockDeviceOf = (sender: { id: number }): string | null =>
  mockBridges.has(sender.id) ? 'device-1' : null;
jest.mock('../remote-control/host/bridge-window', () => ({
  ...jest.requireActual<object>('../remote-control/host/bridge-window'),
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    mockDeviceOf(sender),
}));

jest.setTimeout(120_000);

const PAGE = 'file:///Applications/Canopy.app/renderer/index.html';
const window = (id: number, url = PAGE): DesktopIpcSender => ({
  id,
  mainFrame: { url, detached: false, isDestroyed: () => false },
  getURL: () => url,
  isDestroyed: () => false,
});
const APP = window(1);
const OTHER_PAGE = window(2, 'https://example.invalid/');
const BRIDGE = window(7);
const FUTURE = window(8);
const TOKEN = 'https://x-access-token:secret@example.invalid/org/token.git';
const NO_TOKEN = 'https://example.invalid/org/token.git';
const SCP = 'deploy@example.invalid:org/scp.git';
const PLAIN = 'https://example.invalid/org/plain.git';

let dir: string;
let runtime: DesktopCanopyDispatcher;
const previousDataDir = process.env.CANOPY_DATA_DIR;

const repo = (name: string): string => join(dir, 'repos', name);
function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    typeof value === 'string' ? value : JSON.stringify(value),
  );
}
const invoke = async (
  channel: string,
  sender: DesktopIpcSender,
  request?: unknown,
): Promise<unknown> =>
  mockHandlers.get(channel)?.(
    { sender, senderFrame: sender.mainFrame },
    request,
  );
const remoteUrl = (sender: DesktopIpcSender, name: string): Promise<unknown> =>
  invoke(IPC_CHANNELS.repoGetRemoteUrl, sender, { repoPath: repo(name) });

beforeAll(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), 'tunnel-remote-url-')));
  process.env.CANOPY_DATA_DIR = join(dir, 'data');
  const local = join(dir, 'local.git');
  const origins = {
    token: TOKEN,
    scp: SCP,
    plain: PLAIN,
    folder: local,
    file: `file://${local}`,
    unrecorded: TOKEN,
  };
  for (const [name, origin] of Object.entries(origins)) {
    mkdirSync(repo(name), { recursive: true });
    for (const args of [
      ['init', '-q', '-b', 'main'],
      ['remote', 'add', 'origin', origin],
    ])
      execFileSync('git', ['-C', repo(name), ...args], { stdio: 'pipe' });
  }
  const workspaces = join(dir, 'data', 'workspaces');
  const recorded = Object.keys(origins).filter((id) => id !== 'unrecorded');
  write(join(workspaces, 'index.json'), {
    version: 1,
    workspaces: recorded.map((id, order) => ({
      id,
      name: id,
      type: 'single-repo',
      color: '#38BDF8',
      collapsed: false,
      order,
    })),
  });
  for (const id of recorded)
    write(join(workspaces, id, 'workspace.json'), {
      version: 1,
      repos: [],
      type: 'single-repo',
      repoPath: repo(id),
    });

  runtime = createDesktopRuntime();
  registerLifecycleJournalHandlers();
  registerRepoHandlers({
    dispatcher: runtime,
    resolveCaller: (event) => {
      const future = event.sender === FUTURE;
      const caller = deriveDesktopIpcCaller(
        future ? { sender: APP, senderFrame: APP.mainFrame } : event,
        {
          getAppWindows: () =>
            [APP, OTHER_PAGE].map((webContents) => ({
              isDestroyed: (): false => false,
              webContents,
            })),
          packagedRendererUrls: [PAGE],
          resolveRemoteBridgeSender: mockDeviceOf,
        },
      );
      return future ? { ...caller, principalId: 'future-interface' } : caller;
    },
  });
});
afterAll(async () => {
  await runtime.shutdown();
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => {
  mockBridges.clear();
  mockBridges.add(BRIDGE.id);
});

describe('what a paired device learns about this computer', () => {
  it('shows this app each repository’s remote exactly as Git has it', async () => {
    const local = join(dir, 'local.git');
    for (const [name, url] of [
      ['token', TOKEN],
      ['unrecorded', TOKEN],
      ['scp', SCP],
      ['folder', local],
    ])
      expect(await remoteUrl(APP, name)).toEqual({ remoteUrl: url });
  });

  it.each<[string, DesktopIpcSender]>([
    ['a paired device', BRIDGE],
    ['a paired device using the app’s own window', APP],
    ['any other kind of caller', FUTURE],
  ])('sends %s no credentials and no local paths', async (_name, sender) => {
    if (sender === APP) mockBridges.add(APP.id);
    for (const [name, url] of [
      ['token', NO_TOKEN],
      ['unrecorded', NO_TOKEN],
      ['scp', 'example.invalid:org/scp.git'],
      ['plain', PLAIN],
      ['folder', null],
      ['file', null],
    ] as const)
      expect(await remoteUrl(sender, name)).toEqual({ remoteUrl: url });
  });

  it('answers no window that is not the app or a paired device', async () => {
    mockBridges.clear();
    for (const sender of [
      BRIDGE,
      OTHER_PAGE,
      { ...APP, mainFrame: window(1).mainFrame },
    ])
      await expect(remoteUrl(sender, 'token')).rejects.toThrow(
        'Untrusted desktop IPC sender.',
      );
  });

  it('hides where unfinished deletions are kept from a paired device, which can still set them aside', async () => {
    const inspect = IPC_CHANNELS.lifecycleJournalInspect;
    const quarantine = IPC_CHANNELS.lifecycleJournalQuarantine;
    const places = (
      root: string,
      at: (...parts: string[]) => string,
    ): Record<string, string> => ({
      locationLabel: at(root, 'w5', 'destructive-lifecycles'),
      quarantineLocationLabel: at(root, 'w5', 'quarantined-lifecycles'),
    });
    const home = process.platform === 'win32' ? '%USERPROFILE%' : '~';
    const here = places(join(dir, 'data').replace(homedir(), home), join);
    const hidden = places('<data>', (...parts) => parts.join('/'));
    const records = ['a', 'b'].map((letter) => `${letter.repeat(64)}.json`);
    for (const [sender, { locationLabel }] of [
      [BRIDGE, hidden],
      [APP, here],
    ] as const)
      expect(await invoke(inspect, sender)).toEqual({
        status: 'clear',
        locationLabel,
      });
    for (const name of records)
      write(join(dir, 'data/w5/destructive-lifecycles', name), '{ no');
    for (const [sender, shown, name] of [
      [BRIDGE, hidden, records[0]],
      [APP, here, records[1]],
    ] as const) {
      const found = await invoke(inspect, sender);
      expect(found).toMatchObject({ status: 'unreadable-entries', ...shown });
      const identity = /"identity":"([^"]+)"/.exec(
        JSON.stringify(found).slice(JSON.stringify(found).indexOf(name)),
      )?.[1];
      const moved = await invoke(quarantine, sender, { name, identity });
      expect(moved).toMatchObject({
        status: 'quarantined',
        name,
        quarantineLocationLabel: shown.quarantineLocationLabel,
      });
      const again = await invoke(quarantine, sender, { name, identity }).catch(
        String,
      );
      expect(again).toContain('This record is no longer there');
      if (sender === BRIDGE)
        expect(JSON.stringify([found, moved, again])).not.toContain(
          basename(dir),
        );
    }
  });
});

registerHookDaemonOutageSuite();
