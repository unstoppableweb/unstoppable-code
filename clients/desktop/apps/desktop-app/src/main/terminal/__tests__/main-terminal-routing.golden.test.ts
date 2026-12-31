import { randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { bindTerminalClient } from '@canopy/app-state/terminal';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  createCanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import { projectClaudeTerminalState } from '@canopy/core-runtime/runtime/claude-terminal-state';
import { DEFAULT_PREFERENCES } from '@canopy/core-runtime/node/preferences/domain';
import {
  createCoreTerminalSettingsHandlers,
  type TerminalSettingsStore,
} from '@canopy/core-runtime/node/terminal';
import { setClientAppErrorResolver } from '@canopy/desktop-instrumentation/client';
import type * as CorePlatform from '@canopy/core-platform';
import type { ClaudeTerminalHookCallbackBody } from '@canopy/desktop-shared/lib/desktop-integration-transport';
import { terminalPresentationPrompt } from '@canopy/desktop-shared/lib/terminal-presentation';
import type { DomainPreferencesData } from '@canopy/desktop-shared/node/preferences/client-local-preferences';
import {
  IPC_CHANNELS,
  type TerminalAttachResponse,
  type TerminalOutputEvent,
} from '@canopy/desktop-shared/types';
import { createAppError, type AppError } from '@canopy/protocol/app-errors';
import {
  decodeIpcAppError,
  formatIpcLegacyError,
} from '@canopy/protocol/app-errors/ipc-rejection';
import {
  CORE_TERMINAL_SETTINGS_INSTRUCTIONS,
  CORE_TERMINAL_SETTINGS_QUERIES,
  type CoreClaudeTerminalEvent,
  type CoreClaudeTerminalState,
  type CoreTerminalPreset,
  type CoreTerminalSettings,
  type CoreTerminalSettingsUpdateParams,
} from '@canopy/protocol/canopy-core';
import {
  createPairedTerminalClient,
  routePairedTerminals,
} from '../../../renderer/src/client/paired-terminal-client';
import { createWindowTerminalRouter } from '../../../renderer/src/client/window-terminal-router';
import { clearPairedComputers } from '../../../renderer/src/lib/paired-teardown';
import { retirePairedActions } from '../../../renderer/src/stores/chat/paired-computer/account-generation';
import {
  clearPairedComputerConnectionState,
  publishPairedComputerConnectionState,
} from '../../../renderer/src/stores/chat/paired-computer/connection-store';
import {
  startPairedTerminalClose,
  usePairedTerminalCloseRefusals,
} from '../../../renderer/src/stores/chat/paired-computer/terminal-close-refusals';
import { registerDaemonEnvironmentConfigRouteGolden } from '../../canopy-runtime/__tests__/daemon-environment-config-route-suite';
import { registerDaemonScriptActionsRouteGolden } from '../../canopy-runtime/__tests__/daemon-script-actions-route-suite';
import {
  captureTerminalPresetImages,
  createDesktopTerminalSettingsStore,
  terminalPresetImageArtifactId,
  withStagedTerminalPresetImages,
  type DesktopTerminalSettingsPreferences,
} from '../../canopy-runtime/core-terminal-settings-adapter';
import {
  createDaemonTerminalSettingsRoute,
  daemonTerminalSettings,
  type DaemonTerminalSettingsClient,
} from '../../canopy-runtime/daemon-terminal-settings-route';
import * as daemonAccess from '../../canopy-runtime/electron-daemon-access';
import * as daemonHealth from '../../canopy-runtime/electron-daemon-health';
import type * as DaemonConnection from '../../canopy-runtime/electron-daemon-connection';
import type * as ClaudeTerminalService from '../../integration/claude-terminal-session-service';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import type * as HookRoute from '../daemon-claude-terminal-hook-route';
import type * as DaemonTerminalRoute from '../daemon-terminal-route';
import { registerDaemonClaudeTerminalLaunchRouteGolden } from './daemon-claude-terminal-launch-route-suite';
import { setUpPreGrantRelay } from './fixtures/pre-grant-relay';
import { forgetDoMock } from './forget-do-mock';
import { registerTerminalPromptOriginDaemonSuite } from './terminal-prompt-origin-daemon-suite';
import type { TerminalSession } from '@canopy/desktop-shared';

async function drain(): Promise<void> {
  for (let turn = 0; turn < 30; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
}
const caught = (run: Promise<unknown>): Promise<unknown> =>
  run.then(
    () => {
      throw new Error('expected a refusal');
    },
    (error: unknown) => error,
  );
const refusal = (kind: string, code?: string): object => ({
  payload: { kind, ...(code && { code }) },
});

function mockModules(mocks: Record<string, () => object>): () => void {
  jest.resetModules();
  for (const [path, factory] of Object.entries(mocks))
    jest.doMock(path, factory);
  return () => {
    for (const path of Object.keys(mocks)) forgetDoMock(path);
    jest.resetModules();
  };
}

describe('a Claude Code terminal and the background service', () => {
  const scope = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
  const PREFIX = 'core.agent.claudeTerminal.';
  const sessionKey = randomUUID();
  const turn = {
    sdkSessionId: 'sdk',
    terminalId: 'pty',
    startedAt: 42,
    turnState: 'running' as const,
  };
  const open = { ...scope, id: 'pty', kind: 'claude-code', sessionKey };
  const prompt = {
    kind: 'hook' as const,
    name: 'UserPromptSubmit' as const,
    at: 2,
  };
  type DaemonCall = [
    name: string,
    params: Record<string, unknown>,
    options?: unknown,
  ];
  let daemon: jest.Mock<Promise<unknown>, DaemonCall>;
  let connect: jest.Mock;
  let revisions: Map<string, number>;
  const kill = jest.fn();
  const write = jest.fn();
  const unregister = jest.fn();
  let handlers: Map<string, (event: undefined, args: object) => unknown>;
  let restore: () => void;

  beforeEach(() => {
    daemon = jest.fn<Promise<unknown>, DaemonCall>();
    revisions = new Map([[`${PREFIX}interrupt`, 2]]);
    connect = jest.fn().mockResolvedValue({
      client: {
        instruction: daemon,
        query: daemon,
        manifest: { schemaRevisions: revisions },
      },
    });
    for (const mock of [kill, write, unregister]) mock.mockReset();
    handlers = new Map();
    restore = mockModules({
      '../../canopy-runtime/electron-daemon-access': () => ({
        getElectronDaemonFilesContext: (): Promise<{
          authorityId: string;
          canonicalDataRoot: string;
        }> =>
          Promise.resolve({
            authorityId: 'desktop',
            canonicalDataRoot: 'root',
          }),
        getElectronDaemonConnections: (): object => ({ get: connect }),
      }),
      '../../lib/paths': () => ({
        ...jest.requireActual<object>('../../lib/paths'),
        getDataDir: (): string => 'root',
        isSameDataRoot: (): Promise<boolean> => Promise.resolve(true),
      }),
      '../../ipc/register': () => ({
        registerIpcHandler: (
          channel: string,
          handler: () => unknown,
        ): Map<string, (event: undefined, args: object) => unknown> =>
          handlers.set(channel, handler),
      }),
      '../worker-terminal': () => ({
        ...jest.requireActual<object>('../worker-terminal'),
        workerTerminal: {
          setEventSink: jest.fn(),
          kill,
          write,
          get: (): object => open,
          list: (): object[] => [open],
        },
      }),
      '../../integration/desktop-integration-server': () => ({
        getDesktopIntegrationServer: (): object => ({
          unregisterCanopyWorktreeSessionRoute: unregister,
          unregisterMcpProxyRoutesForSession: jest.fn(),
        }),
      }),
    });
  });
  afterEach(() => restore());

  const sent = (): string[] =>
    daemon.mock.calls.map(([name]) => name.slice(PREFIX.length));
  async function changed(): Promise<Error> {
    const client = await import('@canopy/core-client');
    return new client.CanopyClientError({
      kind: 'failed_precondition',
      code: `${PREFIX}stale`,
      message: 'The terminal session has changed.',
      retry: { kind: 'never' },
    });
  }

  it('resends a hook whose reply was lost before anything asked after it, and nothing else twice', async () => {
    const route =
      await import('../../canopy-runtime/daemon-claude-terminal-route');
    const record = { ...scope, authToken: 'private', runtimeDir: 'local' };
    const state = { ...turn, sessionKey };
    const hook = (sequence: number): Promise<unknown> =>
      route.transitionClaudeTerminal(record, sessionKey, sequence, prompt);
    const sync = (): Promise<unknown> =>
      route.admitClaudeTerminalTranscriptSync(
        record,
        sessionKey,
        3,
        () => turn,
      );

    daemon.mockRejectedValueOnce(new Error('lost reply'));
    daemon.mockResolvedValue({ state });
    const lost = hook(2);
    const read = route.readClaudeTerminalState(record);
    await expect(lost).rejects.toThrow('lost reply');
    await expect(read).resolves.toEqual(state);
    expect(sent()).toEqual(['transition', 'transition', 'getState']);
    expect(daemon.mock.calls[1]?.[1]).toEqual({
      ...scope,
      sessionKey,
      sequence: 2,
      event: prompt,
    });

    daemon.mockClear();
    daemon.mockRejectedValueOnce(new Error('lost reply'));
    daemon.mockRejectedValueOnce(await changed());
    const again = hook(3);
    const synced = sync();
    await expect(again).rejects.toThrow('lost reply');
    await expect(synced).resolves.toEqual(state);
    expect(sent()).toEqual(['transition', 'transition', 'syncTranscript']);
    expect(daemon.mock.calls[2]?.[1]).toMatchObject({
      ...scope,
      sessionKey,
      sequence: 3,
      recovery: turn,
    });

    daemon.mockClear();
    daemon.mockRejectedValueOnce(await changed());
    await expect(sync()).resolves.toBe(false);
    daemon.mockRejectedValueOnce(new Error('offline'));
    await expect(sync()).rejects.toThrow('offline');
    daemon.mockRejectedValueOnce(new Error('offline'));
    await expect(route.readClaudeTerminalState(record)).rejects.toThrow(
      'offline',
    );
    await hook(4);
    expect(sent()).toEqual([
      'syncTranscript',
      'syncTranscript',
      'getState',
      'transition',
    ]);

    daemon.mockRejectedValue(await changed());
    for (const kind of ['cleanup', 'exit'] as const)
      await expect(
        route.transitionClaudeTerminal(record, sessionKey, 5, { kind }),
      ).resolves.toBeUndefined();
    await expect(hook(6)).rejects.toMatchObject(refusal('failed_precondition'));
    expect(JSON.stringify(daemon.mock.calls)).not.toMatch(/private|local/);
  });

  it('releases a terminal here when the service cannot answer, but not when it refuses', async () => {
    const route =
      await import('../../canopy-runtime/daemon-claude-terminal-route');
    const live = { sessionKey, startedAt: 42, running: true };
    let hosted: typeof live | undefined = live;
    const cleanup = (): Promise<unknown> =>
      route.admitClaudeTerminalCleanup(scope, 'manual', () => hosted);

    daemon.mockResolvedValueOnce({ decision: 'dropped' });
    await expect(cleanup()).resolves.toBe('dropped');
    expect(daemon).toHaveBeenLastCalledWith(
      `${PREFIX}cleanup`,
      { ...scope, sessionKey, reason: 'manual' },
      expect.anything(),
    );
    const refused = await changed();
    daemon.mockRejectedValueOnce(refused);
    await expect(cleanup()).rejects.toBe(refused);

    daemon.mockRejectedValue(new Error('offline'));
    await expect(cleanup()).resolves.toBe('release');
    hosted = undefined;
    await expect(cleanup()).rejects.toThrow('offline');
  });

  it('asks the service to stop only the turn that runs, again after an outage only for a stop the terminal showed', async () => {
    const route =
      await import('../../canopy-runtime/daemon-claude-terminal-route');
    const live = { sessionKey, startedAt: 42, running: true };
    let hosted: typeof live | undefined = { ...live, running: false };
    const asked = (): Promise<unknown> =>
      route.admitClaudeTerminalInterrupt(scope, () => hosted);
    const shown = (): Promise<unknown> =>
      route.admitObservedClaudeTerminalInterrupt(scope, () => hosted);
    await expect(asked()).resolves.toBe('dropped');
    connect.mockImplementationOnce(() => {
      hosted = undefined;
      return Promise.resolve({ client: { instruction: daemon } });
    });
    hosted = live;
    await expect(asked()).resolves.toBe('dropped');
    expect(daemon).not.toHaveBeenCalled();

    const plan = { planImplementationUserMessageId: 'plan-1' };
    hosted = { ...live, ...plan };
    daemon.mockRejectedValueOnce(new Error('offline'));
    await expect(asked()).rejects.toThrow('offline');
    expect(daemon).toHaveBeenCalledTimes(1);
    daemon.mockRejectedValueOnce(new Error('offline'));
    daemon.mockResolvedValueOnce({ decision: 'interrupt' });
    await expect(shown()).resolves.toBe('interrupt');
    expect(daemon).toHaveBeenCalledTimes(3);
    expect(daemon).toHaveBeenLastCalledWith(
      `${PREFIX}interrupt`,
      { ...scope, sessionKey, startedAt: 42, ...plan },
      expect.anything(),
    );
    const refused = await changed();
    daemon.mockRejectedValueOnce(refused);
    await expect(shown()).rejects.toBe(refused);

    daemon.mockClear();
    revisions.set(`${PREFIX}interrupt`, 1);
    for (const ask of [asked, shown])
      await expect(ask()).rejects.toMatchObject(
        refusal('capability_unavailable'),
      );
    expect(daemon).not.toHaveBeenCalled();
  });

  async function host(): Promise<{
    invoke: (channel: string, args?: object) => Promise<unknown>;
    record: { sequence: number; state: Record<string, unknown> };
    service: ClaudeTerminalService.ClaudeTerminalSessionService;
    imported: jest.Mock;
    audited: jest.Mock;
    ended: jest.Mock;
    shown: jest.Mock;
  }> {
    const { registerTerminalHandlers } = await import('../../ipc/terminal');
    const { getClaudeTerminalSessionService } =
      await import('../../integration/claude-terminal-session-service');
    const service = getClaudeTerminalSessionService();
    const imported = jest.fn().mockResolvedValue({
      result: { ...scope, importedMessages: [], importedEventCount: 1 },
    });
    const audited = jest.fn();
    const ended = jest.fn();
    const shown = jest.fn();
    const record = {
      ...scope,
      sequence: 7,
      state: { ...turn, sessionKey },
      planTurnLease: { end: ended },
    };
    Object.assign(service, {
      records: new Map([['p\0w\0c', record]]),
      recordsByTerminalId: new Map([['pty', record]]),
      syncTranscriptForRecord: imported,
      closeAuditTurn: audited,
      closeTurnDiffCapture: () => Promise.resolve(),
      settlePlanImplementation: () => Promise.resolve(),
      recordDiagnostic: () => undefined,
      removeRuntimeArtifacts: () => undefined,
      scheduleTrailingTranscriptSync: () => undefined,
    });
    registerTerminalHandlers(() => null);
    service.setEventSender(shown);
    return {
      invoke: async (channel, args = {}) => {
        const handle = handlers.get(channel);
        if (!handle) throw new Error(`Unregistered ${channel}`);
        return await handle(undefined, { ...scope, ...args });
      },
      record,
      service,
      imported,
      audited,
      ended,
      shown,
    };
  }

  it('imports, interrupts and closes from the window only as the service decides', async () => {
    const { invoke, record, service, imported, audited, ended } = await host();
    const sync = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.claudeTerminalSyncTranscript);
    const interrupt = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.claudeTerminalInterrupt);
    const cleanup = (): Promise<unknown> =>
      invoke(IPC_CHANNELS.claudeTerminalCleanup, { reason: 'manual' });
    const nothing = { importedEventCount: 0 };

    connect.mockImplementationOnce(() => {
      record.state.turnState = 'exited';
      record.sequence += 1;
      return Promise.resolve({ client: { instruction: daemon } });
    });
    await expect(sync()).resolves.toMatchObject(nothing);
    expect(daemon).not.toHaveBeenCalled();
    record.state = { ...turn, sessionKey };
    daemon.mockRejectedValueOnce(await changed());
    await expect(sync()).resolves.toMatchObject(nothing);
    daemon.mockRejectedValueOnce(new Error('offline'));
    await expect(sync()).rejects.toThrow('offline');
    daemon.mockImplementationOnce(() => {
      record.state = { ...record.state, sessionKey: randomUUID() };
      return Promise.resolve({ state: record.state });
    });
    await expect(sync()).resolves.toMatchObject(nothing);
    expect(imported).not.toHaveBeenCalled();
    record.state = { ...turn, sessionKey };
    daemon.mockResolvedValueOnce({ state: record.state });
    await expect(sync()).resolves.toMatchObject({ importedEventCount: 1 });
    expect(daemon.mock.lastCall?.[1]).toMatchObject({
      sessionKey,
      sequence: 8,
      recovery: turn,
    });

    daemon.mockResolvedValueOnce({ decision: 'dropped' });
    await interrupt();
    expect(ended).not.toHaveBeenCalled();
    daemon.mockResolvedValueOnce({ decision: 'interrupt' });
    daemon.mockResolvedValueOnce({
      state: { ...turn, sessionKey, turnState: 'idle' },
    });
    await interrupt();
    expect(audited).toHaveBeenCalledWith(
      record,
      'interrupted',
      expect.any(String),
    );
    expect(ended).toHaveBeenCalledTimes(1);

    daemon.mockResolvedValueOnce({ decision: 'dropped' });
    await cleanup();
    expect(kill).not.toHaveBeenCalled();
    const reached = Promise.withResolvers<void>();
    const settling = Promise.withResolvers<void>();
    Object.assign(service, {
      settleDaemonPlanImplementationCancelled: () => {
        reached.resolve();
        return settling.promise;
      },
    });
    const origin =
      await import('../../remote-control/host/terminal-input-origin');
    origin.holdTerminalPromptRemote(scope);
    daemon.mockClear();
    daemon.mockResolvedValueOnce({ decision: 'release' });
    for (const turnState of ['cleaning_up', 'exited'])
      daemon.mockResolvedValueOnce({
        state: { ...turn, sessionKey, turnState },
      });
    const late = async (): Promise<void> => {
      await expect(sync()).resolves.toMatchObject(nothing);
      await expect(
        invoke(IPC_CHANNELS.terminalWrite, { terminalId: 'pty', data: 'late' }),
      ).rejects.toMatchObject({ code: 'not_found' });
      expect(write).not.toHaveBeenCalled();
    };
    const closing = cleanup();
    await Promise.race([reached.promise, closing]);
    await late();
    expect(origin.isTerminalRemotePending(scope)).toBe(true);
    settling.resolve();
    await closing;
    expect(kill).toHaveBeenCalledWith('pty', expect.anything());
    expect(unregister).toHaveBeenCalledWith(sessionKey);
    expect(origin.isTerminalRemotePending(scope)).toBe(false);
    await late();
    expect(
      daemon.mock.calls
        .slice(1)
        .map(([name, { event, outcome }]) => [name, event ?? outcome]),
    ).toMatchObject([
      [`${PREFIX}transition`, { kind: 'cleanup' }],
      [`${PREFIX}transition`, { kind: 'exit' }],
      ['core.terminal.claude.launch.settle', { kind: 'exited' }],
    ]);
  });

  it.each(['lost its reply', 'restarted'])(
    'finishes a turn whose Stop arrived while the service %s',
    async (failure) => {
      const { invoke, record, service, imported, audited, ended, shown } =
        await host();
      const idle = { ...turn, sessionKey, turnState: 'idle' };
      if (failure === 'restarted') daemon.mockRejectedValue(await changed());
      else {
        daemon.mockRejectedValueOnce(new Error('lost reply'));
        daemon.mockResolvedValue({ state: idle });
      }
      await service.markHookState({
        sessionKey,
        hookEventName: 'Stop',
        hookPayload: {},
      });
      expect(imported).toHaveBeenCalledTimes(1);
      expect(audited).toHaveBeenCalledWith(record, 'success');
      expect(ended).toHaveBeenCalledTimes(1);
      if (failure === 'restarted') {
        expect(record.state.turnState).toBe('running');
        daemon.mockResolvedValue({ state: idle });
        await invoke(IPC_CHANNELS.claudeTerminalSyncTranscript);
        expect(daemon.mock.lastCall?.[1]).toMatchObject({
          recovery: { turnState: 'idle', startedAt: 42 },
        });
      }
      expect(record.state.turnState).toBe('idle');
      expect(shown).toHaveBeenCalledWith(
        IPC_CHANNELS.claudeTerminalStateChanged,
        expect.objectContaining({ ...scope, turnState: 'idle' }),
      );
    },
  );
});

describe('the turn of a Claude Code terminal', () => {
  const chat = { projectId: 'p', worktreeId: 'w', chatId: 'c' };
  const runtime = '../../canopy-runtime/';
  interface Terminal {
    projectId: string;
    worktreeId: string;
    chatId: string;
    sequence: number;
    state: CoreClaudeTerminalState;
    turnCalls?: AbortController;
    interruptSettling?: object;
    planImplementationUserMessageId?: string;
  }
  type Stop = 'Escape' | 'interruptHint' | 'runningChanged';
  let loaded: {
    Service: typeof ClaudeTerminalService.DefaultClaudeTerminalSessionService;
    forwarder: typeof HookRoute.createClaudeTerminalHookForwarder;
    forgetTyping: () => void;
  };
  let unmock: () => void;
  let signal: (event: object) => void;
  let service: ClaudeTerminalService.DefaultClaudeTerminalSessionService;
  let record: Terminal;
  let history: { id: string; event: string }[];
  let watched: string[];
  let plans: unknown[];
  const write = jest.fn();
  const answer = jest.fn<Promise<string>, []>();
  const save = jest.fn<
    Promise<CoreClaudeTerminalState>,
    [Terminal, string, number, CoreClaudeTerminalEvent]
  >();
  const imports = jest.fn<Promise<object>, unknown[]>();
  const nothing = {
    result: { importedMessages: [], importedEventCount: 0 },
  };

  beforeAll(async () => {
    let open: string | undefined;
    const ask = (
      _chat: object,
      hosted: () => unknown,
    ): Promise<string> | string => (hosted() ? answer() : 'dropped');
    unmock = mockModules({
      [`${runtime}daemon-claude-terminal-route`]: () => ({
        transitionClaudeTerminal: save,
        admitClaudeTerminalInterrupt: ask,
        admitObservedClaudeTerminalInterrupt: ask,
      }),
      [`${runtime}daemon-chat-turn-origin-route`]: () => ({
        ...jest.requireActual<object>(
          `${runtime}daemon-chat-turn-origin-route`,
        ),
        readRetainedTerminalPromptInput: (): Promise<undefined> =>
          Promise.resolve(undefined),
      }),
      '../../observability/ingest': () => ({
        getExecutionObservabilityIngest: (): object => ({
          observeChatEvent: (): void => undefined,
          recordInjectedPromptForOpenChatTurn: (): void => undefined,
          startChatTurn: (turn: {
            userMessageId: string;
            submittedText: string;
          }): void => {
            open = turn.userMessageId;
            history.push({ id: open, event: turn.submittedText });
          },
          completeChatTurn: (
            _project: string,
            _worktree: string,
            _chat: string,
            event: string,
          ): number => history.push({ id: open ?? 'none', event }),
        }),
      }),
      '../../lib/turn-diff-capture': () => ({
        captureTurnStart: (): Promise<void> => Promise.resolve(),
        captureTurnEndAndDiff: (): Promise<void> => Promise.resolve(),
      }),
      '../../lib/code-graph-availability-prompt': () => ({
        buildCodeGraphAvailabilityPrompt: (): void => undefined,
      }),
      '../worker-terminal': () => ({
        ...jest.requireActual<object>('../worker-terminal'),
        workerTerminal: {
          addEventListener: (listener: typeof signal): void => {
            signal = listener;
          },
          write,
        },
      }),
    });
    loaded = {
      Service: (
        await import('../../integration/claude-terminal-session-service')
      ).DefaultClaudeTerminalSessionService,
      forwarder: (await import('../daemon-claude-terminal-hook-route'))
        .createClaudeTerminalHookForwarder,
      forgetTyping: (await import('../../remote-control/host/terminal-typing'))
        .resetTerminalTypingForTests,
    };
  }, 120_000);
  afterAll(() => unmock());

  function hosted(
    worktreeId: string,
    chatId: string,
    turnState: 'idle' | 'running' = 'idle',
  ): Terminal {
    const state = {
      sessionKey: randomUUID(),
      sdkSessionId: 'sdk',
      terminalId: `pty-${chatId}`,
      startedAt: 1,
      turnState,
    };
    return { projectId: 'p', worktreeId, chatId, sequence: 2, state };
  }
  function serve(records: Terminal[]): void {
    const done = (): Promise<void> => Promise.resolve();
    service = new loaded.Service();
    Object.assign(service, {
      records: new Map(
        records.map((terminal) => [
          ['p', terminal.worktreeId, terminal.chatId].join('\0'),
          terminal,
        ]),
      ),
      recordsByTerminalId: new Map([['pty-c', record]]),
      admitBotTerminalPrompt: done,
      observeTerminalPromptOrigin: done,
      acceptWatcherInput: () => Promise.resolve(watched.push('accepted')),
      observeWatcherTerminal: (_record: object, end: string) =>
        Promise.resolve(watched.push(end)),
      recordPlanImplementationPhase: (
        _record: object,
        id: string,
        phase: string,
      ) => Promise.resolve(plans.push([id, phase]) > 0),
      syncTranscriptForRecord: imports,
      beginPlanTurn: () => undefined,
      recordDiagnostic: () => undefined,
      scheduleTrailingTranscriptSync: () => undefined,
    });
  }
  beforeEach(() => {
    loaded.forgetTyping();
    history = [];
    watched = [];
    plans = [];
    write.mockReset();
    answer.mockReset().mockResolvedValue('interrupt');
    imports.mockReset().mockResolvedValue(nothing);
    save
      .mockReset()
      .mockImplementation((terminal, _key, _sequence, event) =>
        Promise.resolve(
          projectClaudeTerminalState(terminal.state, event) ?? terminal.state,
        ),
      );
    let now = 1_000;
    jest.spyOn(Date, 'now').mockImplementation(() => ++now);
    record = hosted('w', 'c');
    serve([record]);
  });
  afterEach(() => jest.restoreAllMocks());

  const hook = (prompt?: string): ClaudeTerminalHookCallbackBody =>
    prompt === undefined
      ? { hookEventName: 'Stop', hookPayload: {} }
      : { hookEventName: 'UserPromptSubmit', hookPayload: { prompt } };
  function send(prompt?: string, reachable = true): Promise<unknown> {
    const instruction = jest.fn().mockResolvedValue({ output: null });
    return loaded.forwarder(chat, record.state.sessionKey, {
      ownsTerminal: () => true,
      session: () =>
        reachable
          ? Promise.resolve({ instruction })
          : Promise.reject(new Error('No connection.')),
      takePromptOrigin: () => 'local',
      promptNoted: () => {
        const separate: unknown = Reflect.get(
          service,
          'separateNextPromptCalls',
        );
        if (typeof separate !== 'function') throw new Error('not separated');
        Reflect.apply(separate, service, [record]);
      },
    })(hook(prompt));
  }
  const report = (prompt?: string): Promise<void> =>
    service.markHookState({
      sessionKey: record.state.sessionKey,
      ...hook(prompt),
    });
  async function run(prompt?: string): Promise<void> {
    await send(prompt);
    await report(prompt);
  }
  function stop(how: Stop, repeated = false): Promise<void> {
    if (how === 'Escape') return service.interrupt(chat);
    const terminal = { ...chat, terminalId: 'pty-c' };
    signal({
      type: how,
      payload:
        how === 'interruptHint'
          ? { ...terminal, repeated }
          : { ...terminal, running: false, interruptedByUser: true },
    });
    return Promise.resolve();
  }
  async function settled(): Promise<void> {
    await drain();
    expect(record.interruptSettling).toBeUndefined();
  }
  const live = (worktreeId = 'w', projectId = 'p'): string[] =>
    service.liveTurnChatIds(projectId, worktreeId);

  it('counts as running although the service never recorded its prompt, and while the terminal starts', async () => {
    record = hosted('w', 'c');
    serve([record, hosted('w', 'idle'), hosted('w2', 'other', 'running')]);
    const launches = ['w', 'w2'].map((worktreeId) => {
      const { promise, resolve } = Promise.withResolvers<void>();
      Object.assign(service, { launchInternal: () => promise });
      const launch = service.launch(
        { projectId: 'p', worktreeId, chatId: 'new', cols: 80, rows: 24 },
        { initialPromptOrigin: 'main' },
      );
      return { launch, resolve };
    });
    expect([live(), live('w2'), live('w', 'other')]).toEqual([
      ['new'],
      ['other', 'new'],
      [],
    ]);
    for (const { launch, resolve } of launches) {
      resolve();
      await launch;
    }
    expect(live()).toEqual([]);

    await send('Go on', false);
    expect(live()).toEqual(['c']);
    await send(undefined, false);
    expect(live()).toEqual([]);
    save.mockRejectedValue(new Error('The terminal session has changed.'));
    await report('Go on');
    expect(record.state.turnState).toBe('idle');
    expect(live()).toEqual(['c']);
  });

  it.each<[when: string, how: Stop]>([
    ['while the stop settled', 'Escape'],
    ['while the stop settled', 'interruptHint'],
    ['before the service answered', 'Escape'],
    ['before the service answered', 'interruptHint'],
    ['as the service answered', 'Escape'],
    ['just before the service answered', 'Escape'],
    ['just before the service answered', 'interruptHint'],
    ['just before the service restarted', 'Escape'],
  ])(
    'ends alone when it is stopped and the next prompt comes %s (%s)',
    async (when, how) => {
      await run('First');
      const stopped = record.turnCalls;
      const answered = Promise.withResolvers<string>();
      const imported = Promise.withResolvers<object>();
      answer.mockReturnValueOnce(answered.promise);
      imports.mockReturnValueOnce(imported.promise);
      const stopping = Promise.allSettled([stop(how)]);
      if (when === 'while the stop settled') {
        answered.resolve('interrupt');
        await drain();
        expect(imports).toHaveBeenCalledTimes(1);
        expect(stopped?.signal.aborted).toBe(true);
        expect(record.turnCalls).toBe(stopped);
      }

      await send('Next');
      const calls = record.turnCalls;
      const seen = !when.startsWith('just');
      const recorded = Promise.withResolvers<void>();
      if (when.startsWith('as')) {
        const recordState = save.getMockImplementation();
        save.mockImplementationOnce(async (...args) => {
          await recorded.promise;
          return recordState?.(...args) ?? record.state;
        });
      }
      const reporting = seen ? report('Next') : undefined;
      if (when.startsWith('as')) await drain();
      else await reporting;
      if (when.endsWith('restarted')) answered.reject(new Error('restarted'));
      else answered.resolve('interrupt');
      imported.resolve(nothing);
      await drain();
      recorded.resolve();
      await reporting;
      expect(await stopping).toMatchObject([
        when.endsWith('restarted')
          ? { reason: { message: 'restarted' } }
          : { status: 'fulfilled' },
      ]);
      await settled();
      if (!seen) {
        expect(history).toHaveLength(2);
        await report('Next');
      }

      const [first, end, next] = history;
      expect(history.map(({ event }) => event)).toEqual([
        'First',
        'interrupted',
        'Next',
      ]);
      expect(end?.id).toBe(first?.id);
      expect(next?.id).not.toBe(first?.id);
      expect(service.runningTurnUserMessageId('p', 'w', 'c')).toBe(next?.id);
      expect(watched.filter((event) => event === 'interrupted')).toHaveLength(
        1,
      );
      expect(watched.at(-1)).toBe('accepted');
      expect(stopped?.signal.aborted).toBe(true);
      if (how === 'Escape' && when !== 'while the stop settled')
        expect(record.turnCalls).toBe(calls);
      expect(record.turnCalls?.signal.aborted).toBe(false);
      expect([record.state.turnState, live()]).toEqual(['running', ['c']]);
      await run();
      expect([record.state.turnState, live()]).toEqual(['idle', []]);
    },
  );

  it('ends once however often its stop is reported, and not when the service takes none', async () => {
    await run('First');
    answer.mockResolvedValueOnce('dropped');
    await stop('interruptHint');
    await settled();
    expect(record.state.turnState).toBe('running');
    expect(history).toHaveLength(1);
    for (const how of ['interruptHint', 'runningChanged'] as const) {
      history = [];
      save.mockClear();
      await run('Next');
      await stop(how);
      await Promise.all([stop('Escape'), stop('interruptHint')]);
      await settled();
      await stop(how);
      await settled();
      expect(record.state.turnState).toBe('idle');
      expect(history.at(-1)?.event).toBe('interrupted');
      expect(
        history.filter(({ event }) => event === 'interrupted'),
      ).toHaveLength(1);
      expect(
        save.mock.calls.filter(([, , , { kind }]) => kind === 'interrupt'),
      ).toHaveLength(1);
    }
  });

  it('is not stopped by a repeated signal until the service has recorded its prompt', async () => {
    const again = async (): Promise<string> => {
      await stop('interruptHint', true);
      await settled();
      return record.state.turnState;
    };
    await run('First');
    await send('Next');
    expect(await again()).toBe('running');
    save.mockRejectedValueOnce(new Error('offline'));
    await report('Next');
    expect(await again()).toBe('running');
    expect(answer).not.toHaveBeenCalled();
    await run('And this');
    expect(await again()).toBe('idle');
  });

  it('loses its running tools at once when its message is stopped, before the service answers', async () => {
    await run('First');
    const { promise, resolve } = Promise.withResolvers<string>();
    answer.mockReturnValueOnce(promise);
    await service.interruptTurn({ ...chat, userMessageId: 'another' });
    expect(write).not.toHaveBeenCalled();
    const calls = record.turnCalls;
    const userMessageId = history[0]?.id ?? '';
    const stopping = service.interruptTurn({ ...chat, userMessageId });
    expect(write.mock.calls).toEqual([['pty-c', '\u001b']]);
    expect(calls?.signal.aborted).toBe(true);
    expect(record.turnCalls).toBe(calls);
    expect(record.state.turnState).toBe('running');
    resolve('interrupt');
    await stopping;
    expect(record.state.turnState).toBe('idle');
    expect(history.map(({ event }) => event)).toEqual(['First', 'interrupted']);
  });

  it('cancels its own plan when stopped, and never the plan of the next prompt', async () => {
    for (const [stopped, next, how, expected] of [
      ['plan-1', undefined, 'interruptHint', [['plan-1', 'cancelled']]],
      [undefined, 'plan-2', 'Escape', []],
    ] as const) {
      plans = [];
      await run('First');
      Object.assign(record, { planImplementationUserMessageId: stopped });
      const { promise, resolve } = Promise.withResolvers<string>();
      answer.mockReturnValueOnce(promise);
      const stopping = stop(how);
      await run('Next');
      if (next)
        Object.assign(record, { planImplementationUserMessageId: next });
      resolve('dropped');
      await stopping;
      await settled();
      expect(record.state.turnState).toBe('running');
      expect(plans).toEqual(expected);
      expect(record.planImplementationUserMessageId).toBe(next);
      delete record.planImplementationUserMessageId;
      await run();
      expect(plans).toEqual(expected);
    }
  });

  it('keeps its own message when the hook of a prompt stopped before it comes late', async () => {
    const late = terminalPresentationPrompt('One more thing', 'late');
    await run('First');
    await send(late);
    await stop('Escape');
    imports.mockClear();
    Object.assign(service, {
      recordPlanImplementationPhase: () => Promise.resolve(false),
    });
    await report(late);
    await run(terminalPresentationPrompt('Do this instead', 'next'));
    await run();
    expect(imports.mock.calls).toMatchObject([
      [
        record,
        { hookEventName: 'Stop', turnWindow: { userMessageId: 'next' } },
      ],
    ]);
  });
});

describe('terminal output between main and the windows', () => {
  let admitsWindows: boolean;
  const { calls, contents, compose, holdGrant, granted, settled } =
    setUpPreGrantRelay(() => admitsWindows);
  type AttachArgs = { terminalId: string; takeover?: true };
  type Main = ReturnType<typeof compose> & {
    attach: (sender: object, args: AttachArgs) => TerminalAttachResponse;
    asked: boolean[];
  };
  beforeEach(() => {
    admitsWindows = true;
  });

  function openMain(honoursTakeover = true): Main {
    const main = compose();
    const asked: boolean[] = [];
    return {
      ...main,
      asked,
      attach: (sender, { terminalId, takeover }) => {
        asked.push(takeover === true);
        if (
          !(honoursTakeover && takeover) &&
          !main.admission.takesOver(sender, terminalId)
        )
          main.demand.noteReplayAsked(sender, terminalId);
        const replay = new TextEncoder().encode('x'.repeat(asked.length));
        return {
          session: {
            id: terminalId,
            projectId: 'p',
            worktreeId: 'w',
            shell: '/bin/sh',
            shellBasename: 'sh',
            cwd: '/work',
            createdAt: 0,
          },
          replay,
          seq: replay.length,
        };
      },
    };
  }

  function openWindow(
    main: Main,
    connects = true,
  ): {
    window: EventEmitter;
    shown: TerminalOutputEvent[];
    streams: jest.Mock;
    mount: (terminalId?: string) => Promise<() => void>;
    idle: () => void;
    advance: (ms: number) => void;
  } {
    const window = contents();
    let clock = 0;
    const timers: (() => void)[] = [];
    const shown: TerminalOutputEvent[] = [];
    const stream = {
      next: (): Promise<unknown> => new Promise(() => undefined),
      close: (): Promise<void> => Promise.resolve(),
    };
    const streams: jest.Mock = jest.fn(() =>
      Promise.resolve({ ok: true, stream }),
    );
    const command: jest.Mock = jest.fn((name: string, args: AttachArgs) =>
      Promise.resolve(
        name === 'terminal.attach' ? main.attach(window, args) : undefined,
      ),
    );
    const router = createWindowTerminalRouter({
      relay: {
        query: jest.fn(),
        command,
        subscribe: () => (): void => undefined,
      },
      window: {
        write: jest.fn(),
        resize: jest.fn(),
        onClosed: () => (): void => undefined,
        connect: async ({ terminalId }: AttachArgs) =>
          connects &&
          (await main.admission.connect(window, 'main', terminalId)) !== null,
        route: async ({ terminalId }: AttachArgs) => {
          const route = await main.admission.route(window, 'main', terminalId);
          main.demand.changed(terminalId);
          return route;
        },
        release: ({ terminalId }: AttachArgs) => {
          main.admission.release(window, 'main', terminalId);
          main.demand.noteReleased(window, terminalId);
          return Promise.resolve();
        },
        attach: streams,
        close: () => Promise.resolve(),
      },
      now: () => clock,
      setTimeout: (callback) => {
        timers.push(callback);
      },
    });
    return {
      window,
      shown,
      streams,
      mount: async (terminalId = 't-1') => {
        const unmount = router.subscribe(
          'terminal.output',
          (event) => shown.push(event),
          { terminalId },
        );
        await router.command('terminal.attach', { terminalId });
        await drain();
        return unmount;
      },
      idle: () => {
        for (const callback of timers.splice(0)) callback();
      },
      advance: (ms) => {
        clock += ms;
      },
    };
  }

  it('stops main reading a terminal once every window that shows it reads it itself', async () => {
    const main = openMain();
    const relayed = openWindow(main, false);
    const taking = openWindow(main);
    expect(main.wants('t-1')).toBe(false);
    const unmountRelayed = await relayed.mount();
    const unmount = await taking.mount();
    expect(taking.streams).toHaveBeenCalledTimes(1);
    expect(main.wants('t-1')).toBe(true);
    unmountRelayed();
    await drain();
    expect(main.wants('t-1')).toBe(false);

    unmount();
    await drain();
    taking.idle();
    await taking.mount();
    expect(taking.streams).toHaveBeenCalledTimes(2);
    expect(main.wants('t-1')).toBe(false);
  });

  it('falls back to main, with what was missed, when a window cannot read a terminal itself', async () => {
    const main = openMain();
    const window = openWindow(main, false);
    const unmount = await window.mount();
    expect(main.wants('t-1')).toBe(true);
    expect(window.shown).toMatchObject([{ terminalId: 't-1', seq: 2 }]);
    unmount();
    await drain();
    window.advance(1_000);
    await window.mount();
    expect(main.asked).toEqual([true, false, false]);
    expect(main.wants('t-1')).toBe(true);

    const refusing = openMain();
    const refused = openWindow(refusing);
    const settle = holdGrant();
    await refused.mount();
    expect(refused.shown).toEqual([]);
    settle(false);
    await drain();
    expect(refused.shown).toMatchObject([{ terminalId: 't-1', seq: 2 }]);
    expect(refusing.wants('t-1')).toBe(true);

    admitsWindows = false;
    const older = openMain();
    await openWindow(older).mount();
    expect(older.wants('t-1')).toBe(true);
  });

  it('relays the 7th terminal of a window that already reads six', async () => {
    const main = openMain();
    const window = openWindow(main);
    for (let view = 1; view <= 7; view += 1) await window.mount(`t-${view}`);
    expect(window.streams).toHaveBeenCalledTimes(6);
    expect(main.wants('t-7')).toBe(true);
    expect(main.wants('t-6')).toBe(false);
  });

  it('hands over when the grant lands, and back when it is revoked, with a main that knows no takeover', async () => {
    const main = openMain(false);
    const view = openWindow(main);
    const settle = holdGrant();
    await view.mount();
    await settled(granted);
    expect(main.changes).toContain('t-1');
    expect(main.wants('t-1')).toBe(false);
    expect(main.admission.reads(view.window, 't-1')).toBe(false);
    settle(true);
    await drain();
    expect(main.admission.reads(view.window, 't-1')).toBe(true);
    main.admission.revokeTerminal('t-1');
    expect(main.wants('t-1')).toBe(true);
  });

  it.each(['did-navigate', 'render-process-gone'])(
    'forgets what a window showed on %s, while another keeps its relay',
    async (event) => {
      const main = openMain();
      const reloading = contents();
      for (const window of [reloading, contents()]) {
        await main.admission.connect(window, 'main');
        main.demand.noteReplayAsked(window, 't-shared');
      }
      main.demand.noteReplayAsked(reloading, 't-own');
      reloading.emit(event);
      expect(calls.map(({ operation }) => operation)).toContain(
        'core.client.window.revoke',
      );
      expect(main.wants('t-own')).toBe(false);
      expect(main.wants('t-shared')).toBe(true);
    },
  );
});

describe("a paired computer's terminal", () => {
  const DEV = 'Mb8kQz3Vh2xN0pRt5LwY7a';
  const LIMIT = 64 * 1024;
  const q = (id: string): string => `computer-${DEV}:${id}`;
  const SCOPE = { projectId: q('proj'), worktreeId: q('wt') };
  let paired: ReturnType<typeof createPairedTerminalClient>;
  let uninstall: () => void;
  let listed: string[];
  let killed: unknown[];
  let closes: () => Promise<unknown>;
  let batches: { terminalId: unknown; data: string; key: unknown }[];
  let replies: (() => Promise<unknown>)[];
  let output: PromiseWithResolvers<unknown>;
  const take = (): Promise<unknown> => Promise.resolve('written');
  const refuse = (): Promise<never> =>
    Promise.reject(new Error('not accepted'));
  const loseReply = (): Promise<never> => Promise.reject(new Error('no reply'));

  beforeEach(async () => {
    publishPairedComputerConnectionState(DEV, {
      status: 'connected',
      version: { protocolVersion: 31, appVersion: '1.0.0' },
      capabilities: ['terminal'],
    });
    uninstall = setClientAppErrorResolver((value) =>
      value instanceof Error && value.message === 'not accepted'
        ? createAppError('input.not_accepted', {})
        : undefined,
    );
    listed = ['t1', 't2'];
    killed = [];
    closes = take;
    batches = [];
    replies = [];
    output = Promise.withResolvers<unknown>();
    paired = createPairedTerminalClient({
      nextFrame: (run) => run(),
      invoke: (_deviceId, channel, request) => {
        const { terminalId, data, idempotencyKey } = request;
        if (channel === 'terminal:task-list')
          return Promise.resolve(
            listed.map((id) => ({
              id,
              projectId: 'proj',
              worktreeId: 'wt',
              shellBasename: 'zsh',
              createdAt: 1,
            })),
          );
        if (channel === 'terminal:task-kill') {
          killed.push(request);
          return closes();
        }
        if (channel === 'terminal:task-read-output' && terminalId === 't1')
          return output.promise;
        if (channel !== 'terminal:task-write' || typeof data !== 'string')
          return new Promise(() => undefined);
        batches.push({ terminalId, data, key: idempotencyKey });
        return terminalId === 't1' ? (replies.shift() ?? take)() : take();
      },
    });
    await paired.query('terminal.list', SCOPE);
  });
  afterEach(() => {
    uninstall();
    paired.dispose();
    clearPairedComputerConnectionState();
  });

  it('is closed on its own computer, even when this window never read it', async () => {
    const local = jest.fn();
    const close = (): Promise<void> =>
      routePairedTerminals(
        {
          query: () => Promise.reject(new Error('local')),
          command: local,
          subscribe: () => (): void => undefined,
        },
        paired,
      ).command('terminal.kill', { terminalId: q('t9'), scope: SCOPE });
    await close();
    expect(killed).toEqual([
      { projectId: 'proj', worktreeId: 'wt', terminalId: 't9' },
    ]);
    closes = refuse;
    listed.push('t9');
    await expect(close()).rejects.toThrow('not accepted');
    expect(local).not.toHaveBeenCalled();
  });

  it('stays open, and says so, while its computer refuses to close it', async () => {
    closes = refuse;
    const unbind = bindTerminalClient(paired);
    const close = (): Promise<boolean> =>
      startPairedTerminalClose(q('t1')).send(SCOPE);
    const unpair = (id: string): void =>
      clearPairedComputers({ deviceIds: new Set([id]) });
    const refused = (): boolean =>
      usePairedTerminalCloseRefusals.getState().refused.has(q('t1'));
    try {
      const closing = close();
      unpair('another-computer');
      expect(await closing).toBe(false);
      expect(refused()).toBe(true);
      expect(await paired.query('terminal.list', SCOPE)).toMatchObject([
        { id: q('t1') },
        { id: q('t2') },
      ]);
      unpair(DEV);
      expect(refused()).toBe(false);
      const late = close();
      const waiting = startPairedTerminalClose(q('t1'));
      unpair(DEV);
      expect(await late).toBe(false);
      expect(await waiting.send(SCOPE)).toBe(false);
      expect(refused()).toBe(false);
      expect(await close()).toBe(false);
      expect(refused()).toBe(true);
      listed = [];
      expect(await close()).toBe(true);
      expect(refused()).toBe(false);
    } finally {
      unbind();
    }
  });

  it('shows what its shell printed, and that it ended, only in its own view', async () => {
    const seen: string[] = [];
    for (const id of ['t1', 't2'])
      for (const name of ['terminal.output', 'terminal.exit'] as const)
        paired.subscribe(name, () => seen.push(`${id} ${name}`), {
          terminalId: q(id),
        });
    paired.setVisible(q('t1'), true);
    output.resolve({
      data: new Uint8Array([104]),
      nextSeq: 1,
      truncatedBefore: false,
      exited: true,
    });
    await drain();
    expect(seen).toEqual(['t1 terminal.output', 't1 terminal.exit']);
  });

  const write = (data: string, id = 't1'): Promise<string> =>
    paired
      .command('terminal.write', { terminalId: q(id), data })
      .catch(
        (error: unknown) =>
          `rejected: ${error instanceof Error ? error.message : 'unknown'}`,
      );
  const brief = (text: string): string =>
    text.replace(/(.)\1+/g, (run, char: string) => `${char}×${run.length}`);
  const sent = (): string[] => batches.map(({ data }) => brief(data));
  const PASTE = ['a', 'b', 'c'].map((c) => c.repeat(LIMIT)).join('');
  function holdFirst(): PromiseWithResolvers<unknown> {
    const first = Promise.withResolvers<unknown>();
    replies = [(): Promise<unknown> => first.promise];
    return first;
  }

  it.each([
    ['was refused', refuse, 'rejected: not accepted'],
    ['may have arrived', loseReply, 'rejected: no reply'],
  ])(
    'stops a long paste at a part that %s, and takes what is typed next',
    async (_part, second, outcome) => {
      replies = [take, second];
      expect(await write(PASTE)).toBe(outcome);
      expect(await write('ls\r')).toBe('written');
      expect(sent()).toEqual(['a×65536', 'b×65536', 'ls\r']);
      expect(new Set(batches.map(({ key }) => key)).size).toBe(3);
    },
  );

  it('rejects only what a failed part held, and sends what waits behind it', async () => {
    const first = holdFirst();
    replies.push(refuse);
    const typed = Promise.all(
      ['x', 'a'.repeat(40_960), 'b'.repeat(40_960), 'k'].map((d) => write(d)),
    );
    await drain();
    first.resolve('written');
    expect(await typed).toEqual([
      'written',
      'rejected: not accepted',
      'rejected: not accepted',
      'written',
    ]);
    expect(sent()).toEqual(['x', 'a×40960b×24576', 'k']);
  });

  it('gets a long paste whole and in order, without breaking a character', async () => {
    const paste = `é${'😀'.repeat(20_000)}${'€'.repeat(30_000)}x`;
    const first = holdFirst();
    let done = false;
    const typed = Promise.all([write(paste), write('ls\r')]).finally(() => {
      done = true;
    });
    expect(await write('free', 't2')).toBe('written');
    await drain();
    expect(done).toBe(false);
    first.resolve('written');
    expect(await typed).toEqual(['written', 'written']);
    const arrived = batches
      .filter(({ terminalId }) => terminalId === 't1')
      .map(({ data }) => Buffer.from(data, 'utf8'));
    for (const part of arrived) expect(part.length).toBeLessThanOrEqual(LIMIT);
    expect(Buffer.concat(arrived).toString() === `${paste}ls\r`).toBe(true);
  });

  it('never cuts the mark that opens or closes a paste', async () => {
    const OPENS = '\u001b[200~';
    const CLOSES = '\u001b[201~';
    const fits = LIMIT - OPENS.length - CLOSES.length;
    for (let over = 0; over <= CLOSES.length; over += 1) {
      batches.length = 0;
      const text = `${OPENS}${'p'.repeat(fits + over)}`;
      await write(`${text}${CLOSES}`);
      expect(sent()).toEqual(
        over ? [brief(text), brief(CLOSES)] : [brief(`${text}${CLOSES}`)],
      );
    }
    for (let room = 1; room < OPENS.length; room += 1) {
      batches.length = 0;
      const first = holdFirst();
      const typed = ['k', 'x'.repeat(LIMIT - room), `${OPENS}ls${CLOSES}`];
      const written = Promise.all(typed.map((data) => write(data)));
      await drain();
      first.resolve('written');
      await written;
      expect(sent()).toEqual(typed.map(brief));
    }
  });

  it.each<[string, () => void, RegExp]>([
    [
      'it closes',
      (): undefined =>
        void paired.command('terminal.kill', { terminalId: q('t1') }),
      /^written$/,
    ],
    [
      'its shell ends',
      (): void => {
        paired.setVisible(q('t1'), true);
        output.resolve({
          data: new Uint8Array(),
          nextSeq: 0,
          truncatedBefore: false,
          exited: true,
        });
      },
      /^written$/,
    ],
    [
      'its computer is unpaired',
      (): void => clearPairedComputers({ deviceIds: new Set([DEV]) }),
      /^written$/,
    ],
    ['its client is replaced', (): void => paired.dispose(), /^rejected: /],
  ])('sends nothing that still waits once %s', async (_end, run, outcome) => {
    const first = holdFirst();
    const typed = Promise.all([write(PASTE), write('ls\r')]);
    await drain();
    run();
    for (const result of await typed) expect(result).toMatch(outcome);
    first.reject(new Error('not accepted'));
    await drain();
    expect(sent()).toEqual(['a×65536']);
  });

  it('never gets what was typed before One Window was turned off', async () => {
    const first = holdFirst();
    const pasted = write(PASTE);
    await drain();
    retirePairedActions();
    const typedAfter = write('ls\r');
    first.resolve('written');
    expect(await pasted).toMatch(/^rejected: /);
    expect(await typedAfter).toBe('written');
    expect(sent()).toEqual(['a×65536', 'ls\r']);
  });
});

describe('terminal settings', () => {
  const LIGHT = 'data:image/png;base64,light';
  const DARK = 'data:image/png;base64,dark';
  const LIGHT_ID = terminalPresetImageArtifactId(LIGHT);
  const DARK_ID = terminalPresetImageArtifactId(DARK);
  const preset = (
    fields: Partial<CoreTerminalPreset> = {},
  ): CoreTerminalPreset => ({
    presetId: 'p1',
    name: 'Build',
    profileId: 'default',
    command: 'npm test',
    enabled: true,
    icon: null,
    ...fields,
  });
  const pictured = (
    lightArtifactId: string | null,
    darkArtifactId: string | null = null,
    name = 'Build',
  ): CoreTerminalPreset =>
    preset({ name, icon: { kind: 'image', lightArtifactId, darkArtifactId } });
  const context = (
    idempotencyKey?: string,
    window = 1,
    signal = new AbortController().signal,
  ): CanopyHandlerContext => ({
    requestId: randomUUID(),
    caller: {
      principalId: 'local-desktop-user',
      clientInstanceId: `electron-web-contents:${window}`,
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.config.read', 'core.config.write'],
    },
    metadata: idempotencyKey ? { idempotencyKey } : {},
    signal,
  });
  const change = (
    fields: Partial<CoreTerminalSettingsUpdateParams> = {},
  ): CoreTerminalSettingsUpdateParams => ({
    scope: {},
    expectedRevision: 0,
    disabledProfileIds: [],
    presets: [],
    _meta: { idempotencyKey: randomUUID() },
    ...fields,
  });

  function preferences(
    overrides: Partial<DesktopTerminalSettingsPreferences> = {},
  ): DesktopTerminalSettingsPreferences {
    let stored: DomainPreferencesData = {
      ...DEFAULT_PREFERENCES,
      terminalSettingsRevision: 0,
      disabledTerminalShellProfileIds: [],
      terminalPresets: [],
    };
    return {
      readAuthority: () =>
        Promise.resolve({ preferences: stored, authority: 'ok' }),
      update: (updater) => {
        const previous = stored;
        const patch = updater(previous);
        if (patch)
          stored = {
            ...stored,
            ...patch,
            terminalSettingsRevision: stored.terminalSettingsRevision + 1,
          };
        return Promise.resolve({ previous, next: stored });
      },
      ...overrides,
    };
  }

  function open(overrides?: Partial<DesktopTerminalSettingsPreferences>): {
    get: (scope?: object) => Promise<CoreTerminalSettings>;
    save: (
      params: CoreTerminalSettingsUpdateParams,
      window?: number,
      signal?: AbortSignal,
    ) => Promise<CoreTerminalSettings>;
  } {
    const base = createDesktopTerminalSettingsStore(preferences(overrides));
    const store: TerminalSettingsStore = {
      read: async () => {
        const { result, images } = await captureTerminalPresetImages(() =>
          base.read(),
        );
        return { ...result, presetImages: Object.fromEntries(images) };
      },
      replace: async (...args) => {
        const { result, images } = await captureTerminalPresetImages(() =>
          base.replace(...args),
        );
        const presetImages = Object.fromEntries(images);
        return { ...result, settings: { ...result.settings, presetImages } };
      },
    };
    const handlers = createCoreTerminalSettingsHandlers(store);
    return {
      get: async (scope = {}) =>
        handlers.queries['core.terminal.settings.get']({ scope }, context()),
      save: async (params, window, signal) =>
        handlers.instructions['core.terminal.settings.update'](
          params,
          context(params._meta.idempotencyKey, window, signal),
        ),
    };
  }

  it('are saved once per change, with their icons, and never over a newer version', async () => {
    const { get, save } = open();
    await expect(get()).resolves.toMatchObject({ revision: 0, presets: [] });
    const presetImages = { [LIGHT_ID]: LIGHT, [DARK_ID]: DARK };
    const first = change({
      disabledProfileIds: ['bash'],
      presets: [pictured(LIGHT_ID, DARK_ID, ' Build ')],
      presetImages,
    });
    const saved = {
      revision: 1,
      disabledProfileIds: ['bash'],
      presets: [pictured(LIGHT_ID, DARK_ID)],
      presetImages,
    };
    const twice = await Promise.all([save(first), save(first)]);
    expect(twice).toEqual([saved, saved]);
    expect(await save(first)).toEqual(saved);
    expect(await get()).toEqual(saved);

    for (const reused of [{ disabledProfileIds: [] }, { presetImages: {} }])
      await expect(save({ ...first, ...reused })).rejects.toMatchObject(
        refusal('conflict'),
      );
    await expect(save(first, 2)).rejects.toMatchObject(
      refusal('conflict', 'core.terminal.settingsConflict'),
    );
    await expect(
      save(change({ presets: [pictured(LIGHT_ID)], expectedRevision: 1 })),
    ).resolves.toMatchObject({
      revision: 2,
      presetImages: { [LIGHT_ID]: LIGHT },
    });
    await expect(
      withStagedTerminalPresetImages([DARK], () =>
        save(change({ presets: [pictured(DARK_ID)], expectedRevision: 2 })),
      ),
    ).resolves.toMatchObject({ presetImages: { [DARK_ID]: DARK } });
  });

  it('answer each of two windows with its own icons when both save at once under one key', async () => {
    const own = preferences();
    const both = Promise.withResolvers<void>();
    const { save } = open({
      ...own,
      update: async (updater) => {
        const saved = await own.update(updater);
        await both.promise;
        return saved;
      },
    });
    const _meta = { idempotencyKey: randomUUID() };
    const saves = Promise.all(
      [LIGHT, DARK].map((image, index) => {
        const id = terminalPresetImageArtifactId(image);
        return save(
          change({
            expectedRevision: index,
            presets: [pictured(id)],
            presetImages: { [id]: image },
            _meta,
          }),
          index + 1,
        );
      }),
    );
    await drain();
    both.resolve();
    expect(await saves).toMatchObject([
      { revision: 1, presetImages: { [LIGHT_ID]: LIGHT } },
      { revision: 2, presetImages: { [DARK_ID]: DARK } },
    ]);
  });

  it.each<[string, Partial<CoreTerminalSettingsUpdateParams>, string]>([
    ['a blank name', { presets: [preset({ name: ' ' })] }, 'settingsInvalid'],
    ['no command', { presets: [preset({ command: '' })] }, 'settingsInvalid'],
    ['an id used twice', { presets: [preset(), preset()] }, 'presetDuplicate'],
    [
      'an icon this computer lacks',
      { presets: [pictured(LIGHT_ID)] },
      'presetIconMissing',
    ],
    ['an empty icon', { presets: [pictured(null)] }, 'presetIconMissing'],
    [
      'an icon that is not an image',
      { presetImages: { [LIGHT_ID]: 'javascript:alert(1)' } },
      'settingsInvalid',
    ],
    [
      'an icon under another id',
      { presetImages: { [LIGHT_ID]: DARK } },
      'settingsInvalid',
    ],
  ])('refuse a preset with %s', async (_case, fields, code) => {
    const { get, save } = open();
    await expect(save(change(fields))).rejects.toMatchObject(
      refusal('invalid_argument', `core.terminal.${code}`),
    );
    expect(await get()).toMatchObject({ revision: 0 });
  });

  it('say when they cannot be read or saved, and whether to try again', async () => {
    const { get, save } = open();
    await expect(get({ workspaceId: 'w' })).rejects.toMatchObject(
      refusal('capability_unavailable'),
    );
    const retry = (kind: string): object => ({
      payload: { kind: 'unavailable', retry: { kind } },
    });
    const stopped = AbortSignal.abort(new Error('stopped'));
    await expect(save(change(), 1, stopped)).rejects.toMatchObject(
      retry('same_idempotency_key'),
    );
    expect(await get()).toMatchObject({ revision: 0 });

    const { preferences: stored } = await preferences().readAuthority();
    await expect(
      open({
        readAuthority: () =>
          Promise.resolve({ preferences: stored, authority: 'unreadable' }),
      }).get(),
    ).rejects.toMatchObject(
      refusal('unavailable', 'core.terminal.settingsUnavailable'),
    );
    for (const [failure, kind] of [
      [new CanopyOutcomeUnknownError(), 'same_idempotency_key'],
      [
        Object.assign(new Error(), { code: 'PREFERENCES_RECOVERY_REQUIRED' }),
        'never',
      ],
    ] as const)
      await expect(
        open({ update: () => Promise.reject(failure) }).save(change()),
      ).rejects.toMatchObject(retry(kind));
  });

  const SERVED = { revision: 3, disabledProfileIds: [], presets: [] };
  const HERE = { revision: 1, disabledProfileIds: [], presets: [] };

  it('go to the background service when it serves them, and are never saved twice', async () => {
    const offered = new Set([
      'core.terminal.settings.get',
      'core.terminal.settings.update',
    ]);
    const lifetime = new AbortController();
    const reply = jest.fn<
      Promise<CoreTerminalSettings>,
      Parameters<DaemonTerminalSettingsClient['instruction']>
    >(() => Promise.resolve(SERVED));
    const client: DaemonTerminalSettingsClient = {
      query: () => Promise.resolve(SERVED),
      instruction: reply,
      manifest: { has: (_kind, name) => offered.has(name) },
      signal: lifetime.signal,
    };
    const session = jest.fn(() => Promise.resolve(client));
    const onFallback = jest.fn();
    const here = jest.fn(() => Promise.resolve(HERE));
    const params = change();
    const routeOn = (
      platform: 'linux' | null,
    ): { get: () => Promise<unknown>; update: () => Promise<unknown> } => {
      const route = createDaemonTerminalSettingsRoute({
        platform,
        session,
        unreachableReason: () => null,
        onFallback,
      });
      return {
        get: async () => route.get({}, context(), here),
        update: async () => route.update(params, context(), here),
      };
    };
    const { get, update } = routeOn('linux');
    await expect(get()).resolves.toBe(SERVED);
    await expect(update()).resolves.toBe(SERVED);
    expect(reply).toHaveBeenCalledWith(
      'core.terminal.settings.update',
      params,
      expect.objectContaining({ metadata: params._meta }),
    );

    reply.mockImplementationOnce(() => {
      lifetime.abort();
      return Promise.reject(
        new CanopyClientError({
          kind: 'unavailable',
          message: 'connection dropped',
          retry: { kind: 'same_idempotency_key' },
        }),
      );
    });
    await expect(update()).rejects.toBeInstanceOf(CanopyOperationError);
    expect(onFallback).toHaveBeenCalledWith('connection_lost');
    const failure = new Error('unexpected setup failure');
    session.mockRejectedValueOnce(failure);
    await expect(get()).rejects.toBe(failure);
    expect(here).not.toHaveBeenCalled();

    const unknownHost = routeOn(null);
    await expect(unknownHost.get()).resolves.toBe(HERE);
    offered.delete('core.terminal.settings.update');
    for (const call of [get, update]) await expect(call()).resolves.toBe(HERE);
  });

  it('stay here while preferences do, and otherwise refuse while the service is down', async () => {
    const record = daemonHealth.createElectronDaemonHealth({
      warn: jest.fn(),
      info: jest.fn(),
    });
    jest.spyOn(daemonHealth, 'getElectronDaemonHealth').mockReturnValue(record);
    const handoff = jest.spyOn(daemonAccess, 'isElectronW5HandoffPending');
    jest
      .spyOn(daemonAccess, 'getElectronDaemonFilesContext')
      .mockRejectedValue(new Error('private setup failure'));
    const latch = jest.spyOn(record, 'isLatched').mockReturnValue(true);
    const here = jest.fn(() => Promise.resolve(HERE));
    const routed = daemonTerminalSettings(
      {
        queries: { 'core.terminal.settings.get': here },
        instructions: { 'core.terminal.settings.update': here },
      },
      { platform: 'linux' },
    );
    const dispatcher = createCanopyDispatcher({
      profile: 'core+worker',
      definitions: {
        queries: CORE_TERMINAL_SETTINGS_QUERIES,
        instructions: CORE_TERMINAL_SETTINGS_INSTRUCTIONS,
        streams: {},
      },
      handlers: { ...routed, streams: {} },
    });
    const get = (): Promise<unknown> =>
      dispatcher.query('core.terminal.settings.get', {}, context());
    const update = (): Promise<unknown> => {
      const params = change();
      return dispatcher.instruction(
        'core.terminal.settings.update',
        params,
        context(params._meta.idempotencyKey),
      );
    };
    try {
      for (const state of ['disabled', 'handoff', 'held']) {
        record.setConsumerEnabled('preferences', state !== 'disabled');
        handoff.mockReturnValue(state === 'handoff');
        record.noteSettingsHeld(state === 'held');
        await expect(get()).resolves.toEqual(HERE);
        await expect(update()).resolves.toEqual(HERE);
      }
      record.noteSettingsHeld(false);
      here.mockClear();
      for (const latched of [true, false]) {
        latch.mockReturnValue(latched);
        for (const [call, channel, kind] of [
          [get, IPC_CHANNELS.terminalGetSettings, 'same_request'],
          [update, IPC_CHANNELS.terminalUpdateSettings, 'same_idempotency_key'],
        ] as const) {
          const { name, message } = toIpcRejection(
            channel,
            await caught(call()),
          );
          expect(
            decodeIpcAppError(
              formatIpcLegacyError(channel, `${name}: ${message}`),
            )?.operationFailure,
          ).toEqual({ status: 'unavailable', retry: { kind } });
        }
      }
      expect(here).not.toHaveBeenCalled();
    } finally {
      jest.restoreAllMocks();
      record.stop();
    }
  });
});

describe('opening a terminal while the background service is failing', () => {
  const terminalId = '6f9619ff-8b86-4d11-b42d-00c04fc964ff';
  const CLAUDE = '/opt/canopy/claude';
  const localWindow = { localWindow: true };
  const elsewhere = { localWindow: false };
  const place = { projectId: 'p1', worktreeId: 'w1' };
  const scope = { workspaceId: 'p1', worktreeId: 'w1' };
  const size = { cols: 80, rows: 24 };
  const target = { scope, cwdRootId: 'root-1', rootPath: process.cwd() };
  const persisted = {
    session: { id: terminalId, ...place, cwd: process.cwd(), kind: 'shell' },
    signal: 'app-quit',
    revision: 1,
  };
  const health = {
    latched: false,
    noteFallback: jest.fn(),
    noteSettingsHeld: jest.fn(),
    isLatched: (): boolean => health.latched,
    setConsumerEnabled: jest.fn(),
  };
  let connect: () => Promise<object>;
  let listRoots: (() => Promise<object[]>) | undefined;
  let hosted: { count: () => number; has: () => boolean } | undefined;
  let realTargets: boolean;
  let supported: boolean;
  const create = jest.fn();
  const restore = jest.fn();
  const prepareRestore = jest.fn();
  let unmock: () => void;

  beforeEach(() => {
    health.latched = false;
    health.noteFallback.mockReset();
    hosted = undefined;
    listRoots = undefined;
    realTargets = false;
    supported = true;
    create.mockReset().mockReturnValue({ id: 'in-process' });
    restore.mockReset().mockReturnValue({ id: terminalId });
    prepareRestore.mockReset();
  });
  afterEach(() => unmock());

  function mockHost(routing: object): void {
    const actual = (path: string, mocked: object) => (): object => ({
      ...jest.requireActual<object>(path),
      ...mocked,
    });
    const runtime = '../../canopy-runtime/';
    const platform = jest.requireActual<typeof CorePlatform>(
      '@canopy/core-platform',
    );
    unmock = mockModules({
      '@canopy/core-platform': actual('@canopy/core-platform', {
        hostPlatformOperatingSystem: () => {
          if (!supported) throw new Error('Unsupported operating system');
          return platform.hostPlatformOperatingSystem();
        },
      }),
      [`${runtime}electron-daemon-health`]: () => ({
        getElectronDaemonHealth: (): object => health,
      }),
      [`${runtime}daemon-route-telemetry`]: () => ({
        recordDaemonRoute: (): undefined => undefined,
      }),
      [`${runtime}daemon-scope-resolver`]: () => ({
        getDaemonScopeResolver: (): Promise<() => Promise<object>> =>
          listRoots
            ? Promise.resolve(() => Promise.resolve({}))
            : Promise.reject(new Error('data root not prepared')),
      }),
      '@canopy/core-runtime/node': actual('@canopy/core-runtime/node', {
        readFilesystemScope: async () => ({ roots: await listRoots?.() }),
      }),
      [`${runtime}electron-daemon-runtime-client`]: actual(
        `${runtime}electron-daemon-runtime-client`,
        { getDaemonDomainRoute: () => routing },
      ),
      [`${runtime}electron-daemon-access`]: actual(
        `${runtime}electron-daemon-access`,
        {
          getElectronDaemonFilesContext: () =>
            Promise.resolve({ authorityId: 'authority-1' }),
          getElectronDaemonConnections: () => ({
            get: (): Promise<object> => connect(),
          }),
        },
      ),
      '../worker-terminal': actual('../worker-terminal', {
        workerTerminal: {
          prewarmShell: () => Promise.resolve(),
          create,
          restore,
          get: () => undefined,
          daemonTerminals: hosted,
          useDaemonTerminals: () => undefined,
          emit: () => undefined,
        },
        desktopTerminalShells: { profile: () => ({}), persisted: () => ({}) },
        desktopTerminalEnvironmentFor: () => ({}),
        desktopManagedTerminalEnvironmentFor: () => ({}),
      }),
      '../persistence': () => ({
        terminalPersistenceStore: {
          getTerminalMetadata: (): {
            session: {
              cwd: string;
              kind: string;
              projectId: string;
              worktreeId: string;
              id: string;
            };
            signal: string;
            revision: number;
          } => persisted,
          prepareDaemonRestore: prepareRestore,
          prefetchPersistedEntry: (): Promise<() => undefined> =>
            Promise.resolve(() => undefined),
          getPersistedTerminalEntry: (): undefined => undefined,
        },
      }),
      '../../lib/worktree-git-setup': () => ({
        waitForWorktreeGitSetup: (): Promise<string> =>
          Promise.resolve('ready'),
      }),
      '../../lib/resolve-worktree': actual('../../lib/resolve-worktree', {
        resolveWorktreeCwd: () => process.cwd(),
        resolveWorktreeTargetIds: () => place,
      }),
      '../../pipelines/config-paths': actual('../../pipelines/config-paths', {
        getBundledClaudeBinaryPath: () => CLAUDE,
      }),
      '../../bots/bot-entry-guard': () => ({
        guardBotEntry: (): Promise<void> => Promise.resolve(),
        isCustomBotProject: (): boolean => false,
      }),
      '../../lib/workspace-target-exclusion': actual(
        '../../lib/workspace-target-exclusion',
        {
          withWorkspaceTargetRuntimeStartReservation: (
            _projectId: string,
            _worktreeId: string,
            start: () => unknown,
          ) => start(),
        },
      ),
    });
  }

  interface Loaded {
    route: typeof DaemonTerminalRoute;
    routing: Record<string, unknown>;
    held: typeof DaemonConnection.electronDaemonRefusal;
    lost: () => Error;
    spawn: (from?: typeof localWindow) => Promise<TerminalSession>;
    reopen: (from?: typeof localWindow) => Promise<TerminalSession>;
    claude: (chatId?: string) => Promise<TerminalSession>;
    display: (channel: string, error: unknown) => AppError | string;
  }
  async function load(): Promise<Loaded> {
    const routing: Record<string, unknown> = {};
    mockHost(routing);
    ClientError = (await import('@canopy/core-client')).CanopyClientError;
    const route = await import('../daemon-terminal-route');
    const service = await import('../../services/terminal-service');
    const { markUnreachable, electronDaemonRefusal } =
      await import('../../canopy-runtime/electron-daemon-connection');
    const rejections = await import('../../ipc/app-error-rejection');
    const { terminalFailureDisplay } =
      await import('@canopy/ui-app/terminal-core');
    const { restoreIpcRejection } =
      await import('@canopy/protocol/app-errors/ipc-rejection');
    const placed =
      <Args extends unknown[]>(select: (...args: Args) => Promise<unknown>) =>
      (...args: Args): Promise<unknown> =>
        realTargets || health.latched
          ? select(...args)
          : Promise.resolve(target);
    Object.assign(routing, route, {
      selectDaemonTerminalTarget: placed(route.selectDaemonTerminalTarget),
      selectDaemonManagedTerminalTarget: placed(
        route.selectDaemonManagedTerminalTarget,
      ),
      sweepOrphanedDaemonManagedTerminals: () => Promise.resolve(),
    });
    return {
      route,
      routing,
      held: electronDaemonRefusal,
      lost: (): Error | CanopyClientError =>
        markUnreachable(new Error('lease not renewed'), 'connection_lost'),
      spawn: (from = localWindow): Promise<TerminalSession> =>
        service.spawnTerminalForRenderer({ ...place, ...size }, from),
      reopen: (from = localWindow): Promise<TerminalSession> =>
        service.restoreTerminalForRenderer(
          { terminalId, ...size },
          undefined,
          from,
        ),
      claude: (chatId = 'chat-1'): Promise<TerminalSession> =>
        service.spawnDaemonOwnedClaudeTerminal(
          {
            ...place,
            ...size,
            cwd: process.cwd(),
            managedCommand: {
              executable: CLAUDE,
              args: [],
              title: 'Claude',
              kind: 'claude-code',
              chatId,
              sessionKey: 'key-1',
            },
          },
          {},
        ),
      display: (channel: string, error: unknown) => {
        const { name, message } = rejections.toIpcRejection(channel, error);
        try {
          return restoreIpcRejection(
            new Error(formatIpcLegacyError(channel, `${name}: ${message}`)),
          );
        } catch (restored) {
          return terminalFailureDisplay(restored, "Couldn't start it.");
        }
      },
    };
  }
  const unavailable = (reason: string): object => ({
    payload: {
      kind: 'unavailable',
      code: 'worker.terminal.daemonUnavailable',
      retry: { kind: 'same_request' },
      details: { reason, effects: 'none' },
    },
  });
  const unknown = (reason = 'connection_lost'): object => ({
    payload: {
      kind: 'unavailable',
      code: 'worker.terminal.daemonOutcomeUnknown',
      retry: { kind: 'never' },
      details: { reason, effects: 'unknown' },
    },
  });
  const SERVICE_DOWN = { code: 'external.background_service_unavailable' };

  it.each(['latched', 'connection_lost', 'host_unavailable'])(
    'refuses a shell of this window and a Claude Code, and opens any other here (%s)',
    async (reason) => {
      realTargets = reason === 'host_unavailable';
      const loaded = await load();
      health.latched = reason === 'latched';
      connect = (): Promise<object> => Promise.reject(loaded.lost());
      for (const [open, channel] of [
        [loaded.spawn, IPC_CHANNELS.terminalSpawn],
        [loaded.reopen, IPC_CHANNELS.terminalRestore],
      ] as const) {
        const error = await caught(open());
        expect(error).toMatchObject(unavailable(reason));
        expect(loaded.display(channel, error)).toMatchObject(SERVICE_DOWN);
      }
      await expect(loaded.claude()).rejects.toThrow();
      expect(prepareRestore).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(restore).not.toHaveBeenCalled();
      if (reason !== 'latched')
        expect(health.noteFallback).toHaveBeenCalledWith('terminals', reason);

      await expect(loaded.spawn(elsewhere)).resolves.toBeDefined();
      await expect(loaded.reopen(elsewhere)).resolves.toBeDefined();
    },
  );

  it('opens here what the service does not take: one terminal too many, or a folder inside the task', async () => {
    hosted = { count: (): number => 48, has: (): false => false };
    const { route } = await load();
    await expect(
      route.selectDaemonTerminalTarget(place, localWindow),
    ).resolves.toBeNull();
    health.latched = true;
    await expect(
      route.selectDaemonTerminalTarget(
        { ...place, relativeCwd: 'pkg' },
        localWindow,
      ),
    ).resolves.toBeNull();
  });

  it('knows whether the service names the folder of a launch, even while an outage is recorded', async () => {
    const cwd = process.cwd();
    const parent = join(cwd, '..');
    listRoots = (): Promise<object[]> =>
      Promise.resolve([
        { id: 'files', kind: 'attachments', absolutePath: parent },
        { id: 'root', kind: 'standalone', absolutePath: cwd },
      ]);
    realTargets = true;
    const { route } = await load();
    const check = (folder: string): Promise<string> =>
      route.checkDaemonLaunchFolder(place, folder);
    expect(
      await Promise.all([check(cwd), check(parent), check('/nowhere')]),
    ).toEqual(['named', 'other', 'missing']);
    health.latched = true;
    const launch = {
      ...place,
      cwd,
      managedKind: 'claude-code' as const,
    };
    await expect(
      route.selectDaemonManagedTerminalTarget(launch),
    ).resolves.toBeNull();
    await expect(
      route.selectDaemonManagedTerminalTarget({
        ...launch,
        reachedDaemon: true,
      }),
    ).resolves.toMatchObject({ cwdRootId: 'root' });
    listRoots = (): Promise<never> => Promise.reject(new Error('damaged'));
    await expect(check(cwd)).resolves.toBe('unreadable');
  });

  it('opens every shell here on a system the service does not support, and no Claude Code', async () => {
    supported = false;
    health.latched = true;
    const { route, spawn, reopen, claude } = await load();
    await expect(claude()).rejects.toMatchObject({ code: 'cannot_start' });
    expect(create).not.toHaveBeenCalled();
    await expect(spawn()).resolves.toEqual({ id: 'in-process' });
    await expect(reopen()).resolves.toBeDefined();
    expect(restore).toHaveBeenCalledTimes(1);
    expect(route.createTerminalDaemonRoute()).toBeNull();
  });

  it('offers to restart the app when a shell could not start', async () => {
    const { route, display } = await load();
    const error = display(
      IPC_CHANNELS.terminalSpawn,
      route.daemonTerminalUnavailable('latched'),
    );
    const { createElement } = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { DesktopErrorBanner } =
      await import('../../../renderer/src/components/shared/DesktopErrorBanner');
    const banner = renderToStaticMarkup(
      createElement(DesktopErrorBanner, {
        error,
        errorSource: 'terminal-panel-surface',
        className: '',
      }),
    );
    expect(banner).toContain('stuck in the background');
    expect(banner).toContain('data-testid="background-service-restart"');
  });

  it('reopens a shell once, in the last free place, however many ask', async () => {
    hosted = { count: (): number => 46, has: (): false => false };
    const loaded = await load();
    const { reserveDaemonTerminalSlot } =
      await import('../daemon-terminal-capacity');
    const reply = Promise.withResolvers<object>();
    const recreate = jest.fn(() => reply.promise);
    Object.assign(loaded.routing, {
      negotiateDaemonRestore: () =>
        Promise.resolve({ signal: null, records: false }),
      recreateDaemonTerminal: recreate,
    });
    const release = reserveDaemonTerminalSlot('reserved');
    const both = Promise.all([loaded.reopen(), loaded.reopen()]);
    await drain();
    reply.resolve(persisted.session);
    expect(await both).toEqual([persisted.session, persisted.session]);
    release?.();
    expect(recreate).toHaveBeenCalledTimes(1);
    expect(restore).not.toHaveBeenCalled();
  });

  it.each(['before', 'after'])(
    'reopens a shell here for a paired computer only if the connection broke %s it was sent',
    async (moment) => {
      const loaded = await load();
      const failure = Promise.withResolvers<never>();
      const { signal, ...lifetime } = lifetimeOf();
      const client = {
        signal,
        manifest: { has: (): boolean => false },
        instruction: (): Promise<never> => failure.promise,
      };
      connect = (): Promise<{
        signal: AbortSignal;
        client: {
          signal: AbortSignal;
          manifest: { has: () => boolean };
          instruction: () => Promise<never>;
        };
      }> =>
        moment === 'before'
          ? failure.promise
          : Promise.resolve({ signal, client });
      const all = Promise.allSettled([
        loaded.reopen(),
        loaded.reopen(elsewhere),
        loaded.reopen(elsewhere),
      ]);
      await drain();
      const lost = loaded.lost();
      lifetime.end(lost);
      failure.reject(lost);
      const [local, ...paired] = await all;
      const sent = moment === 'after';
      expect(local).toMatchObject({
        reason: sent ? unknown() : unavailable('connection_lost'),
      });
      expect(restore).toHaveBeenCalledTimes(sent ? 0 : 1);
      for (const result of paired)
        expect(result).toMatchObject(
          sent ? { reason: unknown() } : { value: { id: terminalId } },
        );
    },
  );

  function lifetimeOf(): { signal: AbortSignal; end: (why: Error) => void } {
    const controller = new AbortController();
    return {
      signal: controller.signal,
      end: (why) => controller.abort(why),
    };
  }
  let ClientError = CanopyClientError;
  const refused = (
    kind: 'failed_precondition' | 'unavailable',
    code?: `worker.${string}.${string}`,
  ): CanopyClientError =>
    new ClientError({
      kind,
      ...(code && { code }),
      message: 'refused',
      retry: { kind: 'never' },
    });

  function stall(): { sent: Promise<void>; lose: (reason: Error) => void } {
    const { signal, end } = lifetimeOf();
    const pending = Promise.withResolvers<never>();
    const sent = Promise.withResolvers<void>();
    const send = (): Promise<never> => {
      sent.resolve();
      return pending.promise;
    };
    const client = {
      signal,
      identity: { daemonEpoch: 'epoch-1' },
      manifest: { has: (): boolean => false, schemaRevisions: new Map() },
      query: send,
      instruction: send,
    };
    connect = (): Promise<object> => Promise.resolve({ client, signal });
    return {
      sent: sent.promise,
      lose: (reason) => {
        end(reason);
        pending.reject(reason);
      },
    };
  }

  interface Resumed {
    seals?: boolean;
    sealed?: () => Error;
    lost?: 'absent' | 'running' | 'settled';
    creates?: () => Promise<never>;
  }
  const refuseCreate = (): Promise<never> =>
    Promise.reject(refused('failed_precondition'));

  function resume({
    seals = false,
    sealed,
    lost = 'absent',
    creates = refuseCreate,
  }: Resumed = {}): string[] {
    const log: string[] = [];
    let running = lost !== 'absent';
    const receipt = (state: string): object => ({
      daemonEpoch: 'epoch-1',
      receipt: {
        state,
        outcome: { status: 'completed', result: { terminalId: 'late' } },
      },
    });
    const answers: Record<string, () => object | Promise<never>> = {
      seal: () => (sealed ? Promise.reject(sealed()) : receipt(lost)),
      get: () => receipt('settled'),
      list: () => ({
        items: running ? [{ terminalId: 'late', kind: 'managed', scope }] : [],
        nextCursor: null,
        revision: 1,
      }),
      kill: () => {
        running = false;
        return {};
      },
      create: creates,
    };
    const call = async (operation: string): Promise<object> => {
      const name = operation.split('.').at(-1) ?? '';
      log.push(name);
      return answers[name]?.() ?? {};
    };
    const { signal } = lifetimeOf();
    const client = {
      signal,
      identity: { daemonEpoch: 'epoch-1' },
      manifest: {
        has: (_kind: string, name: string): boolean =>
          seals && name === 'worker.operation.receipt.seal',
        schemaRevisions: new Map(),
      },
      query: call,
      instruction: call,
    };
    connect = (): Promise<object> => Promise.resolve({ client, signal });
    return log;
  }

  async function loseStart(
    start: () => Promise<unknown>,
    reason: Error,
  ): Promise<unknown> {
    const { sent, lose } = stall();
    const starting = caught(start());
    await Promise.race([sent, starting]);
    lose(reason);
    return starting;
  }

  it('never starts a second Claude Code or shell when one was sent and the connection then broke', async () => {
    const loaded = await load();
    const reasons = [loaded.lost(), loaded.held(), refused('unavailable')];
    for (const [index, reason] of reasons.entries()) {
      const error = await loseStart(
        () => loaded.claude(`lost-${index}`),
        reason,
      );
      expect(error).toMatchObject(unknown());
      expect(loaded.display(IPC_CHANNELS.terminalSpawn, error)).toMatchObject(
        SERVICE_DOWN,
      );
    }
    expect(await loseStart(() => loaded.spawn(), loaded.lost())).toMatchObject(
      unknown(),
    );
    const log = resume();
    await caught(loaded.claude('other'));
    expect(log).toEqual(['create']);
    expect(create).not.toHaveBeenCalled();
  });

  it.each<[string, Resumed, string[]]>([
    [
      'the service cannot withdraw it',
      { lost: 'settled' },
      ['list', 'kill', 'create'],
    ],
    ['it was never read', { seals: true }, ['seal', 'list', 'create']],
    [
      'it is still starting',
      { seals: true, lost: 'running' },
      ['seal', 'get', 'kill', 'list', 'create'],
    ],
    [
      'the service restarted',
      {
        seals: true,
        sealed: (): CanopyClientError =>
          refused(
            'failed_precondition',
            'worker.operation.receipt.epochChanged',
          ),
      },
      ['seal', 'list', 'create'],
    ],
  ])(
    'ends a Claude Code whose start was lost before the chat starts another: %s',
    async (_case, daemon, steps) => {
      const loaded = await load();
      await loseStart(() => loaded.claude(), loaded.lost());
      const log = resume(daemon);
      await caught(loaded.claude());
      expect(log).toEqual(steps);
      await caught(loaded.claude());
      expect(log.slice(steps.length)).toEqual(['create']);
      expect(create).not.toHaveBeenCalled();
    },
  );

  it('refuses another Claude Code for the chat until the lost one is dealt with', async () => {
    const loaded = await load();
    await loseStart(() => loaded.claude(), loaded.lost());
    const still = async (): Promise<void> =>
      expect(await caught(loaded.claude())).toMatchObject(
        unknown('cleanup_failed'),
      );
    await still();
    health.latched = true;
    await still();
    health.latched = false;
    expect(health.noteFallback).toHaveBeenLastCalledWith(
      'terminals',
      'connection_lost',
    );
    const failing = resume({
      seals: true,
      sealed: () => refused('unavailable'),
    });
    await still();
    expect(failing).toEqual(['seal']);

    const other = Promise.withResolvers<never>();
    const sent = Promise.withResolvers<void>();
    const starts = [other.promise];
    const log = resume({
      seals: true,
      creates: () => {
        sent.resolve();
        return starts.shift() ?? refuseCreate();
      },
    });
    const otherChat = caught(loaded.claude('chat-2'));
    await Promise.race([sent.promise, otherChat]);
    const retry = caught(loaded.claude());
    await drain();
    expect(log).toEqual(['create']);
    other.reject(refused('failed_precondition'));
    await otherChat;
    await retry;
    expect(log).toEqual(['create', 'seal', 'list', 'create']);
    expect(create).not.toHaveBeenCalled();
  });
});

it('keeps an edit the service refused out of the next save in Terminal settings', async () => {
  const none = (): null => null;
  const unmock = mockModules({
    '../../../renderer/src/components/settings/EnvironmentsTab': () => ({
      useEnvironmentsSettings: (): { openEnvironment: null } => ({
        openEnvironment: null,
      }),
      EnvironmentDetailDialog: none,
      EnvironmentsDialogs: none,
      EnvironmentsRows: none,
      EnvironmentsSaveBar: none,
      EnvironmentsStorageNotice: none,
    }),
  });
  const { JSDOM } = await import('jsdom');
  const { act, createElement } = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { TerminalTab } =
    await import('../../../renderer/src/components/settings/TerminalTab');
  const preload = await import('../../../preload/ipc-app-errors');
  const { canopyUnavailableError } = await import('@canopy/core-runtime');
  const rejections = await import('../../ipc/app-error-rejection');
  const { window } = new JSDOM('<main></main>', { url: 'https://localhost' });
  const PRESET = {
    id: 'dev',
    name: 'Dev server',
    terminalProfileId: 'zsh',
    command: 'pnpm dev',
    enabled: true,
  };
  interface Save {
    expectedRevision: number;
    disabledTerminalShellProfileIds: string[];
    terminalPresets: object[];
  }
  const saves: Save[] = [];
  const accept = (save: Save): unknown => ({
    ok: true,
    settings: { ...save, revision: save.expectedRevision + 1 },
  });
  const unavailable = (): never => {
    const channel = IPC_CHANNELS.terminalUpdateSettings;
    const { name, message } = rejections.toIpcRejection(
      channel,
      canopyUnavailableError(undefined, { kind: 'same_idempotency_key' }),
    );
    return preload.restoreIpcAppError(
      new Error(formatIpcLegacyError(channel, `${name}: ${message}`)),
    );
  };
  const invalid = (): unknown => ({
    ok: false,
    error: { code: 'validation', message: 'Invalid shell configuration' },
  });
  const answers = [unavailable, unavailable, accept, invalid, accept];
  Object.assign(window, {
    appErrors: { resolveOperationFailure: preload.resolveIpcOperationFailure },
    api: {
      terminal: {
        listProfiles: () =>
          Promise.resolve(
            ['zsh', 'bash'].map((id) => ({
              id,
              label: id,
              command: `/bin/${id}`,
              args: [],
              isDefault: id === 'zsh',
            })),
          ),
        getSettings: () =>
          Promise.resolve({
            revision: 3,
            disabledTerminalShellProfileIds: [],
            terminalPresets: [PRESET],
          }),
        updateSettings: async (save: Save) => {
          saves.push(save);
          return Promise.resolve(save).then(answers.shift());
        },
      },
      remoteControl: { getContext: () => ({ mode: 'local' }) },
      backgroundService: { onStatusChanged: () => (): void => undefined },
    },
  });
  const globals: Record<string, unknown> = {
    window,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  for (const name of [
    'document',
    'navigator',
    'HTMLElement',
    'HTMLButtonElement',
    'HTMLInputElement',
    'Node',
    'Element',
    'Event',
    'MouseEvent',
    'MutationObserver',
  ])
    globals[name] = Reflect.get(window, name);
  const before = Object.keys(globals).map(
    (name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  for (const [name, value] of Object.entries(globals))
    Object.defineProperty(globalThis, name, { value, configurable: true });
  const main = window.document.querySelector('main');
  if (!main) throw new Error('expected a container');
  const root = createRoot(main);
  const settle = (run: () => void): Promise<void> =>
    act(async () => {
      run();
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    });
  const found = (selector: string): Element => {
    const element = main.querySelector(selector);
    if (!element) throw new Error(`expected ${selector}`);
    return element;
  };
  const click = (selector: string): Promise<void> =>
    settle(() => {
      found(selector).dispatchEvent(
        new window.MouseEvent('click', { bubbles: true, cancelable: true }),
      );
    });
  const PRESET_TOGGLE = '[data-testid="terminal-preset-toggle-dev"]';
  const BASH = '[data-testid="terminal-shell-toggle-bash"]';
  const checked = (selector: string): string | null =>
    found(selector).getAttribute('aria-checked');
  try {
    await settle(() => root.render(createElement(TerminalTab)));
    await click('button[aria-label="Remove Dev server"]');
    expect(saves.at(-1)).toMatchObject({ terminalPresets: [] });
    found('[data-testid="terminal-settings-presets"] [role="alert"]');
    await click(PRESET_TOGGLE);
    expect(checked(PRESET_TOGGLE)).toBe('true');

    await click(BASH);
    expect(saves.at(-1)).toMatchObject({
      expectedRevision: 3,
      disabledTerminalShellProfileIds: ['bash'],
      terminalPresets: [PRESET],
    });
    expect(checked(BASH)).toBe('false');
    await click(BASH);
    expect(checked(BASH)).toBe('false');

    await click(PRESET_TOGGLE);
    expect(saves.at(-1)).toMatchObject({
      expectedRevision: 4,
      disabledTerminalShellProfileIds: ['bash'],
      terminalPresets: [{ ...PRESET, enabled: false }],
    });
    expect(checked(PRESET_TOGGLE)).toBe('false');
  } finally {
    await settle(() => root.unmount());
    for (const [name, descriptor] of before)
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    window.close();
    unmock();
  }
}, 30_000);

registerDaemonEnvironmentConfigRouteGolden();
registerDaemonScriptActionsRouteGolden();
registerDaemonClaudeTerminalLaunchRouteGolden();
registerTerminalPromptOriginDaemonSuite();
