/**
 * Electron main reads annotation documents and threads on its daemon session
 * on macOS and Linux (CAN-4735), for its own local desktop caller and a saved
 * project's scope. A remote device's bridge, any other principal and a
 * missing caller read in process. A host that isn't listed (Windows), a
 * daemon latched unreachable, a daemon host that can't be set up, an
 * unreachable daemon, a session that closes under the read, a not_found
 * refusal and an older daemon without the operation all read in process; any other refusal, such
 * as a scope the daemon can't resolve, is the answer and reads nothing in
 * process. A Bot or other app-managed scope, the standalone chat, an
 * unregistered project, another data root spelling and a host file handle
 * read in process without opening a daemon session, so Electron main's Bot
 * guard applies as before. A daemon answer naming a file main's own roots
 * can't resolve reads in process. The writes are never routed.
 */
import type * as CorePlatform from '@canopy/core-platform';
import type { CanopyHandlerContext } from '@canopy/core-runtime';
import type * as PathsModule from '../paths';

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
let mockDataDir = '/data';
jest.mock('../paths', () => ({
  ...jest.requireActual<typeof PathsModule>('../paths'),
  getDataDir: (): string => mockDataDir,
}));

import { CanopyClientError } from '@canopy/core-client';
import { createAnnotationPathProjection } from '@canopy/core-runtime/node/annotations';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/desktop-shared/types';
import { STANDALONE_CHAT_PROJECT_ID } from '@canopy/protocol/chat-targets';
import type { CoreAnnotationAdapter } from '../../canopy-runtime/core-annotation-adapter';
import { agentActionCaller } from '../../agent-actions/desktop-environment-port';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { registerWorkspaceTypes } from '../workspace-registry';
import {
  DAEMON_ANNOTATION_READS_PLATFORMS,
  readAnnotationsInDaemon,
  withDaemonAnnotationReads,
} from '../daemon-annotation-reads-route';

const PROJECT = 'golden-project';
const SCOPE = { projectId: PROJECT, worktreeId: 'golden-worktree' };
const PARAMS = { scope: SCOPE };
const IN_PROCESS = { threads: [] };
const ON_DAEMON = {
  threads: [
    {
      file: { kind: 'root', rootId: PROJECT, path: 'a.ts' },
      revision: 1,
      thread: { id: 'daemon-thread' },
    },
  ],
};
const mockReadInProcess = jest.fn<Promise<unknown>, []>();
/** Main's own file roots for the scope, as its decoding reads them. */
const MAIN_ROOTS = [{ id: PROJECT, absolutePath: '/repo' }];
const mainRoots = (): Promise<typeof MAIN_ROOTS> => Promise.resolve(MAIN_ROOTS);

type Client = { query: (name: string, params: unknown) => Promise<unknown> };

/** One thread list, routed like the adapter's. */
const read = (
  scope: { projectId: string; worktreeId: string } = SCOPE,
  params: unknown = { scope },
): Promise<unknown> =>
  readAnnotationsInDaemon(
    scope,
    params,
    (client) =>
      (client as unknown as Client).query(
        'core.annotation.thread.list',
        params,
      ),
    () => mockReadInProcess(),
    mainRoots,
  );

/** A daemon session double; `query` answers with `answer`. */
function session(
  answer: () => Promise<unknown>,
  signal: AbortSignal = new AbortController().signal,
): { client: unknown; query: jest.Mock } {
  const query = jest.fn<Promise<unknown>, [string, unknown]>(() => answer());
  return { client: { query, signal }, query };
}

beforeEach(() => {
  registerWorkspaceTypes(new Map([[PROJECT, 'single-repo']]));
  mockGet.mockReset();
  mockFilesContext
    .mockReset()
    .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
  mockNoteFallback.mockReset();
  mockReadInProcess.mockReset().mockResolvedValue(IN_PROCESS);
  mockLatched = false;
  mockPlatform = 'darwin';
  mockDataDir = '/data';
});

it('selects macOS and Linux, and keeps Windows in process', () => {
  expect(DAEMON_ANNOTATION_READS_PLATFORMS).toEqual({
    darwin: true,
    linux: true,
    win32: false,
  });
});

it.each(['darwin', 'linux'])(
  'reads on the daemon session on %s, with only the annotation read grant',
  async (platform) => {
    mockPlatform = platform;
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(read()).resolves.toEqual(ON_DAEMON);
    expect(daemon.query).toHaveBeenCalledWith(
      'core.annotation.thread.list',
      PARAMS,
    );
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:annotation-reads',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.annotation.read'],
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
    'annotation_reads',
    'connection_lost',
  );
});

it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
  mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'annotation_reads',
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
    'annotation_reads',
    'connection_lost',
  );
});

it('reads in process when the daemon refuses the read not_found', async () => {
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

it('reads in process when an older daemon does not serve the read', async () => {
  const daemon = session(() =>
    Promise.reject(
      new CanopyClientError({
        kind: 'capability_unavailable',
        message: 'This daemon does not serve core.annotation.thread.list.',
        retry: { kind: 'never' },
      }),
    ),
  );
  mockGet.mockResolvedValue({ client: daemon.client });
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(daemon.query).toHaveBeenCalledTimes(1);
  expect(mockReadInProcess).toHaveBeenCalledTimes(1);
});

it("answers the daemon's failed_precondition refusal and reads nothing in process", async () => {
  const daemon = session(() =>
    Promise.reject(
      new CanopyClientError({
        kind: 'failed_precondition',
        message:
          "The daemon can't read annotations without a tracked worktree.",
        retry: { kind: 'never' },
      }),
    ),
  );
  mockGet.mockResolvedValue({ client: daemon.client });
  const refusal: unknown = await read().catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(CanopyOperationError);
  expect(refusal).toMatchObject({
    payload: { kind: 'failed_precondition' },
  });
  expect(mockReadInProcess).not.toHaveBeenCalled();
  expect(mockNoteFallback).not.toHaveBeenCalled();
});

it.each([
  ['the default Bot', APP_ADVISOR_PROJECT_ID],
  ['a custom Bot', 'bot--0123456789abcdefghjkmnpqrs'],
  ['a plan-explore chat', PLAN_EXPLORE_CHAT_PROJECT_ID],
  ['a code-review chat', CODE_REVIEW_CHAT_PROJECT_ID],
  ['the pipeline editor', PIPELINE_EDITOR_PROJECT_ID],
  ['the shared-container viewer', SHARED_CONTAINER_VIEWER_PROJECT_ID],
  ['the standalone chat', STANDALONE_CHAT_PROJECT_ID],
  ['an unregistered project', 'never-registered'],
])(
  'reads %s in process and never opens a daemon session',
  async (_label, projectId) => {
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });
    await expect(read({ projectId, worktreeId: 'w' })).resolves.toEqual(
      IN_PROCESS,
    );
    expect(mockFilesContext).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  },
);

it('reads in process when main spells the data root differently', async () => {
  mockDataDir = '/display/data';
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads a host file handle in process: only the process that issued it resolves it', async () => {
  const daemon = session(() => Promise.resolve(ON_DAEMON));
  mockGet.mockResolvedValue({ client: daemon.client });
  // Issued as Electron main issues one for a file outside every root.
  const handle = createAnnotationPathProjection(SCOPE, [
    { id: PROJECT, absolutePath: '/repo' },
  ]).fileRef('/elsewhere/notes.md');
  expect(handle.kind).toBe('host');
  await expect(read(SCOPE, { scope: SCOPE, file: handle })).resolves.toEqual(
    IN_PROCESS,
  );
  expect(mockGet).not.toHaveBeenCalled();

  daemon.query.mockResolvedValue({
    threads: [{ file: handle, revision: 1, thread: { id: 't' } }],
  });
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(daemon.query).toHaveBeenCalledTimes(1);
});

it("reads in process when the daemon's answer names a file under a root main does not list", async () => {
  // A root the daemon resolves while main's briefly cached roots lack it.
  const daemon = session(() =>
    Promise.resolve({
      threads: [
        {
          file: { kind: 'root', rootId: 'attachment-root', path: 'a.ts' },
          revision: 1,
          thread: { id: 'daemon-thread' },
        },
      ],
    }),
  );
  mockGet.mockResolvedValue({ client: daemon.client });
  await expect(read()).resolves.toEqual(IN_PROCESS);
  expect(daemon.query).toHaveBeenCalledTimes(1);
  expect(mockReadInProcess).toHaveBeenCalledTimes(1);
});

const LOCAL_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.annotation.read'],
} as const;
/** The renderer relay's caller for the main window, as the relay dispatches it. */
const RELAY_MAIN = {
  ...LOCAL_CALLER,
  principalId: 'local-desktop-renderer:main',
  clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
} as const;

function annotationReads(): {
  readonly inProcess: Record<string, jest.Mock>;
  readonly routed: ReturnType<typeof withDaemonAnnotationReads>;
} {
  const inProcess = {
    'core.annotation.document.get': jest.fn(() => Promise.resolve('doc')),
    'core.annotation.thread.get': jest.fn(() => Promise.resolve('thread')),
    'core.annotation.thread.list': jest.fn(() => Promise.resolve('list')),
  };
  const routed = withDaemonAnnotationReads(
    {
      queries: inProcess,
      instructions: {},
    } as unknown as CoreAnnotationAdapter,
    mainRoots,
  );
  return { inProcess, routed };
}

it.each([
  [
    "a remote device's bridge",
    {
      caller: remoteBridgeCaller(
        { controllerDeviceId: 'phone-1', bridgeId: 7 },
        ['core.annotation.read'],
      ),
    },
  ],
  [
    "the agent tools' principal",
    {
      caller: {
        ...LOCAL_CALLER,
        principalId: 'desktop-file-comment-tools',
        clientInstanceId: 'desktop-main',
      },
    },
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
        ['core.annotation.read'],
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
  'reads every annotation read of %s in process, never opening a daemon session',
  async (_label, context) => {
    const inProcess = {
      'core.annotation.document.get': jest.fn(() => Promise.resolve('doc')),
      'core.annotation.thread.get': jest.fn(() => Promise.resolve('thread')),
      'core.annotation.thread.list': jest.fn(() => Promise.resolve('list')),
    };
    const routed = withDaemonAnnotationReads(
      {
        queries: inProcess,
        instructions: {},
      } as unknown as CoreAnnotationAdapter,
      mainRoots,
    );
    mockGet.mockResolvedValue({
      client: session(() => Promise.resolve(ON_DAEMON)).client,
    });
    const handlerContext = context as CanopyHandlerContext;
    const file = { kind: 'root' as const, rootId: PROJECT, path: 'a.ts' };

    await expect(
      routed.queries['core.annotation.document.get'](
        { scope: SCOPE, file },
        handlerContext,
      ),
    ).resolves.toBe('doc');
    await expect(
      routed.queries['core.annotation.thread.get'](
        { scope: SCOPE, threadId: 't' },
        handlerContext,
      ),
    ).resolves.toBe('thread');
    await expect(
      routed.queries['core.annotation.thread.list'](
        { scope: SCOPE },
        handlerContext,
      ),
    ).resolves.toBe('list');
    expect(inProcess['core.annotation.thread.list']).toHaveBeenCalledWith(
      { scope: SCOPE },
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
])(
  'reads the annotation thread list of %s on the daemon',
  async (_label, caller) => {
    const { inProcess, routed } = annotationReads();
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });

    await routed.queries['core.annotation.thread.list']({ scope: SCOPE }, {
      caller,
    } as unknown as CanopyHandlerContext);
    expect(daemon.query.mock.calls).toEqual([
      ['core.annotation.thread.list', { scope: SCOPE }],
    ]);
    expect(inProcess['core.annotation.thread.list']).not.toHaveBeenCalled();
  },
);

it('routes only the three reads of the local desktop caller: the writes run in process unchanged', async () => {
  const inProcess = {
    'core.annotation.document.get': jest.fn(() => Promise.resolve('doc')),
    'core.annotation.thread.get': jest.fn(() => Promise.resolve('thread')),
    'core.annotation.thread.list': jest.fn(() => Promise.resolve('list')),
  };
  const adapter = {
    queries: inProcess,
    instructions: { 'core.annotation.document.save': jest.fn() },
  } as unknown as CoreAnnotationAdapter;
  const routed = withDaemonAnnotationReads(adapter, mainRoots);
  const daemon = session(() => Promise.resolve(ON_DAEMON));
  mockGet.mockResolvedValue({ client: daemon.client });
  const context = { caller: LOCAL_CALLER } as unknown as CanopyHandlerContext;
  const file = { kind: 'root' as const, rootId: PROJECT, path: 'a.ts' };

  expect(routed.instructions).toBe(adapter.instructions);
  await routed.queries['core.annotation.document.get'](
    { scope: SCOPE, file },
    context,
  );
  await routed.queries['core.annotation.thread.get'](
    { scope: SCOPE, threadId: 't' },
    context,
  );
  await routed.queries['core.annotation.thread.list'](
    { scope: SCOPE },
    context,
  );
  expect(daemon.query.mock.calls).toEqual([
    ['core.annotation.document.get', { scope: SCOPE, file }],
    ['core.annotation.thread.get', { scope: SCOPE, threadId: 't' }],
    ['core.annotation.thread.list', { scope: SCOPE }],
  ]);
  for (const handler of Object.values(inProcess))
    expect(handler).not.toHaveBeenCalled();

  mockPlatform = 'win32';
  await expect(
    routed.queries['core.annotation.thread.list']({ scope: SCOPE }, context),
  ).resolves.toBe('list');
  expect(inProcess['core.annotation.thread.list']).toHaveBeenCalledWith(
    { scope: SCOPE },
    context,
  );
});
