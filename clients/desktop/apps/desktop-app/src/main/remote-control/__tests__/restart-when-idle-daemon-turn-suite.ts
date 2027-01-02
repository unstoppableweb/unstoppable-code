import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as realImmediate } from 'node:timers';
import type * as Electron from 'electron';
import type * as CorePlatform from '@canopy/core-platform';
import type * as AgentSession from '@canopy/core-runtime/node/agent/session';
import {
  createBotRegistryStore,
  type BotRegistryStore,
} from '@canopy/core-runtime/node/bots/registry-store';
import type { CoreUpdateHost } from '@canopy/core-runtime/update';
import type * as ChatCommits from '../../canopy-runtime/daemon-chat-commits';
import type * as ChatWork from '../../canopy-runtime/daemon-chat-work';
import type * as ChatScopeCommitTime from '../../lib/chat-scope-commit-time';
import type * as Updater from '../../updater';
import type * as UpdateHost from '../../updater/core-update-host';

type DaemonState = 'turn' | 'command' | 'idle' | 'unreachable' | 'unreadable';

interface UpdateHarness {
  readonly host: CoreUpdateHost;
  readonly daemon: {
    state: DaemonState;
    turnIn?: string;
    botChats: readonly string[] | 'unreadable';
  };
  readonly restarted: jest.Mock;
  readonly pass: (ms: number) => Promise<void>;
}

const HOUR_MS = 60 * 60 * 1_000;

type CreateBotStore = typeof createBotRegistryStore;

const openBotStore = (
  create: CreateBotStore,
  filePath: string,
): BotRegistryStore =>
  create({
    filePath,
    now: () => new Date('2026-12-25T00:00:00.000Z'),
    isEnabled: () => true,
    projectExists: () => Promise.resolve(true),
    log: () => undefined,
  });

async function withCustomBot(
  run: (harness: UpdateHarness) => Promise<void>,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'restart-when-idle-bot-'));
  const botsFile = join(root, 'bots.json');
  try {
    await openBotStore(createBotRegistryStore, botsFile).create({
      name: 'Plan Bot',
    });
    await withDownloadedUpdate(run, botsFile);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function withDownloadedUpdate(
  run: (harness: UpdateHarness) => Promise<void>,
  botsFile?: string,
): Promise<void> {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
  const daemon: UpdateHarness['daemon'] = {
    state: 'turn',
    botChats: [],
  };
  const restarted = jest.fn();
  const update = { version: '2.0.0' };
  const nativeUpdater = new EventEmitter();
  const appUpdater = new EventEmitter();
  const autoUpdater = Object.assign(appUpdater, {
    quitAndInstall: restarted,
    setFeedURL: jest.fn(),
    checkForUpdates: jest.fn(() => Promise.resolve(null)),
    downloadUpdate: jest.fn(() => {
      appUpdater.emit('update-downloaded', update);
      nativeUpdater.emit('update-downloaded');
      return Promise.resolve([]);
    }),
  });
  const mocked = [
    'electron',
    'electron-updater',
    '@canopy/core-platform',
    '@canopy/core-runtime/node/agent/session',
    '../../canopy-runtime/daemon-chat-work',
    '../../canopy-runtime/electron-daemon-access',
    '../../lib/chat-scope-commit-time',
    '../../lib/github-auth',
    '../../lib/preferences-store',
    '../../lib/sidebar-items',
  ];
  let updater: typeof Updater | undefined;
  let turnCheck: Promise<unknown> = Promise.resolve();
  const sessionResolver = globalThis.__canopyAgentSessionRuntimeTestResolver;
  try {
    jest.doMock('electron', () => {
      const electron = jest.requireActual<typeof Electron>('electron');
      return {
        ...electron,
        app: {
          ...electron.app,
          getVersion: (): string => '1.0.0',
          isPackaged: true,
        },
        autoUpdater: nativeUpdater,
      };
    });
    jest.doMock('electron-updater', () => ({
      __esModule: true,
      default: { autoUpdater },
      autoUpdater,
    }));
    jest.doMock('@canopy/core-platform', () => ({
      ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
      hostPlatformOperatingSystem: (): 'darwin' => 'darwin',
    }));
    jest.doMock('@canopy/core-runtime/node/agent/session', () => {
      const session = jest.requireActual<typeof AgentSession>(
        '@canopy/core-runtime/node/agent/session',
      );
      session.setAgentSessionRuntimeTestResolver(
        () =>
          ({
            hasActiveChatWork: (): boolean => false,
            subscribeChatSessionActivity: (): (() => void) => () => undefined,
          }) as unknown as AgentSession.AgentSessionRuntimePort,
      );
      return session;
    });
    jest.doMock('../../canopy-runtime/daemon-chat-work', () => {
      const work = jest.requireActual<typeof ChatWork>(
        '../../canopy-runtime/daemon-chat-work',
      );
      return {
        ...work,
        hasAnyDaemonChatTurn: (): Promise<boolean> => {
          const check = work.hasAnyDaemonChatTurn();
          turnCheck = check.catch(() => undefined);
          return check;
        },
      };
    });
    jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
      getElectronDaemonFilesContext: (): Promise<object> =>
        Promise.resolve({ authorityId: 'daemon', canonicalDataRoot: '/' }),
      getElectronDaemonConnections: (): object => ({
        get: (): Promise<object> =>
          daemon.state === 'unreachable'
            ? Promise.reject(new Error('The daemon is not running.'))
            : Promise.resolve({
                client: {
                  signal: new AbortController().signal,
                  manifest: { has: (): boolean => true },
                  query: (
                    operation: string,
                    params: unknown,
                  ): Promise<object | null> => {
                    if (operation === 'core.workEntry.list') {
                      if (daemon.botChats === 'unreadable')
                        return Promise.reject(
                          new Error('The list is unreadable.'),
                        );
                      return Promise.resolve({
                        entries: daemon.botChats.map((id) => ({
                          id,
                          title: id,
                          createdAt: '2026-12-25T00:00:00.000Z',
                        })),
                        revision: 'revision-1',
                      });
                    }
                    const scope: unknown = Reflect.get(Object(params), 'scope');
                    const turnHere =
                      daemon.turnIn === undefined ||
                      daemon.turnIn ===
                        Reflect.get(Object(scope), 'worktreeId');
                    if (daemon.state === 'unreadable')
                      return Promise.resolve(null);
                    const turnsOnly =
                      Reflect.get(Object(params), 'runningTurnsOnly') === true;
                    return Promise.resolve({
                      snapshots: [],
                      ...(daemon.state === 'turn' &&
                        turnHere &&
                        turnsOnly && {
                          runningTurns: [
                            { chatId: 'chat-1', userMessageId: 'message-1' },
                          ],
                        }),
                      ...(Reflect.get(Object(params), 'backgroundWork') ===
                        true && {
                        backgroundWork:
                          daemon.state === 'command'
                            ? [{ chatId: 'chat-1', liveTaskCount: 1 }]
                            : [],
                      }),
                    });
                  },
                },
              }),
      }),
    }));
    jest.doMock('../../lib/chat-scope-commit-time', () => ({
      ...jest.requireActual<typeof ChatScopeCommitTime>(
        '../../lib/chat-scope-commit-time',
      ),
      readChatScopeCommittedAt: (): Promise<number> =>
        Promise.resolve(Date.now() - HOUR_MS),
    }));
    jest.doMock('../../lib/github-auth', () => ({
      resolveGitHubToken: (): Promise<null> => Promise.resolve(null),
    }));
    jest.doMock('../../lib/preferences-store', () => ({
      readPreferencesFile: (): Promise<object> =>
        Promise.resolve({
          automaticUpdateChecks: false,
          autoDownloadUpdates: false,
        }),
    }));
    jest.doMock('../../lib/sidebar-items', () => ({
      readAllSidebarItems: (): Promise<object> =>
        Promise.resolve({
          version: 1,
          items: [
            {
              id: 'project-1',
              type: 'single-repo',
              name: 'Project',
              worktrees: [{ uuid: 'worktree-1' }],
            },
          ],
        }),
    }));
    await jest.isolateModulesAsync(async () => {
      const botStore =
        botsFile === undefined
          ? undefined
          : openBotStore(
              jest.requireActual<{ createBotRegistryStore: CreateBotStore }>(
                '@canopy/core-runtime/node/bots/registry-store',
              ).createBotRegistryStore,
              botsFile,
            );
      jest
        .requireActual<typeof ChatCommits>(
          '../../canopy-runtime/daemon-chat-commits',
        )
        .setDaemonChatBotHomesForTests({
          labs: () =>
            Promise.resolve({
              ready: true,
              experiments:
                botsFile === undefined ? [] : [{ id: 'bots', enabled: true }],
            }),
          store: () =>
            botStore
              ? Promise.resolve(botStore)
              : Promise.reject(new Error('No Bot file is read here')),
        });
      updater = jest.requireActual<typeof Updater>('../../updater');
      const host = jest
        .requireActual<typeof UpdateHost>('../../updater/core-update-host')
        .createDesktopCoreUpdateHost();
      updater.startUpdater(() => null);
      autoUpdater.emit('update-available', update);
      await updater.downloadUpdate();
      updater.reportRendererBusyState(false);
      await run({
        host,
        daemon,
        restarted,
        pass: async (ms) => {
          for (let passed = 0; passed < ms; passed += 500) {
            await jest.advanceTimersByTimeAsync(500);
            await turnCheck;
            for (let turn = 0; turn < 20; turn += 1)
              await new Promise<void>((resolve) => realImmediate(resolve));
          }
        },
      });
    });
  } finally {
    updater?.stopUpdater();
    globalThis.__canopyAgentSessionRuntimeTestResolver = sessionResolver;
    for (const name of mocked) jest.dontMock(name);
    jest.useRealTimers();
  }
}

export function registerRestartWhenIdleDaemonTurnSuite(): void {
  describe('a restart-when-idle update and core-daemon chat turns', () => {
    it.each(['turn', 'command'] as const)(
      'waits while a daemon %s runs, and restarts once it ends',
      (state) =>
        withDownloadedUpdate(async ({ host, daemon, restarted, pass }) => {
          daemon.state = state;
          host.scheduleRestart();
          await pass(60_000);
          expect(restarted).not.toHaveBeenCalled();
          expect(host.blockers()).toMatchObject({ activeChatWork: true });

          daemon.state = 'idle';
          await pass(30_000);
          expect(restarted).toHaveBeenCalledTimes(1);
        }),
    );

    it("waits while a custom Bot's chat beside its Primary waits for the person, though the app has seen no change in it, and restarts once it ends", () =>
      withCustomBot(async ({ host, daemon, restarted, pass }) => {
        daemon.botChats = ['entry-idle', 'entry-waiting'];
        daemon.turnIn = 'entry-waiting';
        host.scheduleRestart();
        await pass(60_000);
        expect(restarted).not.toHaveBeenCalled();
        expect(host.blockers()).toMatchObject({ activeChatWork: true });

        daemon.state = 'idle';
        await pass(30_000);
        expect(restarted).toHaveBeenCalledTimes(1);
      }));

    it("waits while core-daemon can't list a custom Bot's chats, and restarts once it lists none that run", () =>
      withCustomBot(async ({ host, daemon, restarted, pass }) => {
        daemon.state = 'idle';
        daemon.botChats = 'unreadable';
        host.scheduleRestart();
        await pass(60_000);
        expect(restarted).not.toHaveBeenCalled();
        expect(host.blockers()).toMatchObject({ activeChatWork: true });

        daemon.botChats = [];
        await pass(90_000);
        expect(restarted).toHaveBeenCalledTimes(1);
      }));

    it.each(['unreachable', 'unreadable'] as const)(
      'waits while the daemon is %s, and a restart the person asks for still runs at once',
      (state) =>
        withDownloadedUpdate(async ({ host, daemon, restarted, pass }) => {
          daemon.state = state;
          host.scheduleRestart();
          await pass(120_000);
          expect(restarted).not.toHaveBeenCalled();

          await host.installNow();
          expect(restarted).toHaveBeenCalledTimes(1);
        }),
    );
  });
}
