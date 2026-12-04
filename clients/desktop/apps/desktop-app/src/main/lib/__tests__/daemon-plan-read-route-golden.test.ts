/**
 * Electron main lists and gets a scope's tracked plans on its daemon session
 * on macOS and Linux. The shared-container viewer scope, a host that isn't
 * listed (Windows), a daemon latched unreachable, a daemon host that can't be
 * set up, an unreachable daemon, a session that closes under the read and a
 * read refused for a lapsed lease all read in process; any other refusal is
 * the answer and reads nothing in process.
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
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import { SHARED_CONTAINER_VIEWER_PROJECT_ID } from '@canopy/desktop-shared/types';
import {
  PLAN_ERROR_CODES,
  PlanRecordSchema,
  type CanopyErrorPayload,
  type PlanRecord,
} from '@canopy/protocol/canopy-core';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import {
  DAEMON_PLAN_READ_PLATFORMS,
  getPlanInDaemon,
  listPlansInDaemon,
} from '../daemon-plan-read-route';

const SCOPE = { projectId: 'project', worktreeId: 'task' };

function record(id: string): PlanRecord {
  return PlanRecordSchema.parse({
    id,
    projectId: SCOPE.projectId,
    worktreeId: SCOPE.worktreeId,
    source: 'imported',
    title: 'Plan',
    content: '# Plan\n',
    reviewStatus: 'pending',
    createdAt: '2026-12-02T10:00:00.000Z',
    updatedAt: '2026-12-02T10:00:00.000Z',
    latestRevisionNumber: 1,
    revisions: [
      {
        revisionNumber: 1,
        content: '# Plan\n',
        source: 'imported',
        reviewStatus: 'pending',
        createdAt: '2026-12-02T10:00:00.000Z',
      },
    ],
    linkedExecutionIds: [],
  });
}

const IN_PROCESS = { plans: [record('in-process')] };
const ON_DAEMON = { plans: [record('on-daemon')], skipped: 1 };

const mockListInProcess = jest.fn<Promise<{ plans: PlanRecord[] }>, []>();
const list = (scope = SCOPE): Promise<unknown> =>
  listPlansInDaemon(scope, () => mockListInProcess());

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
  mockListInProcess.mockReset().mockResolvedValue(IN_PROCESS);
  mockLatched = false;
  mockPlatform = 'darwin';
});

it('selects macOS and Linux, and keeps Windows in process', () => {
  expect(DAEMON_PLAN_READ_PLATFORMS).toEqual({
    darwin: true,
    linux: true,
    win32: false,
  });
});

it.each(['darwin', 'linux'])(
  'lists on the daemon session on %s, with only the plan read grant',
  async (platform) => {
    mockPlatform = platform;
    const daemon = session(() => Promise.resolve(ON_DAEMON));
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(list()).resolves.toEqual(ON_DAEMON);
    expect(daemon.query).toHaveBeenCalledWith('core.plan.list', {
      scope: SCOPE,
    });
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:plan-reads',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.plan.read'],
    });
    expect(mockListInProcess).not.toHaveBeenCalled();
  },
);

it("gets on the daemon session, and answers the daemon's null", async () => {
  const plan = record('on-daemon');
  const daemon = session(() => Promise.resolve({ plan }));
  mockGet.mockResolvedValue({ client: daemon.client });
  const inProcess = jest.fn(() => Promise.resolve({ plan: null }));

  await expect(getPlanInDaemon(SCOPE, 'on-daemon', inProcess)).resolves.toEqual(
    { plan },
  );
  expect(daemon.query).toHaveBeenCalledWith('core.plan.get', {
    scope: SCOPE,
    planId: 'on-daemon',
  });
  daemon.query.mockResolvedValueOnce({ plan: null });
  await expect(getPlanInDaemon(SCOPE, 'absent', inProcess)).resolves.toEqual({
    plan: null,
  });
  expect(inProcess).not.toHaveBeenCalled();
});

it('reads the shared-container viewer scope in process, without asking the daemon', async () => {
  await expect(
    list({ projectId: SHARED_CONTAINER_VIEWER_PROJECT_ID, worktreeId: 'task' }),
  ).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process on Windows, where the route is not selected, without asking the daemon', async () => {
  mockPlatform = 'win32';
  await expect(list()).resolves.toEqual(IN_PROCESS);
  expect(mockListInProcess).toHaveBeenCalledTimes(1);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process on a host the table does not list', async () => {
  mockPlatform = 'freebsd';
  await expect(list()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process while the daemon is latched unreachable, without asking it', async () => {
  mockLatched = true;
  await expect(list()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process when the daemon is unreachable, and notes the fallback', async () => {
  mockGet.mockRejectedValue(
    markUnreachable(new Error('down'), 'connection_lost'),
  );
  await expect(list()).resolves.toEqual(IN_PROCESS);
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'plan_reads',
    'connection_lost',
  );
});

it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
  mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
  await expect(list()).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'plan_reads',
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
  await expect(list()).resolves.toEqual(IN_PROCESS);
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'plan_reads',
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
  await expect(list()).resolves.toEqual(IN_PROCESS);
  expect(daemon.query).toHaveBeenCalledTimes(1);
  expect(mockListInProcess).toHaveBeenCalledTimes(1);
});

it.each<[string, CanopyErrorPayload]>([
  [
    'permission_denied',
    canopyPermissionDeniedError('core.plan.read is required.').payload,
  ],
  [
    'failed_precondition',
    {
      kind: 'failed_precondition',
      code: PLAN_ERROR_CODES.UNSUPPORTED_SCOPE,
      message: 'Tracked plans are not available for cowork project project',
      retry: { kind: 'never' },
    },
  ],
])(
  "answers the daemon's %s refusal and reads nothing in process",
  async (kind, payload) => {
    const daemon = session(() =>
      Promise.reject(new CanopyClientError(payload)),
    );
    mockGet.mockResolvedValue({ client: daemon.client });
    const inProcess = jest.fn(() => Promise.resolve({ plan: null }));
    await expect(
      getPlanInDaemon(SCOPE, 'plan', inProcess),
    ).rejects.toMatchObject({ payload: { kind } });
    expect(inProcess).not.toHaveBeenCalled();
    expect(mockNoteFallback).not.toHaveBeenCalled();
  },
);
