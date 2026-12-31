import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { createFilesystemPathPreviewReader } from '@canopy/core-runtime/node';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import type { WorkerFilesystemPathPreviewReadResult } from '@canopy/protocol/canopy-core';
import { readFilePreviewWithRetry } from '../../../renderer/src/lib/read-file-preview';
import {
  createDaemonPathPreviewRoute,
  type DaemonPathPreviewRoute,
  type DaemonPathPreviewRouteOptions,
} from '../daemon-path-preview-route';
import {
  createElectronDaemonCallerLifetime,
  type ElectronDaemonCallerLifetime,
} from '../electron-daemon-caller-lifetime';
import { FakeSender, localCaller } from './daemon-files-route-harness';

const HUNG = ['/share/1.png', '/share/2.png', '/share/3.png'];
const PICTURE = '/disk/picture.png';
const BUSY = { status: 'unavailable', retry: { kind: 'same_request' } };

interface Tracked {
  shown?: string;
  error?: unknown;
  afterMs?: number;
}
function track(
  read: Promise<{ readonly resolvedPath?: string } | object>,
): Tracked {
  const startedAt = performance.now();
  const tracked: Tracked = {};
  read
    .then(
      (value) => {
        if ('resolvedPath' in value) tracked.shown = value.resolvedPath;
      },
      (error: unknown) => {
        tracked.error = error;
      },
    )
    .finally(() => {
      tracked.afterMs = performance.now() - startedAt;
    });
  return tracked;
}

export function registerDaemonPathPreviewWaitSuite(): void {
  describe('a file preview behind files that hang', () => {
    const window = new FakeSender(1);
    let started: string[];
    let hung: Map<string, PromiseWithResolvers<void>>;
    let slowMs: Record<string, number>;
    let readInDaemon: ReturnType<typeof createFilesystemPathPreviewReader>;
    let lifetime: ElectronDaemonCallerLifetime;
    let route: DaemonPathPreviewRoute;
    const ask = (
      path: string,
      sender = window,
    ): Promise<WorkerFilesystemPathPreviewReadResult> =>
      route.readPathPreview({ path }, { caller: localCaller(sender), sender });
    const pass = (ms: number): Promise<void> =>
      jest.advanceTimersByTimeAsync(ms);
    const hangDaemon = (): void => {
      for (const path of HUNG) void readInDaemon({ path });
    };

    beforeEach(() => {
      jest.useFakeTimers();
      started = [];
      slowMs = {};
      hung = new Map(HUNG.map((path) => [path, Promise.withResolvers()]));
      readInDaemon = createFilesystemPathPreviewReader(async ({ path }) => {
        started.push(path);
        await hung.get(path)?.promise;
        await new Promise((resolve) => setTimeout(resolve, slowMs[path] ?? 0));
        return {
          resolvedPath: path,
          preview: {
            kind: 'image',
            mediaType: 'image/png',
            data: '',
            sizeBytes: 1,
            modifiedAtMs: 1,
          },
        };
      });
      const client = {
        query: (
          _name: string,
          params: { path: string },
        ): Promise<WorkerFilesystemPathPreviewReadResult> =>
          readInDaemon(params),
      };
      const run = (
        _operation: string,
        call: (session: typeof client, options: object) => Promise<unknown>,
      ): Promise<unknown> =>
        call(client, {
          metadata: { deadlineAt: new Date(Date.now() + 30_000).toISOString() },
          signal: new AbortController().signal,
        });
      lifetime = createElectronDaemonCallerLifetime();
      route = createDaemonPathPreviewRoute({
        lifetime,
        isFullControlBridge: () => false,
        sessions: {
          run: run as unknown as DaemonPathPreviewRouteOptions['sessions']['run'],
        },
      });
    });
    afterEach(() => {
      route.dispose();
      lifetime.disposeAll();
      jest.useRealTimers();
    });

    it('says it is busy within 5 seconds, whoever asked for the files that hang', async () => {
      hangDaemon();
      const behindOthers = track(ask(PICTURE));
      await pass(5_000);
      expect(readIpcOperationFailure(behindOthers.error)).toMatchObject(BUSY);
      expect(started).toEqual(HUNG);

      for (const { resolve } of hung.values()) resolve();
      await pass(100);
      hung = new Map(HUNG.map((path) => [path, Promise.withResolvers()]));
      started.length = 0;
      for (const path of HUNG) track(ask(path));
      await pass(2_500);
      expect(started).toEqual(HUNG);
      const behindOwn = track(ask(PICTURE));
      await pass(5_000);
      expect(readIpcOperationFailure(behindOwn.error)).toMatchObject(BUSY);
    });

    it('is shown when a place frees in time, also after others gave up or closed their window', async () => {
      hangDaemon();
      const closing = new FakeSender(2);
      const refused = track(ask(PICTURE));
      const left = track(ask('/disk/left.png', closing));
      await pass(1_000);
      closing.destroy();
      await pass(4_000);
      expect(refused.error).toBeInstanceOf(Error);
      expect(left.error).toBeInstanceOf(CanopyOperationError);

      const inTime = track(ask(PICTURE));
      await pass(1_000);
      for (const { resolve } of hung.values()) resolve();
      await pass(500);
      expect(inTime.shown).toBe(PICTURE);
      const next = ['/disk/a.png', '/disk/b.png', '/disk/c.png'];
      const after = next.map((path) => track(ask(path)));
      await pass(500);
      expect(after.map(({ shown }) => shown)).toEqual(next);
    });

    it('is shown when it, or what it waits behind, is only slow', async () => {
      slowMs = { '/disk/1.png': 20_000, '/disk/2.png': 2_500 };
      slowMs['/disk/3.png'] = slowMs[PICTURE] = 2_500;
      const paths = Object.keys(slowMs);
      const asked = paths.map((path) => track(ask(path)));
      await pass(25_000);
      expect(asked.map(({ shown }) => shown)).toEqual(paths);
    });

    it('gives up and shows the file tile after 30 to 40 seconds of trying', async () => {
      const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
      Object.defineProperty(globalThis, 'window', {
        configurable: true,
        value: {
          api: {
            readFilePreview: ({ absolutePath }: { absolutePath: string }) =>
              ask(absolutePath).catch((error: unknown) => {
                throw new Error(JSON.stringify(readIpcOperationFailure(error)));
              }),
          },
          appErrors: {
            resolveOperationFailure: (message: string): unknown =>
              JSON.parse(message),
          },
        },
      });
      try {
        hangDaemon();
        const tile = track(
          readFilePreviewWithRetry(
            { absolutePath: PICTURE },
            new AbortController().signal,
          ),
        );
        await pass(240_000);
        expect(tile.error).toBeInstanceOf(Error);
        expect(tile.afterMs).toBeGreaterThanOrEqual(30_000);
        expect(tile.afterMs).toBeLessThanOrEqual(40_000);
      } finally {
        if (previous) Object.defineProperty(globalThis, 'window', previous);
        else Reflect.deleteProperty(globalThis, 'window');
      }
    });
  });
}
