// Must load first: it installs this file's data root before any owner loads.
import { dataRoot, previousDataDir } from './fixtures/work-entry-registry-root';
/**
 * CAN-6986 guard for #11622's promise (CAN-8687): Home creates its task while
 * the background service is down. The owner connection to the daemon never
 * answers here, as in the outage, and the create still writes and lists the
 * entry without asking for it. Only the first turn's admission waits on the
 * service.
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import type * as DaemonOwner from '../../canopy-runtime/electron-daemon-owner';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
  registerWorkspaceTypes,
} from '../workspace-registry';
import {
  createWorkEntry,
  listWorkEntryIds,
  setWorkEntryRegistryReconciler,
} from '../cowork-work-entries';
import { getWorkspacesRootDir } from '../paths';

const mockOwnerConnection = jest.fn(
  (): Promise<never> => new Promise<never>(() => undefined),
);
jest.mock('../../canopy-runtime/electron-daemon-owner', () => ({
  ...jest.requireActual<typeof DaemonOwner>(
    '../../canopy-runtime/electron-daemon-owner',
  ),
  getDaemonPipelineOwnerClient: (): Promise<never> => mockOwnerConnection(),
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordAppDiagnostic: (): void => undefined,
    recordUsageMetricEvent: (): void => undefined,
  }),
}));
jest.mock('electron', () => ({
  BrowserWindow: { getAllWindows: (): never[] => [] },
  dialog: { showOpenDialog: jest.fn() },
}));
jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: (): void => undefined,
}));

const PERSONAL = 'cowork-default';

beforeAll(() => {
  publishWorkspaceRegistry(
    beginWorkspaceRegistryRead(getWorkspacesRootDir()),
    new Map([[PERSONAL, 'cowork']]),
    new Map([[PERSONAL, null]]),
    { completeIndex: true },
  );
  setWorkEntryRegistryReconciler((_workspaceId, entries) =>
    Promise.resolve({ rows: entries }),
  );
});
afterAll(async () => {
  registerWorkspaceTypes(new Map());
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  await rm(join(dataRoot, '..'), { recursive: true, force: true });
});

describe('creating a task while the background service is down (CAN-6986)', () => {
  test('writes and lists the entry without the owner connection', async () => {
    const created = await createWorkEntry(PERSONAL, {
      title: 'Recovery notes',
    });

    expect(created.entry).toMatchObject({ title: 'Recovery notes' });
    await expect(listWorkEntryIds(PERSONAL)).resolves.toEqual([
      created.entry.id,
    ]);
    expect(mockOwnerConnection).not.toHaveBeenCalled();
  });
});
