/**
 * CAN-8809: Electron main reads canonical core.workspace.list and .get on its
 * daemon session on macOS and Linux, where the compiled storage rows hand W5
 * to the daemon. A legacy projection, Windows, an unlisted host, W5 kept in
 * Electron main, a daemon latched or found unreachable (its host setup
 * included), a session that closes under the read and a read refused for a
 * lapsed lease all read in process; any other refusal is the answer. A listing
 * stays on the host that opened it: a daemon cursor resumes on the daemon and
 * answers the expired-cursor refusal once it cannot, and any other cursor
 * resumes in process. A daemon cursor can be replayed, as in process. Each of
 * main's callers reads under its own daemon identity, so the daemon keeps
 * listings and their quota per caller; a bounded number of those sessions stay
 * open, and a read whose session closes while opening reads in process. A
 * scope naming main's authority reaches the daemon naming the daemon's; one
 * naming another authority reads in process, where main refuses it.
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
let mockW5OnDaemon = true;
jest.mock('../w5-flip-gate', () => ({
  isW5DaemonFlipCompiled: (): boolean => mockW5OnDaemon,
}));

import { CanopyClientError } from '@canopy/core-client';
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../../canopy-runtime/desktop-runtime-identity';
import {
  DAEMON_WORKSPACE_READ_PLATFORMS,
  daemonWorkspaceReads,
  readWorkspaceGetInDaemon,
  readWorkspaceListInDaemon,
  resetDaemonWorkspaceCursorsForTests,
} from '../daemon-workspace-read-route';

const DAEMON_PAGE = { items: [{ id: 'daemon' }], nextCursor: 'cursor-d1' };
const LOCAL_PAGE = { items: [{ id: 'local' }], nextCursor: null };
const DAEMON_ITEM = { item: { id: 'daemon' } };
const LOCAL_ITEM = { item: { id: 'local' } };

const mockList = jest.fn(() => Promise.resolve(LOCAL_PAGE as never));
const mockGetInProcess = jest.fn(() => Promise.resolve(LOCAL_ITEM as never));

const CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'window-1',
  authorityId: 'local',
  interfaceKind: 'desktop' as const,
  grants: ['core.workspace.read' as const],
};
const DAEMON_IDENTITY = /^electron-main:workspace-reads:[0-9a-f]{16}$/;

const list = (
  cursor?: string,
  legacy = false,
  caller = CALLER,
): Promise<unknown> =>
  readWorkspaceListInDaemon(
    cursor === undefined ? {} : { cursor },
    caller,
    legacy,
    mockList,
  );
const get = (legacy = false, caller = CALLER): Promise<unknown> =>
  readWorkspaceGetInDaemon({ workspaceId: 'ws' }, caller, legacy, () =>
    mockGetInProcess(),
  );

/** A daemon session double; `query` answers with `answer`. */
function session(
  answer: (name: string) => Promise<unknown>,
  signal: AbortSignal = new AbortController().signal,
): {
  client: unknown;
  query: jest.Mock<Promise<unknown>, [string, unknown]>;
} {
  const query = jest.fn<Promise<unknown>, [string, unknown]>((name) =>
    answer(name),
  );
  return { client: { query, signal }, query };
}

function daemonAnswers(): {
  client: unknown;
  query: jest.Mock<Promise<unknown>, [string, unknown]>;
} {
  return session((name) =>
    Promise.resolve(name === 'core.workspace.list' ? DAEMON_PAGE : DAEMON_ITEM),
  );
}

beforeEach(() => {
  mockGet.mockReset();
  mockFilesContext
    .mockReset()
    .mockResolvedValue({ authorityId: 'local', canonicalDataRoot: '/data' });
  mockNoteFallback.mockReset();
  mockList.mockClear();
  mockGetInProcess.mockClear();
  mockLatched = false;
  mockPlatform = 'darwin';
  mockW5OnDaemon = true;
  resetDaemonWorkspaceCursorsForTests();
});

it('selects macOS and Linux, and keeps Windows in process', () => {
  expect(DAEMON_WORKSPACE_READ_PLATFORMS).toEqual({
    darwin: true,
    linux: true,
    win32: false,
  });
});

it.each(['darwin', 'linux'])(
  'reads list and get on the daemon session on %s, with only the workspace read grant',
  async (platform) => {
    mockPlatform = platform;
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(list()).resolves.toEqual(DAEMON_PAGE);
    await expect(get()).resolves.toEqual(DAEMON_ITEM);
    expect(daemon.query.mock.calls.map(([name]) => name)).toEqual([
      'core.workspace.list',
      'core.workspace.get',
    ]);
    const daemonCaller = mockGet.mock.calls[0]?.[0] as
      | { clientInstanceId?: unknown }
      | undefined;
    expect(daemonCaller?.clientInstanceId).toMatch(DAEMON_IDENTITY);
    expect(daemonCaller).toMatchObject({
      principalId: 'local-desktop-user',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.workspace.read'],
    });
    expect(mockList).not.toHaveBeenCalled();
    expect(mockGetInProcess).not.toHaveBeenCalled();
  },
);

it('reads a legacy projection in process, without asking the daemon', async () => {
  await expect(list(undefined, true)).resolves.toEqual(LOCAL_PAGE);
  await expect(get(true)).resolves.toEqual(LOCAL_ITEM);
  expect(mockGet).not.toHaveBeenCalled();
});

it.each<[string, () => void]>([
  ['on Windows', (): void => void (mockPlatform = 'win32')],
  [
    'on a host the table does not list',
    (): void => void (mockPlatform = 'freebsd'),
  ],
  [
    'while W5 stays with Electron main',
    (): void => void (mockW5OnDaemon = false),
  ],
  [
    'while the daemon is latched unreachable',
    (): void => void (mockLatched = true),
  ],
])(
  'reads in process %s, without asking the daemon',
  async (_label, arrange) => {
    arrange();
    await expect(list()).resolves.toEqual(LOCAL_PAGE);
    await expect(get()).resolves.toEqual(LOCAL_ITEM);
    expect(mockGet).not.toHaveBeenCalled();
  },
);

it('reads in process when the daemon is unreachable, and notes the fallback', async () => {
  mockGet.mockRejectedValue(
    markUnreachable(new Error('down'), 'connection_lost'),
  );
  await expect(get()).resolves.toEqual(LOCAL_ITEM);
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'workspace_reads',
    'connection_lost',
  );
});

it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
  mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
  await expect(list()).resolves.toEqual(LOCAL_PAGE);
  expect(mockGet).not.toHaveBeenCalled();
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'workspace_reads',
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
  await expect(get()).resolves.toEqual(LOCAL_ITEM);
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'workspace_reads',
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
  await expect(get()).resolves.toEqual(LOCAL_ITEM);
  expect(mockGetInProcess).toHaveBeenCalledTimes(1);
});

it("answers the daemon's not-found, which is a real answer, without reading in process", async () => {
  const daemon = session(() =>
    Promise.reject(
      new CanopyClientError({
        kind: 'not_found',
        message: 'Workspace not found.',
        retry: { kind: 'never' },
      }),
    ),
  );
  mockGet.mockResolvedValue({ client: daemon.client });
  await expect(get()).rejects.toMatchObject({
    payload: { kind: 'not_found', message: 'Workspace not found.' },
  });
  expect(mockGetInProcess).not.toHaveBeenCalled();
});

it("answers the daemon's refusal and reads nothing in process", async () => {
  const refusal = canopyPermissionDeniedError(
    'core.workspace.read is required.',
  );
  const daemon = session(() =>
    Promise.reject(new CanopyClientError(refusal.payload)),
  );
  mockGet.mockResolvedValue({ client: daemon.client });
  await expect(list()).rejects.toMatchObject({
    payload: { kind: 'permission_denied' },
  });
  expect(mockList).not.toHaveBeenCalled();
  expect(mockNoteFallback).not.toHaveBeenCalled();
});

describe('a listing stays on the host that opened it', () => {
  it("resumes the daemon's cursor on the daemon", async () => {
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });
    await list();
    await expect(list('cursor-d1')).resolves.toEqual(DAEMON_PAGE);
    expect(daemon.query).toHaveBeenLastCalledWith('core.workspace.list', {
      cursor: 'cursor-d1',
    });
    expect(mockList).not.toHaveBeenCalled();
  });

  it('resumes the same daemon cursor again on the daemon, as a replayed page in process would', async () => {
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });
    await list();
    await expect(list('cursor-d1')).resolves.toEqual(DAEMON_PAGE);
    await expect(list('cursor-d1')).resolves.toEqual(DAEMON_PAGE);
    expect(daemon.query.mock.calls.slice(1)).toEqual([
      ['core.workspace.list', { cursor: 'cursor-d1' }],
      ['core.workspace.list', { cursor: 'cursor-d1' }],
    ]);
    expect(mockList).not.toHaveBeenCalled();
  });

  it('resumes any other cursor in process, without asking the daemon', async () => {
    await expect(list('cursor-local')).resolves.toEqual(LOCAL_PAGE);
    expect(mockList).toHaveBeenCalledTimes(1);
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("answers the expired-cursor refusal when the daemon's cursor can no longer resume", async () => {
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });
    await list();
    mockGet.mockRejectedValue(
      markUnreachable(new Error('down'), 'connection_lost'),
    );
    await expect(list('cursor-d1')).rejects.toMatchObject({
      payload: {
        kind: 'failed_precondition',
        message:
          'This list cursor has expired. Restart the listing without a cursor.',
      },
    });
    expect(mockList).not.toHaveBeenCalled();
  });

  it("answers the expired-cursor refusal once the route is no longer selected for the daemon's cursor", async () => {
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });
    await list();
    mockPlatform = 'win32';
    await expect(list('cursor-d1')).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(mockList).not.toHaveBeenCalled();
  });
});

describe("each of main's callers reads under its own daemon identity", () => {
  it('gives distinct callers distinct identities, and one caller the same one', async () => {
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });
    const other = { ...CALLER, clientInstanceId: 'window-2' };
    await list();
    await list(undefined, false, other);
    await get();
    const identities = mockGet.mock.calls.map(
      ([caller]) => (caller as { clientInstanceId: string }).clientInstanceId,
    );
    for (const identity of identities)
      expect(identity).toMatch(DAEMON_IDENTITY);
    expect(identities[0]).not.toBe(identities[1]);
    expect(identities[2]).toBe(identities[0]);
  });

  it('reads in process when a newer caller closes a session that is still opening', async () => {
    const daemon = daemonAnswers();
    mockGet.mockImplementation(
      (_caller, signal) =>
        new Promise((resolve, reject) => {
          (signal as AbortSignal).addEventListener(
            'abort',
            () => reject(new Error('Desktop connection owner is closed.')),
            { once: true },
          );
          setTimeout(() => resolve({ client: daemon.client }), 0);
        }),
    );
    const results = await Promise.all(
      Array.from({ length: 17 }, (_, index) =>
        get(false, { ...CALLER, clientInstanceId: `window-${index}` }),
      ),
    );
    expect(results.filter((result) => result === DAEMON_ITEM)).toHaveLength(16);
    expect(results.filter((result) => result === LOCAL_ITEM)).toHaveLength(1);
    expect(mockNoteFallback).toHaveBeenCalledWith(
      'workspace_reads',
      'connection_lost',
    );
  });

  it('keeps a bounded number of caller sessions open, closing the oldest', async () => {
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });
    for (let index = 0; index <= 16; index++)
      await get(false, { ...CALLER, clientInstanceId: `window-${index}` });
    const owners = mockGet.mock.calls.map(
      ([, signal]) => signal as AbortSignal,
    );
    expect(owners).toHaveLength(17);
    expect(owners[0].aborted).toBe(true);
    expect(owners.slice(1).every((owner) => !owner.aborted)).toBe(true);
  });
});

describe('a scope naming an authority', () => {
  it("reaches the daemon naming the daemon's authority when it names main's", async () => {
    const daemon = daemonAnswers();
    mockGet.mockResolvedValue({ client: daemon.client });
    await readWorkspaceGetInDaemon(
      { workspaceId: 'ws', scope: { authorityId: LOCAL_DESKTOP_AUTHORITY_ID } },
      CALLER,
      false,
      () => mockGetInProcess(),
    );
    await readWorkspaceListInDaemon(
      {
        scope: {
          authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
          organizationId: 'org',
        },
      },
      CALLER,
      false,
      mockList,
    );
    expect(daemon.query.mock.calls).toEqual([
      [
        'core.workspace.get',
        { workspaceId: 'ws', scope: { authorityId: 'local' } },
      ],
      [
        'core.workspace.list',
        { scope: { authorityId: 'local', organizationId: 'org' } },
      ],
    ]);
    expect(mockGetInProcess).not.toHaveBeenCalled();
    expect(mockList).not.toHaveBeenCalled();
  });

  it('reads in process when it names another authority, which main refuses itself', async () => {
    await readWorkspaceGetInDaemon(
      { workspaceId: 'ws', scope: { authorityId: 'elsewhere' } },
      CALLER,
      false,
      () => mockGetInProcess(),
    );
    await readWorkspaceListInDaemon(
      { scope: { authorityId: 'elsewhere' } },
      CALLER,
      false,
      mockList,
    );
    expect(mockGet).not.toHaveBeenCalled();
    expect(mockGetInProcess).toHaveBeenCalledTimes(1);
    expect(mockList).toHaveBeenCalledTimes(1);
  });
});

it('routes only list and get through the wrapped adapter, deciding the projection per call', async () => {
  const daemon = daemonAnswers();
  mockGet.mockResolvedValue({ client: daemon.client });
  const adapterList = jest.fn(() => Promise.resolve(LOCAL_PAGE as never));
  const adapterGet = jest.fn(() => Promise.resolve(LOCAL_ITEM as never));
  let legacy = false;
  const routed = daemonWorkspaceReads(
    {
      'core.workspace.list': adapterList,
      'core.workspace.get': adapterGet,
    },
    () => legacy,
  );
  expect(Object.keys(routed).sort()).toEqual([
    'core.workspace.get',
    'core.workspace.list',
  ]);
  await expect(
    routed['core.workspace.get']({ workspaceId: 'ws' }, undefined),
  ).resolves.toEqual(DAEMON_ITEM);
  legacy = true;
  await expect(
    routed['core.workspace.get']({ workspaceId: 'ws' }, undefined),
  ).resolves.toEqual(LOCAL_ITEM);
  expect(adapterGet).toHaveBeenCalledTimes(1);
});
