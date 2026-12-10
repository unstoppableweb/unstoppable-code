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
import type * as CoreClient from '@canopy/core-client';
import type * as Protocol from '@canopy/protocol/canopy-core';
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
  // The version the restored owner takeover rows' session reports (CAN-9488).
  app: { getVersion: (): string => 'test' },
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

// CAN-9488: restored from electron-daemon-owner-handover.test.ts (CAN-6986;
// #11722). This file mocks the owner module, so these rows load the real one in
// an isolated module registry, with its error classes from that same registry.
describe('Electron daemon owner takeover (CAN-6986)', () => {
  const mockIsSpawnedDaemon = jest.fn<Promise<boolean>, [AbortSignal]>();
  const mockOwnerConnect = jest.fn<Promise<unknown>, [unknown]>();
  const mockSend = jest.fn<Promise<void>, [string]>();
  const mockClaimInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
  const mockClaimOffered = jest.fn<boolean, []>();
  const mockClaimClose = jest.fn<Promise<void>, []>();
  const mockConnectClaim = jest.fn<Promise<unknown>, [unknown]>();
  const mockHost = {
    authorityId: 'authority-1',
    launch: {
      dataRootHash: 'a'.repeat(64),
      ports: { descriptor: {}, supervisor: {} },
    },
    owner: {
      isSpawnedDaemon: (signal: AbortSignal): Promise<boolean> =>
        mockIsSpawnedDaemon(signal),
      hasSpawned: (): boolean => true,
      connect: (options: unknown): Promise<unknown> =>
        mockOwnerConnect(options),
      claim: async (
        _signal: AbortSignal,
        send: (secret: string) => Promise<void>,
      ): Promise<void> => {
        await send('b'.repeat(64));
        await mockSend('b'.repeat(64));
      },
      connectClaim: (options: unknown): Promise<unknown> =>
        mockConnectClaim(options),
    },
  };
  let mockNow = 1_000_000;
  const mockSleeps: number[] = [];

  let owner: typeof DaemonOwner;
  let CanopyClientError: typeof CoreClient.CanopyClientError;
  let CLAIM_CODES: typeof Protocol.CORE_RUNTIME_CLAIM_OWNER_CODES;
  let dateNow: jest.SpyInstance<number, []> | undefined;
  const ISOLATED = [
    'node:timers/promises',
    '../../canopy-runtime/electron-daemon-access',
    '@canopy/core-client/node',
    '../../canopy-runtime/electron-daemon-connection',
  ];

  beforeAll(async () => {
    await jest.isolateModulesAsync(async () => {
      jest.doMock('node:timers/promises', () => ({
        ...jest.requireActual<object>('node:timers/promises'),
        setTimeout: (ms: number): Promise<void> => {
          mockSleeps.push(ms);
          mockNow += ms;
          return Promise.resolve();
        },
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonHost: (): Promise<unknown> =>
          Promise.resolve(mockHost),
        peekElectronDaemonHost: (): unknown => mockHost,
      }));
      jest.doMock('@canopy/core-client/node', () => ({
        ...jest.requireActual<object>('@canopy/core-client/node'),
        probeCanopyDaemon: async (options: {
          connect: (endpoint: unknown, setup: unknown) => Promise<unknown>;
        }): Promise<unknown> => ({
          kind: 'live',
          descriptor: {},
          value: await options.connect(
            { kind: 'socket', path: '/run/core.sock', auth: {} },
            { timeoutMs: 1_000, signal: new AbortController().signal },
          ),
        }),
      }));
      jest.doMock('../../canopy-runtime/electron-daemon-connection', () => ({
        ...jest.requireActual<object>(
          '../../canopy-runtime/electron-daemon-connection',
        ),
        createElectronDaemonConnectionService: (options: {
          attach: (signal: AbortSignal) => Promise<unknown>;
        }): unknown => ({
          get: async (): Promise<unknown> => ({
            client: await options.attach(new AbortController().signal),
          }),
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      }));
      owner = jest.requireActual<typeof DaemonOwner>(
        '../../canopy-runtime/electron-daemon-owner',
      );
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CORE_RUNTIME_CLAIM_OWNER_CODES: CLAIM_CODES } =
        await import('@canopy/protocol/canopy-core'));
    });
    for (const name of ISOLATED) jest.dontMock(name);
  });

  const ownerClient = { close: (): Promise<void> => Promise.resolve() };

  type ClaimCode =
    (typeof Protocol.CORE_RUNTIME_CLAIM_OWNER_CODES)[keyof typeof Protocol.CORE_RUNTIME_CLAIM_OWNER_CODES];

  function refusal(code: ClaimCode, retry: 'never' | 'same_request'): Error {
    return new CanopyClientError({
      kind: retry === 'never' ? 'permission_denied' : 'unavailable',
      code,
      message: 'Refused.',
      retry:
        retry === 'never'
          ? { kind: 'never' }
          : { kind: 'same_request', delayMs: 2000 },
    });
  }

  beforeEach(() => {
    mockSleeps.length = 0;
    dateNow = jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
    mockIsSpawnedDaemon.mockReset();
    mockOwnerConnect.mockReset().mockResolvedValue(ownerClient);
    mockSend.mockReset().mockResolvedValue(undefined);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    mockClaimOffered.mockReset().mockReturnValue(true);
    mockClaimClose.mockReset().mockResolvedValue(undefined);
    mockConnectClaim.mockReset().mockResolvedValue({
      manifest: {
        has: (kind: string, name: string): boolean =>
          kind === 'operations' &&
          name === 'core.runtime.claimOwner' &&
          mockClaimOffered(),
      },
      instruction: (name: string, params: unknown): Promise<unknown> =>
        mockClaimInstruction(name, params),
      close: (): Promise<void> => mockClaimClose(),
    });
  });

  afterEach(() => {
    dateNow?.mockRestore();
  });

  afterAll(async () => {
    await owner.disposeDaemonPipelineOwner();
  });

  it('takes over a daemon it did not spawn, then opens the owner session', async () => {
    mockIsSpawnedDaemon.mockResolvedValueOnce(false).mockResolvedValue(true);

    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
    expect(mockConnectClaim).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: { kind: 'socket', path: '/run/core.sock', auth: {} },
        clientName: 'desktop',
      }),
    );
    expect(mockClaimInstruction).toHaveBeenCalledWith(
      'core.runtime.claimOwner',
      { secret: 'b'.repeat(64) },
    );
    expect(mockClaimClose).toHaveBeenCalledTimes(1);
    expect(mockOwnerConnect).toHaveBeenCalledTimes(1);
  });

  it('waits for a quitting owner, then takes over', async () => {
    // The attach check, then the check after each of the two refusals, find
    // another owner; the check after the accepted claim finds this launch.
    mockIsSpawnedDaemon
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    mockClaimInstruction
      .mockRejectedValueOnce(refusal(CLAIM_CODES.ownerAlive, 'same_request'))
      .mockRejectedValueOnce(refusal(CLAIM_CODES.ownerUnknown, 'same_request'));

    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
    expect(mockClaimInstruction).toHaveBeenCalledTimes(3);
    expect(mockSleeps).toEqual([2_000, 2_000]);
    expect(mockClaimClose).toHaveBeenCalledTimes(1);
  });

  it('stops retrying a running owner at the cap, says so, and then fails fast', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimInstruction.mockRejectedValue(
      refusal(CLAIM_CODES.ownerAlive, 'same_request'),
    );

    const error = await owner
      .getDaemonPipelineOwnerClient()
      .catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(CanopyClientError);
    expect(error).toMatchObject({
      payload: {
        kind: 'failed_precondition',
        message:
          'Another app window still owns the background service. Quit it, then try again.',
        retry: { kind: 'never' },
      },
    });
    expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockClaimInstruction).toHaveBeenCalledTimes(
      owner.OWNER_CLAIM_RETRY.attempts,
    );
    expect(mockSleeps.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(
      owner.OWNER_CLAIM_RETRY.budgetMs,
    );
    expect(mockSend).not.toHaveBeenCalled();
    expect(mockOwnerConnect).not.toHaveBeenCalled();

    mockClaimInstruction.mockClear();
    mockSleeps.length = 0;
    await expect(owner.getDaemonPipelineOwnerClient()).rejects.toMatchObject({
      payload: { kind: 'failed_precondition' },
    });
    expect(mockClaimInstruction).toHaveBeenCalledTimes(1);
    expect(mockSleeps).toEqual([]);

    mockIsSpawnedDaemon.mockReset();
    mockIsSpawnedDaemon.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
  });

  it('treats a refused user as not the owner', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimInstruction.mockRejectedValue(
      refusal(CLAIM_CODES.peerRefused, 'never'),
    );

    const error = await owner
      .getDaemonPipelineOwnerClient()
      .catch((thrown: unknown) => thrown);
    expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockOwnerConnect).not.toHaveBeenCalled();
  });

  it('treats a daemon that does not offer the takeover as not the owner', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimOffered.mockReturnValue(false);

    const error = await owner
      .getDaemonPipelineOwnerClient()
      .catch((thrown: unknown) => thrown);
    expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
    expect(mockClaimInstruction).not.toHaveBeenCalled();
    expect(mockOwnerConnect).not.toHaveBeenCalled();
  });
});
