/**
 * The managed Antigravity CLI installs, verifies and reports its status
 * through one owner (antigravity-runtime:status, :host-support, :install,
 * :cancel and the :progress event), and all five tunnel under remote control,
 * so a controller installs on the controlled computer. Host support answers
 * from the manifest alone. The
 * download is the real installer against a fake GitHub release: a tiny tgz
 * whose sha256 and sha512 this test computes and pins into the artifact.
 */
import type * as CorePlatform from '@canopy/core-platform';
import type * as ConfigPaths from '@canopy/execution-engine/pipelines/config-paths';
import type * as RuntimeArtifacts from '@canopy/desktop-shared/node/antigravity/runtime-artifacts';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { c as createTar } from 'tar';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type { AntigravityRuntimeStatus } from '@canopy/desktop-shared/types/antigravity-runtime';
import { IPC_REMOTE_DISPOSITIONS } from '@canopy/desktop-shared/remote-control/channel-dispositions';
import type * as Verification from '@canopy/desktop-shared/node/managed-runtime/verification';
import { verifyManagedExecutable } from '@canopy/desktop-shared/node/managed-runtime/verification';
import { isMirrored } from '../../remote-control/host/main-window-pushes';

type Handler = (event: unknown, ...args: unknown[]) => unknown;
const handlers = new Map<string, Handler>();
jest.mock('../register', () => ({
  registerIpcHandler: (channel: string, handler: Handler): void => {
    handlers.set(channel, handler);
  },
}));

const mockWindows = new Set<unknown>();
jest.mock('electron', () => ({
  BrowserWindow: {
    fromWebContents: (contents: unknown): object | null =>
      mockWindows.has(contents) ? {} : null,
  },
}));

const mockSent: Array<[string, AntigravityRuntimeStatus]> = [];
jest.mock('../../lib/web-contents-send', () => ({
  sendToWebContents: (
    _contents: unknown,
    channel: string,
    data: AntigravityRuntimeStatus,
  ): void => {
    mockSent.push([channel, data]);
  },
}));
jest.mock('../../antigravity/feature-flag', () => ({
  isAntigravityHarnessEnabled: (): boolean => true,
  assertAntigravityHarnessEnabled: (): void => undefined,
}));

let mockRoot = '';
jest.mock('@canopy/execution-engine/pipelines/config-paths', () => ({
  ...jest.requireActual<typeof ConfigPaths>(
    '@canopy/execution-engine/pipelines/config-paths',
  ),
  getAntigravityRuntimeRootDir: (): string => mockRoot,
}));

// The real manifest entry for the platform, with the hashes of this test's
// archive. Each case can select a pinned or unpinned host.
let mockPlatform = 'darwin';
let mockArchitecture = 'arm64';
let mockPins = { integrity: '', archiveBytes: 0, executableSha256: '' };
jest.mock('@canopy/desktop-shared/node/antigravity/runtime-artifacts', () => {
  const actual = jest.requireActual<typeof RuntimeArtifacts>(
    '@canopy/desktop-shared/node/antigravity/runtime-artifacts',
  );
  return {
    ...actual,
    getAntigravityRuntimeArtifact: ():
      | RuntimeArtifacts.AntigravityRuntimeArtifact
      | undefined => {
      const real = actual.getAntigravityRuntimeArtifact(
        mockPlatform,
        mockArchitecture,
      );
      return real && { ...real, ...mockPins };
    },
  };
});

jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => mockPlatform,
}));
import * as integrity from '@canopy/desktop-shared/node/antigravity/runtime-integrity';

// The post-install refresh must not be served from the 15-second
// availability cache.
const mockMarkCatalogStale = jest.fn();
jest.mock('../../antigravity/models', () => ({
  markAntigravityCatalogStale: (): void => {
    mockMarkCatalogStale();
  },
}));

// Count lookups so a case can prove a read never resolved the CLI.
let mockResolutions = 0;
let mockUserCopy: string | undefined;
jest.mock('@canopy/desktop-shared/node/antigravity/runtime-resolution', () => ({
  resolveAntigravityExecutable: (): Promise<string> => {
    mockResolutions += 1;
    if (mockUserCopy) return Promise.resolve(mockUserCopy);
    return Promise.reject(
      new Error('Install Antigravity CLI 1.5.17, then refresh Google models.'),
    );
  },
}));

// The real digest check, counted, so a case can prove a read never hashed.
let mockHashes = 0;
jest.mock('@canopy/desktop-shared/node/managed-runtime/verification', () => {
  const actual = jest.requireActual<typeof Verification>(
    '@canopy/desktop-shared/node/managed-runtime/verification',
  );
  return {
    ...actual,
    verifyManagedExecutable: (
      ...args: Parameters<typeof actual.verifyManagedExecutable>
    ): ReturnType<typeof actual.verifyManagedExecutable> => {
      mockHashes += 1;
      return actual.verifyManagedExecutable(...args);
    },
  };
});

import { ANTIGRAVITY_RUNTIME_VERSION } from '@canopy/desktop-shared/node/antigravity/runtime-metadata';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { prepareAntigravitySignInRuntime } from '../../antigravity/connection';
import { registerAntigravityRuntimeHandlers } from '../antigravity-runtime';
import { createDesktopProviderHost } from '../../agent-providers/desktop-provider-host';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../../canopy-runtime/desktop-runtime';
import { createWorkerAgentAdapter } from '../../canopy-runtime/worker-agent-adapter';

// Host support is a projection of worker.agent.provider.platform.get on a
// real desktop dispatcher over the production desktop provider host.
let runtime: DesktopCanopyDispatcher | undefined;
/** Every worker query the handlers dispatch, by name. */
const dispatched: string[] = [];
const callerFor = (): CanopyCallerDescriptor => ({
  principalId: 'desktop-ipc',
  clientInstanceId: 'antigravity-runtime-owner',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
});

class FakeContents extends EventEmitter {
  public readonly mainFrame = {};
  public constructor(public readonly id: number) {
    super();
  }
  public isDestroyed(): boolean {
    return false;
  }
}

const RELEASE_STORAGE = 'https://release-assets.githubusercontent.com/agy';

interface Archive {
  bytes: Uint8Array<ArrayBuffer>;
  integrity: string;
  executableSha256: string;
}

async function archive(contents: string): Promise<Archive> {
  const source = mkdtempSync(join(tmpdir(), 'agy-src-'));
  const out = mkdtempSync(join(tmpdir(), 'agy-tgz-'));
  try {
    writeFileSync(join(source, 'antigravity'), contents, { mode: 0o755 });
    const file = join(out, 'runtime.tgz');
    await createTar({ gzip: true, cwd: source, file, portable: true }, [
      'antigravity',
    ]);
    const bytes = new Uint8Array(readFileSync(file));
    return {
      bytes,
      integrity: `sha512-${createHash('sha512').update(bytes).digest('base64')}`,
      executableSha256: createHash('sha256').update(contents).digest('hex'),
    };
  } finally {
    rmSync(source, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
}

function pin(served: Archive): void {
  mockPins = {
    integrity: served.integrity,
    archiveBytes: served.bytes.length,
    executableSha256: served.executableSha256,
  };
}

let body: () => BodyInit = () => Buffer.alloc(0);
let downloads = 0;
const realFetch = globalThis.fetch;

function fakeRelease(url: string | URL | Request): Promise<Response> {
  const target = new URL(url instanceof Request ? url.url : url);
  if (target.hostname === 'github.com') {
    downloads++;
    return Promise.resolve(
      new Response(null, {
        status: 302,
        headers: { location: RELEASE_STORAGE },
      }),
    );
  }
  if (target.href === RELEASE_STORAGE)
    return Promise.resolve(new Response(body(), { status: 200 }));
  return Promise.reject(new Error(`unexpected fetch ${target.href}`));
}

/** A release that sends a few bytes, then stalls until finished or aborted. */
function stalledRelease(served: Archive): {
  requested: Promise<void>;
  finish: () => void;
} {
  let finish: () => void = () => undefined;
  let markRequested: () => void = () => undefined;
  const requested = new Promise<void>((resolve) => {
    markRequested = resolve;
  });
  body = (): BodyInit =>
    new ReadableStream<Uint8Array>({
      start(controller): void {
        controller.enqueue(served.bytes.subarray(0, 8));
        finish = (): void => {
          controller.enqueue(served.bytes.subarray(8));
          controller.close();
        };
        markRequested();
      },
    });
  return { requested, finish: () => finish() };
}

function event(contents: FakeContents): object {
  return { sender: contents, senderFrame: contents.mainFrame };
}

function handler(channel: string): Handler {
  const found = handlers.get(channel);
  if (!found) throw new Error(`no handler for ${channel}`);
  return found;
}

async function invoke<T>(
  channel: string,
  contents: FakeContents,
  ...args: unknown[]
): Promise<T> {
  return (await handler(channel)(event(contents), ...args)) as T;
}

function phases(): string[] {
  const seen: string[] = [];
  for (const [channel, status] of mockSent) {
    expect(channel).toBe(IPC_CHANNELS.antigravityRuntimeProgress);
    if (seen.at(-1) !== status.phase) seen.push(status.phase);
  }
  return seen;
}

let main: FakeContents;
let nextWindow = 1;

beforeAll(() => {
  runtime = createDesktopRuntime({
    shutdownTimeoutMs: 25,
    workerAgentAdapter: createWorkerAgentAdapter({
      providerHost: createDesktopProviderHost(),
      sinkFor: () => null,
    }),
  });
  const dispatcher = runtime;
  registerAntigravityRuntimeHandlers({
    dispatcher: {
      query: (name, params, options) => {
        dispatched.push(name);
        return dispatcher.query(name, params, options);
      },
    },
    resolveCaller: callerFor,
  });
  globalThis.fetch = jest.fn(fakeRelease) as typeof fetch;
});
afterAll(async () => {
  globalThis.fetch = realFetch;
  await runtime?.shutdown();
});
beforeEach(() => {
  mockRoot = mkdtempSync(join(tmpdir(), 'agy-runtime-'));
  mockPlatform = 'darwin';
  mockArchitecture = 'arm64';
  mockSent.length = 0;
  mockMarkCatalogStale.mockClear();
  downloads = 0;
  main = new FakeContents(nextWindow++);
  mockWindows.add(main);
});
afterEach(async () => {
  // A failed case must not leave an install running for the next one to join.
  const { shutdownAntigravityRuntimeInstall } =
    await import('../../antigravity/connection');
  await shutdownAntigravityRuntimeInstall();
  rmSync(mockRoot, { recursive: true, force: true });
});

describe('Antigravity managed runtime owner', () => {
  it('reports Windows signature verification failures even when the managed digest matches', async () => {
    mockPlatform = 'win32';
    mockArchitecture = 'x64';
    const bytes = 'installer fixture';
    mockPins.executableSha256 = createHash('sha256')
      .update(bytes)
      .digest('hex');
    mkdirSync(join(mockRoot, ANTIGRAVITY_RUNTIME_VERSION));
    const file = join(mockRoot, ANTIGRAVITY_RUNTIME_VERSION, 'antigravity.exe');
    writeFileSync(file, bytes, { mode: 0o755 });
    const verifier = jest
      .spyOn(integrity, 'verifyAntigravityExecutable')
      .mockRejectedValue(
        new Error('Windows could not verify the Google signature.'),
      );
    try {
      const status = await invoke<AntigravityRuntimeStatus>(
        IPC_CHANNELS.antigravityRuntimeStatus,
        main,
      );
      expect(status).toMatchObject({
        installed: false,
        managed: false,
        phase: 'failed',
      });
      expect(status.error).toMatch(/signature/);
    } finally {
      verifier.mockRestore();
    }
  });

  it.each(['pinned', 'older'])(
    'sign-in reuses a %s user CLI only if its bytes match the release',
    async (contents) => {
      const served = await archive('pinned');
      pin(served);
      body = (): BodyInit => served.bytes;
      const external = mkdtempSync(join(tmpdir(), 'agy-path-'));
      try {
        mockUserCopy = join(external, 'agy');
        writeFileSync(mockUserCopy, contents, { mode: 0o755 });
        const onInstall = jest.fn();
        for (const id of ['first', 'second']) {
          await prepareAntigravitySignInRuntime(
            id,
            AbortSignal.timeout(10_000),
            onInstall,
          );
        }
        expect(downloads).toBe(contents === 'pinned' ? 0 : 1);
        expect(onInstall).toHaveBeenCalledTimes(downloads);
        expect(readFileSync(mockUserCopy, 'utf8')).toBe(contents);
        if (downloads)
          expect(
            readFileSync(
              join(mockRoot, ANTIGRAVITY_RUNTIME_VERSION, 'antigravity'),
              'utf8',
            ),
          ).toBe('pinned');
      } finally {
        mockUserCopy = undefined;
        rmSync(external, { recursive: true, force: true });
      }
    },
  );

  it('cancels a download started by sign-in and can try again', async () => {
    const served = await archive('pinned');
    pin(served);
    const release = stalledRelease(served);
    const controller = new AbortController();
    const pending = prepareAntigravitySignInRuntime(
      'cancel',
      controller.signal,
      jest.fn(),
    );
    await release.requested;
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(readdirSync(mockRoot)).toEqual([]);
    body = (): BodyInit => served.bytes;
    await prepareAntigravitySignInRuntime(
      'retry',
      AbortSignal.timeout(10_000),
      jest.fn(),
    );
    expect(downloads).toBe(2);
  });

  it('starts a fresh download when sign-in is replaced during installation', async () => {
    const served = await archive('pinned');
    pin(served);
    const requested = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    jest.mocked(globalThis.fetch).mockImplementationOnce(async (url) => {
      requested.resolve();
      await release.promise;
      return fakeRelease(url);
    });
    body = (): BodyInit => served.bytes;
    const controller = new AbortController();
    const pending = prepareAntigravitySignInRuntime(
      'cancel',
      controller.signal,
      jest.fn(),
    );
    await requested.promise;
    controller.abort();
    const cancelled = expect(pending).rejects.toThrow();
    const replacement = prepareAntigravitySignInRuntime(
      'retry',
      AbortSignal.timeout(10_000),
      release.resolve,
    );
    await Promise.all([cancelled, replacement]);
    expect(downloads).toBe(2);
  });

  it('installs the managed runtime and reports installed managed', async () => {
    const served = await archive('#!/bin/sh\necho agy 1.5.17\n');
    pin(served);
    body = (): BodyInit => served.bytes;

    const before = await invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeStatus,
      main,
    );
    expect(before).toMatchObject({
      supported: true,
      installed: false,
      managed: false,
      version: '1.5.17',
      phase: 'idle',
    });

    const status = await invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-1',
    );
    expect(status).toMatchObject({
      supported: true,
      installed: true,
      managed: true,
      version: '1.5.17',
      phase: 'installed',
    });
    expect(status.executable).toBe(
      join(mockRoot, ANTIGRAVITY_RUNTIME_VERSION, 'antigravity'),
    );
    expect(phases()).toEqual(['downloading', 'verifying', 'installed']);
    expect(downloads).toBe(1);

    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeStatus, main),
    ).resolves.toEqual(status);
  });

  it('keeps the previous install when a download is truncated', async () => {
    const first = await archive('#!/bin/sh\necho first\n');
    pin(first);
    body = (): BodyInit => first.bytes;
    const installed = await invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-1',
    );
    expect(installed.phase).toBe('installed');
    const executable = installed.executable ?? '';

    // A new pinned binary forces a download; the release stops mid-way.
    const second = await archive('#!/bin/sh\necho second build\n');
    pin(second);
    body = (): BodyInit => second.bytes.subarray(0, second.bytes.length - 10);
    const failed = await invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-2',
    );
    expect(failed).toMatchObject({ installed: false, phase: 'failed' });
    expect(failed.error).toBeTruthy();
    expect(downloads).toBe(2);

    // No half-installed version directory or staging left behind, and the
    // first copy is untouched.
    expect(readdirSync(mockRoot)).toEqual(['1.5.17']);
    await expect(
      verifyManagedExecutable(
        executable,
        first.executableSha256,
        AbortSignal.timeout(10_000),
        'Antigravity',
      ),
    ).resolves.toBeUndefined();
  });

  it('a second install while one is running joins it', async () => {
    const served = await archive('#!/bin/sh\necho joined\n');
    pin(served);
    body = (): BodyInit => served.bytes;
    const other = new FakeContents(nextWindow++);
    mockWindows.add(other);

    const [a, b] = await Promise.all([
      invoke<AntigravityRuntimeStatus>(
        IPC_CHANNELS.antigravityRuntimeInstall,
        main,
        'op-a',
      ),
      invoke<AntigravityRuntimeStatus>(
        IPC_CHANNELS.antigravityRuntimeInstall,
        other,
        'op-b',
      ),
    ]);
    expect(downloads).toBe(1);
    expect(a).toEqual(b);
    expect(a).toMatchObject({
      installed: true,
      managed: true,
      phase: 'installed',
    });
  });

  it('cancel stops a running install and leaves nothing installed', async () => {
    const served = await archive('#!/bin/sh\necho cancelled\n');
    pin(served);
    const release = stalledRelease(served);
    const running = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-c',
    );
    await release.requested;
    expect(phases()[0]).toBe('downloading');

    await invoke(IPC_CHANNELS.antigravityRuntimeCancel, main, 'op-c');
    await expect(running).resolves.toMatchObject({
      installed: false,
      phase: 'idle',
    });
    expect(readdirSync(mockRoot)).toEqual([]);

    // The card can install again afterwards.
    body = (): BodyInit => served.bytes;
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeInstall, main, 'op-d'),
    ).resolves.toMatchObject({ installed: true, phase: 'installed' });
  });

  it('a joining window closing does not cancel the install', async () => {
    const served = await archive('#!/bin/sh\necho shared\n');
    pin(served);
    const release = stalledRelease(served);
    const joiner = new FakeContents(nextWindow++);
    mockWindows.add(joiner);
    const started = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-origin',
    );
    await release.requested;
    // The owner joins in the same turn it starts watching the window.
    const watched = new Promise<void>((resolve) => {
      joiner.on('newListener', (name) => {
        if (name === 'destroyed') resolve();
      });
    });
    const joined = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      joiner,
      'op-joiner',
    );
    await watched;

    joiner.emit('destroyed');
    release.finish();

    await expect(started).resolves.toMatchObject({
      installed: true,
      managed: true,
      phase: 'installed',
    });
    // The gone window's own call ended when it went away (detached).
    await expect(joined).resolves.toMatchObject({ detached: true });
    expect(downloads).toBe(1);
  });

  // CAN-6718 review: install and cancel tunnel, so a controller that joined
  // another window's install could abort it. A joined window's Cancel only
  // detaches it: its own call answers at once, and the download continues
  // for the window that started it.
  it('a joined window’s cancel detaches it without stopping the install', async () => {
    const served = await archive('#!/bin/sh\necho shared\n');
    pin(served);
    const release = stalledRelease(served);
    const joiner = new FakeContents(nextWindow++);
    mockWindows.add(joiner);
    const started = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-origin-2',
    );
    await release.requested;
    // Registration joins synchronously after attaching the window listener.
    // Wait for that event so Cancel cannot overtake the joining install call.
    const watched = new Promise<void>((resolve) => {
      joiner.on('newListener', (name) => {
        if (name === 'destroyed') resolve();
      });
    });
    const joined = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      joiner,
      'op-joiner-2',
    );
    await watched;

    await invoke(IPC_CHANNELS.antigravityRuntimeCancel, joiner, 'op-joiner-2');
    // The joined window's own install answers without the download ending,
    // and says it detached, so its card leaves its progress state.
    await expect(joined).resolves.toMatchObject({
      installed: false,
      detached: true,
    });
    release.finish();
    await expect(started).resolves.toMatchObject({
      installed: true,
      managed: true,
      phase: 'installed',
    });
    expect(downloads).toBe(1);
  });

  // CAN-6718 review round 7: an operation ID belongs to the window that
  // registered it. Another window that sends the origin's ID, as a cancel or
  // by joining with it, can't stop the download.
  it('another window can’t cancel the install with the origin’s operation ID', async () => {
    const served = await archive('#!/bin/sh\necho owned\n');
    pin(served);
    const release = stalledRelease(served);
    const other = new FakeContents(nextWindow++);
    mockWindows.add(other);
    const started = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-origin-3',
    );
    await release.requested;

    await invoke(IPC_CHANNELS.antigravityRuntimeCancel, other, 'op-origin-3');
    // Joining with the origin's ID doesn't take it over either.
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeInstall, other, 'op-origin-3'),
    ).rejects.toThrow('Antigravity operation id is already in use.');
    await invoke(IPC_CHANNELS.antigravityRuntimeCancel, other, 'op-origin-3');
    other.emit('destroyed');
    await new Promise((resolve) => setTimeout(resolve, 5));

    release.finish();
    await expect(started).resolves.toMatchObject({
      installed: true,
      managed: true,
      phase: 'installed',
    });
    expect(downloads).toBe(1);
  });

  // CAN-6718 review round 9: an operation ID names one waiting call. A
  // repeated one from the same window would replace the first call's detach,
  // leaving it waiting after Cancel.
  it('refuses an operation ID that is already waiting, even from the same window', async () => {
    const served = await archive('#!/bin/sh\necho once\n');
    pin(served);
    const release = stalledRelease(served);
    const started = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-repeat',
    );
    await release.requested;
    const repeated = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-repeat',
    ).then(
      () => 'answered',
      (error: unknown) => (error instanceof Error ? error.message : 'failed'),
    );
    const outcome = await Promise.race([
      repeated,
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 200)),
    ]);
    release.finish();
    await started;
    expect(outcome).toBe('Antigravity operation id is already in use.');
  });

  // CAN-6718 review round 9: progress goes to the windows waiting on the
  // install. A copy sent to this computer's window isn't mirrored to every
  // controller.
  it('keeps install progress off the controller mirror', () => {
    expect(isMirrored(IPC_CHANNELS.antigravityRuntimeProgress)).toBe(false);
  });

  // CAN-6718 review round 12: a joined window that goes away ends its own
  // waiting call and progress, as its Cancel does; the download continues
  // for the window that started it.
  it('a joined window going away ends its waiting call without stopping the install', async () => {
    const served = await archive('#!/bin/sh\necho gone\n');
    pin(served);
    const release = stalledRelease(served);
    const joiner = new FakeContents(nextWindow++);
    mockWindows.add(joiner);
    const started = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-origin-gone',
    );
    await release.requested;
    const joined = invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      joiner,
      'op-joiner-gone',
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    joiner.emit('destroyed');
    const outcome = await Promise.race([
      joined,
      new Promise((resolve) => setTimeout(() => resolve('waiting'), 200)),
    ]);
    release.finish();
    await expect(started).resolves.toMatchObject({
      installed: true,
      phase: 'installed',
    });
    expect(outcome).toMatchObject({ installed: false, detached: true });
    expect(downloads).toBe(1);
  });

  it('reports a failed verification as not installed with a reason', async () => {
    const served = await archive('#!/bin/sh\necho genuine\n');
    pin(served);
    body = (): BodyInit => served.bytes;
    const installed = await invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-1',
    );
    writeFileSync(
      installed.executable ?? '',
      '#!/bin/sh\necho tampered binary\n',
    );

    const status = await invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeStatus,
      main,
    );
    expect(status).toMatchObject({
      supported: true,
      installed: false,
      managed: false,
      phase: 'failed',
    });
    expect(status.executable).toBeUndefined();
    expect(status.error).toMatch(/sha256/);
  });

  it('marks the Antigravity catalog stale after a managed install', async () => {
    const served = await archive('#!/bin/sh\necho fresh models\n');
    pin(served);
    body = (): BodyInit => served.bytes.subarray(0, served.bytes.length - 10);
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeInstall, main, 'op-fail'),
    ).resolves.toMatchObject({ phase: 'failed' });
    expect(mockMarkCatalogStale).not.toHaveBeenCalled();

    body = (): BodyInit => served.bytes;
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeInstall, main, 'op-ok'),
    ).resolves.toMatchObject({ phase: 'installed', managed: true });
    expect(mockMarkCatalogStale).toHaveBeenCalledTimes(1);
  });

  it('host support answers from the manifest without resolving or hashing the CLI', async () => {
    const served = await archive('#!/bin/sh\necho agy 1.5.17\n');
    pin(served);
    body = (): BodyInit => served.bytes;
    await invoke(IPC_CHANNELS.antigravityRuntimeInstall, main, 'op-1');
    // A managed copy is installed, so a status read would hash it.
    mockResolutions = 0;
    mockHashes = 0;
    dispatched.length = 0;
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeHostSupport, main),
    ).resolves.toBe(true);
    // The IPC is a projection of the worker query, not a main-only answer.
    expect(dispatched).toEqual(['worker.agent.provider.platform.get']);
    mockPlatform = 'win32';
    mockArchitecture = 'x64';
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeHostSupport, main),
    ).resolves.toBe(true);
    mockArchitecture = 'arm64';
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeHostSupport, main),
    ).resolves.toBe(false);
    expect([mockResolutions, mockHashes]).toEqual([0, 0]);
  });

  it('install is refused on Windows ARM64 without a pin', async () => {
    mockPlatform = 'win32';
    await expect(
      invoke(IPC_CHANNELS.antigravityRuntimeStatus, main),
    ).resolves.toMatchObject({ supported: false, installed: false });
    const refused = await invoke<AntigravityRuntimeStatus>(
      IPC_CHANNELS.antigravityRuntimeInstall,
      main,
      'op-1',
    );
    expect(refused).toMatchObject({
      supported: false,
      installed: false,
      phase: 'failed',
    });
    expect(downloads).toBe(0);
    expect(readdirSync(mockRoot)).toEqual([]);
  });

  it('tunnels status, install, cancel and progress to the controlled computer', () => {
    expect(IPC_REMOTE_DISPOSITIONS.antigravityRuntimeInstall).toBe('tunnel');
    expect(IPC_REMOTE_DISPOSITIONS.antigravityRuntimeCancel).toBe('tunnel');
    expect(IPC_REMOTE_DISPOSITIONS.antigravityRuntimeProgress).toBe('tunnel');
    expect(IPC_REMOTE_DISPOSITIONS.antigravityRuntimeStatus).toBe('tunnel');
    // A controller's picker follows the controlled computer's pin.
    expect(IPC_REMOTE_DISPOSITIONS.antigravityRuntimeHostSupport).toBe(
      'tunnel',
    );
  });
});
