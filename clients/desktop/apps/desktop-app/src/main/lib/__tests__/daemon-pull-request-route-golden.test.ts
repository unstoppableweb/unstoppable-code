/**
 * CAN-4109: Electron main answers core.pullRequest.get, .list and
 * .mergeQueue.get on its pull request read session on macOS and Linux, for
 * canonical callers. A read inside a GitHub projection (the legacy IPC
 * handlers, which record what the desktop host resolved) stays in process,
 * and so does Windows, a daemon latched or found unreachable, a session that
 * closes under the read and a read refused for a lapsed lease. Any other
 * refusal, a pull request's own not_found included, is the answer and reads
 * nothing in process. Writes are never routed. The daemon's next read of a
 * pull request whose cached status a write here dropped refreshes it. Only
 * Electron main's own local desktop caller is routed: a remote device's
 * bridge, any other principal or authority and a missing caller read in
 * process, so the daemon never answers them under main's session.
 */
import type * as CorePlatform from '@canopy/core-platform';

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
import {
  mintPullRequestId,
  type CorePullRequestHandlers,
} from '@canopy/core-runtime/node/github';
import { invalidateGitHubPullRequest } from '@canopy/desktop-shared/node/github/github-pr-read-model';
import { remoteBridgeCaller } from '../../canopy-runtime/desktop-ipc-caller';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { runInGitHubProjection } from '../../github/projection-capture';
import { routePullRequestReadsToDaemon } from '../../canopy-runtime/core-pull-request-route-adapter';
import { DAEMON_PULL_REQUEST_READ_PLATFORMS } from '../daemon-pull-request-route';

const READS = [
  'core.pullRequest.get',
  'core.pullRequest.list',
  'core.pullRequest.mergeQueue.get',
] as const;
type Read = (typeof READS)[number];

const PARAMS: Record<Read, unknown> = {
  'core.pullRequest.get': { pullRequestId: 'pr-1', refresh: false },
  'core.pullRequest.list': {
    integrationId: null,
    repositoryId: 'repo-1',
    states: ['open'],
    cursor: null,
    limit: 25,
  },
  'core.pullRequest.mergeQueue.get': {
    repository: 'acme/widgets',
    baseBranch: 'main',
  },
};

let local: Record<string, jest.Mock>;
let write: jest.Mock;
let routed: ReturnType<typeof route>;

function route(): {
  queries: CorePullRequestHandlers;
  instructions: { 'core.pullRequest.create': jest.Mock };
} {
  return routePullRequestReadsToDaemon({
    queries: local as unknown as CorePullRequestHandlers,
    instructions: { 'core.pullRequest.create': write },
  });
}

const LOCAL_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.pullRequest.read'],
} as const;
/** The renderer relay's caller for the main window, as the relay dispatches it. */
const RELAY_MAIN = {
  ...LOCAL_CALLER,
  principalId: 'local-desktop-renderer:main',
  clientInstanceId: 'renderer-relay:00000000-0000-4000-8000-000000000003',
} as const;

function call(read: Read, caller: unknown = LOCAL_CALLER): Promise<unknown> {
  const handler = routed.queries[read] as unknown as (
    params: unknown,
    context: { signal: AbortSignal; caller?: unknown },
  ) => Promise<unknown>;
  return handler(PARAMS[read], {
    signal: new AbortController().signal,
    caller,
  });
}

/** A daemon session double; `query` answers with `answer`. */
function session(
  answer: () => Promise<unknown>,
  signal: AbortSignal = new AbortController().signal,
): {
  client: unknown;
  query: jest.Mock<Promise<unknown>, [string, unknown, unknown]>;
} {
  const query = jest.fn<Promise<unknown>, [string, unknown, unknown]>(() =>
    answer(),
  );
  return { client: { query, signal }, query };
}

beforeEach(() => {
  mockGet.mockReset();
  mockFilesContext
    .mockReset()
    .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
  mockNoteFallback.mockReset();
  mockLatched = false;
  mockPlatform = 'darwin';
  local = Object.fromEntries(
    [...READS, 'core.pullRequest.search'].map((name) => [
      name,
      jest.fn(() => Promise.resolve({ from: 'in-process', name })),
    ]),
  );
  write = jest.fn();
  routed = route();
});

it('selects macOS and Linux, and keeps Windows in process', () => {
  expect(DAEMON_PULL_REQUEST_READ_PLATFORMS).toEqual({
    darwin: true,
    linux: true,
    win32: false,
  });
});

describe.each(READS)('%s', (read) => {
  it.each(['darwin', 'linux'])(
    'is answered by the daemon on %s, with only the pull request read grant',
    async (platform) => {
      mockPlatform = platform;
      const daemon = session(() => Promise.resolve({ from: 'daemon' }));
      mockGet.mockResolvedValue({ client: daemon.client });

      await expect(call(read)).resolves.toEqual({ from: 'daemon' });
      expect(daemon.query.mock.calls[0]?.[0]).toBe(read);
      expect(daemon.query.mock.calls[0]?.[1]).toEqual(PARAMS[read]);
      expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:pull-request-reads',
        authorityId: 'local',
        interfaceKind: 'desktop',
        grants: ['core.pullRequest.read'],
      });
      expect(local[read]).not.toHaveBeenCalled();
    },
  );

  it('stays in process inside a GitHub projection', async () => {
    const daemon = session(() => Promise.resolve({ from: 'daemon' }));
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(
      runInGitHubProjection({ kind: 'resolve', repoPath: '/repo' }, () =>
        call(read),
      ),
    ).resolves.toEqual({ from: 'in-process', name: read });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('stays in process on Windows and while the daemon is latched', async () => {
    mockPlatform = 'win32';
    await expect(call(read)).resolves.toEqual({
      from: 'in-process',
      name: read,
    });
    mockPlatform = 'linux';
    mockLatched = true;
    await expect(call(read)).resolves.toEqual({
      from: 'in-process',
      name: read,
    });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('reads in process when the daemon is unreachable, and notes it', async () => {
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connect_timeout'),
    );
    await expect(call(read)).resolves.toEqual({
      from: 'in-process',
      name: read,
    });
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'pull_request_reads',
      'connect_timeout',
    );
  });

  it('reads in process when the session closes under the read', async () => {
    const closed = new AbortController();
    const daemon = session(() => {
      closed.abort();
      return Promise.reject(new Error('closed'));
    }, closed.signal);
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(call(read)).resolves.toEqual({
      from: 'in-process',
      name: read,
    });
  });

  it('reads in process when the daemon refuses a lapsed lease', async () => {
    const daemon = session(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.client.lease.notFound',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(call(read)).resolves.toEqual({
      from: 'in-process',
      name: read,
    });
  });

  it('reads in process when the daemon has no GitHub credential (a GitHub CLI sign-in)', async () => {
    const daemon = session(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.pullRequest.notAuthenticated',
          message: 'Sign in to GitHub.',
          retry: { kind: 'never' },
        }),
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(call(read)).resolves.toEqual({
      from: 'in-process',
      name: read,
    });
  });

  it("answers any other refusal, a pull request's not_found included", async () => {
    const daemon = session(() =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.pullRequest.notFound',
          message: 'No such pull request.',
          retry: { kind: 'never' },
        }),
      ),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(call(read)).rejects.toMatchObject({
      payload: { code: 'core.pullRequest.notFound' },
    });
    expect(local[read]).not.toHaveBeenCalled();
  });
});

it("has the daemon refresh a pull request this process's writes dropped, once", async () => {
  const pullRequestId = mintPullRequestId({
    repository: { workspaceId: '3f2a5c1e-8b7d-4e21-9a0f-6c5d4b3a2e1f' },
    github: { owner: 'Acme', repo: 'widgets' },
    number: 7,
  });
  if (pullRequestId === null) throw new Error('The test id was not minted.');
  const daemon = session(() => Promise.resolve({ from: 'daemon' }));
  mockGet.mockResolvedValue({ client: daemon.client });
  const get = routed.queries['core.pullRequest.get'] as unknown as (
    params: unknown,
    context: { signal: AbortSignal; caller?: unknown },
  ) => Promise<unknown>;
  const read = (): Promise<unknown> =>
    get(
      { pullRequestId, refresh: false },
      { signal: new AbortController().signal, caller: LOCAL_CALLER },
    );

  await read();
  invalidateGitHubPullRequest({ owner: 'acme', repo: 'Widgets', number: 7 });
  await read();
  await read();
  expect(daemon.query.mock.calls.map((call) => call[1])).toEqual([
    { pullRequestId, refresh: false },
    { pullRequestId, refresh: true },
    { pullRequestId, refresh: false },
  ]);
  expect(local['core.pullRequest.get']).not.toHaveBeenCalled();
});

describe.each(READS)('%s from a caller other than main', (read) => {
  it.each([
    [
      "a remote device's bridge",
      remoteBridgeCaller({ controllerDeviceId: 'phone-1', bridgeId: 7 }, [
        'core.pullRequest.read',
      ]),
    ],
    [
      'another principal',
      { ...LOCAL_CALLER, principalId: 'another-principal' },
    ],
    [
      'the local principal on another authority',
      { ...LOCAL_CALLER, authorityId: 'another-authority' },
    ],
    [
      'an agent action',
      {
        ...LOCAL_CALLER,
        clientInstanceId: 'agent-action:chat-1',
        interfaceKind: 'mcp',
      },
    ],
    [
      'a desktop caller that is not a window',
      { ...LOCAL_CALLER, clientInstanceId: 'agent-action:chat-1' },
    ],
    [
      'a window client on another interface',
      { ...LOCAL_CALLER, interfaceKind: 'mcp' },
    ],
    [
      'a relay surface of no main window',
      { ...RELAY_MAIN, principalId: 'local-desktop-renderer:other' },
    ],
    [
      "the relay's main surface on a window client id",
      { ...RELAY_MAIN, clientInstanceId: 'electron-web-contents:3' },
    ],
    [
      'the local principal on a relay client id',
      { ...LOCAL_CALLER, clientInstanceId: RELAY_MAIN.clientInstanceId },
    ],
    ['a context without a caller', undefined],
  ])(
    'reads %s in process, never opening a daemon session',
    async (_label, caller) => {
      mockGet.mockResolvedValue({
        client: session(() => Promise.resolve({ from: 'daemon' })).client,
      });
      const handler = routed.queries[read] as unknown as (
        params: unknown,
        context: { signal: AbortSignal; caller?: unknown },
      ) => Promise<unknown>;
      const context = {
        signal: new AbortController().signal,
        ...(caller === undefined ? {} : { caller }),
      };

      await expect(handler(PARAMS[read], context)).resolves.toEqual({
        from: 'in-process',
        name: read,
      });
      expect(local[read]).toHaveBeenCalledWith(PARAMS[read], context);
      expect(mockFilesContext).not.toHaveBeenCalled();
      expect(mockGet).not.toHaveBeenCalled();
    },
  );
});

describe.each(READS)('%s from a main window relay surface', (read) => {
  it.each([
    ["the main window's relay", RELAY_MAIN],
    [
      "the App Advisor window's relay",
      { ...RELAY_MAIN, principalId: 'local-desktop-renderer:app-advisor' },
    ],
  ])('is answered by the daemon for %s', async (_label, caller) => {
    const daemon = session(() => Promise.resolve({ from: 'daemon' }));
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(call(read, caller)).resolves.toEqual({ from: 'daemon' });
    expect(daemon.query.mock.calls[0]?.[0]).toBe(read);
    expect(local[read]).not.toHaveBeenCalled();
  });
});

it('routes only the three reads: search and the writes stay as they were', () => {
  expect(routed.queries['core.pullRequest.search' as Read]).toBe(
    local['core.pullRequest.search'],
  );
  expect(routed.instructions['core.pullRequest.create']).toBe(write);
});

it.each([
  {
    kind: 'not_found',
    code: 'core.pullRequest.notFound',
    message:
      'The daemon reads the merge queue only of a repository recorded in a workspace.',
    retry: { kind: 'never' },
  },
  {
    kind: 'not_found',
    message:
      'The daemon reads the merge queue only of a repository recorded in a workspace.',
    retry: { kind: 'never' },
  },
] as const)(
  'does not read in process when the daemon refuses an unrecorded merge queue (%#)',
  async (payload) => {
    const daemon = session(() =>
      Promise.reject(new CanopyClientError(payload)),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(call('core.pullRequest.mergeQueue.get')).rejects.toMatchObject(
      {
        payload: { kind: 'not_found' },
      },
    );
    expect(local['core.pullRequest.mergeQueue.get']).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
  },
);

describe('core.pullRequest.list pages and searches', () => {
  const list = (params: Record<string, unknown>): Promise<unknown> => {
    const handler = routed.queries['core.pullRequest.list'] as unknown as (
      params: unknown,
      context: { signal: AbortSignal; caller?: unknown },
    ) => Promise<unknown>;
    return handler(
      { ...(PARAMS['core.pullRequest.list'] as object), ...params },
      { signal: new AbortController().signal, caller: LOCAL_CALLER },
    );
  };

  it('keeps a title search in process', async () => {
    await expect(list({ query: 'fix' })).resolves.toMatchObject({
      from: 'in-process',
    });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('sends the next page of a daemon list to the daemon alone, even when it is unreachable', async () => {
    const daemon = session(() =>
      Promise.resolve({ pullRequests: [], nextCursor: 'daemon-cursor' }),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await list({});
    mockGet.mockReset();
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connect_timeout'),
    );
    await expect(list({ cursor: 'daemon-cursor' })).rejects.toBeDefined();
    expect(local['core.pullRequest.list']).not.toHaveBeenCalled();
  });

  it("keeps the next page of a daemon list in process for a caller other than main's window", async () => {
    const daemon = session(() =>
      Promise.resolve({ pullRequests: [], nextCursor: 'daemon-cursor' }),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    await list({});
    mockGet.mockReset();
    const handler = routed.queries['core.pullRequest.list'] as unknown as (
      params: unknown,
      context: { signal: AbortSignal; caller: unknown },
    ) => Promise<unknown>;
    const params = {
      ...(PARAMS['core.pullRequest.list'] as object),
      cursor: 'daemon-cursor',
    };
    const context = {
      signal: new AbortController().signal,
      caller: remoteBridgeCaller(
        { controllerDeviceId: 'phone-1', bridgeId: 7 },
        ['core.pullRequest.read'],
      ),
    };

    await expect(handler(params, context)).resolves.toMatchObject({
      from: 'in-process',
    });
    expect(local['core.pullRequest.list']).toHaveBeenCalledWith(
      params,
      context,
    );
    expect(mockGet).not.toHaveBeenCalled();
    expect(daemon.query).toHaveBeenCalledTimes(1);
  });

  it('keeps a page whose cursor the desktop minted in process', async () => {
    const daemon = session(() => Promise.resolve({ from: 'daemon' }));
    mockGet.mockResolvedValue({ client: daemon.client });
    await expect(list({ cursor: 'local-cursor' })).resolves.toMatchObject({
      from: 'in-process',
    });
    expect(mockGet).not.toHaveBeenCalled();
  });
});
