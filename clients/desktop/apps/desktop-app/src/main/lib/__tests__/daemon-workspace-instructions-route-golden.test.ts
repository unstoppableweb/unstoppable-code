/**
 * Electron main reads a workspace's instructions on its daemon session on
 * macOS and Linux (CAN-8801). A host that isn't listed (Windows), a daemon
 * latched unreachable, a daemon host that can't be set up, an unreachable
 * daemon, a session that closes under the read and a read refused for a
 * lapsed lease all read in process; any other refusal is the answer and reads
 * nothing in process. Only Electron main's own local desktop caller is
 * routed: a remote device's bridge, any other principal or authority and a
 * missing caller read in process (CAN-8408). The update is never routed.
 */
import type * as CorePlatform from '@canopy/core-platform';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type { CoreWorkspaceInstructionsHandlers } from '@canopy/core-runtime/node/workspace/workspace-instructions';

const mockGet = jest.fn<Promise<{ client: unknown }>, [unknown, unknown]>();
const mockFilesContext = jest.fn<Promise<unknown>, []>();
jest.mock('../../canopy-runtime/electron-daemon-access', () => ({
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown, signal: unknown) => mockGet(caller, signal),
  }),
  getElectronDaemonFilesContext: (): Promise<unknown> => mockFilesContext(),
}));
const mockNoteFallback = jest.fn();
let mockLatched = false;
jest.mock('../../canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: (): unknown => ({
    setConsumerEnabled: (): void => undefined,
    isLatched: (): boolean => mockLatched,
    noteFallback: (...args: unknown[]): void => {
      mockNoteFallback(...args);
    },
  }),
}));
let mockPlatform = 'darwin';
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => mockPlatform,
}));

import { CanopyClientError } from '@canopy/core-client';
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import { agentActionCaller } from '../../agent-actions/desktop-environment-port';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import {
  DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS,
  readWorkspaceInstructionsInDaemon,
  withDaemonWorkspaceInstructionsRead,
} from '../daemon-workspace-instructions-route';

const WORKSPACE = 'golden-ws';
const IN_PROCESS = { content: '# In process' };
const ON_DAEMON = { content: '# On the daemon' };
const mockReadInProcess = jest.fn<Promise<{ content: string }>, []>();
const read = (): Promise<{ content: string }> =>
  readWorkspaceInstructionsInDaemon(WORKSPACE, () => mockReadInProcess());

/** A daemon session double; `query` answers with `answer`. */
function session(
  answer: () => Promise<unknown>,
  signal: AbortSignal = new AbortController().signal,
): { client: unknown; query: jest.Mock } {
  const query = jest.fn<Promise<unknown>, [string, unknown]>(() => answer());
  return { client: { query, signal }, query };
}

beforeEach(() => {
  mockGet.mockReset();
  mockFilesContext
    .mockReset()
    .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
  mockNoteFallback.mockReset();
  mockReadInProcess.mockReset().mockResolvedValue(IN_PROCESS);
  mockLatched = false;
  mockPlatform = 'darwin';
});

it('selects macOS and Linux, and keeps Windows in process', () => {
  expect(DAEMON_WORKSPACE_INSTRUCTIONS_READ_PLATFORMS).toEqual({
    darwin: true,
    linux: true,
    win32: false,
  });
});

it.each(['darwin', 'linux'])(
  'reads on the daemon session on %s, with only the instructions read grant',
  async (platform) => {
    mockPlatform = platform;
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(read()).resolves.toEqual(ON_DAEMON);
    expect(daemon.query).toHaveBeenCalledWith(
      'core.workspace.instructions.get',
      { workspaceId: WORKSPACE },
    );
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:workspace-instruction-reads',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.workspace.read'],
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
  },
);

it('reads in process on Windows, where the route is not selected, without asking the daemon', async () => {
  mockPlatform = 'win32';
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process on a host the table does not list', async () => {
  mockPlatform = 'freebsd';
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process while the daemon is latched unreachable, without asking it', async () => {
  mockLatched = true;
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process when the daemon is unreachable, and notes the fallback', async () => {
  mockGet.mockRejectedValue(
    markUnreachable(new Error('down'), 'connection_lost'),
  );
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'workspace_instruction_reads',
    'connection_lost',
  );
});

it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
  mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'workspace_instruction_reads',
    'host_unavailable',
  );
});

it('reads in process when the session closes under the read', async () => {
  const closed = new AbortController();
  const daemon = session(() => {
    closed.abort();
    return Promise.reject(new Error('session closed'));
  }, closed.signal);
  mockGet.mockResolvedValue({ client: daemon.client });
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'workspace_instruction_reads',
    'connection_lost',
  );
});

it('reads in process when the daemon refuses the read for a lapsed lease', async () => {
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
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(daemon.query).toHaveBeenCalledTimes(1);
  expect(mockReadInProcess).toHaveBeenCalledTimes(1);
});

it("answers the daemon's refusal and reads nothing in process", async () => {
  const refusal = canopyPermissionDeniedError(
    'core.workspace.read is required.',
  );
  const daemon = session(() =>
    Promise.reject(new CanopyClientError(refusal.payload)),
  );
  mockGet.mockResolvedValue({ client: daemon.client });
  await expect(read()).rejects.toMatchObject({
    payload: { kind: 'permission_denied' },
  });
  expect(mockReadInProcess).not.toHaveBeenCalled();
  expect(mockNoteFallback).not.toHaveBeenCalled();
});

const LOCAL_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.workspace.read'],
} as const;
/** The renderer relay's caller for the main window, as the relay dispatches it. */
const RELAY_MAIN = {
  ...LOCAL_CALLER,
  principalId: 'local-desktop-renderer:main',
  clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
} as const;

it.each([
  [
    "a remote device's bridge",
    {
      caller: remoteBridgeCaller(
        { controllerDeviceId: 'phone-1', bridgeId: 7 },
        ['core.workspace.read'],
      ),
    },
  ],
  [
    'another principal',
    { caller: { ...LOCAL_CALLER, principalId: 'another-principal' } },
  ],
  [
    'the local principal on another authority',
    { caller: { ...LOCAL_CALLER, authorityId: 'another-authority' } },
  ],
  [
    'an agent action',
    {
      caller: agentActionCaller(
        { scope: { chatId: 'chat-1' } } as Parameters<
          typeof agentActionCaller
        >[0],
        ['core.workspace.read'],
      ),
    },
  ],
  [
    'a window client on another interface',
    { caller: { ...LOCAL_CALLER, interfaceKind: 'mcp' } },
  ],
  [
    'a non-window client of the local principal',
    { caller: { ...LOCAL_CALLER, clientInstanceId: 'electron-main:other' } },
  ],
  [
    'a relay surface of no main window',
    { caller: { ...RELAY_MAIN, principalId: 'local-desktop-renderer:other' } },
  ],
  [
    "the relay's main surface on a window client id",
    { caller: { ...RELAY_MAIN, clientInstanceId: 'electron-web-contents:3' } },
  ],
  ['a context without a caller', {}],
])(
  'reads the instructions of %s in process, never opening a daemon session',
  async (_label, context) => {
    const get = jest.fn(() => Promise.resolve(IN_PROCESS));
    const routed = withDaemonWorkspaceInstructionsRead({
      queries: { 'core.workspace.instructions.get': get },
      instructions: {},
    } as unknown as CoreWorkspaceInstructionsHandlers);
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });
    const handlerContext = context as CanopyHandlerContext;

    await expect(
      routed.queries['core.workspace.instructions.get'](
        { workspaceId: WORKSPACE },
        handlerContext,
      ),
    ).resolves.toEqual(IN_PROCESS);
    expect(get).toHaveBeenCalledWith(
      { workspaceId: WORKSPACE },
      handlerContext,
    );
    expect(mockFilesContext).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  },
);

it.each([
  ["the main window's relay", RELAY_MAIN],
  [
    "the App Advisor window's relay",
    { ...RELAY_MAIN, principalId: 'local-desktop-renderer:app-advisor' },
  ],
])('reads the instructions of %s on the daemon', async (_label, caller) => {
  const get = jest.fn(() => Promise.resolve(IN_PROCESS));
  const routed = withDaemonWorkspaceInstructionsRead({
    queries: { 'core.workspace.instructions.get': get },
    instructions: {},
  } as unknown as CoreWorkspaceInstructionsHandlers);
  mockGet.mockResolvedValue({
    client: session(() => Promise.resolve(ON_DAEMON)).client,
  });

  await expect(
    routed.queries['core.workspace.instructions.get'](
      { workspaceId: WORKSPACE },
      { caller } as unknown as CanopyHandlerContext,
    ),
  ).resolves.toEqual(ON_DAEMON);
  expect(get).not.toHaveBeenCalled();
});

it('routes only the read of the local desktop caller: the update runs in process unchanged', async () => {
  const update = jest.fn(() => Promise.resolve({}));
  const get = jest.fn(() => Promise.resolve(IN_PROCESS));
  const handlers = {
    queries: { 'core.workspace.instructions.get': get },
    instructions: { 'core.workspace.instructions.update': update },
  } as unknown as CoreWorkspaceInstructionsHandlers;
  const routed = withDaemonWorkspaceInstructionsRead(handlers);
  const daemon = session(() => Promise.resolve(ON_DAEMON));
  mockGet.mockResolvedValue({ client: daemon.client });
  const context = { caller: LOCAL_CALLER } as unknown as CanopyHandlerContext;

  expect(routed.instructions).toBe(handlers.instructions);
  await expect(
    routed.queries['core.workspace.instructions.get'](
      { workspaceId: WORKSPACE },
      context,
    ),
  ).resolves.toEqual(ON_DAEMON);
  expect(get).not.toHaveBeenCalled();
  mockPlatform = 'win32';
  await expect(
    routed.queries['core.workspace.instructions.get'](
      { workspaceId: WORKSPACE },
      context,
    ),
  ).resolves.toEqual(IN_PROCESS);
  expect(get).toHaveBeenCalledWith({ workspaceId: WORKSPACE }, context);
});
