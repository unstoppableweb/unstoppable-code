import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CanopyClientError } from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import {
  IPC_CHANNELS,
  type ChatStateChangedEvent,
  type ChatStateSnapshot,
} from '@canopy/desktop-shared/types';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
} from '@canopy/protocol/chat-targets';
import { BrowserWindow, type WebContents } from 'electron';
import type * as ChatHostModule from '../../../../../core-daemon/src/chat-host';
import type * as DaemonModule from '../../../../../core-daemon/src/daemon';
import { socketPeerAddon } from '../../../../../core-daemon/src/__tests__/socket-peer-addon-fixture';
import { RevisionedChatSync } from '../../../renderer/src/stores/chat/revisioned-sync';
import { registerInitiatedPresentation } from '../../app-advisor/initiated-presentation-registration';
import * as ipcRegistration from '../../ipc/register';
import { registerWindowChatState } from '../../ipc/register-window-chat-state';
import { openDaemonChatSession } from '../daemon-chat-session';
import { createDesktopRuntime } from '../desktop-runtime';
import { noteDaemonTakeover } from '../daemon-takeovers';
import * as daemonAccess from '../electron-daemon-access';
import { createElectronDaemonConnectionService } from '../electron-daemon-connection';
import {
  ELECTRON_DAEMON_CLAIM_DEFINITIONS,
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../electron-daemon-host';
import {
  CHAT,
  eventually,
  patch,
  pause,
  SCOPE,
  seedWorkspace,
  tab,
  type DaemonChatRepository,
} from './daemon-chat-after-commit-suite';

interface DaemonModules {
  readonly daemon: typeof DaemonModule;
  readonly chatHost: typeof ChatHostModule;
}
type RunningDaemon = Awaited<ReturnType<typeof DaemonModule.startCanopyDaemon>>;

async function loadDaemon(): Promise<DaemonModules> {
  let loaded: DaemonModules | undefined;
  await jest.isolateModulesAsync(async () => {
    loaded = {
      daemon: await import('../../../../../core-daemon/src/daemon'),
      chatHost: await import('../../../../../core-daemon/src/chat-host'),
    };
  });
  if (!loaded) throw new Error('Expected the daemon modules');
  return loaded;
}
let daemonModules: Promise<DaemonModules> | undefined;

const STREAM_CLIENT = 'electron-main:chat-events';
const LOOP_MS = 1_500;

interface Rig {
  readonly app: {
    proven: boolean;
    reachable: boolean;
    drops?: boolean;
    readonly presents?: boolean;
    readonly startedByCli?: boolean;
  };
  opens(): number;
  drop(): Promise<void>;
  restart(): Promise<void>;
  rename(title: string): Promise<void>;
  shown(): string[];
  openChat(): Promise<{ titles(): readonly string[] }>;
  followTask(): Promise<{ ends(): number; heard(title: string): boolean }>;
  takeOver(keepsOwnership?: boolean): Promise<void>;
  startBotChat(): Promise<void>;
  orchestratorOpens(): number;
}

async function withRig(
  app: Rig['app'],
  run: (rig: Rig) => Promise<void>,
): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'c11183-')));
  const dataRoot = join(root, 'data');
  let ownerSecret = randomBytes(32);
  const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
  const previousDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataRoot;
  await mkdir(dataRoot, { mode: 0o700 });
  await seedWorkspace(dataRoot, SCOPE);
  const {
    daemon: { startCanopyDaemon },
    chatHost: { composeDaemonChatHost },
  } = await (daemonModules ??= loadDaemon());
  let repository: (() => DaemonChatRepository | undefined) | undefined;
  const start = (): Promise<RunningDaemon> =>
    startCanopyDaemon({
      dataRoot,
      runtimeMode: 'dev',
      buildVersion: 'test',
      brandId: 'canopy',
      secureDataRoot: join(root, 'secure'),
      coworkManagedDirName: '.canopy',
      environment: {
        HOME: root,
        TMPDIR: tmpdir(),
        PATH: process.env.PATH ?? '/usr/bin:/bin',
      },
      ...(app.startedByCli
        ? { socketPeerAddon: socketPeerAddon() }
        : { ownerSecret }),
      createAgentHost: (options) => {
        const host = composeDaemonChatHost(options);
        repository = (): DaemonChatRepository | undefined => host.repository();
        return host;
      },
    });
  let daemon = await start();
  const clients = new Set<ElectronDaemonClient>();
  const connect = async (): Promise<ElectronDaemonClient> => {
    if (!app.reachable)
      throw new CanopyClientError({
        kind: 'unavailable',
        message: 'The daemon is not running.',
        retry: { kind: 'same_request' },
      });
    const { endpoint, tokenRef } = daemon.descriptor;
    const client = await connectCanopyClient({
      endpoint: {
        kind: 'socket',
        path: endpoint.path,
        auth: { secret: await readFile(tokenRef, 'utf8'), dataRootHash },
      },
      clientName: 'chat-stream-refusal',
      clientVersion: '0',
      definitions: ELECTRON_DAEMON_DEFINITIONS,
      ...(app.proven && {
        desktopPeerProof: (connectionId: string): string =>
          createCanopyDesktopPeerProof(ownerSecret, connectionId, dataRootHash),
      }),
    });
    clients.add(client);
    return client;
  };
  const drop = async (): Promise<void> => {
    const open = Array.from(clients);
    clients.clear();
    await Promise.all(open.map((client) => client.close()));
  };
  const { authorityId } = await deriveLocalAuthorityIdentity(
    { brandId: 'canopy', dataRoot },
    hostLocalAuthorityObservation(),
  );
  const leaseListeners = new Set<() => void>();
  const pool = createElectronDaemonConnectionService<ElectronDaemonClient>({
    enabled: true,
    authorityId,
    attach: connect,
    onLeaseActive: () => {
      for (const listener of Array.from(leaseListeners)) listener();
    },
  });
  let opens = 0;
  jest.spyOn(daemonAccess, 'getElectronDaemonConnections').mockReturnValue({
    ...pool,
    get: async (caller, owner, options) => {
      const session = pool.get(caller, owner, options);
      if (caller.clientInstanceId !== STREAM_CLIENT) return session;
      opens += 1;
      await session;
      if (app.drops) setTimeout(() => void drop(), 20);
      return session;
    },
  });
  jest
    .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
    .mockResolvedValue({ authorityId, canonicalDataRoot: dataRoot });
  jest
    .spyOn(daemonAccess, 'onElectronDaemonLeaseActive')
    .mockImplementation((listener) => {
      leaseListeners.add(listener);
      return (): void => {
        leaseListeners.delete(listener);
      };
    });
  const stderr = jest.spyOn(process.stderr, 'write').mockReturnValue(true);
  const registration = jest
    .spyOn(ipcRegistration, 'registerIpcHandler')
    .mockImplementation(() => undefined);
  const sent: unknown[] = [];
  let openChat: RevisionedChatSync | undefined;
  const page: Pick<WebContents, 'id' | 'isCrashed' | 'send'> = {
    id: 11183,
    isCrashed: () => false,
    send: (channel, value: ChatStateChangedEvent) => {
      if (channel !== IPC_CHANNELS.chatStateChanged) return;
      sent.push(value);
      openChat?.handleEvent(value);
    },
  };
  const window = new BrowserWindow();
  Object.assign(window.webContents, page);
  jest.spyOn(BrowserWindow, 'getAllWindows').mockReturnValue([window]);
  let orchestratorOpens = 0;
  const runtime = createDesktopRuntime({
    getChatStatePort: () => null,
    chatEventsRoute: {
      route: () => 'daemon',
      platform: () => 'linux',
      queueRefresh: {
        read: () => Promise.resolve(null),
        send: () => undefined,
      },
      retryBanner: () => undefined,
      turnRecords: () => undefined,
      commits: {
        opened: () => undefined,
        commit: () => undefined,
        lost: () => undefined,
      },
      dataRoots: () =>
        Promise.resolve({ canonical: dataRoot, display: dataRoot }),
    },
  });
  const unregister = registerWindowChatState(null, () => [window], {
    dispatcher: runtime,
    resolveCaller: () => ({
      principalId: 'local-desktop-user',
      clientInstanceId: 'window',
      authorityId: 'local-desktop',
      interfaceKind: 'desktop',
      grants: ['core.chat.read'],
    }),
  });
  const presentation = app.presents
    ? registerInitiatedPresentation({
        dispatcher: runtime,
        surfaces: {
          ensureAppAdvisorWindow: () => {
            orchestratorOpens += 1;
            return Promise.reject(new Error('No window opens here.'));
          },
        },
      })
    : undefined;
  const declare = registration.mock.calls.find(
    ([channel]) => channel === IPC_CHANNELS.chatSetStateScopes,
  )?.[1];
  if (!declare) throw new Error('Expected the scope declaration handler');
  const declareScopes = (declaration: object): unknown =>
    Reflect.apply(declare, undefined, [
      { sender: window.webContents, senderFrame: null },
      declaration,
    ]);
  await declareScopes({ kind: 'all' });
  let commits = 0;
  const commit = async (
    ...mutations: Parameters<DaemonChatRepository['transact']>[1]
  ): Promise<void> => {
    const chats = repository?.();
    if (!chats) throw new Error('The daemon has no chat repository.');
    commits += 1;
    await chats.transact(SCOPE, mutations, {
      source: 'automation',
      mutationId: `refusal-${commits}`,
    });
  };
  try {
    await eventually(() => expect(repository?.()).toBeDefined());
    await commit(tab(CHAT));
    await run({
      app,
      opens: () => opens,
      drop,
      restart: async () => {
        await daemon.stop('test');
        daemon = await start();
      },
      rename: (title) => commit(patch({ title })),
      shown: () => sent.map((event) => JSON.stringify(event)),
      openChat: async () => {
        const titles: string[] = [];
        openChat = new RevisionedChatSync(
          {
            getState: async (): Promise<ChatStateSnapshot> => {
              const chats = repository?.();
              if (!chats) throw new Error('The daemon has no chat repository.');
              const { tabsFile, runtimeByChatId } = await chats.getState(SCOPE);
              return {
                schemaVersion: 1,
                ...SCOPE,
                revision: tabsFile.revision ?? 0,
                tabsFile,
                runtimeByChatId,
                archives: [],
                queue: [],
              };
            },
          },
          {
            installSnapshot: ({ tabsFile }): void => {
              const [{ title }] = tabsFile.tabs;
              if (titles.at(-1) !== title) titles.push(title);
            },
            applyCommittedEvent: ({ changes }): void => {
              for (const change of changes)
                if (
                  change.type === 'tab.metadata_patched' &&
                  typeof change.patch.title === 'string'
                )
                  titles.push(change.patch.title);
            },
            onTrackedScopesChanged: (scopes): void => {
              void declareScopes({ kind: 'scopes', scopes });
            },
          },
        );
        await openChat.hydrate(SCOPE.projectId, SCOPE.worktreeId);
        return { titles: (): readonly string[] => titles };
      },
      followTask: async () => {
        let ends = 0;
        const items: string[] = [];
        const client = await openDaemonChatSession(STREAM_CLIENT, [
          'core.chat.read',
        ]);
        await client.openStream(
          'core.chat.events',
          { scope: SCOPE },
          {
            onFrame: (frame) => {
              if (frame.kind === 'end') ends += 1;
              else items.push(JSON.stringify(frame.item));
            },
          },
        );
        return {
          ends: (): number => ends,
          heard: (title): boolean => items.some((item) => item.includes(title)),
        };
      },
      takeOver: async (keepsOwnership = true) => {
        const { endpoint, tokenRef } = daemon.descriptor;
        const claimant = await connectCanopyClient({
          endpoint: {
            kind: 'socket',
            path: endpoint.path,
            auth: { secret: await readFile(tokenRef, 'utf8'), dataRootHash },
          },
          clientName: 'chat-stream-takeover',
          clientVersion: '0',
          definitions: ELECTRON_DAEMON_CLAIM_DEFINITIONS,
        });
        const secret = randomBytes(32);
        try {
          await claimant.instruction('core.runtime.claimOwner', {
            secret: secret.toString('hex'),
          });
        } finally {
          await claimant.close();
        }
        if (keepsOwnership) {
          ownerSecret = secret;
          app.proven = true;
        }
        noteDaemonTakeover();
      },
      startBotChat: async () => {
        const chats = repository?.();
        if (!chats) throw new Error('The daemon has no chat repository.');
        await chats.transact(
          {
            projectId: APP_ADVISOR_PROJECT_ID,
            worktreeId: BOT_PRIMARY_SCOPE_ID,
          },
          [tab('bot-chat')],
          {
            source: 'automation',
            mutationId: 'bot-chat',
            initiated: {
              type: 'chat.initiated',
              chatId: 'bot-chat',
              userMessageId: 'bot-message',
              origin: { kind: 'automation', sourceId: 'automation-1' },
              presentation: 'open',
              acceptedAt: new Date().toISOString(),
            },
          },
        );
      },
      orchestratorOpens: () => orchestratorOpens,
    });
  } finally {
    unregister();
    presentation?.stop();
    await runtime.shutdown();
    await pool.dispose();
    await drop();
    await daemon.stop('test');
    jest.restoreAllMocks();
    stderr.mockRestore();
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    await rm(root, { recursive: true, force: true });
  }
}

const stepOf = (title: string): number => Number(title.split(' ')[1]);

async function hears(rig: Rig, title: string): Promise<void> {
  let renames = 0;
  await eventually(async () => {
    renames += 1;
    await rig.rename(`${title} ${renames}`);
    await pause(20);
    expect(rig.shown().some((event) => event.includes(title))).toBe(true);
  });
}

export function registerDaemonChatStreamRefusalSuite(): void {
  describe('the chat event stream on a background service this app has not proved it owns (CAN-11183)', () => {
    it('asks once for both of the app’s readers while the connection stays refused, then opens on the same service once the app reconnects as its owner', async () => {
      await withRig(
        { proven: false, reachable: true, presents: true },
        async (rig) => {
          await eventually(() => expect(rig.opens()).toBeGreaterThan(0));
          await pause(LOOP_MS);
          expect(rig.opens()).toBe(1);

          rig.app.proven = true;
          await pause(LOOP_MS);
          expect(rig.opens()).toBe(1);
          expect(rig.shown()).toEqual([]);

          await rig.drop();
          await hears(rig, 'Owned');
        },
      );
    }, 60_000);

    it('opens on a different service after a refusal', async () => {
      await withRig({ proven: false, reachable: true }, async (rig) => {
        await eventually(() => expect(rig.opens()).toBe(1));
        rig.app.proven = true;
        await rig.restart();
        await hears(rig, 'Restarted');
      });
    }, 60_000);

    it('delivers chat events at once to the app that owns the service', async () => {
      await withRig({ proven: true, reachable: true }, async (rig) => {
        await hears(rig, 'Own');
        expect(rig.opens()).toBe(1);
      });
    }, 60_000);

    it('keeps retrying a service it cannot reach, less and less often, and opens once it can', async () => {
      await withRig({ proven: true, reachable: false }, async (rig) => {
        await eventually(() => expect(rig.opens()).toBeGreaterThanOrEqual(3));
        const early = rig.opens();
        await pause(LOOP_MS);
        const later = rig.opens() - early;
        expect(later).toBeGreaterThan(0);
        expect(later).toBeLessThan(6);
        rig.app.reachable = true;
        await hears(rig, 'Reached');
      });
    }, 60_000);

    it('keeps waiting longer when the connection comes back but drops on every open', async () => {
      await withRig(
        { proven: true, reachable: true, drops: true },
        async (rig) => {
          await eventually(() => expect(rig.opens()).toBeGreaterThanOrEqual(3));
          const early = rig.opens();
          await pause(LOOP_MS);
          const later = rig.opens() - early;
          expect(later).toBeGreaterThan(0);
          expect(later).toBeLessThan(6);
          rig.app.drops = false;
          await hears(rig, 'Steady');
        },
      );
    }, 60_000);

    it('shows an open chat all it missed once this app takes over a running service, then every later change once and in order, and opens the Orchestrator again', async () => {
      await withRig(
        {
          proven: false,
          reachable: true,
          presents: true,
          startedByCli: true,
        },
        async (rig) => {
          const chat = await rig.openChat();
          await eventually(() => expect(rig.opens()).toBe(1));
          await rig.rename('Step 1');
          await rig.rename('Step 2');
          await pause(LOOP_MS);
          expect(chat.titles()).toEqual([`Title of ${CHAT}`]);

          await rig.takeOver();
          await eventually(() => expect(chat.titles().at(-1)).toBe('Step 2'));
          for (let step = 3; step <= 40; step += 1)
            await rig.rename(`Step ${step}`);
          await eventually(() => expect(chat.titles().at(-1)).toBe('Step 40'));
          expect(chat.titles().slice(1).map(stepOf)).toEqual(
            Array.from({ length: 39 }, (_, index) => index + 2),
          );
          expect(rig.opens()).toBe(2);

          await rig.startBotChat();
          await eventually(() => expect(rig.orchestratorOpens()).toBe(1));
        },
      );
    }, 60_000);

    it('neither repeats nor loses a change that an answer writes while this app takes the service over, and keeps a call or live share that follows the task', async () => {
      await withRig(
        { proven: false, reachable: true, startedByCli: true },
        async (rig) => {
          const chat = await rig.openChat();
          await eventually(() => expect(rig.opens()).toBe(1));
          const follower = await rig.followTask();
          const answer = (async (): Promise<void> => {
            for (let step = 1; step <= 150; step += 1) {
              await rig.rename(`Step ${step}`);
              await pause(5);
            }
          })();
          await pause(100);
          await rig.takeOver();
          await answer;
          await eventually(() => expect(chat.titles().at(-1)).toBe('Step 150'));
          const steps = chat.titles().slice(1).map(stepOf);
          expect(steps).toEqual(
            Array.from(new Set(steps)).sort((a, b) => a - b),
          );
          expect(follower.heard('Step 150')).toBe(true);
          expect(follower.ends()).toBe(0);
        },
      );
    }, 60_000);

    it('asks once more after a takeover, and stays refused if the app no longer owns the service', async () => {
      await withRig(
        {
          proven: false,
          reachable: true,
          presents: true,
          startedByCli: true,
        },
        async (rig) => {
          await eventually(() => expect(rig.opens()).toBe(1));
          await rig.takeOver(false);
          await eventually(() => expect(rig.opens()).toBe(2));
          await pause(LOOP_MS);
          await rig.rename('Not for this app');
          await pause(LOOP_MS);
          expect(rig.opens()).toBe(2);
          expect(rig.shown()).toEqual([]);
        },
      );
    }, 60_000);
  });
}
