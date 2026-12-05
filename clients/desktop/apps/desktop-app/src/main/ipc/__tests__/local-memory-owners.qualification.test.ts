import {
  mkdir,
  mkdtemp,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BotsExperimentSnapshot } from '../../bots/gate';
import type * as ChangeEvents from '../../memory/local/change-events';
import type * as MemoryFiles from '@canopy/memory-store/memory-files';

const mockHandlers = new Map<string, (...args: unknown[]) => unknown>();
const mockRemoteBridgeIds = new Set<number>();
let mockBotsExperimentEnabled = true;
const mockLabsListeners = new Set<(snapshot: BotsExperimentSnapshot) => void>();

jest.mock('../../services/labs-experiments-runtime', () => ({
  getLabsExperimentsService: (): {
    onSnapshotChanged: (
      listener: (snapshot: BotsExperimentSnapshot) => void,
    ) => () => void;
  } => ({
    onSnapshotChanged(listener: (snapshot: BotsExperimentSnapshot) => void) {
      mockLabsListeners.add(listener);
      return (): void => {
        mockLabsListeners.delete(listener);
      };
    },
  }),
}));

function publishBotsExperiment(enabled: boolean): void {
  mockBotsExperimentEnabled = enabled;
  const snapshot: BotsExperimentSnapshot = {
    ready: true,
    experiments: [{ id: 'bots', enabled }],
  };
  for (const listener of mockLabsListeners) listener(snapshot);
}

type MockLocalMemoryPolicy =
  | { kind: 'bot'; botId: string }
  | { kind: 'blocked'; workspaceId: string }
  | { kind: 'unscoped' };
interface BotWatchAdmission {
  isCurrent(): boolean;
  onRegistered(): void;
}
type MockBotWatchArgs = [
  LocalMemoryScopeRequest,
  string,
  WebContents,
  BotWatchAdmission?,
];
const mockResolveLocalMemoryPolicy = jest.fn<
  Promise<MockLocalMemoryPolicy>,
  [{ projectId: string; worktreeId: string }]
>(() => Promise.resolve({ kind: 'bot', botId: 'app_advisor' }));
const mockWatchBotLocalMemoryScope = jest.fn<Promise<void>, MockBotWatchArgs>(
  finishBotWatchAdmission,
);

function finishBotWatchAdmission(
  ...[, , , admission]: MockBotWatchArgs
): Promise<void> {
  admission?.onRegistered();
  return Promise.resolve();
}
jest.mock('../register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));

const mockStoreCalls: string[] = [];
jest.mock('../../memory/local/memory-store', () => ({
  localMemoryStore: {
    resolve: (scope: LocalMemoryScopeRequest): { dir: string } => {
      if (scope.scope === 'bot') {
        const dataDir = process.env.CANOPY_DATA_DIR;
        if (dataDir === undefined)
          throw new Error('Bot memory fixtures need an owned data root.');
        return {
          dir: join(dataDir, 'bots', scope.botId, 'memory'),
        };
      }
      return { dir: 'unused-memory-scope' };
    },
    consolidateNow: (scope: { scope: string }): Promise<object> => {
      mockStoreCalls.push(`consolidate:${scope.scope}`);
      return Promise.resolve({
        recorded: true,
        finishedAt: '2026-11-10T00:00:00.000Z',
        outcome: { result: 'success' },
      });
    },
    consolidationStatus: (scope: { scope: string }): Promise<object> => {
      mockStoreCalls.push(`status:${scope.scope}`);
      return Promise.resolve({
        pendingNotes: 0,
        running: false,
        rebuilding: false,
        lastRunAt: null,
        lastResult: null,
        lastReason: null,
        lastConsolidatedAt: null,
      });
    },
    rebuild: (scope: { scope: string }): Promise<object> => {
      mockStoreCalls.push(`rebuild:${scope.scope}`);
      return Promise.resolve({
        status: 'completed',
        snapshotId: 'snap-1',
        restoredInboxNotes: 1,
        restoredImports: 0,
        runs: 1,
      });
    },
  },
}));
jest.mock('../../memory/local/change-events', () => ({
  broadcastLocalMemoryChanged: jest.fn(),
  dropBotLocalMemoryWatches: (): void => {
    jest
      .requireActual<typeof ChangeEvents>('../../memory/local/change-events')
      .dropBotLocalMemoryWatches();
  },
  unwatchLocalMemoryScope: jest.fn(),
  watchBotLocalMemoryScope: (
    scope: LocalMemoryScopeRequest,
    scopeDir: string,
    sender: WebContents,
    admission?: BotWatchAdmission,
  ): Promise<void> =>
    mockWatchBotLocalMemoryScope(scope, scopeDir, sender, admission),
  watchLocalMemoryScope: jest.fn(),
}));
// The existing CAN-6005 cases use user scopes and do not consult Bot policy.
jest.mock('../../remote-control/host/bridge-window', () => ({
  resolveRemoteBridgeSender: (sender: { id: number }): string | null =>
    mockRemoteBridgeIds.has(sender.id) ? 'paired-controller' : null,
}));
jest.mock('../../bots/gate', () => ({
  isBotsExperimentEnabled: (): boolean => mockBotsExperimentEnabled,
}));
jest.mock('../../memory/local/policy', () => ({
  resolveLocalMemoryPolicy: (options: {
    projectId: string;
    worktreeId: string;
  }): Promise<MockLocalMemoryPolicy> => mockResolveLocalMemoryPolicy(options),
}));

import { BrowserWindow, type WebContents } from 'electron';
import {
  IPC_CHANNELS,
  type LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import { projectIdForBotId } from '@canopy/protocol/chat-targets';
// Loads the host path module so the Bot memory containment check has its data root.
import '../../lib/paths';
import { hostRendererInView } from '../../lib/renderer-surface';
import {
  consolidateLocalMemoryNow,
  rebuildLocalMemory,
  registerLocalMemoryHandlers,
} from '../local-memory';
import { createMainWindowPushSource } from '../../remote-control/host/main-window-pushes';
import { sendToWebContents } from '../../lib/web-contents-send';
import { unwatchLocalMemoryScope } from '../../memory/local/change-events';

beforeAll(() => {
  registerLocalMemoryHandlers();
});
beforeEach(() => {
  mockStoreCalls.length = 0;
});

function handler(channel: string): (...args: unknown[]) => unknown {
  const registered = mockHandlers.get(channel);
  if (!registered) throw new Error(`No handler for ${channel}`);
  if (channel.startsWith('local-memory:')) {
    return (event, ...args) => {
      if (
        typeof event === 'object' &&
        event !== null &&
        !('senderFrame' in event) &&
        'sender' in event &&
        typeof event.sender === 'object' &&
        event.sender !== null
      ) {
        return registered(
          { ...event, ...memoryIpcEvent(event.sender) },
          ...args,
        );
      }
      return registered(event, ...args);
    };
  }
  return registered;
}

function memoryIpcEvent(sender: object): {
  sender: object;
  senderFrame: unknown;
} {
  if ('mainFrame' in sender) return { sender, senderFrame: sender.mainFrame };
  const senderFrame = {};
  Object.defineProperty(sender, 'mainFrame', { value: senderFrame });
  return { sender, senderFrame };
}

describe("the window's local memory handlers share App Advisor's owners (CAN-6005)", () => {
  it('IPC_CHANNELS.localMemoryConsolidate answers as consolidateLocalMemoryNow does', async () => {
    const viaWindow = await handler(IPC_CHANNELS.localMemoryConsolidate)(
      {},
      { scope: 'user' },
    );
    const windowCalls = [...mockStoreCalls];
    mockStoreCalls.length = 0;
    const shared = await consolidateLocalMemoryNow({ scope: 'user' });
    expect(viaWindow).toEqual(shared);
    expect(viaWindow).toMatchObject({
      lastRunAt: '2026-11-10T00:00:00.000Z',
      lastResult: 'success',
      lastConsolidatedAt: '2026-11-10T00:00:00.000Z',
    });
    expect(windowCalls).toEqual(mockStoreCalls);
    expect(windowCalls).toEqual(['consolidate:user', 'status:user']);
  });

  it('IPC_CHANNELS.localMemoryRebuild answers as rebuildLocalMemory does', async () => {
    const viaWindow = await handler(IPC_CHANNELS.localMemoryRebuild)(
      {},
      { scope: 'user' },
    );
    const windowCalls = [...mockStoreCalls];
    mockStoreCalls.length = 0;
    expect(viaWindow).toEqual(await rebuildLocalMemory({ scope: 'user' }));
    expect(windowCalls).toEqual(mockStoreCalls);
    expect(windowCalls).toEqual(['rebuild:user', 'status:user']);
  });
});

describe('Bot memory stays local to an active app Bot (BOTS-25)', () => {
  const memoryTestWindows: BrowserWindow[] = [];
  const trackedMemorySurfaces = new Set<WebContents>();
  let closeMemoryHandlers: (() => void) | undefined;

  beforeAll(() => {
    closeMemoryHandlers = registerLocalMemoryHandlers((sender) =>
      trackedMemorySurfaces.has(sender),
    );
  });

  afterAll(() => {
    closeMemoryHandlers?.();
  });

  const mockUnwatchLocalMemoryScope = jest.mocked(unwatchLocalMemoryScope);
  const originalGetAllWindows = Object.getOwnPropertyDescriptor(
    BrowserWindow,
    'getAllWindows',
  );
  const originalFromWebContents = Object.getOwnPropertyDescriptor(
    BrowserWindow,
    'fromWebContents',
  );
  let originalCanopyDataDir: string | undefined;

  function restoreWindowDescriptor(
    property: 'getAllWindows' | 'fromWebContents',
    descriptor: PropertyDescriptor | undefined,
  ): void {
    if (descriptor === undefined) {
      Reflect.deleteProperty(BrowserWindow, property);
      return;
    }
    Object.defineProperty(BrowserWindow, property, descriptor);
  }

  function installMemoryTestWindows(): void {
    Object.defineProperty(BrowserWindow, 'getAllWindows', {
      configurable: true,
      value: (): BrowserWindow[] => memoryTestWindows,
    });
    Object.defineProperty(BrowserWindow, 'fromWebContents', {
      configurable: true,
      value: (sender: WebContents): BrowserWindow | null =>
        memoryTestWindows.find((window) => window.webContents === sender) ??
        null,
    });
  }

  function makeMemoryTestWindow(id: number): BrowserWindow {
    const window = new BrowserWindow({});
    Object.defineProperty(window.webContents, 'id', {
      configurable: true,
      value: id,
    });
    memoryTestWindows.push(window);
    trackedMemorySurfaces.add(window.webContents);
    return window;
  }

  function actualChangeEvents(): typeof ChangeEvents {
    return jest.requireActual<typeof ChangeEvents>(
      '../../memory/local/change-events',
    );
  }

  async function waitForMemoryWatch(predicate: () => boolean): Promise<void> {
    const deadline = Date.now() + 2_000;
    while (!predicate()) {
      if (Date.now() >= deadline)
        throw new Error('Timed out waiting for the Bot memory watch.');
      await new Promise<void>((resolvePromise) =>
        setTimeout(resolvePromise, 10),
      );
    }
  }

  async function waitForLocalMemoryChange(): Promise<void> {
    await new Promise<void>((resolvePromise) =>
      setTimeout(
        resolvePromise,
        actualChangeEvents().LOCAL_MEMORY_CHANGE_DEBOUNCE_MS + 100,
      ),
    );
  }

  function deferred<T>(): {
    promise: Promise<T>;
    resolve(value: T): void;
  } {
    let resolvePromise: (value: T) => void = () => undefined;
    const promise = new Promise<T>((resolvePromiseValue) => {
      resolvePromise = resolvePromiseValue;
    });
    return { promise, resolve: resolvePromise };
  }

  async function usePrivateBotMemoryRoot(name: string): Promise<{
    scratchRoot: string;
    root: string;
    scopeDir: string;
  }> {
    const scratchRoot = resolve(process.cwd(), '__scratch__');
    await mkdir(scratchRoot, { recursive: true });
    const root = await mkdtemp(join(scratchRoot, `${name}-`));
    process.env.CANOPY_DATA_DIR = root;
    return {
      scratchRoot,
      root,
      scopeDir: join(root, 'bots', 'app_advisor', 'memory'),
    };
  }

  async function removePrivateBotMemoryRoot(
    scratchRoot: string,
    root: string,
  ): Promise<void> {
    const relativeRoot = relative(resolve(scratchRoot), resolve(root));
    if (
      relativeRoot === '' ||
      relativeRoot === '..' ||
      relativeRoot.startsWith(`..${sep}`) ||
      isAbsolute(relativeRoot)
    )
      throw new Error(
        'Refusing to remove a path outside the owned scratch root.',
      );
    await rm(root, { recursive: true, force: true });
  }

  beforeEach(() => {
    originalCanopyDataDir = process.env.CANOPY_DATA_DIR;
    installMemoryTestWindows();
    memoryTestWindows.length = 0;
    trackedMemorySurfaces.clear();
    mockRemoteBridgeIds.clear();
    mockBotsExperimentEnabled = true;
    mockResolveLocalMemoryPolicy.mockReset();
    mockResolveLocalMemoryPolicy.mockResolvedValue({
      kind: 'bot',
      botId: 'app_advisor',
    });
    mockUnwatchLocalMemoryScope.mockReset();
    mockWatchBotLocalMemoryScope.mockReset();
    mockWatchBotLocalMemoryScope.mockImplementation(finishBotWatchAdmission);
  });

  afterEach(() => {
    restoreWindowDescriptor('getAllWindows', originalGetAllWindows);
    restoreWindowDescriptor('fromWebContents', originalFromWebContents);
    memoryTestWindows.length = 0;
    mockRemoteBridgeIds.clear();
    mockBotsExperimentEnabled = true;
    if (originalCanopyDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = originalCanopyDataDir;
  });

  const botScope: LocalMemoryScopeRequest = {
    scope: 'bot',
    botId: 'app_advisor',
  };

  it('admits only active Bot scopes from known local app windows', async () => {
    const unclassified = new BrowserWindow({});
    Object.defineProperty(unclassified.webContents, 'id', { value: 202 });
    const bridge = makeMemoryTestWindow(203);
    mockRemoteBridgeIds.add(bridge.webContents.id);

    await expect(
      handler(IPC_CHANNELS.localMemoryConsolidationStatus)(
        { sender: unclassified.webContents },
        botScope,
      ),
    ).rejects.toThrow('Choose a memory workspace.');
    await expect(
      handler(IPC_CHANNELS.localMemoryConsolidationStatus)(
        { sender: bridge.webContents },
        botScope,
      ),
    ).rejects.toThrow('Choose a memory workspace.');
    expect(mockResolveLocalMemoryPolicy).not.toHaveBeenCalled();

    const local = makeMemoryTestWindow(201);
    // A healthy empty registry may expose the synthesized App Advisor record.
    const activeResult = await Promise.resolve(
      handler(IPC_CHANNELS.localMemoryConsolidationStatus)(
        { sender: local.webContents },
        botScope,
      ),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    const hostedWindow = makeMemoryTestWindow(216);
    const hostedRenderer = new BrowserWindow({});
    const unhostRenderer = hostRendererInView(
      hostedWindow.webContents,
      () => hostedRenderer.webContents,
    );
    trackedMemorySurfaces.delete(hostedWindow.webContents);
    trackedMemorySurfaces.add(hostedRenderer.webContents);
    const hostedResult = await Promise.resolve(
      handler(IPC_CHANNELS.localMemoryConsolidationStatus)(
        { sender: hostedRenderer.webContents },
        botScope,
      ),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    unhostRenderer();
    const activeBotScope: LocalMemoryScopeRequest = {
      scope: 'bot',
      botId: 'bot_01arz3ndektsv4rrffq69g5fav',
    };
    mockResolveLocalMemoryPolicy.mockResolvedValueOnce({
      kind: 'bot',
      botId: activeBotScope.botId,
    });
    const activeCustomBotResult = await Promise.resolve(
      handler(IPC_CHANNELS.localMemoryConsolidationStatus)(
        { sender: local.webContents },
        activeBotScope,
      ),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    mockResolveLocalMemoryPolicy.mockResolvedValueOnce({
      kind: 'blocked',
      workspaceId: projectIdForBotId(activeBotScope.botId),
    });
    const inactiveBotResult = await Promise.resolve(
      handler(IPC_CHANNELS.localMemoryConsolidationStatus)(
        { sender: local.webContents },
        activeBotScope,
      ),
    ).then(
      () => null,
      (error: unknown) => error,
    );
    mockResolveLocalMemoryPolicy.mockResolvedValueOnce({
      kind: 'bot',
      botId: 'another_bot',
    });
    const mismatchedBotResult = await Promise.resolve(
      handler(IPC_CHANNELS.localMemoryConsolidationStatus)(
        { sender: local.webContents },
        activeBotScope,
      ),
    ).then(
      () => null,
      (error: unknown) => error,
    );

    expect(activeResult).toBeNull();
    expect(hostedResult).toBeNull();
    expect(activeCustomBotResult).toBeNull();
    expect(mockResolveLocalMemoryPolicy).toHaveBeenCalledWith({
      projectId: projectIdForBotId('app_advisor'),
      worktreeId: projectIdForBotId('app_advisor'),
    });
    expect(mockResolveLocalMemoryPolicy).toHaveBeenCalledWith({
      projectId: projectIdForBotId(activeBotScope.botId),
      worktreeId: projectIdForBotId(activeBotScope.botId),
    });
    expect(inactiveBotResult).toEqual(
      expect.objectContaining({ message: 'Choose a memory workspace.' }),
    );
    expect(mismatchedBotResult).toEqual(
      expect.objectContaining({ message: 'Choose a memory workspace.' }),
    );
  });

  it('admits Bot memory only from tracked main and Advisor main frames', async () => {
    const main = makeMemoryTestWindow(261);
    const advisorView = new BrowserWindow({});
    trackedMemorySurfaces.add(advisorView.webContents);
    const remoteClient = new BrowserWindow({});
    const visualPreview = new BrowserWindow({});
    const advisorShell = new BrowserWindow({});
    memoryTestWindows.push(remoteClient, visualPreview, advisorShell);
    const status = handler(IPC_CHANNELS.localMemoryConsolidationStatus);
    const mainEvent = memoryIpcEvent(main.webContents);

    for (const event of [
      memoryIpcEvent(remoteClient.webContents),
      memoryIpcEvent(visualPreview.webContents),
      memoryIpcEvent(advisorShell.webContents),
      { ...mainEvent, senderFrame: {} },
      { ...mainEvent, senderFrame: null },
    ]) {
      await expect(status(event, botScope)).rejects.toThrow(
        'Choose a memory workspace.',
      );
    }
    expect(mockResolveLocalMemoryPolicy).not.toHaveBeenCalled();
    expect(mockStoreCalls).toEqual([]);

    await expect(status(mainEvent, botScope)).resolves.toEqual(
      expect.objectContaining({ pendingNotes: 0 }),
    );
    await expect(
      status(memoryIpcEvent(advisorView.webContents), botScope),
    ).resolves.toEqual(expect.objectContaining({ pendingNotes: 0 }));
    expect(mockStoreCalls).toEqual(['status:bot', 'status:bot']);
  });

  it('releases a Bot watch on Labs disable without a file event and keeps it released', async () => {
    const changeEvents = actualChangeEvents();
    const { root, scopeDir, scratchRoot } = await usePrivateBotMemoryRoot(
      'bots-memory-labs-transition',
    );
    try {
      await mkdir(scopeDir, { recursive: true });
      const owner = makeMemoryTestWindow(262);
      mockWatchBotLocalMemoryScope.mockImplementation(
        async (scope, directory, sender, admission) => {
          if (scope.scope === 'bot') {
            await changeEvents.watchBotLocalMemoryScope(
              scope,
              directory,
              sender,
              admission,
            );
          }
        },
      );
      await handler(IPC_CHANNELS.localMemoryWatch)(
        memoryIpcEvent(owner.webContents),
        botScope,
      );
      const watchedDirectories = (scope: LocalMemoryScopeRequest): string[] =>
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          scope,
        );
      expect(watchedDirectories(botScope)).toEqual([resolve(scopeDir)]);

      publishBotsExperiment(false);
      expect(watchedDirectories(botScope)).toEqual([]);
      publishBotsExperiment(true);
      expect(watchedDirectories(botScope)).toEqual([]);
    } finally {
      publishBotsExperiment(true);
      changeEvents.localMemoryChangeEventsTestExports.reset();
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('cancels a Bot watch pending in policy across a Labs off-on transition', async () => {
    const { root, scratchRoot } = await usePrivateBotMemoryRoot(
      'bots-memory-labs-pending-watch',
    );
    try {
      const owner = makeMemoryTestWindow(263);
      const policy = deferred<MockLocalMemoryPolicy>();
      mockResolveLocalMemoryPolicy.mockReturnValueOnce(policy.promise);
      const pending = handler(IPC_CHANNELS.localMemoryWatch)(
        memoryIpcEvent(owner.webContents),
        botScope,
      );
      try {
        expect(mockResolveLocalMemoryPolicy).toHaveBeenCalledTimes(1);
        publishBotsExperiment(false);
        publishBotsExperiment(true);
      } finally {
        policy.resolve({ kind: 'bot', botId: 'app_advisor' });
        await pending;
      }
      expect(mockWatchBotLocalMemoryScope).not.toHaveBeenCalled();
    } finally {
      publishBotsExperiment(true);
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('unwatches a valid Bot scope when admission is disabled and releases only its sender', async () => {
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-unwatch',
    );
    const { root, scratchRoot } = fixture;
    const owner = makeMemoryTestWindow(205);
    const other = makeMemoryTestWindow(206);
    try {
      await handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: owner.webContents },
        botScope,
      );
      await handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: other.webContents },
        botScope,
      );
      mockBotsExperimentEnabled = false;
      mockResolveLocalMemoryPolicy.mockResolvedValue({
        kind: 'blocked',
        workspaceId: projectIdForBotId('app_advisor'),
      });

      await expect(
        handler(IPC_CHANNELS.localMemoryUnwatch)(
          { sender: owner.webContents },
          botScope,
        ),
      ).resolves.toBeUndefined();

      expect(mockResolveLocalMemoryPolicy).toHaveBeenCalledTimes(2);
      expect(mockUnwatchLocalMemoryScope).toHaveBeenCalledTimes(1);
      expect(mockUnwatchLocalMemoryScope).toHaveBeenCalledWith(
        botScope,
        owner.webContents.id,
      );
      expect(mockUnwatchLocalMemoryScope).not.toHaveBeenCalledWith(
        botScope,
        other.webContents.id,
      );
    } finally {
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('cancels one pending Bot watch by sender and scope without consuming other references', async () => {
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-admission-keys',
    );
    const { root, scratchRoot } = fixture;
    const owner = makeMemoryTestWindow(207);
    const otherOwner = makeMemoryTestWindow(208);
    const otherBotScope: LocalMemoryScopeRequest = {
      scope: 'bot',
      botId: 'bot_01arz3ndektsv4rrffq69g5fav',
    };
    try {
      await handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: owner.webContents },
        botScope,
      );

      const sameScopePending = deferred<MockLocalMemoryPolicy>();
      const otherScopePending = deferred<MockLocalMemoryPolicy>();
      const otherSenderPending = deferred<MockLocalMemoryPolicy>();
      mockResolveLocalMemoryPolicy
        .mockReturnValueOnce(sameScopePending.promise)
        .mockReturnValueOnce(otherScopePending.promise)
        .mockReturnValueOnce(otherSenderPending.promise);
      const sameScopeWatch = handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: owner.webContents },
        botScope,
      );
      const otherScopeWatch = handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: owner.webContents },
        otherBotScope,
      );
      const otherSenderWatch = handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: otherOwner.webContents },
        botScope,
      );

      await handler(IPC_CHANNELS.localMemoryUnwatch)(
        { sender: owner.webContents },
        botScope,
      );
      expect(mockUnwatchLocalMemoryScope).not.toHaveBeenCalled();

      sameScopePending.resolve({ kind: 'bot', botId: 'app_advisor' });
      otherScopePending.resolve({
        kind: 'bot',
        botId: otherBotScope.botId,
      });
      otherSenderPending.resolve({ kind: 'bot', botId: 'app_advisor' });
      await Promise.all([sameScopeWatch, otherScopeWatch, otherSenderWatch]);

      expect(mockWatchBotLocalMemoryScope).toHaveBeenCalledTimes(3);
      expect(mockUnwatchLocalMemoryScope).not.toHaveBeenCalled();
      await handler(IPC_CHANNELS.localMemoryUnwatch)(
        { sender: owner.webContents },
        botScope,
      );
      expect(mockUnwatchLocalMemoryScope).toHaveBeenCalledTimes(1);
      expect(mockUnwatchLocalMemoryScope).toHaveBeenCalledWith(
        botScope,
        owner.webContents.id,
      );
    } finally {
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('cancels pending Bot watch admission when its window or sender closes', async () => {
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-window-close',
    );
    const { root, scopeDir, scratchRoot } = fixture;
    try {
      const closedWindow = makeMemoryTestWindow(209);
      const windowPolicyRead = deferred<MockLocalMemoryPolicy>();
      mockResolveLocalMemoryPolicy.mockReturnValueOnce(
        windowPolicyRead.promise,
      );
      const pendingWindowWatch = handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: closedWindow.webContents },
        botScope,
      );
      closedWindow.emit('closed');
      windowPolicyRead.resolve({ kind: 'bot', botId: 'app_advisor' });
      await pendingWindowWatch;

      const destroyedSender = makeMemoryTestWindow(210);
      const senderPolicyRead = deferred<MockLocalMemoryPolicy>();
      mockResolveLocalMemoryPolicy.mockReturnValueOnce(
        senderPolicyRead.promise,
      );
      const pendingSenderWatch = handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: destroyedSender.webContents },
        botScope,
      );
      destroyedSender.webContents.emit('destroyed');
      senderPolicyRead.resolve({ kind: 'bot', botId: 'app_advisor' });
      await pendingSenderWatch;

      expect(mockWatchBotLocalMemoryScope).not.toHaveBeenCalled();
      expect(mockUnwatchLocalMemoryScope).not.toHaveBeenCalled();

      const changeEvents = actualChangeEvents();
      changeEvents.localMemoryChangeEventsTestExports.reset();
      const memoryFiles = jest.requireActual<typeof MemoryFiles>(
        '@canopy/memory-store/memory-files',
      );
      const originalAssert = memoryFiles.assertBotMemoryScopePathContained;
      const enteredFinalPathCheck = deferred<void>();
      const finalPathCheck = deferred<void>();
      let containmentCalls = 0;
      const assertSpy = jest
        .spyOn(memoryFiles, 'assertBotMemoryScopePathContained')
        .mockImplementation(async (checkedScopeDir: string): Promise<void> => {
          containmentCalls += 1;
          if (containmentCalls === 2) {
            enteredFinalPathCheck.resolve();
            await finalPathCheck.promise;
          }
          await originalAssert(checkedScopeDir);
        });
      const finalPathWindow = makeMemoryTestWindow(217);

      mockWatchBotLocalMemoryScope.mockImplementation(
        async (
          scope: LocalMemoryScopeRequest,
          resolvedDir: string,
          sender: WebContents,
          admission?: BotWatchAdmission,
        ): Promise<void> => {
          if (scope.scope !== 'bot') return;
          await changeEvents.watchBotLocalMemoryScope(
            scope,
            resolvedDir,
            sender,
            admission,
          );
        },
      );

      try {
        await mkdir(scopeDir, { recursive: true });
        const pendingFinalPathWatch = handler(IPC_CHANNELS.localMemoryWatch)(
          { sender: finalPathWindow.webContents },
          botScope,
        );
        await enteredFinalPathCheck.promise;
        finalPathWindow.emit('closed');
        finalPathCheck.resolve();
        await pendingFinalPathWatch;

        expect(
          changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
            botScope,
          ),
        ).toEqual([]);
      } finally {
        finalPathCheck.resolve();
        assertSpy.mockRestore();
        changeEvents.localMemoryChangeEventsTestExports.reset();
      }
    } finally {
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('does not attach after unwatch during the final async Bot path check', async () => {
    const changeEvents = actualChangeEvents();
    const memoryFiles = jest.requireActual<typeof MemoryFiles>(
      '@canopy/memory-store/memory-files',
    );
    const originalAssert = memoryFiles.assertBotMemoryScopePathContained;
    const enteredFinalPathCheck = deferred<void>();
    const finalPathCheck = deferred<void>();
    let containmentCalls = 0;
    const assertSpy = jest
      .spyOn(memoryFiles, 'assertBotMemoryScopePathContained')
      .mockImplementation(async (scopeDir: string): Promise<void> => {
        containmentCalls += 1;
        if (containmentCalls === 2) {
          enteredFinalPathCheck.resolve();
          await finalPathCheck.promise;
        }
        await originalAssert(scopeDir);
      });
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-final-path-unwatch',
    );
    const { root, scopeDir, scratchRoot } = fixture;
    const owner = makeMemoryTestWindow(214);

    mockWatchBotLocalMemoryScope.mockImplementation(
      async (
        scope: LocalMemoryScopeRequest,
        resolvedDir: string,
        sender: WebContents,
        admission?: BotWatchAdmission,
      ): Promise<void> => {
        if (scope.scope !== 'bot') return;
        await changeEvents.watchBotLocalMemoryScope(
          scope,
          resolvedDir,
          sender,
          admission,
        );
      },
    );
    mockUnwatchLocalMemoryScope.mockImplementation(
      (scope: LocalMemoryScopeRequest, senderId: number): void =>
        changeEvents.unwatchLocalMemoryScope(scope, senderId),
    );

    try {
      await mkdir(scopeDir, { recursive: true });
      const pendingWatch = handler(IPC_CHANNELS.localMemoryWatch)(
        { sender: owner.webContents },
        botScope,
      );
      await enteredFinalPathCheck.promise;
      expect(
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          botScope,
        ),
      ).toEqual([]);

      await handler(IPC_CHANNELS.localMemoryUnwatch)(
        { sender: owner.webContents },
        botScope,
      );
      finalPathCheck.resolve();
      await pendingWatch;

      expect(mockUnwatchLocalMemoryScope).not.toHaveBeenCalled();
      expect(
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          botScope,
        ),
      ).toEqual([]);
    } finally {
      finalPathCheck.resolve();
      assertSpy.mockRestore();
      changeEvents.localMemoryChangeEventsTestExports.reset();
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('does not send Bot memory change events to registered remote bridge windows', async () => {
    const changeEvents = actualChangeEvents();
    changeEvents.localMemoryChangeEventsTestExports.reset();
    memoryTestWindows.length = 0;
    mockRemoteBridgeIds.clear();
    mockBotsExperimentEnabled = true;
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-bridge-event',
    );
    const { root, scopeDir, scratchRoot } = fixture;
    const local = makeMemoryTestWindow(211);
    const bridgeWindow = makeMemoryTestWindow(212);
    const bridgeRenderer = new BrowserWindow({});
    const unhostBridgeRenderer = hostRendererInView(
      bridgeWindow.webContents,
      () => bridgeRenderer.webContents,
    );
    mockRemoteBridgeIds.add(bridgeRenderer.webContents.id);
    const localSend = jest.spyOn(local.webContents, 'send');
    const bridgeSend = jest.spyOn(bridgeRenderer.webContents, 'send');

    try {
      await mkdir(scopeDir, { recursive: true });
      await changeEvents.watchBotLocalMemoryScope(
        botScope,
        scopeDir,
        local.webContents,
      );
      // Register the bridge directly so this test isolates the final sender
      // filter from the IPC admission check.
      await changeEvents.watchBotLocalMemoryScope(
        botScope,
        scopeDir,
        bridgeRenderer.webContents,
      );
      changeEvents.broadcastLocalMemoryChanged(botScope);
      await new Promise<void>((resolvePromise) =>
        setTimeout(
          resolvePromise,
          changeEvents.LOCAL_MEMORY_CHANGE_DEBOUNCE_MS + 100,
        ),
      );

      expect(localSend).toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        botScope,
      );
      expect(bridgeSend).not.toHaveBeenCalled();
    } finally {
      unhostBridgeRenderer();
      changeEvents.localMemoryChangeEventsTestExports.reset();
      mockRemoteBridgeIds.clear();
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('sends Bot changes only to live registrations for the exact scope', async () => {
    const changeEvents = actualChangeEvents();
    changeEvents.localMemoryChangeEventsTestExports.reset();
    memoryTestWindows.length = 0;
    mockBotsExperimentEnabled = true;
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-subscriber-delivery',
    );
    const { root, scopeDir, scratchRoot } = fixture;
    const otherBotScope: LocalMemoryScopeRequest = {
      scope: 'bot',
      botId: 'bot_01arz3ndektsv4rrffq69g5fav',
    };
    const ownerWindow = makeMemoryTestWindow(213);
    const ownerRenderer = new BrowserWindow({});
    const unhostRenderer = hostRendererInView(
      ownerWindow.webContents,
      () => ownerRenderer.webContents,
    );
    const observer = makeMemoryTestWindow(215);
    const ownerSend = jest.spyOn(ownerRenderer.webContents, 'send');
    const observerSend = jest.spyOn(observer.webContents, 'send');

    try {
      await mkdir(scopeDir, { recursive: true });
      await changeEvents.watchBotLocalMemoryScope(
        botScope,
        scopeDir,
        ownerRenderer.webContents,
      );

      changeEvents.broadcastLocalMemoryChanged(otherBotScope);
      await waitForLocalMemoryChange();
      expect(ownerSend).not.toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        otherBotScope,
      );
      expect(observerSend).not.toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        otherBotScope,
      );

      changeEvents.broadcastLocalMemoryChanged(botScope);
      await waitForLocalMemoryChange();
      expect(ownerSend).toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        botScope,
      );
      expect(observerSend).not.toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        botScope,
      );

      ownerSend.mockClear();
      changeEvents.unwatchLocalMemoryScope(
        botScope,
        ownerRenderer.webContents.id,
      );
      changeEvents.broadcastLocalMemoryChanged(botScope);
      await waitForLocalMemoryChange();
      expect(ownerSend).not.toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        botScope,
      );

      const userScope: LocalMemoryScopeRequest = { scope: 'user' };
      changeEvents.broadcastLocalMemoryChanged(userScope);
      await waitForLocalMemoryChange();
      expect(ownerSend).toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        userScope,
      );
      expect(observerSend).toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        userScope,
      );
    } finally {
      unhostRenderer();
      changeEvents.localMemoryChangeEventsTestExports.reset();
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('does not mirror Bot memory change events through the main-window push source', () => {
    memoryTestWindows.length = 0;
    const main = makeMemoryTestWindow(221);
    const source = createMainWindowPushSource(() => main.webContents);
    const pushes: Array<{ channel: string; args: ReadonlyArray<unknown> }> = [];
    const unsubscribe = source.subscribe(
      (channel, args): void => {
        pushes.push({ channel, args });
      },
      { terminalOutput: true },
    );
    try {
      sendToWebContents(
        main.webContents,
        IPC_CHANNELS.localMemoryChanged,
        botScope,
      );
      expect(pushes).toEqual([]);

      const userScope: LocalMemoryScopeRequest = { scope: 'user' };
      sendToWebContents(
        main.webContents,
        IPC_CHANNELS.localMemoryChanged,
        userScope,
      );
      expect(pushes).toEqual([
        { channel: IPC_CHANNELS.localMemoryChanged, args: [userScope] },
      ]);
    } finally {
      unsubscribe();
    }
  });

  it('drops a Bot parent watch when the flag turns off and keeps it dropped after re-enable', async () => {
    const changeEvents = actualChangeEvents();
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-flag-watch',
    );
    const { root, scopeDir, scratchRoot } = fixture;
    const botParent = join(root, 'bots', 'app_advisor');

    try {
      await mkdir(botParent, { recursive: true });
      mockBotsExperimentEnabled = true;
      const owner = makeMemoryTestWindow(231);
      const ownerSend = jest.spyOn(owner.webContents, 'send');
      await changeEvents.watchBotLocalMemoryScope(
        botScope,
        scopeDir,
        owner.webContents,
      );
      expect(
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          botScope,
        ),
      ).toEqual([resolve(botParent)]);

      mockBotsExperimentEnabled = false;
      await mkdir(scopeDir, { recursive: true });
      await writeFile(join(scopeDir, 'while-off.md'), 'off');
      await waitForMemoryWatch(
        () =>
          changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
            botScope,
          ).length === 0,
      );

      mockBotsExperimentEnabled = true;
      await writeFile(join(scopeDir, 'after-re-enable.md'), 'on');
      await new Promise<void>((resolvePromise) =>
        setTimeout(resolvePromise, 350),
      );
      expect(
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          botScope,
        ),
      ).toEqual([]);
      expect(ownerSend).not.toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        botScope,
      );
    } finally {
      changeEvents.localMemoryChangeEventsTestExports.reset();
      mockBotsExperimentEnabled = true;
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('refuses Bot watch admission through a symlinked memory directory', async () => {
    const changeEvents = actualChangeEvents();
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-symlink-admission',
    );
    const { root, scopeDir, scratchRoot } = fixture;
    const botParent = join(root, 'bots', 'app_advisor');
    const externalDir = join(root, 'external-memory');

    try {
      await mkdir(botParent, { recursive: true });
      await mkdir(externalDir, { recursive: true });
      await symlink(externalDir, scopeDir, 'junction');
      mockBotsExperimentEnabled = true;
      const owner = makeMemoryTestWindow(241);
      await expect(
        changeEvents.watchBotLocalMemoryScope(
          botScope,
          scopeDir,
          owner.webContents,
        ),
      ).rejects.toThrow();
      expect(
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          botScope,
        ),
      ).toEqual([]);
    } finally {
      changeEvents.localMemoryChangeEventsTestExports.reset();
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });

  it('keeps Bot watches local and drops them after the watched path becomes a symlink', async () => {
    const changeEvents = actualChangeEvents();
    const fixture = await usePrivateBotMemoryRoot(
      'bots-memory-worker-b-symlink-reconcile',
    );
    const { root, scopeDir, scratchRoot } = fixture;
    const displacedDir = join(root, 'displaced-memory');
    const externalDir = join(root, 'external-memory');
    const replicaDir = join(root, 'memory-replica');

    try {
      await mkdir(scopeDir, { recursive: true });
      await mkdir(externalDir, { recursive: true });
      mockRemoteBridgeIds.clear();
      mockBotsExperimentEnabled = true;
      const owner = makeMemoryTestWindow(251);
      const ownerSend = jest.spyOn(owner.webContents, 'send');
      const resolveReplica = jest.fn((): string => replicaDir);
      await changeEvents.watchBotLocalMemoryScope(
        botScope,
        scopeDir,
        owner.webContents,
      );
      expect(
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          botScope,
        ),
      ).toEqual([resolve(scopeDir)]);

      changeEvents.retargetLocalMemoryWatches(resolveReplica);
      expect(resolveReplica).not.toHaveBeenCalled();
      expect(
        changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
          botScope,
        ),
      ).toEqual([resolve(scopeDir)]);

      await rename(scopeDir, displacedDir);
      await symlink(externalDir, scopeDir, 'junction');
      changeEvents.broadcastLocalMemoryChanged(botScope);
      await waitForMemoryWatch(
        () =>
          changeEvents.localMemoryChangeEventsTestExports.watchedDirectories(
            botScope,
          ).length === 0,
      );
      expect(ownerSend).not.toHaveBeenCalledWith(
        IPC_CHANNELS.localMemoryChanged,
        botScope,
      );
    } finally {
      changeEvents.localMemoryChangeEventsTestExports.reset();
      await removePrivateBotMemoryRoot(scratchRoot, root);
    }
  });
});
