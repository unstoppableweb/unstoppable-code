/**
 * CAN-8809: in Electron main's runtime, canonical core.workspace.list and
 * core.workspace.get read from the daemon where the route is selected, and
 * the legacy projections never do. The sidebar and workspace config IPC
 * reads (queryWorkspaceListForLegacyIpc and queryWorkspaceGetForLegacyIpc)
 * capture in process, so a call made while their projection context is
 * active reads in process with no daemon contact, and a canonical call made
 * after one still reads from the daemon.
 */
import type * as CorePlatform from '@canopy/core-platform';
import type * as DaemonAccess from '../electron-daemon-access';
import type * as DaemonHealth from '../electron-daemon-health';
import type * as W5FlipGate from '../../lib/w5-flip-gate';

const mockQuery = jest.fn<Promise<unknown>, [string, unknown]>();
const mockConnect = jest.fn<Promise<{ client: unknown }>, [unknown]>();
jest.mock('../electron-daemon-access', () => ({
  ...jest.requireActual<typeof DaemonAccess>('../electron-daemon-access'),
  getElectronDaemonConnections: (): unknown => ({
    get: (caller: unknown) => mockConnect(caller),
  }),
  getElectronDaemonFilesContext: (): Promise<unknown> =>
    Promise.resolve({ authorityId: 'local', canonicalDataRoot: '/data' }),
}));
jest.mock('../electron-daemon-health', () => ({
  ...jest.requireActual<typeof DaemonHealth>('../electron-daemon-health'),
  getElectronDaemonHealth: (): unknown => ({
    setConsumerEnabled: (): void => undefined,
    isLatched: (): boolean => false,
    noteFallback: (): void => undefined,
  }),
}));
jest.mock('@canopy/core-platform', () => ({
  ...jest.requireActual<typeof CorePlatform>('@canopy/core-platform'),
  hostPlatformOperatingSystem: (): string => 'darwin',
}));
let mockW5OnDaemon = true;
jest.mock('../../lib/w5-flip-gate', () => ({
  ...jest.requireActual<typeof W5FlipGate>('../../lib/w5-flip-gate'),
  isW5DaemonFlipCompiled: (): boolean => mockW5OnDaemon,
}));

import type { SidebarItemsFile } from '@canopy/desktop-shared/types';
import { createDesktopRuntime } from '../desktop-runtime';
import { resetDaemonWorkspaceCursorsForTests } from '../../lib/daemon-workspace-read-route';

const caller = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:1',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop' as const,
  grants: ['core.workspace.read' as const, 'core.worktree.read' as const],
};

const sidebar: SidebarItemsFile = {
  version: 1,
  items: [
    {
      id: 'ws-1',
      name: 'Workspace',
      color: 'blue',
      collapsed: false,
      order: 0,
      type: 'single-repo',
      repoPath: '/secret/repo',
      worktrees: [],
    },
  ],
};

function makeRuntime(): {
  runtime: ReturnType<typeof createDesktopRuntime>;
  readAllSidebarItems: jest.Mock;
  readWorkspaceConfig: jest.Mock;
} {
  const readAllSidebarItems = jest.fn().mockResolvedValue(sidebar);
  const readWorkspaceConfig = jest
    .fn()
    .mockResolvedValue({ version: 1, type: 'single-repo', repos: [] });
  const runtime = createDesktopRuntime({
    workspaceServices: {
      readAllSidebarItems,
      readWorkspaceWorktrees: jest.fn().mockResolvedValue([]),
      readWorkspaceConfig,
      readEffectiveWorkspaceConfig: jest.fn().mockResolvedValue({ repos: [] }),
      readWorkspaceIndexEntry: jest.fn().mockResolvedValue({
        id: 'ws-1',
        name: 'Workspace',
        type: 'single-repo',
      }),
    },
  });
  return { runtime, readAllSidebarItems, readWorkspaceConfig };
}

/** An answer marked as the daemon's, still a valid canonical result. */
function asDaemon<T>(answer: T): T {
  const marked = JSON.stringify(answer).replaceAll(
    '"Workspace"',
    '"Daemon workspace"',
  );
  expect(marked).toContain('Daemon workspace');
  return JSON.parse(marked) as T;
}

beforeEach(() => {
  mockW5OnDaemon = true;
  mockQuery.mockReset();
  mockConnect.mockReset();
  mockConnect.mockResolvedValue({
    client: { query: mockQuery, signal: new AbortController().signal },
  });
  resetDaemonWorkspaceCursorsForTests();
});

it('captures the legacy list and get in process, without asking the daemon', async () => {
  const { runtime, readAllSidebarItems, readWorkspaceConfig } = makeRuntime();

  const listed = await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
  const got = await runtime.queryWorkspaceGetForLegacyIpc(
    { workspaceId: 'ws-1' },
    { caller },
  );

  expect(listed.legacyResult).toBe(sidebar);
  expect(listed.canonicalResult?.items[0]).toMatchObject({
    workspaceId: 'ws-1',
  });
  expect(got.legacyResult).toMatchObject({ type: 'single-repo' });
  expect(got.canonicalResult).not.toBeNull();
  expect(readAllSidebarItems).toHaveBeenCalled();
  expect(readWorkspaceConfig).toHaveBeenCalled();
  expect(mockConnect).not.toHaveBeenCalled();
  expect(mockQuery).not.toHaveBeenCalled();
  await runtime.shutdown();
});

it('reads canonical list and get from the daemon, also right after a legacy read', async () => {
  const { runtime } = makeRuntime();
  mockW5OnDaemon = false;
  const localPage = await runtime.query('core.workspace.list', {}, { caller });
  const localItem = await runtime.query(
    'core.workspace.get',
    { workspaceId: 'ws-1' },
    { caller },
  );
  mockW5OnDaemon = true;
  const daemonPage = asDaemon(localPage);
  const daemonItem = asDaemon(localItem);
  mockQuery.mockImplementation((operation) =>
    Promise.resolve(
      operation === 'core.workspace.list' ? daemonPage : daemonItem,
    ),
  );

  await runtime.queryWorkspaceListForLegacyIpc({}, { caller });
  await runtime.queryWorkspaceGetForLegacyIpc(
    { workspaceId: 'ws-1' },
    { caller },
  );
  expect(mockQuery).not.toHaveBeenCalled();

  await expect(
    runtime.query('core.workspace.list', {}, { caller }),
  ).resolves.toEqual(daemonPage);
  await expect(
    runtime.query('core.workspace.get', { workspaceId: 'ws-1' }, { caller }),
  ).resolves.toEqual(daemonItem);
  expect(mockQuery.mock.calls.map(([operation]) => operation)).toEqual([
    'core.workspace.list',
    'core.workspace.get',
  ]);
  const daemonCaller = mockConnect.mock.calls[0]?.[0] as
    | { clientInstanceId?: unknown }
    | undefined;
  expect(daemonCaller?.clientInstanceId).toMatch(
    /^electron-main:workspace-reads:[0-9a-f]{16}$/,
  );
  expect(daemonCaller).toMatchObject({
    grants: ['core.workspace.read'],
  });
  await runtime.shutdown();
});
