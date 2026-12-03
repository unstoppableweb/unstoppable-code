/**
 * Electron main lists a scope's detected plans on its daemon session on
 * macOS and Linux. A host that isn't listed (Windows), a daemon latched
 * unreachable, a daemon host that can't be set up, an unreachable daemon, a
 * session that closes under the read and a read refused for a lapsed lease
 * all read in process; any other refusal is the answer and reads nothing in
 * process.
 */
import type * as CorePlatform from '@canopy/core-platform';
import type { DetectedPlanEntry } from '@canopy/desktop-shared/types';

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
const mockReadInProcess = jest.fn<
  Promise<DetectedPlanEntry[]>,
  [string, string]
>();
jest.mock('../detected-plan-persistence', () => ({
  readDetectedPlans: (
    projectId: string,
    worktreeId: string,
  ): Promise<DetectedPlanEntry[]> => mockReadInProcess(projectId, worktreeId),
}));

import { CanopyClientError } from '@canopy/core-client';
import { canopyPermissionDeniedError } from '@canopy/core-runtime';
import { markUnreachable } from '../../canopy-runtime/electron-daemon-connection';
import {
  DAEMON_PLAN_DETECTED_READ_PLATFORMS,
  readDetectedPlansInDaemon,
} from '../daemon-plan-detected-route';

const SCOPE = { projectId: 'project', worktreeId: 'task' };

function entry(id: string): DetectedPlanEntry {
  return {
    id,
    sourceRepoId: 'repo-a',
    sourceFilePath: 'docs/plan.md',
    status: 'detected',
    bannerSeen: false,
    detectedInChatId: 'chat-a',
    detectedAt: '2026-12-01T00:00:00.000Z',
  };
}

const IN_PROCESS = [entry('in-process')];
const ON_DAEMON = [entry('on-daemon')];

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
  expect(DAEMON_PLAN_DETECTED_READ_PLATFORMS).toEqual({
    darwin: true,
    linux: true,
    win32: false,
  });
});

it.each(['darwin', 'linux'])(
  'lists on the daemon session on %s, with only the plan read grant',
  async (platform) => {
    mockPlatform = platform;
    const daemon = session(() => Promise.resolve({ detected: ON_DAEMON }));
    mockGet.mockResolvedValue({ client: daemon.client });

    await expect(
      readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
    ).resolves.toEqual(ON_DAEMON);
    expect(daemon.query).toHaveBeenCalledWith('core.plan.detected.list', {
      scope: SCOPE,
    });
    expect(mockGet.mock.calls[0]?.[0]).toMatchObject({
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:plan-detected-reads',
      authorityId: 'local',
      interfaceKind: 'desktop',
      grants: ['core.plan.read'],
    });
    expect(mockReadInProcess).not.toHaveBeenCalled();
  },
);

it('reads in process on Windows, where the route is not selected, without asking the daemon', async () => {
  mockPlatform = 'win32';
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).resolves.toEqual(IN_PROCESS);
  expect(mockReadInProcess).toHaveBeenCalledWith('project', 'task');
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process on a host the table does not list', async () => {
  mockPlatform = 'freebsd';
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process while the daemon is latched unreachable, without asking it', async () => {
  mockLatched = true;
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).resolves.toEqual(IN_PROCESS);
  expect(mockGet).not.toHaveBeenCalled();
});

it('reads in process when the daemon is unreachable, and notes the fallback', async () => {
  mockGet.mockRejectedValue(
    markUnreachable(new Error('down'), 'connection_lost'),
  );
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).resolves.toEqual(IN_PROCESS);
  expect(mockNoteFallback).toHaveBeenCalledWith(
    'plan_reads',
    'connection_lost',
  );
});

it('reads in process when the daemon host cannot be set up, and notes the fallback', async () => {
  mockFilesContext.mockRejectedValue(new Error('no prepared data root'));
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).resolves.toEqual(IN_PROCESS);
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
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).resolves.toEqual(IN_PROCESS);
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
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).resolves.toEqual(IN_PROCESS);
  expect(daemon.query).toHaveBeenCalledTimes(1);
  expect(mockReadInProcess).toHaveBeenCalledWith('project', 'task');
});

it("answers the daemon's refusal and reads nothing in process", async () => {
  const refusal = canopyPermissionDeniedError('core.plan.read is required.');
  const daemon = session(() =>
    Promise.reject(new CanopyClientError(refusal.payload)),
  );
  mockGet.mockResolvedValue({ client: daemon.client });
  await expect(
    readDetectedPlansInDaemon(SCOPE.projectId, SCOPE.worktreeId),
  ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
  expect(mockReadInProcess).not.toHaveBeenCalled();
  expect(mockNoteFallback).not.toHaveBeenCalled();
});
