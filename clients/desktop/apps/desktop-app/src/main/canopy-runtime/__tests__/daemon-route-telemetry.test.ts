const startDesktopOperation = jest.fn();
const succeedDesktopOperation = jest.fn();

jest.mock('@canopy/desktop-instrumentation/electron/main', () => ({
  startDesktopOperation: (...args: unknown[]): unknown =>
    startDesktopOperation(...args),
  succeedDesktopOperation: (...args: unknown[]): unknown =>
    succeedDesktopOperation(...args),
}));

const mockUnreachable = new Error('daemon unreachable');

jest.mock('../../code-graph/daemon-code-graph-route', () => ({
  noteDaemonCodeGraphFallback: (error: unknown): boolean =>
    error === mockUnreachable,
}));

import { DESKTOP_OPERATIONS } from '@canopy/desktop-instrumentation/operations';
import {
  onDaemonCodeGraphRoute,
  withDaemonCodeGraphRoute,
  type DaemonCodeGraphRouteOutcome,
} from '../../code-graph/daemon-code-graph-route-context';
import {
  DAEMON_ROUTE_REASONS,
  daemonRouteLabels,
  recordDaemonRoute,
  recordDaemonRouteDecision,
} from '../daemon-route-telemetry';

const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

function contexts(): unknown[] {
  return succeedDesktopOperation.mock.calls.map(
    ([, options]: [unknown, { context: unknown }]) => options.context,
  );
}

beforeEach(() => {
  startDesktopOperation.mockClear();
  succeedDesktopOperation.mockClear();
});

describe('daemon route outcome telemetry (CAN-5093)', () => {
  it('declares only the family, host and reason keys', () => {
    expect(DESKTOP_OPERATIONS['canopy.daemon_route']).toEqual({
      kind: 'product',
      posthogEvent: 'daemon:route_select',
      contextKeys: ['route_family', 'route_host', 'route_reason'],
    });
  });

  it('sends a served route as the daemon and every other reason as in process', async () => {
    recordDaemonRoute('scripts', 'served');
    recordDaemonRoute('workflows', 'model_alias');
    recordDaemonRoute('terminals', 'capacity');
    recordDaemonRoute('code_graph', 'unreachable');
    // Never on the caller's own task.
    expect(succeedDesktopOperation).not.toHaveBeenCalled();
    await settle();
    expect(contexts()).toEqual([
      { route_family: 'scripts', route_host: 'daemon', route_reason: 'served' },
      {
        route_family: 'workflows',
        route_host: 'in_process',
        route_reason: 'model_alias',
      },
      {
        route_family: 'terminals',
        route_host: 'in_process',
        route_reason: 'capacity',
      },
      {
        route_family: 'code_graph',
        route_host: 'in_process',
        route_reason: 'unreachable',
      },
    ]);
    for (const [name] of succeedDesktopOperation.mock.calls)
      expect(name).toBe('canopy.daemon_route');
  });

  it('maps any value outside the fixed lists to the fixed code other', async () => {
    // Untyped input, as a caller outside the typed lists could send.
    const record = (family: string, reason: string): void => {
      Reflect.apply(recordDaemonRoute, undefined, [family, reason]);
    };
    record('scripts', 'capacity');
    record('terminals', '/Users/someone/project');
    record('code_graph', 'served ');
    record('workflows', 'ws-1234/worktree-5678');
    record('/Users/someone', 'served');
    await settle();
    expect(contexts()).toEqual([
      {
        route_family: 'scripts',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'terminals',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'code_graph',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'workflows',
        route_host: 'in_process',
        route_reason: 'other',
      },
      {
        route_family: 'other',
        route_host: 'in_process',
        route_reason: 'other',
      },
    ]);
  });

  it('sends only fixed labels for any input', () => {
    const families = new Set([...Object.keys(DAEMON_ROUTE_REASONS), 'other']);
    const reasons = new Set([
      ...Object.values(DAEMON_ROUTE_REASONS).flat(),
      'other',
    ]);
    const inputs = [
      'served',
      'scripts',
      '',
      '../etc/passwd',
      'user@example.com',
      '0f0e2b6c-6f5e-4c7d-9b7a-1f2e3d4c5b6a',
      'Model Alias',
    ];
    for (const family of inputs.concat(Object.keys(DAEMON_ROUTE_REASONS)))
      for (const reason of inputs) {
        const labels = daemonRouteLabels(family, reason);
        expect(Object.keys(labels).sort()).toEqual([
          'route_family',
          'route_host',
          'route_reason',
        ]);
        expect(families.has(labels.route_family)).toBe(true);
        expect(reasons.has(labels.route_reason)).toBe(true);
        expect(['daemon', 'in_process']).toContain(labels.route_host);
      }
  });

  it('keeps every reason a short lower-case code', () => {
    for (const reasons of Object.values(DAEMON_ROUTE_REASONS))
      for (const reason of reasons) expect(reason).toMatch(/^[a-z_]{3,24}$/);
  });
});

import type * as ArchiveListCorePlatform from '@canopy/core-platform';
import type * as ArchiveListDaemonArchiveListRoute from '../../lib/daemon-archive-list-route';
import type * as ArchiveListProtocolChatTargets from '@canopy/protocol/chat-targets';
import type * as ArchiveListDesktopSharedTypes from '@canopy/desktop-shared/types';
import type * as ArchiveListDesktopEnvironmentPort from '../../agent-actions/desktop-environment-port';
import type * as ArchiveListDesktopIpcCaller from '../desktop-ipc-caller';
import type * as ArchiveListDesktopRuntimeIdentity from '../desktop-runtime-identity';
import type * as ArchiveListCoreClient from '@canopy/core-client';
import type * as ArchiveListCoreRuntime from '@canopy/core-runtime';
import type * as ArchiveListElectronDaemonConnection from '../electron-daemon-connection';
import type * as ArchiveListProtocolCanopyCore from '@canopy/protocol/canopy-core';
import type * as ArchiveListDesktopRuntime from '../desktop-runtime';

/**
 * Electron main lists a project's archived containers on its daemon session
 * on macOS and Linux (CAN-4098). A host that isn't listed (Windows), a daemon
 * latched unreachable, a daemon host that can't be set up, an unreachable
 * daemon, a session that closes under the read and a list refused for a
 * lapsed lease all list in process; any other refusal is the answer and lists
 * nothing in process. Only a window's and the renderer relay's local desktop
 * caller is routed, and only for a project folder: an agent action, a
 * bridge, any other caller, an app-managed chat project, a revision 2 list
 * and an invalid id list in process. The routed list waits for main's own
 * archive or restore commit before it asks the daemon.
 */
describe('archived container list route on the daemon (CAN-9100)', () => {
  type CorePlatform = typeof ArchiveListCorePlatform;
  type CanopyHandlerContext = ArchiveListCoreRuntime.CanopyHandlerContext;
  type ArchiveContainerListResult =
    ArchiveListProtocolCanopyCore.ArchiveContainerListResult;
  type CanopyCallerDescriptor =
    ArchiveListProtocolCanopyCore.CanopyCallerDescriptor;
  type DesktopDomainAdapter = ArchiveListDesktopRuntime.DesktopDomainAdapter;
  type ArchiveListRoute = typeof ArchiveListDaemonArchiveListRoute;
  const { APP_ADVISOR_PROJECT_ID } = jest.requireActual<
    typeof ArchiveListProtocolChatTargets
  >('@canopy/protocol/chat-targets');
  const {
    CODE_REVIEW_CHAT_PROJECT_ID,
    PIPELINE_EDITOR_PROJECT_ID,
    PLAN_EXPLORE_CHAT_PROJECT_ID,
  } = jest.requireActual<typeof ArchiveListDesktopSharedTypes>(
    '@canopy/desktop-shared/types',
  );
  const { agentActionCaller } = jest.requireActual<
    typeof ArchiveListDesktopEnvironmentPort
  >('../../agent-actions/desktop-environment-port');
  const { remoteBridgeCaller } = jest.requireActual<
    typeof ArchiveListDesktopIpcCaller
  >('../desktop-ipc-caller');
  const { LOCAL_DESKTOP_AUTHORITY_ID } = jest.requireActual<
    typeof ArchiveListDesktopRuntimeIdentity
  >('../desktop-runtime-identity');

  const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
  const mockFilesContext = jest.fn<Promise<unknown>, []>();
  const mockNoteFallback = jest.fn();
  let mockLatched = false;
  let mockPlatform = 'darwin';
  const mockWaitForWrites = jest.fn<Promise<void>, [string]>();
  const mockAppManaged = new Set<string>();

  // The route and the modules whose identity it checks load per test from a
  // fresh registry over these mocks; both are undone after each test.
  let CanopyClientError: typeof ArchiveListCoreClient.CanopyClientError;
  let canopyPermissionDeniedError: typeof ArchiveListCoreRuntime.canopyPermissionDeniedError;
  let markUnreachable: typeof ArchiveListElectronDaemonConnection.markUnreachable;
  let DAEMON_ARCHIVE_LIST_READ_PLATFORMS: ArchiveListRoute['DAEMON_ARCHIVE_LIST_READ_PLATFORMS'];
  let listArchivedContainersInDaemon: ArchiveListRoute['listArchivedContainersInDaemon'];
  let withDaemonArchiveListRead: ArchiveListRoute['withDaemonArchiveListRead'];
  beforeEach(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../electron-daemon-access', () => ({
        getElectronDaemonConnections: (): unknown => ({
          get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
        }),
        getElectronDaemonFilesContext: (): Promise<unknown> =>
          mockFilesContext(),
      }));
      jest.doMock('../electron-daemon-health', () => ({
        getElectronDaemonHealth: (): unknown => ({
          setConsumerEnabled: (): void => undefined,
          isLatched: (): boolean => mockLatched,
          noteFallback: (...args: unknown[]): void => {
            mockNoteFallback(...args);
          },
        }),
      }));
      jest.doMock('@canopy/core-platform', () => ({
        ...jest.requireActual<CorePlatform>('@canopy/core-platform'),
        hostPlatformOperatingSystem: (): string => mockPlatform,
      }));
      jest.doMock('../../lib/archived-containers', () => ({
        waitForArchivedContainerWrites: (projectId: string): Promise<void> =>
          mockWaitForWrites(projectId),
      }));
      jest.doMock('../../lib/paths', () => ({
        isAppManagedChatWorkspace: (workspaceId: string): boolean =>
          mockAppManaged.has(workspaceId),
      }));
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ canopyPermissionDeniedError } = await import('@canopy/core-runtime'));
      ({ markUnreachable } = await import('../electron-daemon-connection'));
      ({
        DAEMON_ARCHIVE_LIST_READ_PLATFORMS,
        listArchivedContainersInDaemon,
        withDaemonArchiveListRead,
      } = await import('../../lib/daemon-archive-list-route'));
    });
  });
  afterEach(() => {
    jest.dontMock('../electron-daemon-access');
    jest.dontMock('../electron-daemon-health');
    jest.dontMock('@canopy/core-platform');
    jest.dontMock('../../lib/archived-containers');
    jest.dontMock('../../lib/paths');
  });

  const WORKSPACE = 'golden-ws';
  const IN_PROCESS: ArchiveContainerListResult = {
    workspaceId: WORKSPACE,
    containers: [],
  };
  const ON_DAEMON: ArchiveContainerListResult = {
    workspaceId: WORKSPACE,
    containers: [
      {
        archiveId: 'container-1',
        kind: 'worktree',
        workspaceId: WORKSPACE,
        workspaceName: 'Golden',
        revision: null,
        name: 'feature',
        branchName: 'feature',
        archivedAt: '2026-12-01T00:00:00.000Z',
        expiresAt: '2026-12-31T00:00:00.000Z',
        locked: false,
        lockedAt: null,
        chatCount: 1,
        archivedChatCount: 0,
        executionCount: 0,
        partiallyRestored: false,
      },
    ],
  };
  const mockListInProcess = jest.fn<Promise<ArchiveContainerListResult>, []>();
  const list = (): Promise<ArchiveContainerListResult> =>
    listArchivedContainersInDaemon(WORKSPACE, () => mockListInProcess());

  /**
   * A daemon session double; `query` answers with `answer`. Its manifest
   * advertises the list unless `advertised` is false, as a daemon that holds no
   * archive read grant for this peer advertises none.
   */
  function session(
    answer: () => Promise<unknown>,
    signal: AbortSignal = new AbortController().signal,
    advertised = true,
  ): { client: unknown; query: jest.Mock } {
    const query = jest.fn<Promise<unknown>, [string, unknown]>(() => answer());
    const manifest = {
      has: (kind: string, name: string): boolean =>
        advertised &&
        kind === 'operations' &&
        name === 'core.archive.container.list',
    };
    return { client: { query, signal, manifest }, query };
  }

  beforeEach(() => {
    mockGet.mockReset();
    mockFilesContext
      .mockReset()
      .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
    mockNoteFallback.mockReset();
    mockListInProcess.mockReset().mockResolvedValue(IN_PROCESS);
    mockWaitForWrites.mockReset().mockResolvedValue(undefined);
    mockAppManaged.clear();
    mockLatched = false;
    mockPlatform = 'darwin';
  });

  it('selects macOS and Linux, and keeps Windows in process', () => {
    expect(DAEMON_ARCHIVE_LIST_READ_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: false,
    });
  });

  it.each(['darwin', 'linux'])(
    'lists on the daemon session on %s, with only the archive read grant',
    async (platform) => {
      mockPlatform = platform;
      const daemon = session(() => Promise.resolve(ON_DAEMON));
      mockGet.mockResolvedValue({ client: daemon.client });

      await expect(list()).resolves.toEqual(ON_DAEMON);
      expect(daemon.query).toHaveBeenCalledWith('core.archive.container.list', {
        workspaceId: WORKSPACE,
      });
      expect(mockGet.mock.calls[0]?.[0]).toEqual({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:archive-list-reads',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.archive.read'],
      });
      expect(mockListInProcess).not.toHaveBeenCalled();
    },
  );

  it("asks the daemon only after main's in-flight archive commit for the project lands", async () => {
    let land!: () => void;
    mockWaitForWrites.mockReturnValue(
      new Promise<void>((resolve) => {
        land = resolve;
      }),
    );
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });

    const listed = list();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockWaitForWrites).toHaveBeenCalledWith(WORKSPACE);
    expect(daemon.query).not.toHaveBeenCalled();
    land();
    await expect(listed).resolves.toEqual(ON_DAEMON);
    expect(daemon.query).toHaveBeenCalledTimes(1);
  });

  it('lists in process on Windows, where the route is not selected, without asking the daemon', async () => {
    mockPlatform = 'win32';
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('lists in process on a host the table does not list', async () => {
    mockPlatform = 'freebsd';
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('lists in process while the daemon is latched unreachable, without asking it', async () => {
    mockLatched = true;
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('lists in process when the daemon is unreachable, and notes the fallback', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'connection_lost',
    );
  });

  it('lists in process when the daemon host cannot be set up, and notes the fallback', async () => {
    mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'host_unavailable',
    );
  });

  it('lists in process when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('session closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'archive_list_reads',
      'connection_lost',
    );
  });

  it('lists in process when the daemon holds no archive read grant for this peer, without sending', async () => {
    const daemon = session(
      () => Promise.resolve(ON_DAEMON),
      new AbortController().signal,
      false,
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(daemon.query).not.toHaveBeenCalled();
    expect(mockListInProcess).toHaveBeenCalledTimes(1);
  });

  it('lists in process when the daemon refuses the list for a lapsed lease', async () => {
    const daemon = session(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).resolves.toEqual(IN_PROCESS);
    expect(daemon.query).toHaveBeenCalledTimes(1);
    expect(mockListInProcess).toHaveBeenCalledTimes(1);
  });

  it("answers the daemon's refusal and lists nothing in process", async () => {
    const refusal = canopyPermissionDeniedError(
      'core.archive.read is required.',
    );
    const daemon = session(() =>
      Promise.reject(new CanopyClientError(refusal.payload)),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list()).rejects.toMatchObject({
      payload: { kind: 'permission_denied' },
    });
    expect(mockListInProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
  });

  const WINDOW_CALLER: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
    grants: ['core.archive.read'],
  };
  /** The renderer relay's caller for the main window, as the relay dispatches it. */
  const RELAY_MAIN: CanopyCallerDescriptor = {
    ...WINDOW_CALLER,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
  };

  type ListQuery = NonNullable<
    NonNullable<DesktopDomainAdapter['queries']>['core.archive.container.list']
  >;
  type ListParams = Parameters<ListQuery>[0];

  function routedAdapter(): {
    list: jest.Mock;
    update: jest.Mock;
    adapter: DesktopDomainAdapter;
    routed: DesktopDomainAdapter;
  } {
    const listInProcess = jest.fn(() => Promise.resolve(IN_PROCESS));
    const update = jest.fn(() => Promise.resolve({}));
    const adapter = {
      queries: { 'core.archive.container.list': listInProcess },
      instructions: { 'core.archive.container.update': update },
    } as unknown as DesktopDomainAdapter;
    return {
      list: listInProcess,
      update,
      adapter,
      routed: withDaemonArchiveListRead(adapter),
    };
  }

  function routedList(
    routed: DesktopDomainAdapter,
    params: ListParams,
    context: CanopyHandlerContext,
  ): Promise<unknown> {
    const query = routed.queries?.['core.archive.container.list'];
    if (!query) throw new Error('The list query is missing.');
    return Promise.resolve(query(params, context));
  }

  it.each([
    ['a window', WINDOW_CALLER],
    ["the main window's relay", RELAY_MAIN],
    [
      "the App Advisor window's relay",
      { ...RELAY_MAIN, principalId: 'local-desktop-renderer:app-advisor' },
    ],
  ])('lists the archive of %s on the daemon', async (_label, caller) => {
    const { list: inProcess, routed } = routedAdapter();
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });

    await expect(
      routedList(routed, { workspaceId: WORKSPACE }, {
        caller,
      } as unknown as CanopyHandlerContext),
    ).resolves.toEqual(ON_DAEMON);
    expect(inProcess).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a remote device's bridge",
      {
        caller: remoteBridgeCaller(
          { controllerDeviceId: 'phone-1', bridgeId: 7 },
          ['core.archive.read'],
        ),
      },
    ],
    [
      'an agent action',
      {
        caller: agentActionCaller(
          { scope: { chatId: 'chat-1' } } as Parameters<
            typeof agentActionCaller
          >[0],
          ['core.archive.read'],
        ),
      },
    ],
    [
      'another principal',
      { caller: { ...WINDOW_CALLER, principalId: 'another-principal' } },
    ],
    [
      'the local principal on another authority',
      { caller: { ...WINDOW_CALLER, authorityId: 'another-authority' } },
    ],
    [
      'a window client on another interface',
      { caller: { ...WINDOW_CALLER, interfaceKind: 'mcp' } },
    ],
    [
      'a non-window client of the local principal',
      { caller: { ...WINDOW_CALLER, clientInstanceId: 'electron-main:other' } },
    ],
    ['a context without a caller', {}],
  ])(
    'lists the archive of %s in process, never opening a daemon session',
    async (_label, context) => {
      const { list: inProcess, routed } = routedAdapter();
      mockGet.mockResolvedValue({
        client: session(() => Promise.resolve(ON_DAEMON)).client,
      });
      const handlerContext = context as CanopyHandlerContext;

      await expect(
        routedList(routed, { workspaceId: WORKSPACE }, handlerContext),
      ).resolves.toEqual(IN_PROCESS);
      expect(inProcess).toHaveBeenCalledWith(
        { workspaceId: WORKSPACE },
        handlerContext,
      );
      expect(mockFilesContext).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['a missing project id', {}],
    ['an invalid project id', { workspaceId: '../escape' }],
    ['a revision 2 list', { workspaceId: WORKSPACE, revision: 2 }],
    ['the default Bot project', { workspaceId: APP_ADVISOR_PROJECT_ID }],
    ['the plan explore project', { workspaceId: PLAN_EXPLORE_CHAT_PROJECT_ID }],
    ['the code review project', { workspaceId: CODE_REVIEW_CHAT_PROJECT_ID }],
    [
      'the pipeline editor project',
      { workspaceId: PIPELINE_EDITOR_PROJECT_ID },
    ],
  ])(
    "lists %s in process for a window caller, so main's own answer or refusal stands",
    async (_label, params) => {
      const { list: inProcess, routed } = routedAdapter();
      const context = {
        caller: WINDOW_CALLER,
      } as unknown as CanopyHandlerContext;

      await expect(
        routedList(routed, params as ListParams, context),
      ).resolves.toEqual(IN_PROCESS);
      expect(inProcess).toHaveBeenCalledWith(params, context);
      expect(mockGet).not.toHaveBeenCalled();
      expect(mockWaitForWrites).not.toHaveBeenCalled();
    },
  );

  it('lists a project main currently files under app-workspaces in process', async () => {
    mockAppManaged.add('app-managed-project');
    const { list: inProcess, routed } = routedAdapter();
    const context = {
      caller: WINDOW_CALLER,
    } as unknown as CanopyHandlerContext;

    await expect(
      routedList(routed, { workspaceId: 'app-managed-project' }, context),
    ).resolves.toEqual(IN_PROCESS);
    expect(inProcess).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('routes only the list: the update stays the in-process handler', () => {
    const { adapter, routed, update } = routedAdapter();
    expect(routed.instructions).toBe(adapter.instructions);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('one route decision is recorded exactly once (CAN-5093)', () => {
  beforeEach(() => {
    succeedDesktopOperation.mockClear();
  });
  const reasons = (): unknown[] =>
    contexts().map((context): unknown =>
      typeof context === 'object' &&
      context !== null &&
      'route_reason' in context
        ? context.route_reason
        : undefined,
    );

  it('passes a result through with its first noted reason only', async () => {
    await expect(
      recordDaemonRouteDecision('workflows', (note) => {
        note('served');
        note('unreachable');
        return Promise.resolve('handle');
      }),
    ).resolves.toBe('handle');
    await settle();
    expect(reasons()).toEqual(['served']);
  });

  it('records refused once when the daemon refuses, and rethrows its error', async () => {
    const refusal = new Error('worker.pipeline.launchRefused');
    await expect(
      recordDaemonRouteDecision('workflows', () => Promise.reject(refusal)),
    ).rejects.toBe(refusal);
    await settle();
    expect(reasons()).toEqual(['refused']);
  });

  it('keeps a fallback reason when the in-process run then fails', async () => {
    const failed = new Error('script failed');
    await expect(
      recordDaemonRouteDecision('scripts', (note) => {
        note('unreachable');
        return Promise.reject(failed);
      }),
    ).rejects.toBe(failed);
    await settle();
    expect(reasons()).toEqual(['unreachable']);
  });
});

describe('code-graph build route outcomes (CAN-5093)', () => {
  async function settle(
    selected: boolean,
    inDaemon: () => Promise<string>,
    inProcess: () => Promise<string>,
  ): Promise<{ outcomes: DaemonCodeGraphRouteOutcome[]; error: unknown }> {
    const outcomes: DaemonCodeGraphRouteOutcome[] = [];
    let error: unknown;
    try {
      await withDaemonCodeGraphRoute(
        selected,
        () => onDaemonCodeGraphRoute(inDaemon, inProcess),
        (outcome) => outcomes.push(outcome),
      );
    } catch (thrown) {
      error = thrown;
    }
    return { outcomes, error };
  }
  const failed = new Error('build failed');

  it('reports a served build once', async () => {
    const run = await settle(
      true,
      () => Promise.resolve('daemon'),
      () => Promise.resolve('local'),
    );
    expect(run).toEqual({ outcomes: ['served'], error: undefined });
  });

  it('reports a build the daemon refused once, and still throws', async () => {
    const run = await settle(
      true,
      () => Promise.reject(failed),
      () => Promise.resolve('local'),
    );
    expect(run).toEqual({ outcomes: ['refused'], error: failed });
  });

  it('reports a fallback once when the in-process build then fails', async () => {
    const run = await settle(
      true,
      () => Promise.reject(mockUnreachable),
      () => Promise.reject(failed),
    );
    expect(run).toEqual({ outcomes: ['fallback'], error: failed });
  });

  it('reports a selected route nothing took, and nothing for an unselected one', async () => {
    const outcomes: DaemonCodeGraphRouteOutcome[] = [];
    await expect(
      withDaemonCodeGraphRoute(
        true,
        () => Promise.reject(failed),
        (outcome) => outcomes.push(outcome),
      ),
    ).rejects.toBe(failed);
    await withDaemonCodeGraphRoute(
      false,
      () => Promise.resolve('local'),
      (outcome) => outcomes.push(outcome),
    );
    expect(outcomes).toEqual(['not_dispatched']);
  });
});
