import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { watch as watchPath } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CanopyClientError } from '@canopy/core-client';
import { connectCanopyClient } from '@canopy/core-client/node';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import {
  deriveLocalAuthorityIdentity,
  hostLocalAuthorityObservation,
} from '@canopy/core-platform';
import { createCanopyDesktopPeerProof } from '@canopy/core-transport';
import { createBotRegistryStore } from '@canopy/core-runtime/node/bots/registry-store';
import type { FilesystemNativeWatch } from '@canopy/core-runtime/node';
import {
  buildCodeReviewScopeKey,
  CODE_REVIEW_CHAT_PROJECT_ID,
  IPC_CHANNELS,
} from '@canopy/desktop-shared/types';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import {
  APP_ADVISOR_PROJECT_ID,
  BOT_PRIMARY_SCOPE_ID,
  projectIdForBotId,
} from '@canopy/protocol/chat-targets';
import {
  startCanopyDaemon,
  type RunningCanopyDaemon,
} from '../../../../../core-daemon/src/daemon';
import {
  seedFilesystemRecords,
  WORKTREE_IDS,
  worktreeHome,
} from '../../../../../core-daemon/src/__tests__/filesystem-fixtures';
import { registerFileTreeHandlers } from '../../ipc/file-tree';
import { registerCodeReviewTarget } from '../../lib/code-review-registry';
import { resolveWorktreeTargetIds } from '../../lib/resolve-worktree';
import {
  getWorkspaceType,
  registerWorkspaceTypes,
} from '../../lib/workspace-registry';
import { createDaemonFilesRoute } from '../daemon-files-route';
import {
  createDaemonWatchRoute,
  MAX_REFUSED_REOPENS,
} from '../daemon-watch-route';
import { createDesktopRuntime } from '../desktop-runtime';
import {
  createElectronDaemonCallerLifetime,
  type ElectronDaemonCallerLifetime,
} from '../electron-daemon-caller-lifetime';
import { markUnreachable } from '../electron-daemon-connection';
import {
  ELECTRON_DAEMON_DEFINITIONS,
  type ElectronDaemonClient,
} from '../electron-daemon-host';
import {
  bridgeCaller,
  FakeSender,
  localCaller,
} from './daemon-files-route-harness';

type Handler = (event: unknown, request: unknown) => Promise<unknown>;

class WatchSender extends FakeSender {
  public readonly refreshes: unknown[] = [];
  public readonly refreshListeners = new Set<(event: unknown) => void>();
  public send(channel: string, ...args: unknown[]): void {
    if (channel !== IPC_CHANNELS.fileTreeChanged) return;
    this.refreshes.push(args[0]);
    for (const listener of Array.from(this.refreshListeners)) listener(args[0]);
  }
  public unavailable(): unknown {
    return Reflect.get(Object(this.refreshes.at(-1)), 'watchUnavailable');
  }
  public getURL(): string {
    return 'about:blank';
  }
}

interface NativeWatch {
  readonly path: string;
  change(name: string): void;
  fail(code: string): void;
}

const LIMIT = hostOperatingSystem() === 'linux' ? 'linux-limit' : 'limit';
const systemError = (code: string): Error =>
  Object.assign(new Error(code), { code });

const DISK_FULL = 'ENOSPC';
const SINGLE = { projectId: 'single', worktreeId: WORKTREE_IDS.single };
const ADVISOR = {
  projectId: APP_ADVISOR_PROJECT_ID,
  worktreeId: BOT_PRIMARY_SCOPE_ID,
};
const SETTLE_MS = 400;
const refusedWith = (kind: string): unknown =>
  expect.objectContaining({ kind });

async function until(done: () => boolean, what: string): Promise<void> {
  for (let left = 400; left > 0; left -= 1) {
    if (done()) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

export function registerFileTreeWatchDaemonOwnerSuite(
  handlerOf: (channel: string) => Handler | undefined,
): void {
  describe('files in the Files tab', () => {
    const previousDataDir = process.env.CANOPY_DATA_DIR;
    const ownerSecret = randomBytes(32);
    const native = new Set<NativeWatch>();
    const clients = new Map<string, Promise<ElectronDaemonClient>>();
    const connected = new Set<ElectronDaemonClient>();
    const callers = new Map<number, CanopyCallerDescriptor>();
    const bridges = new Map<number, string>();
    let root: string;
    let dataRoot: string;
    let daemon: RunningCanopyDaemon;
    let authorityId: string;
    let runtime: ReturnType<typeof createDesktopRuntime>;
    let lifetime: ElectronDaemonCallerLifetime;
    let outage: boolean;
    let dial: PromiseWithResolvers<void> | null;
    let dials: number;
    let waits: number;
    let openedWatches: number;
    let useSystemWatch: boolean;
    let denied: string | null;
    let nextSender = 100;

    const countedWatch: FilesystemNativeWatch = (path, options, listener) => {
      if (denied !== null) throw systemError(denied);
      openedWatches += 1;
      const failed = new Set<(error: unknown) => void>();
      const entry: NativeWatch = {
        path,
        change: (name) => listener('change', name),
        fail: (code) => {
          for (const onError of Array.from(failed)) onError(systemError(code));
        },
      };
      native.add(entry);
      const system = useSystemWatch
        ? watchPath(path, options, listener)
        : undefined;
      return {
        close: (): void => {
          native.delete(entry);
          system?.close();
        },
        on: (event, onError): unknown => {
          failed.add(onError);
          return system?.on(event, onError);
        },
      };
    };

    async function connect(
      clientInstanceId: string,
      {
        proven = true,
        interfaceKind = 'desktop',
      }: { proven?: boolean; interfaceKind?: 'desktop' | 'cli' } = {},
    ): Promise<ElectronDaemonClient> {
      const { descriptor } = daemon;
      const dataRootHash = createHash('sha256').update(dataRoot).digest('hex');
      const client = await connectCanopyClient({
        endpoint: {
          kind: 'socket',
          path: descriptor.endpoint.path,
          auth: {
            secret: await readFile(descriptor.tokenRef, 'utf8'),
            dataRootHash,
          },
        },
        clientName: 'file-tree-watch',
        clientVersion: '0',
        definitions: ELECTRON_DAEMON_DEFINITIONS,
        ...(proven && {
          desktopPeerProof: (connectionId: string): string =>
            createCanopyDesktopPeerProof(
              ownerSecret,
              connectionId,
              dataRootHash,
            ),
        }),
      });
      connected.add(client);
      await client.instruction('core.client.lease.acquire', {
        clientInstanceId,
        interfaceKind,
        label: 'File tree watch',
        interactive: true,
        foreground: true,
        renewalIntervalMs: 15_000,
        _meta: { idempotencyKey: randomUUID() },
      });
      return client;
    }

    const connections = {
      get: async (
        caller: CanopyCallerDescriptor,
        owner: AbortSignal,
      ): Promise<{ client: ElectronDaemonClient; signal: AbortSignal }> => {
        dials += 1;
        await dial?.promise;
        if (outage)
          throw markUnreachable(
            new CanopyClientError({
              kind: 'unavailable',
              message: 'Desktop daemon is unreachable.',
              retry: { kind: 'never' },
            }),
            'connection_lost',
          );
        owner.throwIfAborted();
        const key = caller.clientInstanceId;
        const pending = clients.get(key) ?? connect(key);
        clients.set(key, pending);
        const client = await pending;
        return { client, signal: client.signal };
      },
    };

    const dropConnections = async (): Promise<void> => {
      clients.clear();
      await Promise.all(Array.from(connected, (client) => client.close()));
      connected.clear();
    };

    const localWindow = (): WatchSender => {
      const sender = new WatchSender((nextSender += 1));
      callers.set(sender.id, localCaller(sender));
      return sender;
    };
    const pairedWindow = (): WatchSender => {
      const sender = new WatchSender((nextSender += 1));
      callers.set(sender.id, bridgeCaller(sender, 'device-a'));
      bridges.set(sender.id, 'device-a');
      return sender;
    };
    const call = (
      channel: string,
      sender: WatchSender,
      request: object,
    ): Promise<unknown> => {
      const handler = handlerOf(channel);
      if (!handler) throw new Error(`${channel} was not registered`);
      return Promise.resolve(handler({ sender }, request));
    };
    const start = (sender: WatchSender, request: object): Promise<unknown> =>
      call(IPC_CHANNELS.fileTreeWatchStart, sender, request);
    const stop = (sender: WatchSender, request: object): Promise<unknown> =>
      call(IPC_CHANNELS.fileTreeWatchStop, sender, request);
    const watching = (): Promise<void> =>
      until(() => native.size > 0, 'a daemon watch');
    const noneWatching = (): Promise<void> =>
      until(() => native.size === 0, 'every daemon watch to close');

    const openWatch = async (
      sender: WatchSender,
      scope: { workspaceId: string; worktreeId: string },
      fileRootId: string,
    ): Promise<{
      close(): void;
      started: Promise<string>;
      ends: unknown[];
    }> => {
      const ends: unknown[] = [];
      const caller = callers.get(sender.id);
      if (!caller) throw new Error('Unknown window');
      const { handle, started } = await runtime.openFileTreeWatchForLegacyIpc(
        { scope, fileRootId },
        {
          caller,
          onFrame: (frame): void => {
            if (frame.kind === 'end') ends.push(frame.error);
          },
        },
        { sender },
      );
      return { close: () => handle.close(), started, ends };
    };

    const setBots = async (enabled: boolean): Promise<void> => {
      await mkdir(join(dataRoot, 'labs-experiments'), { recursive: true });
      await writeFile(
        join(dataRoot, 'labs-experiments', 'bots-effective.json'),
        JSON.stringify({ version: 1, enabled }),
      );
    };
    const createBot = async (): Promise<{
      projectId: string;
      home: string;
    }> => {
      await setBots(true);
      const store = createBotRegistryStore({
        filePath: join(dataRoot, 'bots.json'),
        now: () => new Date('2026-12-24T00:00:00.000Z'),
        isEnabled: () => true,
        projectExists: () => Promise.resolve(true),
        log: () => undefined,
      });
      await store.load();
      const bot = await store.create({
        name: 'Watched Bot',
        description: null,
        pins: [],
      });
      const projectId = projectIdForBotId(bot.botId);
      const home = join(dataRoot, 'app-workspaces', projectId, 'home');
      await mkdir(home, { recursive: true });
      return { projectId, home };
    };

    beforeAll(async () => {
      root = await realpath(await mkdtemp(join(tmpdir(), 'c9912w-')));
      dataRoot = join(root, 'data');
      await mkdir(dataRoot, { mode: 0o700 });
      await seedFilesystemRecords(dataRoot);
      await mkdir(
        join(dataRoot, 'app-workspaces', APP_ADVISOR_PROJECT_ID, 'home'),
        { recursive: true },
      );
      process.env.CANOPY_DATA_DIR = dataRoot;
      registerWorkspaceTypes(new Map([['single', 'single-repo']]));
      daemon = await startCanopyDaemon({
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
        ownerSecret,
        filesystemWatch: {
          watch: countedWatch,
          timing: { retryMinMs: 25, retryMaxMs: 50, availableAfterMs: 50 },
        },
      });
      ({ authorityId } = await deriveLocalAuthorityIdentity(
        { brandId: 'canopy', dataRoot },
        hostLocalAuthorityObservation(),
      ));
    }, 60_000);

    beforeEach(() => {
      outage = false;
      dial = null;
      dials = 0;
      waits = 0;
      openedWatches = 0;
      useSystemWatch = false;
      denied = null;
      lifetime = createElectronDaemonCallerLifetime();
      const shared = {
        lifetime,
        connections: (): typeof connections => connections,
        workspaceType: getWorkspaceType,
        resolveWorktreeTargetIds,
      };
      const files = createDaemonFilesRoute({
        ...shared,
        hostContext: () =>
          Promise.resolve({ authorityId, canonicalDataRoot: dataRoot }),
        coworkManagedDirName: '.canopy',
        displayDataRoot: () => dataRoot,
      });
      const watch = createDaemonWatchRoute({
        ...shared,
        hostContext: () => Promise.resolve({ authorityId }),
        isCurrentBridge: (sender, deviceId) =>
          bridges.get(sender.id) === deviceId,
        waitToReopen: async (signal) => {
          waits += 1;
          await delay(25, undefined, { signal });
        },
      });
      runtime = createDesktopRuntime({
        daemonFilesRoute: () => files,
        daemonWatchRoute: () => watch,
      });
      registerFileTreeHandlers(runtime, (event) => {
        const caller = callers.get(event.sender.id);
        if (!caller) throw new Error('Unknown window');
        return caller;
      });
    });

    afterEach(async () => {
      dial?.resolve();
      lifetime.disposeAll();
      await runtime.shutdown();
      await dropConnections();
      await noneWatching();
      callers.clear();
      bridges.clear();
    });

    afterAll(async () => {
      await daemon.stop('test');
      if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
      else process.env.CANOPY_DATA_DIR = previousDataDir;
      await rm(root, { recursive: true, force: true });
    });

    const watched = (): string[] => Array.from(native, ({ path }) => path);
    const showsUnavailable = (
      sender: WatchSender,
      reason: string | undefined,
    ): Promise<void> =>
      until(
        () => sender.refreshes.length > 0 && sender.unavailable() === reason,
        `the notice to be ${reason}`,
      );
    const changed = async (sender: WatchSender): Promise<unknown[]> => {
      sender.refreshes.length = 0;
      Array.from(native)[0]?.change('b.txt');
      await until(() => sender.refreshes.length > 0, 'a refresh');
      return sender.refreshes;
    };
    const closed = async (
      sender: WatchSender,
      request: object = SINGLE,
    ): Promise<void> => {
      await stop(sender, request);
      await noneWatching();
    };

    it.each<[string, () => WatchSender, typeof SINGLE, string]>([
      ['this computer', localWindow, SINGLE, 'checkout'],
      ['a paired computer', pairedWindow, SINGLE, 'checkout'],
      ['this computer', localWindow, ADVISOR, 'Bot home'],
      ['a paired computer', pairedWindow, ADVISOR, 'Bot home'],
    ])(
      'are watched for %s while its window asks, as soon as the system allows it (%#)',
      async (_who, open, request, place) => {
        denied = DISK_FULL;
        const sender = open();
        await start(sender, request);
        await showsUnavailable(sender, LIMIT);
        expect(native.size).toBe(0);
        denied = null;
        await watching();
        await showsUnavailable(sender, undefined);
        expect(watched()).toContain(
          place === 'checkout'
            ? worktreeHome(dataRoot, 'single')
            : join(dataRoot, 'app-workspaces', APP_ADVISOR_PROJECT_ID, 'home'),
        );
        expect(await changed(sender)).toEqual([{ ...request, changeCount: 1 }]);
        await closed(sender, request);
      },
    );

    it('are seen to change on the real disk', async () => {
      useSystemWatch = true;
      const sender = localWindow();
      await start(sender, SINGLE);
      await watching();
      const file = join(worktreeHome(dataRoot, 'single'), 'edited.txt');
      for (let edit = 0; edit < 40 && !sender.refreshes.length; edit += 1) {
        await writeFile(file, String(edit));
        await delay(100);
      }
      expect(sender.refreshes.length).toBeGreaterThan(0);
      await closed(sender);
    });

    it.each(['began in an outage', 'lost its connection', 'changed its owner'])(
      'refresh once when their watch %s, and are watched again',
      async (what) => {
        outage = what === 'began in an outage';
        const sender = localWindow();
        await start(sender, SINGLE);
        if (!outage) await watching();
        const before = openedWatches;
        const size = native.size;
        if (what === 'changed its owner') lifetime.renewAll();
        else {
          if (!outage) {
            outage = true;
            await dropConnections();
            await noneWatching();
          }
          await until(() => waits >= 3, 'retries');
          expect(openedWatches).toBe(before);
          expect(sender.refreshes).toEqual([]);
          outage = false;
        }
        await until(() => openedWatches >= Math.max(1, before * 2), 'a watch');
        await delay(SETTLE_MS);
        expect(sender.refreshes).toEqual([{ ...SINGLE, changeCount: 1 }]);
        if (size > 0) expect(native.size).toBe(size);
        await closed(sender);
      },
    );

    it.each(['stopped asking', 'closed', 'closed in an outage'])(
      'are never watched for a window that %s before the watch opened',
      async (what) => {
        const sender = localWindow();
        outage = what === 'closed in an outage';
        dial = outage ? null : Promise.withResolvers();
        const starting = start(sender, SINGLE);
        await until(() => (outage ? waits >= 2 : dials > 0), 'the start');
        if (what === 'stopped asking') await stop(sender, SINGLE);
        else sender.destroy();
        const after = dials;
        dial?.resolve();
        outage = false;
        await starting;
        await delay(SETTLE_MS);
        expect(openedWatches).toBe(0);
        expect(sender.refreshes).toEqual([]);
        if (!dial) expect(dials).toBe(after);
      },
    );

    it('are not watched after their window reloads, until it asks again', async () => {
      const sender = localWindow();
      await start(sender, SINGLE);
      await watching();
      const before = openedWatches;
      sender.emit('did-navigate');
      await noneWatching();
      await delay(SETTLE_MS);
      expect(openedWatches).toBe(before);
      await start(sender, SINGLE);
      await watching();
      sender.destroy();
      await noneWatching();
    });

    it('of a folder the service does not know are asked for only a few times', async () => {
      const { ends } = await openWatch(
        localWindow(),
        { workspaceId: 'single', worktreeId: WORKTREE_IDS.single },
        'missing-root',
      );
      await until(() => ends.length > 0, 'the refusal');
      expect(ends).toEqual([refusedWith('not_found')]);
      expect(waits).toBeLessThanOrEqual(MAX_REFUSED_REOPENS);
      const after = dials;
      await delay(SETTLE_MS);
      expect([dials, openedWatches]).toEqual([after, 0]);
    });

    it('are refused to a paired computer that uses the connection of another, or was unpaired', async () => {
      const stranger = pairedWindow();
      bridges.set(stranger.id, 'device-b');
      const borrowed = pairedWindow();
      callers.set(borrowed.id, bridgeCaller(pairedWindow(), 'device-a'));
      for (const sender of [stranger, borrowed])
        await expect(start(sender, SINGLE)).rejects.toThrow();

      outage = true;
      const unpaired = pairedWindow();
      await start(unpaired, SINGLE);
      await until(() => waits >= 2, 'retries');
      bridges.delete(unpaired.id);
      outage = false;
      await showsUnavailable(unpaired, 'refused');
      const after = waits;
      await delay(SETTLE_MS);
      expect([waits, openedWatches]).toEqual([after, 0]);
      expect(unpaired.refreshes).toHaveLength(1);
    });

    it('of a custom Bot are watched only while that Bot is available', async () => {
      const { projectId, home } = await createBot();
      const scope = {
        workspaceId: projectId,
        worktreeId: BOT_PRIMARY_SCOPE_ID,
      };
      for (const sender of [localWindow(), pairedWindow()]) {
        const watch = await openWatch(sender, scope, projectId);
        await expect(watch.started).resolves.toBe('watching');
        await watching();
        expect(watched()).toEqual([home]);
        watch.close();
        await noneWatching();
      }
      const opened = openedWatches;
      await setBots(false);
      const { ends } = await openWatch(localWindow(), scope, projectId);
      await until(() => ends.length > 0, 'the refusal');
      expect(ends).toEqual([refusedWith('failed_precondition')]);
      expect(openedWatches).toBe(opened);
    });

    it("of a Bot are refused to everything but this computer's own app", async () => {
      const open = async (
        client: ElectronDaemonClient,
        workspaceId: string,
        worktreeId: string,
      ): Promise<unknown[]> => {
        const ends: unknown[] = [];
        await client
          .openStream(
            'worker.filesystem.watch',
            { scope: { workspaceId, worktreeId }, fileRootId: workspaceId },
            {
              onFrame: (frame): void => {
                if (frame.kind === 'end') ends.push(frame.error);
              },
            },
          )
          .catch((error: unknown) => {
            ends.push(
              error instanceof CanopyClientError ? error.payload : error,
            );
          });
        return ends;
      };
      for (const client of [
        await connect('unproven-desktop', { proven: false }),
        await connect('command-line', { proven: false, interfaceKind: 'cli' }),
        await connect('proven-command-line', { interfaceKind: 'cli' }),
      ]) {
        const ends = await open(
          client,
          APP_ADVISOR_PROJECT_ID,
          BOT_PRIMARY_SCOPE_ID,
        );
        await until(() => ends.length > 0, 'the refusal');
        expect(ends).toEqual([refusedWith('permission_denied')]);
      }
      expect(openedWatches).toBe(0);
      const control = await connect('control', { proven: false });
      await open(control, 'single', WORKTREE_IDS.single);
      await watching();
    });

    it('of a code review are those of the project it belongs to', async () => {
      const target = { projectId: 'single', worktreeId: WORKTREE_IDS.single };
      const worktreeId = buildCodeReviewScopeKey(
        target.projectId,
        target.worktreeId,
      );
      await registerCodeReviewTarget(worktreeId, target);
      const watch = await openWatch(
        localWindow(),
        { workspaceId: CODE_REVIEW_CHAT_PROJECT_ID, worktreeId },
        CODE_REVIEW_CHAT_PROJECT_ID,
      );
      await watching();
      expect(watched()).toEqual([worktreeHome(dataRoot, 'single')]);
      watch.close();
      await noneWatching();
    });

    it('are never watched by the app itself', async () => {
      const ends: unknown[] = [];
      await runtime
        .openStream(
          'worker.filesystem.watch',
          {
            scope: { workspaceId: 'single', worktreeId: WORKTREE_IDS.single },
            fileRootId: 'single',
          },
          {
            caller: localCaller(localWindow()),
            onFrame: (frame): void => {
              if (frame.kind === 'end') ends.push(frame.error);
            },
          },
        )
        .catch((error: unknown) => {
          ends.push(Reflect.get(Object(error), 'payload'));
        });
      await until(() => ends.length > 0, 'the refusal');
      expect(ends).toEqual([refusedWith('capability_unavailable')]);
    });

    it.each([
      [DISK_FULL, LIMIT],
      ['EMFILE', LIMIT],
      ['ENFILE', LIMIT],
      ['EACCES', 'permission'],
      ['EPERM', 'permission'],
    ])(
      'say why they stopped being watched (%s), until they are again',
      async (code, reason) => {
        const sender = localWindow();
        await start(sender, SINGLE);
        await watching();
        denied = code;
        for (const entry of Array.from(native)) entry.fail(code);
        await showsUnavailable(sender, reason);
        denied = null;
        await watching();
        await showsUnavailable(sender, undefined);
        await closed(sender);
      },
    );

    it('say it to every window that shows them, also through an outage', async () => {
      denied = DISK_FULL;
      const windows = [localWindow(), pairedWindow()];
      for (const sender of windows) {
        await start(sender, SINGLE);
        await showsUnavailable(sender, LIMIT);
      }
      outage = true;
      await dropConnections();
      await until(() => waits >= 3, 'retries');
      for (const sender of windows) expect(sender.unavailable()).toBe(LIMIT);
      denied = null;
      outage = false;
      await watching();
      for (const sender of windows) {
        await showsUnavailable(sender, undefined);
        await stop(sender, SINGLE);
      }
      await noneWatching();
    });

    it('show a notice while they are not watched, and offer Try again after a refusal', async () => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
      const { createElement } = await import('react');
      const { renderToStaticMarkup } = await import('react-dom/server');
      const watch = await import('../../../renderer/src/lib/file-tree-watch');
      const { FileTreeWatchNotice } =
        await import('../../../renderer/src/components/activity/FileTreeWatchNotice');
      const { projectId, worktreeId } = SINGLE;
      const tab = [projectId, worktreeId] as const;
      const Notice = (): ReturnType<typeof createElement> | null => {
        const reason = watch.useFileTreeWatchUnavailable(...tab);
        return reason === null
          ? null
          : createElement(FileTreeWatchNotice, {
              projectId,
              worktreeId,
              reason,
              onResumed: () => undefined,
            });
      };
      const shown = (): string => renderToStaticMarkup(createElement(Notice));
      const openTab = (
        sender: WatchSender,
        startFileTreeWatch = (request: object): Promise<unknown> =>
          start(sender, request),
      ): Promise<void> => {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: {
            api: {
              startFileTreeWatch,
              stopFileTreeWatch: (request: object) => stop(sender, request),
              onFileTreeChanged: (listener: (event: unknown) => void) => {
                sender.refreshListeners.add(listener);
                return (): void => {
                  sender.refreshListeners.delete(listener);
                };
              },
            },
            setTimeout,
            clearTimeout,
          },
        });
        return watch.acquireFileTreeWatch(...tab);
      };
      const TITLE = 'File watching is temporarily unavailable';
      try {
        denied = DISK_FULL;
        await openTab(localWindow());
        await until(() => shown() !== '', 'the notice');
        expect(shown()).toContain(TITLE);
        expect(shown()).toContain(
          'The system has reached a file-watching or open-file limit.',
        );
        expect(shown()).not.toContain('Try again');
        denied = null;
        await until(() => shown() === '', 'the notice to clear');
        watch.releaseFileTreeWatch(...tab);
        await noneWatching();

        outage = true;
        const paired = pairedWindow();
        await openTab(paired);
        bridges.delete(paired.id);
        outage = false;
        await until(() => shown() !== '', 'the notice');
        expect(shown()).toContain(TITLE);
        expect(shown()).toContain('Try again');
        bridges.set(paired.id, 'device-a');
        await watch.restartFileTreeWatch(...tab);
        await watching();
        expect(shown()).toBe('');
        watch.releaseFileTreeWatch(...tab);
        await noneWatching();

        const older = openTab(localWindow(), () =>
          Promise.reject(new Error('The filesystem watch could not attach.')),
        );
        await expect(older).rejects.toThrow();
        expect(shown()).toContain(TITLE);
        watch.releaseFileTreeWatch(...tab);
        expect(shown()).toBe('');
      } finally {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else Reflect.deleteProperty(globalThis, 'window');
      }
    }, 60_000);
  });
}
