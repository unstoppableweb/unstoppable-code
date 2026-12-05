import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserWindow, ipcMain, type IpcMainInvokeEvent } from 'electron';
import {
  APP_ADVISOR_PROJECT_ID,
  IPC_CHANNELS,
  type TerminalAttachResponse,
  type TerminalSession,
  type TerminalOutputEvent,
} from '@canopy/desktop-shared/types';
import {
  RemoteTerminals,
  type RemoteTerminalEventsFrame,
  type RemoteTerminalFrame,
  type RemoteTerminalRecordAttribution,
  type RemoteTerminalTransport,
  type ResolvedTerminalShell,
  type TerminalAttachment,
  type TerminalCreateRequest,
  type WorkerTerminalEventListener,
  type WorkerTerminalPort,
} from '@canopy/core-runtime/node/terminal';
import type {
  WorkerTerminalCreateParams,
  WorkerTerminalCreateResult,
  WorkerTerminalEventsItem,
  WorkerTerminalWriteParams,
} from '@canopy/protocol/canopy-core';
import type { WindowAccessors } from '../../ipc';
import type { RoutedWorkerTerminal as RoutedWorkerTerminalClass } from '../routed-worker-terminal';
import { registerTerminalHandlers } from '../../ipc/terminal';
import {
  resetTerminalInputOriginForTests,
  takeTerminalPromptOrigin,
} from '../../remote-control/host/terminal-input-origin';
import {
  forgetBotTerminalInput,
  takeBotTerminalPromptOrigin,
} from '../../bots/memory-session';
import { daemonTerminalOutputDemand } from '../daemon-terminal-route';
import { terminalPersistenceStore } from '../persistence';
import { createMainWindowPushSource } from '../../remote-control/host/main-window-pushes';

type Channels = typeof IPC_CHANNELS;
interface ScriptedEngine extends WorkerTerminalPort {
  write: jest.Mock<void, [string, string]>;
  createCount: number;
  emitOutput(id: string, bytes: string, seq: number): void;
  emitExit(id: string): void;
  reset(): void;
}
const mockState: {
  root: string;
  bridge: BrowserWindow | undefined;
  daemonHealthy: boolean;
  /** The operations main's daemon session serves; none: no session. */
  manifest: ReadonlySet<string> | undefined;
  windowCalls: [string, unknown][];
  /** Each time something asked for main's terminal session. */
  sessionAsks: number;
} = {
  root: '',
  bridge: undefined,
  daemonHealthy: false,
  manifest: undefined,
  windowCalls: [],
  sessionAsks: 0,
};

jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<object>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): 'darwin' => 'darwin',
}));
jest.mock('@canopy/core-runtime/node', () => ({
  ...jest.requireActual<object>('@canopy/core-runtime/node'),
  createFilesystemScopeResolver: jest.fn(() =>
    jest.fn(() => Promise.resolve({})),
  ),
  readFilesystemScope: jest.fn(() =>
    Promise.resolve({
      roots: [
        { id: 'project', kind: 'repository', absolutePath: mockState.root },
      ],
    }),
  ),
}));
jest.mock('../../lib/resolve-worktree', () => ({
  resolveWorktreeTargetIds: (): { projectId: string; worktreeId: string } => ({
    projectId: 'project',
    worktreeId: 'task',
  }),
  resolveWorktreeCwd: (): string => mockState.root,
}));
jest.mock('../../lib/workspace-target-exclusion', () => ({
  withWorkspaceTargetRuntimeStartReservation: (
    _project: string,
    _worktree: string,
    start: () => Promise<unknown>,
  ): Promise<unknown> => start(),
}));
jest.mock('../../services/split-lock-service', () => ({
  assertNotSplitLocked: (): void => undefined,
}));
jest.mock('../../canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: jest.fn(() => ({
    isLatched: (): boolean => !mockState.daemonHealthy,
    noteFallback: (): void => undefined,
    setConsumerEnabled: (): void => undefined,
  })),
}));
jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonFilesContext: jest.fn(() =>
    Promise.resolve({ canonicalDataRoot: '/unused', authorityId: 'local' }),
  ),
  // CAN-8070: main's terminal session, which admits windows when a test
  // gives it the window operations.
  getElectronDaemonConnections: jest.fn(() => ({
    get: (): Promise<unknown> => {
      mockState.sessionAsks += 1;
      const manifest = mockState.manifest;
      if (!manifest) throw new Error('Unexpected daemon connection');
      const signal = new AbortController().signal;
      const client = {
        identity: { runtimeId: 'runtime-1', daemonEpoch: 'epoch-1' },
        manifest: {
          has: (_kind: string, name: string): boolean => manifest.has(name),
          schemaRevisions: new Map([['worker.terminal.create', 2]]),
        },
        signal,
        instruction: (name: string, params: unknown): Promise<unknown> => {
          mockState.windowCalls.push([name, params]);
          return Promise.resolve(
            name === 'core.client.window.issue'
              ? {
                  ticketId: 'ticket-1',
                  secret: 's'.repeat(43),
                  expiresAt: '2026-11-27T00:01:00.000Z',
                }
              : {},
          );
        },
      };
      return Promise.resolve({
        signal,
        client,
        lease: {
          register: (
            _key: string,
            issue: (lease: { leaseId: string }, connected: unknown) => void,
          ): (() => void) => {
            issue({ leaseId: 'lease-1' }, client);
            return (): void => undefined;
          },
        },
      });
    },
  })),
  verifiedDaemonEndpoint: (): object => ({
    kind: 'socket',
    path: '/tmp/core.sock',
    auth: { secret: 'token', dataRootHash: 'hash' },
  }),
}));
jest.mock('../../remote-control/host/bridge-window', () => ({
  resolveRemoteBridgeSender: (sender: object): string | null =>
    sender === mockState.bridge?.webContents ? 'controller-1' : null,
  isRemoteBridgeSender: (sender: object): boolean =>
    sender === mockState.bridge?.webContents,
}));
const mockSessionLaunch = jest.fn<Promise<unknown>, [unknown, unknown]>();
jest.mock('../../integration/claude-terminal-session-service', () => ({
  getClaudeTerminalSessionService: jest.fn(() => ({
    getState: (): undefined => undefined,
    launch: (request: unknown, options: unknown): Promise<unknown> =>
      mockSessionLaunch(request, options),
    setEventSender: (): void => undefined,
    setChatSummaryScheduler: (): void => undefined,
    authorizeAgentInputTerminalWrite: (): undefined => undefined,
    recordPlanImplementationWriteFailure: (): undefined => undefined,
  })),
}));
jest.mock('../../lib/slow-action-tracker', () => ({
  trackSlowAction: (result: unknown): unknown => result,
}));
jest.mock('../../lib/main-process-logging', () => ({
  logMainProcessWarn: (): void => undefined,
}));
jest.mock('../persistence', () => ({
  terminalPersistenceStore: {
    getPersistedTerminalEntry: (): null => null,
    // No shell here was restored without its history (CAN-8024).
    replayHeldTerminal: <T>(_terminalId: string, window: () => T): T =>
      window(),
    registerLiveSession: (): void => undefined,
    appendTerminalOutput: (): void => undefined,
    markTerminalExited: (): void => undefined,
    saveWorktreeState: (): void => undefined,
  },
}));
jest.mock('../worker-terminal', () => {
  const { RoutedWorkerTerminal } = jest.requireActual<{
    RoutedWorkerTerminal: typeof RoutedWorkerTerminalClass;
  }>('../routed-worker-terminal');
  const { IPC_CHANNELS } = jest.requireActual<{ IPC_CHANNELS: Channels }>(
    '@canopy/desktop-shared/types',
  );
  class Engine implements ScriptedEngine {
    createCount = 0;
    private sessions = new Map<string, TerminalSession>();
    private replays = new Map<string, TerminalAttachResponse>();
    private sink: WorkerTerminalEventListener = (): void => undefined;
    reset(): void {
      this.sessions.clear();
      this.replays.clear();
      this.createCount = 0;
      this.write.mockClear();
    }
    create(request: TerminalCreateRequest): TerminalSession {
      this.createCount += 1;
      const session: TerminalSession = {
        id: `engine-${this.createCount}`,
        projectId: request.projectId,
        worktreeId: request.worktreeId,
        shell: '/bin/sh',
        shellBasename: 'sh',
        cwd: mockState.root,
        createdAt: 1,
      };
      this.sessions.set(session.id, session);
      this.replays.set(session.id, {
        session,
        replay: new Uint8Array(),
        seq: 0,
      });
      this.sink({ type: 'spawned', payload: session });
      return session;
    }
    restore(request: { terminalId: string }): TerminalSession {
      const session = this.get(request.terminalId);
      if (!session) throw new Error('Missing scripted terminal');
      return session;
    }
    list(): TerminalSession[] {
      return [...this.sessions.values()];
    }
    get(id: string): TerminalSession | null {
      return this.sessions.get(id) ?? null;
    }
    replay(id: string): TerminalAttachResponse {
      const replay = this.replays.get(id);
      if (!replay) throw new Error('Missing scripted replay');
      return replay;
    }
    replayText(id: string): string | null {
      return this.replays.has(id)
        ? Buffer.from(this.replay(id).replay).toString()
        : null;
    }
    emitOutput(id: string, bytes: string, seq: number): void {
      const current = this.replay(id);
      const data = Buffer.from(bytes);
      this.replays.set(id, {
        ...current,
        replay: Buffer.concat([current.replay, data]),
        seq,
      });
      this.sink({
        type: 'output',
        payload: {
          projectId: current.session.projectId,
          worktreeId: current.session.worktreeId,
          terminalId: id,
          data,
          seq,
        },
      });
    }
    emitExit(id: string): void {
      const session = this.get(id);
      if (!session) throw new Error('Missing scripted terminal');
      this.sink({
        type: 'exit',
        payload: {
          projectId: session.projectId,
          worktreeId: session.worktreeId,
          terminalId: id,
          exitCode: 0,
          signal: null,
        },
      });
      this.sessions.delete(id);
    }
    write = jest.fn<void, [string, string]>((): void => undefined);
    resize(): void {}
    kill(id: string): void {
      this.emitExit(id);
    }
    killWorktree(): void {}
    killAll(): void {}
    release(): Promise<void> {
      return Promise.resolve();
    }
    releaseWorktree(): Promise<void> {
      return Promise.resolve();
    }
    hasLiveTerminals(): boolean {
      return this.sessions.size > 0;
    }
    runningWorktrees(): [] {
      return [];
    }
    lowerPriority(): void {}
    profiles(): [] {
      return [];
    }
    defaultShellBasename(): string {
      return 'sh';
    }
    prewarmShell(): Promise<void> {
      return Promise.resolve();
    }
    attach(): TerminalAttachment {
      throw new Error('Windows must use replay');
    }
    acknowledgeAttachment(): void {}
    releaseAttachment(): void {}
    setEventSink(sink: WorkerTerminalEventListener): void {
      this.sink = sink;
    }
    addEventListener(): () => void {
      return (): void => undefined;
    }
  }
  const engine = new Engine();
  return {
    workerTerminal: new RoutedWorkerTerminal(engine),
    testEngine: engine,
    TERMINAL_EVENT_CHANNELS: {
      spawned: IPC_CHANNELS.terminalSpawned,
      output: IPC_CHANNELS.terminalOutput,
      exit: IPC_CHANNELS.terminalExit,
      runningChanged: IPC_CHANNELS.terminalRunningChanged,
    },
    desktopTerminalShells: {
      profile: (): ResolvedTerminalShell => ({
        shell: '/bin/sh',
        args: [],
        shellBasename: 'sh',
      }),
      persisted: (): ResolvedTerminalShell => ({
        shell: '/bin/sh',
        args: [],
        shellBasename: 'sh',
      }),
    },
    desktopTerminalEnvironmentFor: (): Record<string, string> => ({
      PATH: '/usr/bin:/bin',
    }),
    createDesktopTerminalHost: jest.fn(() => ({
      resources: {
        register: jest.fn(() => ({ unregister: (): void => undefined })),
      },
    })),
  };
});

const { workerTerminal: routed, testEngine: engine } = jest.requireMock<{
  workerTerminal: RoutedWorkerTerminalClass;
  testEngine: ScriptedEngine;
}>('../worker-terminal');
const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
let main: BrowserWindow;
let advisor: BrowserWindow;
let bridge: BrowserWindow;
let unsubscribe: () => void;
let remotePushes: { channel: string; args: readonly unknown[] }[];
let daemonCreates: WorkerTerminalCreateParams[];
/** The last attachment the daemon mirror opened, to deliver its frames. */
let daemonFrames: ((frame: RemoteTerminalFrame) => void) | undefined;

const unexpectedDaemonCall = (): Promise<never> =>
  Promise.reject(new Error('Unexpected daemon terminal call'));
const daemonTransport: RemoteTerminalTransport = {
  create: (params) => {
    // The daemon refuses a create that names no root (CAN-6924).
    if (params.cwdRootId === undefined)
      return Promise.reject(new Error('A local terminal names its root'));
    daemonCreates.push(params);
    const created: WorkerTerminalCreateResult = {
      terminalId: `daemon-${daemonCreates.length}`,
      scope: params.scope,
      state: 'running',
      cwdRootId: params.cwdRootId,
      cwdRelativePath: params.cwdRelativePath,
      cols: params.cols,
      rows: params.rows,
      exitCode: null,
      signal: null,
      outputOffset: 0,
      profileId: null,
      initialCommand: null,
    };
    return Promise.resolve(created);
  },
  restore: unexpectedDaemonCall,
  write: unexpectedDaemonCall,
  resize: unexpectedDaemonCall,
  kill: unexpectedDaemonCall,
  release: unexpectedDaemonCall,
  attach: (params, onFrame) => {
    daemonFrames = onFrame;
    daemonFramesOf.set(params.terminalId, onFrame);
    return Promise.resolve({ close: (): void => undefined });
  },
};
/** Each daemon terminal's mirror attachment, by terminal. */
const daemonFramesOf = new Map<string, (frame: RemoteTerminalFrame) => void>();

function invoke(
  channel: string,
  request?: unknown,
  window = main,
): Promise<unknown> {
  const handler = handlers.get(channel);
  if (!handler) throw new Error(`Missing IPC handler ${channel}`);
  const event: IpcMainInvokeEvent = {
    sender: window.webContents,
    senderFrame: null,
    frameId: 1,
    processId: 1,
    type: 'frame',
    preventDefault: () => undefined,
    defaultPrevented: false,
  };
  return Promise.resolve().then((): unknown => handler(event, request));
}
function outputs(window: BrowserWindow): unknown[] {
  const calls: readonly unknown[][] = jest.spyOn(window.webContents, 'send')
    .mock.calls;
  return calls
    .filter(([channel]) => channel === IPC_CHANNELS.terminalOutput)
    .map((call) => call[1]);
}
function mirroredOutput(): unknown[] {
  return remotePushes
    .filter(({ channel }) => channel === IPC_CHANNELS.terminalOutput)
    .map(({ args }) => args[0]);
}
function engineId(): string {
  const id = engine.list()[0]?.id;
  if (!id) throw new Error('Scripted engine did not create a terminal');
  return id;
}
const REQUEST = {
  projectId: 'project',
  worktreeId: 'task',
  cols: 80,
  rows: 24,
};

beforeAll(() => {
  mockState.root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'terminal-clients-golden-')),
  );
  jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
    handlers.set(channel, handler);
  });
});
afterAll(() => {
  jest.restoreAllMocks();
  rmSync(mockState.root, { recursive: true, force: true });
});
beforeEach(() => {
  jest.useFakeTimers();
  engine.reset();
  mockState.daemonHealthy = false;
  mockState.manifest = undefined;
  mockState.windowCalls = [];
  mockState.sessionAsks = 0;
  daemonCreates = [];
  daemonFrames = undefined;
  daemonFramesOf.clear();
  routed.useDaemonTerminals(
    new RemoteTerminals({
      transport: daemonTransport,
      persistence: {
        getPersistedTerminalEntry: (): null => null,
        registerLiveSession: (): void => undefined,
        appendTerminalOutput: (): void => undefined,
        markTerminalExited: (): void => undefined,
      },
      resources: {
        register: (): { unregister: () => void } => ({
          unregister: (): void => undefined,
        }),
      },
      emit: (event): void => routed.emit(event),
      log: (): void => undefined,
      createIdempotencyKey: (): string => `key-${daemonCreates.length}`,
    }),
  );
  main = new BrowserWindow();
  advisor = new BrowserWindow();
  bridge = new BrowserWindow();
  mockState.bridge = bridge;
  for (const window of [main, advisor, bridge]) {
    Object.assign(window.webContents, {
      isCrashed: (): boolean => false,
      mainFrame: { detached: false, isDestroyed: (): boolean => false },
    });
  }
  jest.spyOn(main.webContents, 'send');
  jest.spyOn(advisor.webContents, 'send');
  jest.spyOn(bridge.webContents, 'send');
  remotePushes = [];
  unsubscribe = createMainWindowPushSource(() => main.webContents).subscribe(
    (channel, args) => {
      remotePushes.push({ channel, args });
    },
    { terminalOutput: true },
  );
  registerTerminalHandlers({
    getMainWindow: () => main,
    getAppAdvisorWindow: () => advisor,
  } as unknown as WindowAccessors);
});
afterEach(() => {
  unsubscribe();
  jest.clearAllTimers();
  jest.useRealTimers();
});

describe('terminal clients project one worker terminal (CAN-4148)', () => {
  it('every window attaches to the same in-process terminal and sees the same output', async () => {
    await invoke(IPC_CHANNELS.terminalSpawn, REQUEST);
    const id = engineId();
    engine.emitOutput(id, 'hello', 5);
    jest.advanceTimersByTime(20);
    const payload: TerminalOutputEvent = {
      projectId: 'project',
      worktreeId: 'task',
      terminalId: id,
      data: Buffer.from('hello'),
      seq: 5,
    };
    expect(outputs(main)).toEqual([payload]);
    expect(mirroredOutput()).toEqual([payload]);
    expect(outputs(advisor)).toEqual([]);
    const attachments = await Promise.all(
      [main, advisor, bridge].map((window) =>
        invoke(IPC_CHANNELS.terminalAttach, { terminalId: id }, window),
      ),
    );
    expect(attachments).toEqual([
      engine.replay(id),
      engine.replay(id),
      engine.replay(id),
    ]);
    expect(attachments[0]).toMatchObject({
      session: { id },
      replay: Buffer.from('hello'),
      seq: 5,
    });
    expect(routed.list()).toEqual([engine.get(id)]);
    expect(engine.createCount).toBe(1);
  });
  it("the Orchestrator window and Remote Control see an App Advisor terminal's output once each", async () => {
    await invoke(
      IPC_CHANNELS.terminalSpawn,
      { ...REQUEST, projectId: APP_ADVISOR_PROJECT_ID },
      advisor,
    );
    const id = engineId();
    engine.emitOutput(id, 'hello', 5);
    jest.advanceTimersByTime(20);
    const payload: TerminalOutputEvent = {
      projectId: APP_ADVISOR_PROJECT_ID,
      worktreeId: 'task',
      terminalId: id,
      data: Buffer.from('hello'),
      seq: 5,
    };
    expect(outputs(main)).toEqual([payload]);
    expect(outputs(advisor)).toEqual([payload]);
    expect(mirroredOutput()).toEqual([payload]);
  });
  it('with a healthy daemon, a local window spawn is daemon-hosted while a Remote Control spawn stays in process', async () => {
    mockState.daemonHealthy = true;
    const local = await invoke(IPC_CHANNELS.terminalSpawn, REQUEST, main);
    expect(local).toMatchObject({ id: 'daemon-1', cwd: mockState.root });
    expect(routed.daemonTerminals?.has('daemon-1')).toBe(true);
    expect(daemonCreates).toEqual([
      expect.objectContaining({ cwdRootId: 'project', cwdRelativePath: '' }),
    ]);
    expect(engine.createCount).toBe(0);

    await invoke(IPC_CHANNELS.terminalSpawn, REQUEST, bridge);
    const id = engineId();
    expect(engine.createCount).toBe(1);
    expect(daemonCreates).toHaveLength(1);
    expect(routed.daemonTerminals?.has(id)).toBe(false);
    for (const window of [main, advisor])
      await expect(
        invoke(IPC_CHANNELS.terminalList, undefined, window),
      ).resolves.toEqual([
        engine.get(id),
        expect.objectContaining({ id: 'daemon-1' }),
      ]);
  });
  it('a daemon terminal projects through the same port for every window', async () => {
    const session: TerminalSession = {
      id: 'daemon-1',
      projectId: 'project',
      worktreeId: 'task',
      shell: '/bin/sh',
      shellBasename: 'sh',
      cwd: mockState.root,
      createdAt: 1,
    };
    const replay: TerminalAttachResponse = {
      session,
      replay: Buffer.from('daemon output'),
      seq: 13,
    };
    const remote = {
      has: (id: string): boolean => id === session.id,
      get: (): TerminalSession => session,
      list: (): TerminalSession[] => [session],
      replay: (): TerminalAttachResponse => replay,
      // CAN-8072: a window's attach reads a daemon terminal's replay on demand.
      readReplay: (): Promise<TerminalAttachResponse> =>
        Promise.resolve(replay),
      write: jest.fn(),
    };
    routed.useDaemonTerminals(remote as unknown as RemoteTerminals);
    const payload: TerminalOutputEvent = {
      projectId: 'project',
      worktreeId: 'task',
      terminalId: session.id,
      data: Buffer.from('daemon output'),
      seq: 13,
    };
    routed.emit({ type: 'output', payload });
    jest.advanceTimersByTime(20);
    expect(outputs(main)).toEqual([payload]);
    expect(mirroredOutput()).toEqual([payload]);
    for (const window of [main, advisor, bridge])
      await expect(
        invoke(IPC_CHANNELS.terminalAttach, { terminalId: session.id }, window),
      ).resolves.toEqual(replay);
    await invoke(
      IPC_CHANNELS.terminalWrite,
      { terminalId: session.id, data: 'ls\n' },
      bridge,
    );
    expect(remote.write).toHaveBeenCalledWith(session.id, 'ls\n');
    expect(engine.write).not.toHaveBeenCalled();
  });
  it("two windows see a daemon Claude terminal's output once each and replay does not consume it", async () => {
    const daemon = routed.daemonTerminals;
    if (!daemon) throw new Error('No daemon terminals');
    const session = await daemon.create({
      projectId: 'project',
      worktreeId: 'task',
      scope: { workspaceId: 'project', worktreeId: 'task' },
      cwdRootId: 'project',
      cwdRelativePath: '',
      cwd: mockState.root,
      shell: { shell: '/opt/claude', args: [], shellBasename: 'claude' },
      environment: {},
      cols: 80,
      rows: 24,
      managed: { kind: 'claude-code', title: 'Claude Code', chatId: 'chat-1' },
    });
    expect(daemonCreates).toEqual([
      expect.objectContaining({ kind: 'managed' }),
    ]);
    expect(session).toMatchObject({ kind: 'claude-code', chatId: 'chat-1' });
    daemonFrames?.({
      kind: 'item',
      item: {
        terminalId: session.id,
        fromOffset: 0,
        toOffset: 13,
        data: 'claude output',
        encoding: 'utf8',
        truncatedBefore: false,
        exit: null,
      },
    });
    jest.advanceTimersByTime(20);
    const payload: unknown = expect.objectContaining({
      projectId: 'project',
      worktreeId: 'task',
      terminalId: session.id,
      data: Buffer.from('claude output'),
    });
    expect(outputs(main)).toEqual([payload]);
    expect(mirroredOutput()).toEqual([payload]);
    const replays = [];
    for (const window of [main, bridge])
      replays.push(
        await invoke(
          IPC_CHANNELS.terminalAttach,
          { terminalId: session.id },
          window,
        ),
      );
    expect(replays[0]).toMatchObject({
      session: { id: session.id, kind: 'claude-code' },
      replay: Buffer.from('claude output'),
    });
    expect(replays[1]).toEqual(replays[0]);
  });

  describe('a window reads daemon terminals on its own connection (CAN-8070)', () => {
    const RECORD_OPERATIONS = [
      'worker.terminal.record.open',
      'worker.terminal.record.apply',
    ];
    const WINDOW_OPERATIONS = [
      ...RECORD_OPERATIONS,
      'core.client.window.issue',
      'core.client.window.grant',
      'core.client.window.revoke',
      'core.events.unsubscribe',
    ];
    /** An invoke from the window's live main frame, as a page sends it. */
    function invokeFromPage(channel: string, request?: unknown): unknown {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing IPC handler ${channel}`);
      const event: IpcMainInvokeEvent = {
        sender: main.webContents,
        senderFrame: main.webContents.mainFrame,
        frameId: 1,
        processId: 1,
        type: 'frame',
        preventDefault: () => undefined,
        defaultPrevented: false,
      };
      return Promise.resolve().then((): unknown => handler(event, request));
    }
    function progress(window: BrowserWindow): unknown[] {
      const calls: readonly unknown[][] = jest.spyOn(window.webContents, 'send')
        .mock.calls;
      return calls
        .filter(([channel]) => channel === IPC_CHANNELS.terminalOutputProgress)
        .map((call) => call[1]);
    }
    async function daemonTerminal(claude: boolean): Promise<TerminalSession> {
      const daemon = routed.daemonTerminals;
      if (!daemon) throw new Error('No daemon terminals');
      return daemon.create({
        projectId: 'project',
        worktreeId: 'task',
        scope: { workspaceId: 'project', worktreeId: 'task' },
        cwdRootId: 'project',
        cwdRelativePath: '',
        cwd: mockState.root,
        shell: claude
          ? { shell: '/opt/claude', args: [], shellBasename: 'claude' }
          : { shell: '/bin/sh', args: [], shellBasename: 'sh' },
        environment: {},
        cols: 80,
        rows: 24,
        ...(claude && {
          managed: {
            kind: 'claude-code',
            title: 'Claude Code',
            chatId: 'chat-1',
          },
        }),
      });
    }
    function daemonOutput(
      terminalId: string,
      from: number,
      data: string,
    ): void {
      daemonFramesOf.get(terminalId)?.({
        kind: 'item',
        item: {
          terminalId,
          fromOffset: from,
          toOffset: from + data.length,
          data,
          encoding: 'utf8',
          truncatedBefore: false,
          exit: null,
        },
      });
      jest.advanceTimersByTime(20);
    }

    it('an admitted window gets no daemon terminal:output, and its route grants by kind', async () => {
      mockState.daemonHealthy = true;
      mockState.manifest = new Set(WINDOW_OPERATIONS);
      const shell = await daemonTerminal(false);
      const claude = await daemonTerminal(true);
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowConnect, {
          terminalId: shell.id,
        }),
      ).resolves.toMatchObject({
        runtime: { runtimeId: 'runtime-1', daemonEpoch: 'epoch-1' },
        ticket: { ticketId: 'ticket-1' },
      });
      // Q-F: a shell takes the window's input; a Claude terminal's stays on main.
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
          terminalId: shell.id,
        }),
      ).resolves.toMatchObject({
        terminalId: shell.id,
        rights: ['attach', 'write', 'resize'],
        session: { id: shell.id },
      });
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
          terminalId: claude.id,
        }),
      ).resolves.toMatchObject({
        terminalId: claude.id,
        rights: ['attach', 'resize'],
      });
      daemonOutput(shell.id, 0, 'shell output');
      daemonOutput(claude.id, 0, 'claude');
      expect(outputs(main)).toEqual([]);
      // Byte-free progress feeds its attention and Linux update watchers.
      expect(progress(main)).toEqual([
        {
          projectId: 'project',
          worktreeId: 'task',
          terminalId: shell.id,
          seq: 12,
        },
        {
          projectId: 'project',
          worktreeId: 'task',
          terminalId: claude.id,
          seq: 6,
        },
      ]);
      // Main still produces it: Remote Control's copy is unchanged.
      expect(mirroredOutput()).toEqual([
        expect.objectContaining({
          terminalId: shell.id,
          data: Buffer.from('shell output'),
        }),
        expect.objectContaining({
          terminalId: claude.id,
          data: Buffer.from('claude'),
        }),
      ]);
      // Handed back, the terminal is relayed again.
      await invokeFromPage(IPC_CHANNELS.terminalWindowRelease, {
        terminalId: shell.id,
      });
      daemonOutput(shell.id, 12, '!');
      expect(outputs(main)).toEqual([
        expect.objectContaining({
          terminalId: shell.id,
          data: Buffer.from('!'),
          seq: 13,
        }),
      ]);
      expect(mockState.windowCalls.map(([name]) => name)).toEqual([
        'core.client.window.issue',
        'core.client.window.grant',
        'core.client.window.grant',
        'core.client.window.revoke',
      ]);
    });

    it('an older daemon without the window operations keeps the relay', async () => {
      mockState.daemonHealthy = true;
      mockState.manifest = new Set(RECORD_OPERATIONS);
      const shell = await daemonTerminal(false);
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowConnect, {
          terminalId: shell.id,
        }),
      ).resolves.toBeNull();
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
          terminalId: shell.id,
        }),
      ).resolves.toBeNull();
      daemonOutput(shell.id, 0, 'output');
      expect(outputs(main)).toEqual([
        expect.objectContaining({
          terminalId: shell.id,
          data: Buffer.from('output'),
          seq: 6,
        }),
      ]);
      expect(progress(main)).toEqual([]);
      expect(mockState.windowCalls).toEqual([]);
    });

    it("a route main answers null leaves main relaying, and a dropped grant's output returns", async () => {
      mockState.daemonHealthy = true;
      mockState.manifest = new Set(WINDOW_OPERATIONS);
      const shell = await daemonTerminal(false);
      await invokeFromPage(IPC_CHANNELS.terminalWindowConnect, {
        terminalId: shell.id,
      });
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
          terminalId: shell.id,
        }),
      ).resolves.toMatchObject({ terminalId: shell.id });
      daemonOutput(shell.id, 0, 'direct');
      expect(outputs(main)).toEqual([]);
      // Main's session no longer admits windows: it answers null and relays.
      mockState.manifest = new Set(RECORD_OPERATIONS);
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
          terminalId: shell.id,
        }),
      ).resolves.toBeNull();
      daemonOutput(shell.id, 6, '!');
      expect(outputs(main)).toEqual([
        expect.objectContaining({
          terminalId: shell.id,
          data: Buffer.from('!'),
          seq: 7,
        }),
      ]);
      expect(mockState.windowCalls.map(([name]) => name)).toEqual([
        'core.client.window.issue',
        'core.client.window.grant',
        'core.client.window.revoke',
      ]);
    });

    it("a window asking for an in-process terminal never asks for main's daemon session", async () => {
      // A reachable daemon: only the in-process placement keeps it unasked.
      mockState.daemonHealthy = true;
      mockState.manifest = new Set(WINDOW_OPERATIONS);
      await invoke(IPC_CHANNELS.terminalSpawn, REQUEST, bridge);
      const id = engineId();
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowConnect, { terminalId: id }),
      ).resolves.toBeNull();
      await expect(
        invokeFromPage(IPC_CHANNELS.terminalWindowRoute, { terminalId: id }),
      ).resolves.toBeNull();
      expect(mockState.sessionAsks).toBe(0);
      expect(mockState.windowCalls).toEqual([]);
      engine.emitOutput(id, 'script', 6);
      jest.advanceTimersByTime(20);
      expect(outputs(main)).toEqual([
        expect.objectContaining({ terminalId: id, seq: 6 }),
      ]);
    });

    it("a window connection's reconnect asks main's session only while the window reads a daemon terminal", async () => {
      mockState.daemonHealthy = true;
      mockState.manifest = new Set(WINDOW_OPERATIONS);
      const shell = await daemonTerminal(false);
      await invokeFromPage(IPC_CHANNELS.terminalWindowConnect, {
        terminalId: shell.id,
      });
      const reconnect = (): unknown =>
        invokeFromPage(IPC_CHANNELS.terminalWindowConnect, { reconnect: true });
      // Holding no grant, the connection ends rather than ask (or wake) the daemon.
      const asks = mockState.sessionAsks;
      await expect(reconnect()).resolves.toBeNull();
      expect(mockState.sessionAsks).toBe(asks);
      await invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
        terminalId: shell.id,
      });
      await expect(reconnect()).resolves.toMatchObject({
        runtime: { runtimeId: 'runtime-1', daemonEpoch: 'epoch-1' },
      });
      await invokeFromPage(IPC_CHANNELS.terminalWindowRelease, {
        terminalId: shell.id,
      });
      const released = mockState.sessionAsks;
      await expect(reconnect()).resolves.toBeNull();
      expect(mockState.sessionAsks).toBe(released);
      expect(mockState.windowCalls.map(([name]) => name)).toEqual([
        'core.client.window.issue',
        'core.client.window.grant',
        'core.client.window.issue',
        'core.client.window.revoke',
      ]);
    });

    describe("main reads a daemon terminal's bytes only on demand (CAN-8072)", () => {
      /** Each terminal's attachment opens and closes, in order. */
      let attachments: string[];
      let writes: WorkerTerminalWriteParams[];
      let eventsFrames: ((frame: RemoteTerminalEventsFrame) => void) | null;
      /** `null`: the session does not serve worker.terminal.events. */
      let servesEvents: boolean;
      let stopDemand: () => void;
      let created = 0;

      const SCOPE = { workspaceId: 'project', worktreeId: 'task' };
      function snapshot(
        ...terminals: readonly { readonly id: string }[]
      ): void {
        eventsFrames?.({
          kind: 'item',
          item: {
            type: 'snapshot',
            terminals: terminals.map((terminal) => ({
              terminalId: terminal.id,
              scope: SCOPE,
              kind: 'interactive',
              running: false,
              processName: null,
              outputOffset: 0,
              createdAt: 1,
            })),
            recentExits: [],
            revision: 1,
          },
        });
      }
      function eventsItem(item: WorkerTerminalEventsItem): void {
        eventsFrames?.({ kind: 'item', item });
      }
      async function settle(): Promise<void> {
        for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
      }
      function exits(window: BrowserWindow): unknown[] {
        const calls: readonly unknown[][] = jest.spyOn(
          window.webContents,
          'send',
        ).mock.calls;
        return calls
          .filter(([channel]) => channel === IPC_CHANNELS.terminalExit)
          .map((call) => call[1]);
      }

      beforeEach(() => {
        // No Remote Control session listens unless a case subscribes one.
        unsubscribe();
        mockState.daemonHealthy = true;
        mockState.manifest = new Set(WINDOW_OPERATIONS);
        attachments = [];
        writes = [];
        eventsFrames = null;
        servesEvents = true;
        const transport: RemoteTerminalTransport = {
          ...daemonTransport,
          // Ids never repeat in this file, so no earlier case's ask applies.
          create: async (params) => ({
            ...(await daemonTransport.create(params)),
            terminalId: `on-demand-${(created += 1)}`,
          }),
          write: (params) => {
            writes.push(params);
            return Promise.resolve({ acceptedBytes: 0, outputOffset: 0 });
          },
          // Still live on the worker, with 5 bytes of output to replay.
          restore: (params) =>
            Promise.resolve({
              terminalId: params.terminalId,
              state: 'running',
              restored: true,
              recreated: false,
              outputOffset: 5,
            }),
          attach: (params, onFrame) => {
            attachments.push(`open ${params.terminalId}@${params.fromOffset}`);
            daemonFramesOf.set(params.terminalId, onFrame);
            return Promise.resolve({
              close: (): void => {
                attachments.push(`close ${params.terminalId}`);
              },
            });
          },
          events: (_params, onFrame) => {
            if (!servesEvents) return Promise.resolve(null);
            eventsFrames = onFrame;
            return Promise.resolve({ close: (): void => undefined });
          },
        };
        const daemon = new RemoteTerminals({
          transport,
          persistence: {
            getPersistedTerminalEntry: (): null => null,
            registerLiveSession: (): void => undefined,
            appendTerminalOutput: (): void => undefined,
            markTerminalExited: (): void => undefined,
          },
          // The daemon keeps every record, so main persists no output.
          recordAttribution: ({
            projectId,
            worktreeId,
          }): Promise<RemoteTerminalRecordAttribution> =>
            Promise.resolve({
              client: {
                projectId,
                worktreeId,
                legacyLayout: 'workspaces',
                incarnation: null,
              },
              persistence: {
                getPersistedTerminalEntry: (): null => null,
                registerLiveSession: (): void => undefined,
                appendTerminalOutput: (): void => undefined,
                markTerminalExited: (): void => undefined,
              },
            }),
          resources: {
            register: (): { unregister: () => void } => ({
              unregister: (): void => undefined,
            }),
          },
          emit: (event): void => routed.emit(event),
          log: (): void => undefined,
          createIdempotencyKey: (): string => `key-${created}`,
          wantsOutput: daemonTerminalOutputDemand.wantsOutput,
        });
        stopDemand = daemonTerminalOutputDemand.connect(daemon);
        routed.useDaemonTerminals(daemon);
      });
      afterEach(() => {
        stopDemand();
      });

      it('opens no attachment while no remote session listens, and keeps status, progress and exits', async () => {
        const first = await daemonTerminal(false);
        // Before the events stream's first snapshot, status is the attachment's.
        expect(attachments).toEqual([`open ${first.id}@0`]);
        snapshot(first);
        expect(attachments).toEqual([
          `open ${first.id}@0`,
          `close ${first.id}`,
        ]);
        const second = await daemonTerminal(false);
        eventsItem({
          type: 'added',
          terminalId: second.id,
          scope: SCOPE,
          kind: 'interactive',
          createdAt: 2,
        });
        expect(attachments).toEqual([
          `open ${first.id}@0`,
          `close ${first.id}`,
        ]);
        eventsItem({
          type: 'running',
          terminalId: second.id,
          running: true,
          processName: 'vim',
        });
        eventsItem({ type: 'output', terminalId: second.id, outputOffset: 9 });
        eventsItem({
          type: 'exit',
          terminalId: first.id,
          scope: SCOPE,
          exitCode: 0,
          signal: null,
          outputOffset: 4,
          confirmed: true,
        });
        await settle();
        expect(routed.list()).toEqual([
          expect.objectContaining({
            id: second.id,
            running: true,
            processName: 'vim',
          }),
        ]);
        // The window that shows it hears progress without main reading a byte.
        expect(progress(main)).toEqual([
          {
            projectId: 'project',
            worktreeId: 'task',
            terminalId: second.id,
            seq: 9,
          },
        ]);
        expect(outputs(main)).toEqual([]);
        expect(exits(main)).toEqual([
          expect.objectContaining({ terminalId: first.id, exitCode: 0 }),
        ]);
      });

      it('a restored terminal returns once its replay lands, though the first snapshot arrives mid-replay', async () => {
        const daemon = routed.daemonTerminals;
        if (!daemon) throw new Error('No daemon terminals');
        const terminalId = 'on-demand-restored';
        let restored = false;
        const restoring = daemon
          .recreate({
            terminalId,
            createdAt: 1,
            scrollback: '',
            projectId: 'project',
            worktreeId: 'task',
            scope: SCOPE,
            cwdRootId: 'project',
            cwdRelativePath: '',
            cwd: mockState.root,
            shell: { shell: '/bin/sh', args: [], shellBasename: 'sh' },
            environment: {},
            cols: 80,
            rows: 24,
          })
          .then((session) => {
            restored = true;
            return session;
          });
        await settle();
        expect(attachments).toEqual([`open ${terminalId}@0`]);
        snapshot({ id: terminalId });
        daemonOutput(terminalId, 0, 'abc');
        await settle();
        expect(restored).toBe(false);
        // No replay timer fires: the replay's own bytes end the wait.
        daemonOutput(terminalId, 3, 'de');
        await settle();
        expect(restored).toBe(true);
        await expect(restoring).resolves.toMatchObject({ id: terminalId });
        // Adopted with nothing listening: main lets go of its bytes.
        expect(attachments).toEqual([
          `open ${terminalId}@0`,
          `close ${terminalId}`,
        ]);
      });

      it("a pane's attach reads the daemon's replay, main relays it until its grant lands, and a reading window streams it itself", async () => {
        const shell = await daemonTerminal(false);
        snapshot(shell);
        eventsItem({ type: 'output', terminalId: shell.id, outputOffset: 5 });
        attachments = [];
        const attached = invokeFromPage(IPC_CHANNELS.terminalAttach, {
          terminalId: shell.id,
        });
        await settle();
        expect(attachments).toEqual([`open ${shell.id}@0`]);
        daemonOutput(shell.id, 0, 'hello');
        await expect(attached).resolves.toMatchObject({
          session: { id: shell.id },
          replay: Buffer.from('hello'),
          seq: 5,
        });
        // Until the window reads it itself, main relays what follows.
        daemonOutput(shell.id, 5, '!');
        expect(outputs(main)).toEqual([
          expect.objectContaining({
            terminalId: shell.id,
            data: Buffer.from('!'),
            seq: 6,
          }),
        ]);
        await invokeFromPage(IPC_CHANNELS.terminalWindowConnect, {
          terminalId: shell.id,
        });
        await invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
          terminalId: shell.id,
        });
        expect(attachments).toEqual([
          `open ${shell.id}@0`,
          `close ${shell.id}`,
        ]);
        // Main holds none of its bytes: the window reads the daemon's from 0.
        await expect(
          invokeFromPage(IPC_CHANNELS.terminalAttach, { terminalId: shell.id }),
        ).resolves.toMatchObject({
          session: { id: shell.id },
          replay: new Uint8Array(),
          seq: 0,
        });
        expect(attachments).toHaveLength(2);
        // Handed back, main reads it again for the window's relay.
        await invokeFromPage(IPC_CHANNELS.terminalWindowRelease, {
          terminalId: shell.id,
        });
        const relayed = invokeFromPage(IPC_CHANNELS.terminalAttach, {
          terminalId: shell.id,
        });
        await settle();
        expect(attachments).toEqual([
          `open ${shell.id}@0`,
          `close ${shell.id}`,
          `open ${shell.id}@0`,
        ]);
        daemonOutput(shell.id, 0, 'hello!?');
        await expect(relayed).resolves.toMatchObject({
          replay: Buffer.from('hello!?'),
          seq: 7,
        });
        // Its last view unmounting hands it back: main stops reading it.
        await invokeFromPage(IPC_CHANNELS.terminalWindowRelease, {
          terminalId: shell.id,
        });
        expect(attachments.at(-1)).toBe(`close ${shell.id}`);
      });

      it('RC-A: a remote session reads every daemon terminal through main, and its writes reach the daemon', async () => {
        const shell = await daemonTerminal(false);
        snapshot(shell);
        eventsItem({ type: 'output', terminalId: shell.id, outputOffset: 3 });
        expect(attachments).toEqual([
          `open ${shell.id}@0`,
          `close ${shell.id}`,
        ]);
        const remote = createMainWindowPushSource(
          () => main.webContents,
        ).subscribe(
          (channel, args) => {
            remotePushes.push({ channel, args });
          },
          { terminalOutput: true },
        );
        try {
          await settle();
          expect(attachments).toEqual([
            `open ${shell.id}@0`,
            `close ${shell.id}`,
            `open ${shell.id}@0`,
          ]);
          // The daemon's replay is not output again; what follows is.
          daemonOutput(shell.id, 0, 'abc');
          daemonOutput(shell.id, 3, 'def');
          expect(mirroredOutput()).toEqual([
            expect.objectContaining({
              terminalId: shell.id,
              data: Buffer.from('def'),
              seq: 6,
            }),
          ]);
          await expect(
            invoke(
              IPC_CHANNELS.terminalAttach,
              { terminalId: shell.id },
              bridge,
            ),
          ).resolves.toMatchObject({ replay: Buffer.from('abcdef'), seq: 6 });
          await invoke(
            IPC_CHANNELS.terminalWrite,
            { terminalId: shell.id, data: 'ls\n' },
            bridge,
          );
          await settle();
          expect(writes).toEqual([
            expect.objectContaining({ terminalId: shell.id, input: 'ls\n' }),
          ]);
        } finally {
          remote();
        }
        expect(attachments.at(-1)).toBe(`close ${shell.id}`);
      });

      it('RC-A counts only a classic session: a one-window session never keeps main reading, and a page ask outlasts a classic one (CAN-9033)', async () => {
        const pushes = createMainWindowPushSource(() => main.webContents);
        // A one-window session drops terminal:output (`allows`), so only a
        // classic one records what it would forward.
        const listen = (terminalOutput: boolean): (() => void) =>
          pushes.subscribe(
            (channel, args) => {
              if (terminalOutput) remotePushes.push({ channel, args });
            },
            { terminalOutput },
          );
        const shell = await daemonTerminal(false);
        snapshot(shell);
        eventsItem({ type: 'output', terminalId: shell.id, outputOffset: 3 });
        attachments = [];
        remotePushes = [];
        // A one-window session alone: main opens nothing and mirrors nothing.
        const oneWindow = listen(false);
        await settle();
        eventsItem({ type: 'output', terminalId: shell.id, outputOffset: 6 });
        await settle();
        expect(attachments).toEqual([]);
        expect(mirroredOutput()).toEqual([]);
        // A classic session opens it; the one-window one leaving and
        // returning beside it closes nothing.
        const classic = listen(true);
        await settle();
        expect(attachments).toEqual([`open ${shell.id}@0`]);
        oneWindow();
        const again = listen(false);
        await settle();
        expect(attachments).toEqual([`open ${shell.id}@0`]);
        daemonOutput(shell.id, 0, 'abcdef');
        daemonOutput(shell.id, 6, 'g');
        expect(mirroredOutput()).toEqual([
          expect.objectContaining({
            terminalId: shell.id,
            data: Buffer.from('g'),
            seq: 7,
          }),
        ]);
        // A page that asked holds it after the classic session leaves.
        await invokeFromPage(IPC_CHANNELS.terminalAttach, {
          terminalId: shell.id,
        });
        classic();
        await settle();
        expect(attachments).toEqual([`open ${shell.id}@0`]);
        await invokeFromPage(IPC_CHANNELS.terminalWindowRelease, {
          terminalId: shell.id,
        });
        await settle();
        expect(attachments).toEqual([
          `open ${shell.id}@0`,
          `close ${shell.id}`,
        ]);
        // With no classic session, a bridge's attach reads the daemon's
        // replay through a short attachment, then lets it go.
        const replayed = invoke(
          IPC_CHANNELS.terminalAttach,
          { terminalId: shell.id },
          bridge,
        );
        await settle();
        expect(attachments.at(-1)).toBe(`open ${shell.id}@0`);
        daemonOutput(shell.id, 0, 'abcdefg');
        await expect(replayed).resolves.toMatchObject({
          replay: Buffer.from('abcdefg'),
          seq: 7,
        });
        await settle();
        expect(attachments.at(-1)).toBe(`close ${shell.id}`);
        again();
        await settle();
        expect(
          attachments.filter((line) => line.startsWith('open')),
        ).toHaveLength(2);
      });

      it("Q-F: a local window's Claude terminal input goes through main to worker.terminal.write", async () => {
        const claude = await daemonTerminal(true);
        snapshot(claude);
        await invokeFromPage(IPC_CHANNELS.terminalWindowConnect, {
          terminalId: claude.id,
        });
        await expect(
          invokeFromPage(IPC_CHANNELS.terminalWindowRoute, {
            terminalId: claude.id,
          }),
        ).resolves.toMatchObject({ rights: ['attach', 'resize'] });
        await invokeFromPage(IPC_CHANNELS.terminalWrite, {
          terminalId: claude.id,
          data: 'hi\r',
        });
        await settle();
        expect(writes).toEqual([
          expect.objectContaining({ terminalId: claude.id, input: 'hi\r' }),
        ]);
      });

      it('a session without the events stream keeps every attachment and the relay', async () => {
        servesEvents = false;
        const shell = await daemonTerminal(false);
        await settle();
        expect(attachments).toEqual([`open ${shell.id}@0`]);
        daemonOutput(shell.id, 0, 'old');
        expect(outputs(main)).toEqual([
          expect.objectContaining({ terminalId: shell.id, seq: 3 }),
        ]);
      });
    });
  });

  it("claude-terminal:launch hands its sender's origin to the session and records nothing itself (CAN-8491)", async () => {
    resetTerminalInputOriginForTests();
    const chatId = 'launch-origin-chat';
    const launchFrom = (window: BrowserWindow): Promise<unknown> =>
      invoke(
        IPC_CHANNELS.claudeTerminalLaunch,
        { ...REQUEST, chatId, initialPrompt: 'hello' },
        window,
      ).catch(() => undefined);
    // The session refuses the launch: no terminal starts, so no prompt is
    // recorded for the next one.
    mockSessionLaunch.mockRejectedValue(new Error('launch refused'));
    await launchFrom(bridge);
    await launchFrom(main);
    expect(
      mockSessionLaunch.mock.calls.map(
        ([, options]) =>
          (options as { initialPromptOrigin?: string }).initialPromptOrigin,
      ),
    ).toEqual(['remote', 'local']);
    expect(takeTerminalPromptOrigin(chatId, true)).toBe('none');
    mockSessionLaunch.mockReset();
  });

  it("terminal:write records whether another computer wrote a chat terminal's input, counting only writes the terminal newly took (CAN-8335, CAN-8489)", async () => {
    resetTerminalInputOriginForTests();
    await invoke(IPC_CHANNELS.terminalSpawn, REQUEST);
    const id = engineId();
    const session = engine.get(id);
    if (!session) throw new Error('Scripted engine lost its terminal');
    const chatId = 'terminal-origin-chat';
    Object.assign(session, { chatId });
    const writeFrom = (
      window: BrowserWindow,
      data = 'hi',
      idempotencyKey?: string,
    ): Promise<unknown> =>
      invoke(
        IPC_CHANNELS.terminalWrite,
        { terminalId: id, data, ...(idempotencyKey ? { idempotencyKey } : {}) },
        window,
      );
    const prompt = (): string => takeTerminalPromptOrigin(chatId, true);

    // Nothing written reads `none`, which the session reads as remote.
    expect(prompt()).toBe('none');
    await writeFrom(main);
    expect(prompt()).toBe('local');
    // A paired computer's bridge makes that prompt, and the next, remote.
    await writeFrom(main);
    await writeFrom(bridge);
    expect(prompt()).toBe('remote');
    await writeFrom(main);
    expect(prompt()).toBe('remote');
    await writeFrom(main);
    expect(prompt()).toBe('local');
    // The emulator answering a program's query is not input.
    await writeFrom(main);
    await writeFrom(bridge, '\x1b[I');
    expect(prompt()).toBe('local');
    // A replayed write the terminal already took doesn't count again.
    await writeFrom(main, 'a', 'origin-key');
    expect(prompt()).toBe('local');
    await writeFrom(bridge, 'a', 'origin-key');
    await writeFrom(main);
    expect(prompt()).toBe('local');
  });

  it("terminal:write records whether a Bot chat terminal's input came from this computer's own window (CAN-7385)", async () => {
    await invoke(
      IPC_CHANNELS.terminalSpawn,
      { ...REQUEST, projectId: APP_ADVISOR_PROJECT_ID },
      advisor,
    );
    const id = engineId();
    const session = engine.get(id);
    if (!session) throw new Error('Scripted engine lost its terminal');
    const chatId = 'bot-terminal-chat';
    Object.assign(session, { chatId });
    const writeFrom = async (
      window: BrowserWindow,
      senderFrame: 'main' | null,
      data = 'hi',
    ): Promise<void> => {
      const handler = handlers.get(IPC_CHANNELS.terminalWrite);
      if (!handler) throw new Error('Missing terminal:write handler');
      const event: IpcMainInvokeEvent = {
        sender: window.webContents,
        senderFrame:
          senderFrame === 'main' ? window.webContents.mainFrame : null,
        frameId: 1,
        processId: 1,
        type: 'frame',
        preventDefault: () => undefined,
        defaultPrevented: false,
      };
      await handler(event, {
        terminalId: id,
        data,
      });
    };
    // Whether the prompt the Bot terminal input since the last prompt
    // became was the person's own; taking it starts a new prompt.
    const promptWasLocal = (): boolean =>
      takeBotTerminalPromptOrigin({
        projectId: APP_ADVISOR_PROJECT_ID,
        chatId,
        carriesInputMarker: false,
      });

    await writeFrom(main, 'main');
    await writeFrom(advisor, 'main', '\r');
    expect(promptWasLocal()).toBe(true);

    // The paired viewer's bridge: that prompt and the next one are not.
    await writeFrom(main, 'main');
    await writeFrom(bridge, 'main');
    expect(promptWasLocal()).toBe(false);
    await writeFrom(advisor, 'main');
    expect(promptWasLocal()).toBe(false);
    await writeFrom(advisor, 'main');
    expect(promptWasLocal()).toBe(true);

    // Another frame of an own window is not its main frame.
    await writeFrom(main, null);
    expect(promptWasLocal()).toBe(false);
    await writeFrom(main, 'main');
    expect(promptWasLocal()).toBe(false);

    // The emulator answering a program's query is not input.
    await writeFrom(main, 'main');
    await writeFrom(bridge, 'main', '\x1b[I');
    expect(promptWasLocal()).toBe(true);

    expect(engine.write).toHaveBeenCalledTimes(10);
    forgetBotTerminalInput({ projectId: APP_ADVISOR_PROJECT_ID, chatId });
  });

  it('terminal:save-worktree-state rejects malformed forgetTerminalIds before saving (CAN-6616)', async () => {
    const save = jest.spyOn(terminalPersistenceStore, 'saveWorktreeState');
    const layout = {
      projectId: 'project',
      worktreeId: 'task',
      drawerCollapsed: false,
      groups: [],
      activeGroupId: null,
      groupOrdinals: {},
      nextGroupOrdinal: 1,
      terminalCustomNames: {},
      groupCustomNames: {},
    };
    for (const forgetTerminalIds of ['term-1', [''], ['../term-1'], [1], null])
      await expect(
        invoke(IPC_CHANNELS.terminalSaveWorktreeState, {
          ...layout,
          forgetTerminalIds,
        }),
      ).rejects.toThrow('Invalid forgetTerminalIds');
    expect(save).not.toHaveBeenCalled();
    await invoke(IPC_CHANNELS.terminalSaveWorktreeState, layout);
    await invoke(IPC_CHANNELS.terminalSaveWorktreeState, {
      ...layout,
      forgetTerminalIds: ['term-1'],
    });
    expect(save).toHaveBeenCalledTimes(2);
  });
});
