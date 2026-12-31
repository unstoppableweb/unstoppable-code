/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { endMock } from '../../canopy-runtime/__tests__/end-mock';
import { dataRoot, previousDataDir } from './fixtures/work-entry-registry-root';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { readRemoteBackgroundService } from '@canopy/protocol/remote-control/shell/background-service';
import { BackgroundServiceNotice } from '@canopy/ui-shared/components';
import { createWorkEntryOnDaemon } from '../../canopy-runtime/daemon-work-entry-route';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../../canopy-runtime/electron-daemon-connection';
import {
  createDaemonWorktreeSettingsRoute,
  registerDaemonWorktreeSettingsRoute,
} from '../daemon-worktree-settings-route';
import type * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import type * as BotPayer from '../../bots/bot-payer';
import type * as HostedTurnSettings from '../../canopy-runtime/daemon-chat-hosted-turn-settings';
import type * as DaemonOwner from '../../canopy-runtime/electron-daemon-owner';
import type * as MainProcessLogging from '../main-process-logging';
import type * as CoreClient from '@canopy/core-client';
import type * as Protocol from '@canopy/protocol/canopy-core';
import {
  WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION,
  WORKER_AGENT_HOST_REQUEST_CLOUD_PAYERS_REVISION,
  WORKER_AGENT_HOST_REQUEST_CODEX_OWN_KEY_REVISION,
} from '@canopy/protocol/canopy-core';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
  registerWorkspaceTypes,
} from '../workspace-registry';
import * as workEntries from '../cowork-work-entries';
import {
  createWorkEntry,
  listWorkEntryIds,
  probeWorkEntryRegistryInstalled,
  setWorkEntryRegistryReconciler,
} from '../cowork-work-entries';
import { panelLayoutModePersistenceStore } from '../../panels/layout-mode-persistence';
import { getWorkspacesRootDir } from '../paths';
import { createPlanEngine } from '@canopy/core-runtime/node/plans';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import * as annotationAdapter from '../../canopy-runtime/core-annotation-adapter';
import * as activeAgentOperations from '../../canopy-tools/active-agent-core-operations';
import { getTrackedPlan } from '../plan-persistence';
import { resolveTrackedPlansFilePath } from '../resolve-worktree';
import * as windowSend from '../window-send';
import { registerBackgroundServiceAgentRoomSuite } from './background-service-agent-room-suite';
import { registerBackgroundServiceIdleRoomSuite } from './background-service-idle-room-suite';
import { registerBackgroundServiceTryAgainSuite } from './background-service-try-again-suite';
import { registerCoworkFolderCheckSuite } from './cowork-folder-check-suite';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import { registerWorkEntryLifecycleDaemonRouteSuite } from './work-entry-lifecycle-daemon-route-suite';
import { registerPersonalUpgradeConversionDaemonRouteSuite } from './personal-upgrade-conversion-daemon-route-suite';
import { registerWorkspaceBoundCreateRouteSuite } from './daemon-workspace-bound-create-route-suite';
import { registerDaemonAppToolsSuite } from '../../canopy-runtime/__tests__/daemon-app-tools-suite';
import { registerDaemonBotTurnSuite } from '../../app-advisor/__tests__/daemon-bot-turn-suite';
import { registerNamesInRequestsSuite } from '../../browser/__tests__/names-in-requests-suite';
import { registerDaemonBotToolsSuite } from '../../canopy-runtime/__tests__/daemon-bot-tools-suite';
import { registerDaemonTurnCapabilitiesSuite } from '../../canopy-runtime/__tests__/daemon-turn-capabilities-suite';
import { registerDaemonTurnShellVariablesSuite } from '../../canopy-runtime/__tests__/daemon-turn-shell-variables-suite';
import { registerToolsOnRouteSuite } from '../../canopy-runtime/__tests__/tools-on-route-suite';
import { registerInstalledServiceLoginSuite } from '../../canopy-runtime/__tests__/installed-service-login-suite';
import { registerDaemonTurnModelGatewaySuite } from '../../canopy-runtime/__tests__/daemon-turn-model-gateway-suite';
import { registerClaudeProjectServersAppSuite } from './claude-project-servers-app-suite';
import { registerClaudeProjectServersRouteSuite } from './claude-project-servers-route-suite';
import { registerMemoryUpkeepRefusalSuite } from './memory-upkeep-refusal-suite';
import { registerBotFileCommentsRouteSuite } from '../../canopy-runtime/__tests__/bot-file-comments-route-suite';
import { registerWatcherToolArgumentsSuite } from '../../canopy-runtime/__tests__/watcher-tool-arguments-suite';
import { registerDaemonUsageLimitNoticeSuite } from '../../canopy-runtime/__tests__/daemon-usage-limit-notice-suite';
import { registerQueuedInTerminalNoticeSuite } from '../../canopy-runtime/__tests__/queued-in-terminal-notice-suite';
import { registerDaemonWorkersListSuite } from '../../canopy-runtime/__tests__/daemon-workers-list-suite';

const mockOwnerConnection = jest.fn(
  (): Promise<never> => new Promise<never>(() => undefined),
);
jest.mock('../../canopy-runtime/electron-daemon-owner', () => ({
  __esModule: true,
  ...jest.requireActual<typeof DaemonOwner>(
    '../../canopy-runtime/electron-daemon-owner',
  ),
  getDaemonPipelineOwnerClient: (): Promise<never> => mockOwnerConnection(),
}));
jest.mock('../../observability', () => ({
  getObservabilityService: (): object => ({
    recordAppDiagnostic: (): void => undefined,
    recordUsageMetricEvent: (): void => undefined,
    recordSessionDiagnostic: (): void => undefined,
    pauseChatTurn: (): void => undefined,
    resumeChatTurn: (): void => undefined,
  }),
}));
let mockAppIsPackaged = true;
const mockUserDataDir = join(dataRoot, '..');
jest.mock('electron', () => ({
  app: {
    getVersion: (): string => 'test',
    getPath: (): string => mockUserDataDir,
    get isPackaged(): boolean {
      return mockAppIsPackaged;
    },
  },
  BrowserWindow: { getAllWindows: (): never[] => [] },
  dialog: { showOpenDialog: jest.fn() },
}));
jest.mock('../../ipc/register', () => ({ registerIpcHandler: jest.fn() }));
jest.mock('../../services/desktop-structure-signal', () => ({
  scheduleDesktopStructureChanged: (): void => undefined,
}));

const PERSONAL = 'cowork-default';

let mockCurrentDaemonHost: unknown;

const modeSaves: Promise<unknown>[] = [];

beforeAll(() => {
  const initialize = panelLayoutModePersistenceStore.initialize.bind(
    panelLayoutModePersistenceStore,
  );
  panelLayoutModePersistenceStore.initialize = (
    ...args
  ): ReturnType<typeof initialize> => {
    const save = initialize(...args);
    modeSaves.push(save);
    return save;
  };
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
  await Promise.allSettled(modeSaves);
  panelLayoutModePersistenceStore.resetForTests();
  await panelLayoutModePersistenceStore.cancelPendingInitialization(
    PERSONAL,
    'no-entry',
    { bestEffortOutboxPrune: true },
  );
  registerWorkspaceTypes(new Map());
  if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = previousDataDir;
  await rm(join(dataRoot, '..'), {
    recursive: true,
    force: true,
    maxRetries: 10,
  });
});

describe('creating a task while the background service is down (CAN-6986)', () => {
  test('refuses Home creation without writing a work entry', async () => {
    const session = jest.fn(() =>
      Promise.reject(
        markUnreachable(new Error('Service down'), 'connection_lost'),
      ),
    );
    const unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        session,
        unreachableReason: daemonUnreachableReason,
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
    try {
      await expect(probeWorkEntryRegistryInstalled(PERSONAL)).resolves.toBe(
        false,
      );
      await expect(
        createWorkEntryOnDaemon(PERSONAL, {
          projectId: PERSONAL,
          title: 'Recovery notes',
        }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: {
            reason: 'connection_lost',
            idempotencyKey: expect.any(String) as unknown,
          },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(session).toHaveBeenCalledTimes(1);
      expect(mockOwnerConnection).not.toHaveBeenCalled();
      await expect(listWorkEntryIds(PERSONAL)).resolves.toEqual([]);
      await expect(probeWorkEntryRegistryInstalled(PERSONAL)).resolves.toBe(
        false,
      );
    } finally {
      unregister();
    }
  });

  test('checks Home reuse without dialing when latched', async () => {
    const session = jest.fn(() => Promise.reject(new Error('Unexpected dial')));
    const unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        session,
        reachable: () => false,
        unreachableReason: daemonUnreachableReason,
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
    const inspect = jest.spyOn(workEntries, 'inspectWorkEntryReuse');
    try {
      await expect(probeWorkEntryRegistryInstalled(PERSONAL)).resolves.toBe(
        false,
      );
      await expect(
        createWorkEntryOnDaemon(PERSONAL, { projectId: PERSONAL }),
      ).rejects.toMatchObject({
        payload: {
          kind: 'unavailable',
          details: {
            reason: 'latched',
            idempotencyKey: expect.any(String) as unknown,
          },
          retry: { kind: 'same_idempotency_key' },
        },
      });
      expect(inspect).toHaveBeenCalledWith(PERSONAL, undefined);
      expect(session).not.toHaveBeenCalled();
      expect(mockOwnerConnection).not.toHaveBeenCalled();
      await expect(listWorkEntryIds(PERSONAL)).resolves.toEqual([]);
      await expect(probeWorkEntryRegistryInstalled(PERSONAL)).resolves.toBe(
        false,
      );
    } finally {
      inspect.mockRestore();
      unregister();
    }
  });
});

describe('creating a task while the panel mode save is slow (CAN-9912)', () => {
  const SLOW = 'cowork-slow-mode-save';
  const SAVE_FAILED = 'The mode save failed late.';
  let calls: string[];
  let saveStarted: Promise<void>;
  let settleSave: (error?: Error) => void;
  let warned: Promise<unknown>;

  beforeEach(async () => {
    const route = await import('../../panels/daemon-panel-layout-route');
    const logging = await import('../main-process-logging');
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([
        [PERSONAL, 'cowork'],
        [SLOW, 'cowork'],
      ]),
      new Map([
        [PERSONAL, null],
        [SLOW, null],
      ]),
      { completeIndex: true },
    );
    await mkdir(dataRoot, { recursive: true });
    await writeFile(
      join(dataRoot, 'preferences.json'),
      JSON.stringify({
        preferences: { workspaceDefaultLayoutMode: 'minimal' },
      }),
      'utf8',
    );
    const recorded: string[] = [];
    calls = recorded;
    let markStarted = (): void => undefined;
    saveStarted = new Promise((resolve) => {
      markStarted = resolve;
    });
    const answer = new Promise<void>((resolve, reject) => {
      settleSave = (error): void => (error ? reject(error) : resolve());
    });
    jest
      .spyOn(route, 'initializeWorktreeModeInDaemon')
      .mockImplementation(async (workspaceId, _entryId, mode) => {
        if (workspaceId !== SLOW) return mode;
        recorded.push(`seed ${mode}`);
        markStarted();
        await answer;
        recorded.push('seed settled');
        return mode;
      });
    jest
      .spyOn(route, 'saveWorktreeModeInDaemon')
      .mockImplementation((_workspaceId, _entryId, mode) => {
        recorded.push(`save ${mode}`);
        return Promise.resolve();
      });
    warned = new Promise((resolve) => {
      jest
        .spyOn(logging, 'logMainProcessWarn')
        .mockImplementation((message, context) => {
          if (
            message === 'Failed to seed cowork Work Entry panel layout mode' &&
            JSON.stringify(context).includes(SAVE_FAILED)
          )
            resolve(context);
        });
    });
  });

  afterEach(async () => {
    settleSave();
    const { panelLayoutModePersistenceStore } =
      await import('../../panels/layout-mode-persistence');
    panelLayoutModePersistenceStore.resetForTests();
    jest.restoreAllMocks();
    await rm(join(dataRoot, 'preferences.json'), { force: true });
  });

  async function createWithoutWaiting(title: string): Promise<{
    id: string;
    createdAt: string;
  }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<'waited for the mode save'>((resolve) => {
      timer = setTimeout(() => resolve('waited for the mode save'), 3_000);
    });
    const outcome = await Promise.race([
      createWorkEntry(SLOW, { title }),
      waited,
    ]);
    clearTimeout(timer);
    if (typeof outcome === 'string') throw new Error(`The create ${outcome}.`);
    return outcome.entry;
  }

  test('creates and lists tasks while the mode save never settles', async () => {
    const first = await createWithoutWaiting('First');
    await saveStarted;
    const second = await createWithoutWaiting('Second');

    await expect(listWorkEntryIds(SLOW)).resolves.toEqual([
      second.id,
      first.id,
    ]);
    expect(calls).not.toContain('seed settled');
  });

  test('still saves the mode, and before a mode chosen after the create', async () => {
    const { panelLayoutModePersistenceStore } =
      await import('../../panels/layout-mode-persistence');
    const { id } = await createWithoutWaiting('Slow save');
    const chosen = panelLayoutModePersistenceStore.save(SLOW, id, 'advanced');
    await saveStarted;
    expect(calls).toEqual(['seed minimal']);

    settleSave();
    await chosen;
    expect(calls).toEqual(['seed minimal', 'seed settled', 'save advanced']);
  });

  test('logs a late failure and keeps the mode for the service to save later', async () => {
    const { CanopyOperationError } = await import('@canopy/core-runtime');
    const { id, createdAt } = await createWithoutWaiting('Failed save');
    await saveStarted;

    settleSave(
      new CanopyOperationError({
        kind: 'unavailable',
        message: SAVE_FAILED,
        retry: { kind: 'same_request' },
      }),
    );
    await expect(warned).resolves.toEqual({
      workspaceId: SLOW,
      entryId: id,
      error: SAVE_FAILED,
    });
    const outbox: unknown = JSON.parse(
      await readFile(join(dataRoot, 'panel-layout-mode-outbox.json'), 'utf8'),
    );
    const kept: unknown = expect.arrayContaining([
      { projectId: SLOW, worktreeId: id, mode: 'minimal', createdAt },
    ]);
    expect(outbox).toMatchObject({ pending: kept });
  });
});

describe('Electron daemon owner takeover (CAN-6986)', () => {
  const mockIsSpawnedDaemon = jest.fn<Promise<boolean>, [AbortSignal]>();
  const mockOwnerConnect = jest.fn<Promise<unknown>, [unknown]>();
  const mockSend = jest.fn<Promise<void>, [string]>();
  const mockClaimInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
  const mockClaimOffered = jest.fn<boolean, []>();
  const mockClaimClose = jest.fn<Promise<void>, []>();
  const mockConnectClaim = jest.fn<Promise<unknown>, [unknown]>();
  let mockOtherCopy = 0;
  const mockHost = {
    authorityId: 'authority-1',
    launch: {
      dataRootHash: 'a'.repeat(64),
      ports: {
        descriptor: {},
        supervisor: {
          inspectProcess: (): Promise<unknown> =>
            Promise.resolve({ startIdentity: `copy-${mockOtherCopy}` }),
        },
      },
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
  let mockLeasedSession: { client: unknown } | undefined;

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
          get: async (): Promise<unknown> => {
            if (mockLeasedSession) return mockLeasedSession;
            const session = {
              client: await options.attach(new AbortController().signal),
            };
            mockLeasedSession = session;
            return session;
          },
          dispose: (): Promise<void> => {
            mockLeasedSession = undefined;
            return Promise.resolve();
          },
        }),
      }));
      owner = jest.requireActual<typeof DaemonOwner>(
        '../../canopy-runtime/electron-daemon-owner',
      );
      ({ CanopyClientError } = await import('@canopy/core-client'));
      ({ CORE_RUNTIME_CLAIM_OWNER_CODES: CLAIM_CODES } =
        await import('@canopy/protocol/canopy-core'));
    });
    for (const name of ISOLATED) forgetDoMock(jest, name);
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
    mockLeasedSession = undefined;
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

  it('counts a takeover once, and no refused one (CAN-9910)', async () => {
    const before = owner.daemonOwnerClaims();
    mockIsSpawnedDaemon.mockResolvedValue(false);
    mockClaimInstruction.mockRejectedValueOnce(
      refusal(CLAIM_CODES.peerRefused, 'never'),
    );
    await expect(owner.getDaemonPipelineOwnerClient()).rejects.toBeInstanceOf(
      CanopyClientError,
    );
    expect(owner.daemonOwnerClaims()).toBe(before);
    mockIsSpawnedDaemon
      .mockReset()
      .mockResolvedValueOnce(false)
      .mockResolvedValue(true);
    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
    expect(owner.daemonOwnerClaims()).toBe(before + 1);
  });

  function ownerAlive(ownerPid?: number): Error {
    return new CanopyClientError({
      kind: 'unavailable',
      code: CLAIM_CODES.ownerAlive,
      message: 'Refused.',
      ...(ownerPid !== undefined && { details: { ownerPid } }),
      retry: { kind: 'same_request', delayMs: 2000 },
    });
  }

  it('names the other copy that owns the daemon only while the daemon just said so (CAN-9910)', async () => {
    mockIsSpawnedDaemon.mockResolvedValue(false);
    for (const [answer, other] of [
      [ownerAlive(process.ppid), { pid: process.ppid }],
      [ownerAlive(), { pid: null }],
      [ownerAlive(process.pid), undefined],
      [ownerAlive(process.ppid), { pid: process.ppid }],
      [refusal(CLAIM_CODES.ownerUnknown, 'same_request'), undefined],
      [ownerAlive(process.ppid), { pid: process.ppid }],
    ] as const) {
      const asked = performance.now();
      mockOtherCopy += 1;
      mockClaimInstruction.mockRejectedValue(answer);
      await expect(owner.getDaemonPipelineOwnerClient()).rejects.toBeInstanceOf(
        CanopyClientError,
      );
      if (other) expect(owner.otherDaemonOwner(asked)).toMatchObject(other);
      else expect(owner.otherDaemonOwner(asked)).toBeUndefined();
    }
    expect(owner.otherDaemonOwner(performance.now() + 60_000)).toBeUndefined();
    mockOtherCopy += 1;
    mockIsSpawnedDaemon.mockReset();
    mockIsSpawnedDaemon.mockResolvedValueOnce(false).mockResolvedValue(true);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    await owner.getDaemonPipelineOwnerClient();
    expect(owner.otherDaemonOwner(0)).toBeUndefined();
  });

  it('claims a daemon back that another copy took while this app was disconnected, once that copy is gone (CAN-9910)', async () => {
    const refused = new CanopyClientError({
      kind: 'unauthenticated',
      message: 'The owner proof was refused.',
      retry: { kind: 'never' },
    });
    mockIsSpawnedDaemon.mockResolvedValue(true);
    mockOwnerConnect.mockReset().mockRejectedValue(refused);
    mockClaimInstruction.mockRejectedValue(ownerAlive(process.ppid));
    const asked = performance.now();
    await expect(owner.getDaemonPipelineOwnerClient()).rejects.toBe(refused);
    expect(owner.isDaemonOwnerRefusedForGood(refused)).toBe(true);
    expect(mockClaimInstruction).toHaveBeenCalledTimes(1);
    expect(mockSleeps).toEqual([]);
    expect(owner.otherDaemonOwner(asked)).toMatchObject({ pid: process.ppid });

    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 3 });
    const held = await owner
      .getDaemonPipelineOwnerClient()
      .catch((thrown: unknown) => thrown);
    expect(held).toMatchObject({
      payload: {
        message:
          'Another app window still owns the background service. Quit it, then try again.',
      },
    });
    expect(owner.isDaemonOwnerUnavailable(held)).toBe(true);
    expect(mockClaimInstruction).not.toHaveBeenCalled();

    mockOtherCopy += 1;
    mockOwnerConnect
      .mockReset()
      .mockRejectedValueOnce(refused)
      .mockResolvedValue(ownerClient);
    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
      ownerClient,
    );
    expect(mockClaimInstruction).toHaveBeenCalledTimes(1);
    expect(owner.otherDaemonOwner(asked)).toBeUndefined();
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

describe('Electron daemon agent owner settlement (CAN-9909 PR 7a)', () => {
  const activeWakeLocks = new Set<string>();
  const mockWakeLockAcquire = jest.fn<void, [string, string]>();
  const mockWakeLockRelease = jest.fn<void, [string]>();
  const mockResolveAiCreditsRoutingOverride = jest.fn<
    Promise<unknown>,
    unknown[]
  >();
  const mockUnregisterRoutesForSession = jest.fn<void, [string]>();
  const mockHelperRouteResolve = jest.fn<Promise<unknown>, unknown[]>();
  const mockCheckVoicePairing = jest.fn<unknown, unknown[]>();
  const mockApprovalContexts: Record<string, unknown>[] = [];
  const mockApprovalChecks: unknown[] = [];
  const mockApprovalDisposed: string[] = [];
  const mockLogWarn = jest.fn<void, [string, unknown?]>();
  const mockRespond = jest.fn<
    Promise<{
      requestId: string;
      outcome: 'applied' | 'already_settled';
      settledAt: string;
    }>,
    [
      string,
      { requestId: string; result: Protocol.WorkerAgentHostResult },
      unknown,
    ]
  >();

  let onFrame:
    | ((
        frame:
          | { kind: 'item'; item: Protocol.WorkerAgentHostRequestsItem }
          | { kind: 'end' },
      ) => void)
    | undefined;
  let owner: typeof DaemonOwner;
  let clientAbort: AbortController;
  let streamClosed = false;
  let hostRequestsRevision: number | undefined = 2;
  let agentCustody: 'desktop' | 'daemon' | 'shared' | undefined;
  let leaseAbort: AbortController;
  let daemonEpoch: string;
  let openParams: unknown;

  const ISOLATED = [
    '../../canopy-runtime/electron-daemon-access',
    '@canopy/core-client/node',
    '../../canopy-runtime/electron-daemon-connection',
    '../../power/wake-lock-service',
    '../../agents/ai-credits-routing',
    '../../agents/codex-gateway-proxy-service',
    '../../helper-runs/structured-helper-ports',
    '../../approvals/approval-service',
    '../../voice/voice-bridge',
    '../../agents/work-owner',
    '../../agents/user-supplied-credential',
    '../../agents/ai-credits-quota-state',
    '../../auth/provider-auth-state',
    '../../agent-runs/turn-launch-routing',
    '../../ollama/helper-invocation',
  ];

  const waitFor = async (
    predicate: () => boolean,
    label: string,
    timeoutMs = 2_000,
  ): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (predicate()) return;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error(`Timed out waiting for: ${label}`);
  };

  const waitForRespondId = (requestId: string): Promise<void> =>
    waitFor(
      () => mockRespond.mock.calls.some(([, p]) => p.requestId === requestId),
      `respond(${requestId})`,
    );

  beforeEach(async () => {
    activeWakeLocks.clear();
    mockWakeLockAcquire.mockReset().mockImplementation((key) => {
      activeWakeLocks.add(key);
    });
    mockWakeLockRelease.mockReset().mockImplementation((key) => {
      activeWakeLocks.delete(key);
    });
    mockResolveAiCreditsRoutingOverride.mockReset();
    mockUnregisterRoutesForSession.mockReset();
    mockHelperRouteResolve.mockReset();
    mockCheckVoicePairing.mockReset();
    mockApprovalContexts.length = 0;
    mockApprovalChecks.length = 0;
    mockApprovalDisposed.length = 0;
    mockLogWarn.mockReset();
    mockRespond.mockReset().mockImplementation((_op, params) =>
      Promise.resolve({
        requestId: params.requestId,
        outcome: 'applied',
        settledAt: new Date().toISOString(),
      }),
    );
    onFrame = undefined;
    streamClosed = false;
    hostRequestsRevision = 2;
    agentCustody = undefined;
    daemonEpoch = 'first';
    leaseAbort = new AbortController();
    openParams = undefined;
    mockAppIsPackaged = true;
    clientAbort = new AbortController();

    const fakeOwnerClient = {
      signal: clientAbort.signal,
      get runtime(): { agentCustody?: string } {
        return agentCustody === undefined ? {} : { agentCustody };
      },
      get manifest(): { schemaRevisions: ReadonlyMap<string, number> } {
        return {
          schemaRevisions: new Map(
            hostRequestsRevision === undefined
              ? []
              : [['worker.agent.hostRequests', hostRequestsRevision]],
          ),
        };
      },
      close: (): Promise<void> => Promise.resolve(),
      openStream: jest.fn(
        (
          name: string,
          params: unknown,
          options: { onFrame: typeof onFrame },
        ): Promise<{ close: () => void; frames?: never[] }> => {
          if (name === 'worker.agent.session.events')
            return Promise.resolve({
              frames: [],
              close: (): void => undefined,
            });
          openParams = params;
          onFrame = options.onFrame;
          return Promise.resolve({
            close: (): void => {
              streamClosed = true;
            },
          });
        },
      ),
      instruction: (
        op: string,
        params: { requestId: string; result: Protocol.WorkerAgentHostResult },
        options: unknown,
      ): Promise<{
        requestId: string;
        outcome: 'applied' | 'already_settled';
        settledAt: string;
      }> => mockRespond(op, params, options),
    };

    const mockHost = {
      authorityId: 'authority-7a',
      launch: {
        dataRootHash: 'c'.repeat(64),
        ports: { descriptor: {}, supervisor: {} },
      },
      owner: {
        isSpawnedDaemon: (): Promise<boolean> => Promise.resolve(true),
        hasSpawned: (): boolean => true,
        connect: (): Promise<unknown> =>
          Promise.resolve({
            ...fakeOwnerClient,
            signal: clientAbort.signal,
            identity: { runtimeId: 'daemon', daemonEpoch },
          }),
      },
    };
    mockCurrentDaemonHost = mockHost;

    await jest.isolateModulesAsync(() => {
      jest.doMock('../../canopy-runtime/electron-daemon-access', () => ({
        getElectronDaemonHost: (): Promise<unknown> =>
          Promise.resolve(mockCurrentDaemonHost),
        peekElectronDaemonHost: (): unknown => mockCurrentDaemonHost,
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
            signal: leaseAbort.signal,
            client: await options.attach(new AbortController().signal),
          }),
          dispose: (): Promise<void> => Promise.resolve(),
        }),
      }));
      jest
        .spyOn(
          jest.requireActual<typeof MainProcessLogging>(
            '../main-process-logging',
          ),
          'logMainProcessWarn',
        )
        .mockImplementation(mockLogWarn);
      jest.doMock('../../power/wake-lock-service', () => ({
        getWakeLockService: (): {
          acquire: typeof mockWakeLockAcquire;
          release: typeof mockWakeLockRelease;
        } => ({
          acquire: mockWakeLockAcquire,
          release: mockWakeLockRelease,
        }),
      }));
      jest.doMock('../../agents/ai-credits-routing', () => ({
        resolveAiCreditsRoutingOverride: (
          ...args: unknown[]
        ): Promise<unknown> => mockResolveAiCreditsRoutingOverride(...args),
        subscribeAiCreditsRoutingModeChanges: (): (() => void) => () =>
          undefined,
      }));
      jest.doMock('../../agents/codex-gateway-proxy-service', () => ({
        getCodexGatewayProxyService: (): {
          unregisterRoutesForSession: typeof mockUnregisterRoutesForSession;
        } => ({
          unregisterRoutesForSession: mockUnregisterRoutesForSession,
        }),
      }));
      jest.doMock('../../approvals/approval-service', () => ({
        createApprovalSession: (ctx: Record<string, unknown>): unknown => {
          mockApprovalContexts.push(ctx);
          return {
            check: (check: { kind: string }): Promise<unknown> => {
              mockApprovalChecks.push(check);
              return Promise.resolve(
                check.kind === 'command'
                  ? {
                      decision: 'deny',
                      message: 'Denied by a saved rule.',
                      stopTurn: true,
                    }
                  : { decision: 'allow' },
              );
            },
            dispose: (): void => {
              mockApprovalDisposed.push(String(ctx.sessionKey));
            },
          };
        },
      }));
      jest.doMock('../../voice/voice-bridge', () => ({
        checkVoicePairing: (...args: unknown[]): unknown =>
          mockCheckVoicePairing(...args),
      }));
      jest.doMock('../../helper-runs/structured-helper-ports', () => ({
        createDesktopStructuredHelperPorts: (): unknown => ({
          routes: {
            resolve: (...args: unknown[]): Promise<unknown> =>
              mockHelperRouteResolve(...args),
          },
        }),
      }));
      owner = jest.requireActual<typeof DaemonOwner>(
        '../../canopy-runtime/electron-daemon-owner',
      );
      return Promise.resolve();
    });
  });

  afterEach(async () => {
    await owner.disposeDaemonPipelineOwner();
    for (const name of ISOLATED) forgetDoMock(jest, name);
  });

  it('CAN-9912 binds a Cursor login refusal to its desktop observation', async () => {
    hostRequestsRevision = 48;
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    const ask = async (
      requestId: string,
      feedback: Protocol.WorkerAgentCursorFeedback,
    ): Promise<Protocol.WorkerAgentHostResult | undefined> => {
      onFrame?.({
        kind: 'item',
        item: {
          requestId,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request: { kind: 'owner.cursor.feedback', feedback },
        },
      });
      await waitForRespondId(requestId);
      return mockRespond.mock.calls.find(
        ([, params]) => params.requestId === requestId,
      )?.[1].result;
    };
    const observed = await ask('cursor-start', { action: 'observe' });
    if (observed?.status !== 'cursor.feedback' || !observed.observation)
      throw new Error('No Cursor sign-in observation.');
    const { observation } = observed;
    const stale = { ...observation, generation: observation.generation + 1 };
    await expect(
      ask('cursor-stale', { action: 'refused', observation: stale }),
    ).resolves.toEqual({ status: 'cursor.feedback' });
    const next = await ask('cursor-next', { action: 'observe' });
    expect(next).toMatchObject({
      status: 'cursor.feedback',
      observation: { ...observation, sequence: observation.sequence + 1 },
    });
  });

  it('answers unavailable with no env for proxy, gateway and AI Credits helper routes, and still resolves a native route', async () => {
    const LOOPBACK = 'http://127.0.0.1:41234/proxy';
    const releases: string[] = [];
    const lease = (
      name: string,
      fields: Record<string, unknown>,
    ): Record<string, unknown> => ({
      harness: 'claude',
      providerType: 'claude',
      source: 'claude-managed',
      sdkModel: 'claude-haiku',
      release: (): void => {
        releases.push(name);
      },
      ...fields,
    });
    const leases: Record<string, Record<string, unknown>> = {
      'proxy-model': lease('proxy', {
        envOverride: { ANTHROPIC_BASE_URL: LOOPBACK },
        aiCreditsRouted: false,
        accountProxyRouted: true,
      }),
      'gateway-model': lease('gateway', {
        envOverride: { ANTHROPIC_BASE_URL: LOOPBACK },
        aiCreditsRouted: true,
        modelGatewayRouted: true,
      }),
      'credits-model': lease('credits', {
        envOverride: { ANTHROPIC_BASE_URL: LOOPBACK },
        aiCreditsRouted: true,
      }),
      'native-model': lease('native', {
        source: 'claude-subscription',
        envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
        aiCreditsRouted: false,
      }),
    };
    mockHelperRouteResolve.mockImplementation((request) =>
      Promise.resolve(leases[(request as { model: string }).model]),
    );
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    expect(openParams).toEqual({ proxyFreeHelperRoutes: true });
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const resolve = async (
      requestId: string,
      model: string,
    ): Promise<Protocol.WorkerAgentHostResult | undefined> => {
      onFrame?.({
        kind: 'item',
        item: {
          requestId,
          deadlineAt,
          request: {
            kind: 'helper.route.resolve',
            model,
            routing: { onDeviceOnly: false, personalGatewaySwap: false },
          },
        },
      });
      await waitForRespondId(requestId);
      return mockRespond.mock.calls.find(
        ([, params]) => params.requestId === requestId,
      )?.[1].result;
    };

    expect(await resolve('req-route-proxy', 'proxy-model')).toEqual({
      status: 'unavailable',
      reason: 'accountProxyRouted',
    });
    expect(await resolve('req-route-gateway', 'gateway-model')).toEqual({
      status: 'unavailable',
      reason: 'modelGatewayRouted',
    });
    expect(await resolve('req-route-credits', 'credits-model')).toEqual({
      status: 'unavailable',
      reason: 'aiCreditsRouted',
    });
    expect(releases).toEqual(['proxy', 'gateway', 'credits']);

    const native = await resolve('req-route-native', 'native-model');
    expect(native).toEqual({
      status: 'route',
      route: {
        leaseId: expect.any(String) as string,
        harness: 'claude',
        providerType: 'claude',
        source: 'claude-subscription',
        sdkModel: 'claude-haiku',
        envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:11434' },
        aiCreditsRouted: false,
      },
    });
    expect(releases).toEqual(['proxy', 'gateway', 'credits']);
    expect(JSON.stringify(mockRespond.mock.calls)).not.toContain(LOOPBACK);

    const leaseId =
      native?.status === 'route' ? native.route.leaseId : 'missing';
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-route-native-release',
        deadlineAt,
        request: { kind: 'helper.route.release', leaseId },
      },
    });
    await waitForRespondId('req-route-native-release');
    expect(releases).toEqual(['proxy', 'gateway', 'credits', 'native']);
  });

  it.each([
    [WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION - 1, false],
    [WORKER_AGENT_HOST_REQUEST_BOT_AGENTS_REVISION, true],
  ] as const)(
    "takes a Bot's tools for every agent from a revision %i worker: %s (CAN-9905)",
    async (revision, offered) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toHaveProperty('turnModelGateways', true);
      if (offered) expect(openParams).toHaveProperty('botAgents', true);
      else expect(openParams).not.toHaveProperty('botAgents');
    },
  );

  it.each([
    [25, false],
    [26, true],
  ] as const)(
    'offers model gateway checks to a revision %i worker only from revision 26 (CAN-9905)',
    async (revision, offered) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toHaveProperty('botTools', true);
      if (offered) expect(openParams).toHaveProperty('turnModelGateways', true);
      else expect(openParams).not.toHaveProperty('turnModelGateways');
    },
  );

  it.each([
    [5, false],
    [6, false],
    [7, true],
  ] as const)(
    'offers voice pairing checks to a revision %i worker only from revision 7 (CAN-9909)',
    async (revision, offered) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toEqual({
        proxyFreeHelperRoutes: true,
        claudeWorkerToolApprovals: true,
        turnCredentialAttestations: true,
        modelDefaults: true,
        ...(revision >= 6 && { claudeTerminalHooks: true }),
        ...(offered && {
          voicePairing: true,
          promptSuggestions: true,
          modelDefaultsAnyProvider: true,
        }),
      });
    },
  );

  it.each([
    [12, false],
    [13, false],
    [14, false],
    [39, false],
    [40, false],
    [41, true],
  ] as const)(
    'names a device as still paired to a revision %i worker only from revision 41 (CAN-9908)',
    async (revision, device) => {
      hostRequestsRevision = revision;
      const bridge = {
        controllerDeviceId: 'phone-1',
        bridgeId: 7,
        ownerInstance: 'bdfff8d5-029c-45e0-8a8b-7586ef35c1c7',
      };
      const result = {
        status: 'voice.pairing',
        paired: false,
        reason: 'revoked',
      };
      mockCheckVoicePairing.mockReturnValue(result);
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      onFrame?.({
        kind: 'item',
        item: {
          requestId: 'req-pairing',
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request: { kind: 'owner.voice.pairing', bridge },
        },
      });
      await waitForRespondId('req-pairing');
      expect(mockCheckVoicePairing.mock.calls).toEqual([
        [bridge, { fullWindow: undefined, device }],
      ]);
      expect(mockRespond.mock.calls.at(-1)?.[1].result).toEqual(result);
    },
  );

  it("answers a failed look-up of a chat's skills without the error's own text (CAN-9909)", async () => {
    const lookUp = '../../canopy-runtime/daemon-turn-capabilities';
    jest.doMock(lookUp, () => {
      throw new Error("Cannot find module '/private/app/x.js'");
    });
    try {
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      onFrame?.({
        kind: 'item',
        item: {
          requestId: 'req-skills',
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request: {
            kind: 'owner.turn.capabilities',
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            chatId: 'chat-1',
            provider: 'claude',
            inheritsProjectDefaults: true,
          },
        },
      });
      await waitForRespondId('req-skills');
    } finally {
      forgetDoMock(jest, lookUp);
    }
    expect(mockRespond.mock.calls.at(-1)?.[1].result).toEqual({
      status: 'failure',
      message: "The app couldn't check this chat's skills and plugins.",
    });
  });

  it.each([
    [
      'a quoted path with spaces',
      "ENOENT: no such file or directory, open '/Users/ada/Secret Project/plan notes.md'",
      "ENOENT: no such file or directory, open '<path>",
    ],
    [
      'a bare path with spaces',
      'EACCES: permission denied, /home/ada/Secret Project/plan notes.md',
      'EACCES: permission denied, <path>',
    ],
    [
      'a home folder with a space and no file',
      'Not a folder: /Users/Ada Secret Project',
      'Not a folder: <path>',
    ],
    [
      'a path outside the home folder',
      'Not a folder: /Volumes/Work/Secret Project/plan notes.md',
      'Not a folder: <path>',
    ],
    [
      'a Windows path',
      'Not a folder: D:\\Work\\Secret Project\\plan notes.md',
      'Not a folder: <path>',
    ],
    [
      'a file address',
      'Not a folder: file:///Work/Secret%20Project/plan%20notes.md',
      'Not a folder: <path>',
    ],
  ])(
    'logs a failed look-up of skills without the token, the email address or any part of %s (CAN-9909)',
    async (_name, message, logged) => {
      const TOKEN = `ghp_${'a1'.repeat(18)}`;
      const EMAIL = 'ada.person@example.com';
      const lookUp = '../../canopy-runtime/daemon-turn-capabilities';
      jest.doMock(lookUp, () => {
        throw new Error(
          `${EMAIL} sent ${TOKEN}: ${message} for ${EMAIL} with ${TOKEN}`,
        );
      });
      try {
        await owner.ensureDaemonAgentOwnerSettlement(() => true);
        onFrame?.({
          kind: 'item',
          item: {
            requestId: 'req-skills-log',
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              kind: 'owner.turn.capabilities',
              projectId: 'project-1',
              worktreeId: 'worktree-1',
              chatId: 'chat-1',
              provider: 'claude',
              inheritsProjectDefaults: true,
            },
          },
        });
        await waitForRespondId('req-skills-log');
      } finally {
        forgetDoMock(jest, lookUp);
      }
      expect(
        mockLogWarn.mock.calls.filter(([line]) =>
          line.includes('Skills and plugins were not checked'),
        ),
      ).toEqual([
        [
          '[agent-owner] Skills and plugins were not checked',
          {
            error: 'Error',
            message: `<redacted-email> sent <redacted-token>: ${logged}`,
          },
        ],
      ]);
      const everything = JSON.stringify(mockLogWarn.mock.calls);
      for (const secret of [
        TOKEN,
        EMAIL,
        'ada',
        'Ada',
        'Secret',
        'Project',
        'notes',
      ])
        expect(everything).not.toContain(secret);
    },
  );

  it('answers Claude worker tool approvals on an unattended shared approval session and denies unknown or dropped sessions', async () => {
    hostRequestsRevision = 3;
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    expect(openParams).toEqual({
      proxyFreeHelperRoutes: true,
      claudeWorkerToolApprovals: true,
    });
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();
    const send = async (
      requestId: string,
      request: Protocol.WorkerAgentHostRequest['request'],
    ): Promise<Protocol.WorkerAgentHostResult | undefined> => {
      onFrame?.({ kind: 'item', item: { requestId, deadlineAt, request } });
      await waitForRespondId(requestId);
      return mockRespond.mock.calls.find(
        ([, params]) => params.requestId === requestId,
      )?.[1].result;
    };
    const cwd = join(dataRoot, 'worker-cwd');
    const check = (
      workerSessionId: string,
      toolName: string,
      toolInput: Protocol.CanopyJsonValue,
    ): Protocol.WorkerAgentHostRequest['request'] => ({
      kind: 'claudeWorker.approval.check',
      workerSessionId,
      toolName,
      toolInput,
      toolUseId: `toolu-${toolName}`,
    });

    expect(
      await send('req-early', check('w-1', 'Read', { file_path: 'a' })),
    ).toEqual({
      status: 'claudeWorker.approval.decision',
      decision: 'deny',
      message: 'Approval session is unavailable.',
    });
    expect(mockApprovalContexts).toEqual([]);

    expect(
      await send('req-open', {
        kind: 'claudeWorker.approval.open',
        workerSessionId: 'w-1',
        workspaceId: 'project-1',
        worktreeId: 'worktree-1',
        cwd,
        mode: 'ask',
        planMode: false,
        allowances: ['toolSearch', 'reportStructuredResult'],
      }),
    ).toEqual({ status: 'claudeWorker.approval.opened' });
    expect(mockApprovalContexts).toHaveLength(1);
    expect(mockApprovalContexts[0]).toMatchObject({
      sessionKey: 'daemon-claude-worker:w-1',
      projectId: 'project-1',
      worktreeId: 'worktree-1',
      chatId: 'daemon-claude-worker:w-1',
      chatTurn: false,
      provider: 'claude',
      workspaceRoot: cwd,
      mode: 'ask',
      trackChatTurn: false,
    });
    const ctx = mockApprovalContexts[0] as {
      getWindow: () => unknown;
      sessionRules: { behavior: string; target: unknown }[];
    };
    expect(ctx.getWindow()).toBeNull();
    expect(
      ctx.sessionRules.map(({ behavior, target }) => ({ behavior, target })),
    ).toEqual([
      { behavior: 'allow', target: { kind: 'tool', toolName: 'ToolSearch' } },
      {
        behavior: 'allow',
        target: {
          kind: 'mcp',
          server: expect.any(String) as string,
          tool: 'ReportStructuredResult',
        },
      },
    ]);
    expect(
      await send('req-open-again', {
        kind: 'claudeWorker.approval.open',
        workerSessionId: 'w-1',
        cwd,
        mode: 'full-access',
        planMode: false,
        allowances: [],
      }),
    ).toEqual({
      status: 'failure',
      message: 'This Claude worker approval session is already open.',
    });
    expect(mockApprovalContexts).toHaveLength(1);

    expect(
      await send(
        'req-read',
        check('w-1', 'Read', { file_path: join(cwd, 'a') }),
      ),
    ).toEqual({ status: 'claudeWorker.approval.decision', decision: 'allow' });
    expect(
      await send('req-bash', check('w-1', 'Bash', { command: 'rm -rf /' })),
    ).toEqual({
      status: 'claudeWorker.approval.decision',
      decision: 'deny',
      message: 'Denied by a saved rule.',
      stopTurn: true,
    });
    const checksBefore = mockApprovalChecks.length;
    expect(
      await send('req-bad', check('w-1', 'Read', 'not-an-object')),
    ).toEqual({
      status: 'claudeWorker.approval.decision',
      decision: 'deny',
      message: 'Invalid tool name or input.',
    });
    expect(mockApprovalChecks).toHaveLength(checksBefore);

    expect(
      await send('req-close', {
        kind: 'claudeWorker.approval.close',
        workerSessionId: 'w-1',
      }),
    ).toEqual({ status: 'claudeWorker.approval.closed' });
    expect(mockApprovalDisposed).toEqual(['daemon-claude-worker:w-1']);
    expect(
      await send('req-after-close', check('w-1', 'Read', { file_path: 'a' })),
    ).toMatchObject({ decision: 'deny' });

    mockRespond.mockImplementationOnce(() =>
      Promise.reject(new Error('connection lost')),
    );
    const lostOpen: Protocol.WorkerAgentHostRequest['request'] = {
      kind: 'claudeWorker.approval.open',
      workerSessionId: 'w-lost',
      cwd,
      mode: 'ask',
      planMode: false,
      allowances: [],
    };
    onFrame?.({
      kind: 'item',
      item: { requestId: 'req-open-lost', deadlineAt, request: lostOpen },
    });
    await waitFor(
      () => mockApprovalDisposed.includes('daemon-claude-worker:w-lost'),
      'unacknowledged open released',
    );
    expect(await send('req-open-lost-again', lostOpen)).toEqual({
      status: 'claudeWorker.approval.opened',
    });
    expect(
      await send('req-close-lost', {
        kind: 'claudeWorker.approval.close',
        workerSessionId: 'w-lost',
      }),
    ).toEqual({ status: 'claudeWorker.approval.closed' });

    await send('req-open-2', {
      kind: 'claudeWorker.approval.open',
      workerSessionId: 'w-2',
      cwd,
      mode: 'auto',
      planMode: true,
      allowances: [],
    });
    expect(mockApprovalContexts.at(-1)).toMatchObject({
      projectId: 'workers',
      worktreeId: 'workers',
      chatId: 'daemon-claude-worker:w-2',
      mode: 'auto',
    });
    onFrame?.({ kind: 'end' });
    expect(mockApprovalDisposed).toEqual([
      'daemon-claude-worker:w-1',
      'daemon-claude-worker:w-lost',
      'daemon-claude-worker:w-lost',
      'daemon-claude-worker:w-2',
    ]);
    expect(streamClosed).toBe(true);
    expect(JSON.stringify(mockRespond.mock.calls)).not.toContain('rm -rf');
  });

  it('opens no agent request channel on a daemon in daemon custody, says so, and refuses a helper with its reason (CAN-10760)', async () => {
    const seen: boolean[] = [];
    const stop = owner.onDaemonSelfCustodyChanged((self) => seen.push(self));
    agentCustody = 'daemon';
    await expect(
      owner.ensureDaemonAgentOwnerSettlement(() => true),
    ).resolves.toBeUndefined();
    expect(onFrame).toBeUndefined();
    expect(openParams).toBeUndefined();
    expect(seen).toEqual([false, true]);
    await expect(
      owner.ensureDaemonAgentOwnerSettlement(() => true, { forHelper: true }),
    ).rejects.toMatchObject({
      name: 'DaemonSelfCustodyHelperError',
      message: expect.stringContaining(
        'while the background service runs on its own',
      ) as string,
    });
    await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBeDefined();
    stop();
  });

  it('clears only the current custody notice and resets dismissal on a different daemon', async () => {
    const { createElectronDaemonHealth } = jest.requireActual<
      typeof DaemonHealth
    >('../../canopy-runtime/electron-daemon-health');
    const health = createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    const stop = owner.onDaemonSelfCustodyChanged((own, id) =>
      health.noteOwnLogin(own, id, 'daemon', 'linux'),
    );
    const { JSDOM } = await import('jsdom');
    const dom = new JSDOM('<div id="root"></div>');
    const globals = {
      window: dom.window,
      document: dom.window.document,
      HTMLElement: dom.window.HTMLElement,
    };
    const saved = Object.keys(globals).map(
      (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
    );
    for (const [key, value] of Object.entries(globals))
      Object.defineProperty(globalThis, key, { configurable: true, value });
    try {
      const { createRoot } = await import('react-dom/client');
      const { flushSync } = await import('react-dom');
      const container = dom.window.document.getElementById('root');
      if (!container) throw new Error('Missing container');
      const root = createRoot(container);
      const show = (): void => {
        const status = readRemoteBackgroundService(health.getStatus());
        flushSync(() =>
          root.render(
            createElement(BackgroundServiceNotice, status ? { status } : {}),
          ),
        );
      };
      const dismiss = (): HTMLButtonElement | null =>
        container.querySelector(
          'button[aria-label="Dismiss Claude login notice"]',
        );
      try {
        agentCustody = 'daemon';
        await owner.getDaemonOwnerSession();
        const first = health.getStatus().chatNoticeId;
        expect(first).toBeDefined();
        show();
        expect(dismiss()).not.toBeNull();
        flushSync(() => dismiss()?.click());
        expect(dismiss()).toBeNull();
        const oldLease = leaseAbort;
        clientAbort.abort();
        expect(health.getStatus().ownLogin).toBeUndefined();
        show();
        clientAbort = new AbortController();
        leaseAbort = new AbortController();
        await owner.getDaemonOwnerSession();
        expect(health.getStatus().chatNoticeId).toBe(first);
        show();
        expect(dismiss()).toBeNull();
        clientAbort.abort();
        clientAbort = new AbortController();
        leaseAbort = new AbortController();
        daemonEpoch = 'second';
        await owner.getDaemonOwnerSession();
        expect(health.getStatus().chatNoticeId).not.toBe(first);
        oldLease.abort();
        show();
        expect(dismiss()).not.toBeNull();
        leaseAbort.abort();
        expect(health.getStatus().ownLogin).toBeUndefined();
        leaseAbort = new AbortController();
        await owner.getDaemonOwnerSession();
        expect(health.getStatus().ownLogin).toBe(true);
        agentCustody = 'desktop';
        await owner.getDaemonOwnerSession();
        show();
        expect(dismiss()).toBeNull();
      } finally {
        flushSync(() => root.unmount());
        for (let turn = 0; turn < 3; turn++)
          await new Promise((resolve) => setImmediate(resolve));
      }
    } finally {
      stop();
      for (const [key, descriptor] of saved) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else Reflect.deleteProperty(globalThis, key);
      }
      dom.window.close();
    }
  });

  it("tells the person whose login a claimed service's chats use, here and on a paired device (CAN-10760)", () => {
    const { createElectronDaemonHealth } = jest.requireActual<
      typeof DaemonHealth
    >('../../canopy-runtime/electron-daemon-health');
    const health = createElectronDaemonHealth({
      warn: () => undefined,
      info: () => undefined,
    });
    const statuses: unknown[] = [];
    health.onStatusChanged((status) => statuses.push(status));
    const shown = (onRetry?: () => Promise<void>): string =>
      renderToStaticMarkup(
        createElement(BackgroundServiceNotice, {
          status: health.getStatus(),
          ...(onRetry && { onRetry }),
        }),
      );
    expect(shown()).not.toContain('own-login-notice');
    const route = selectAgentHostRoute(
      AGENT_HOST_NAMESPACES.map((id) => ({
        id,
        transitionOwner: 'daemon' as const,
        currentWriters: ['daemon' as const],
        schemaVersion: 1,
        backupPolicy: 'none' as const,
      })),
    );
    expect(route).toBe('daemon');
    health.noteOwnLogin(true, undefined, route, 'linux');
    health.noteOwnLogin(true, undefined, route, 'linux');
    expect(statuses).toHaveLength(1);
    expect(health.getStatus()).toMatchObject({ state: 'ok', ownLogin: true });
    expect(health.isLatched()).toBe(false);
    expect(shown(() => Promise.resolve())).toContain(
      'Claude login on this computer',
    );
    expect(shown()).toContain('Claude login on that computer');
    expect(readRemoteBackgroundService(health.getStatus())).toMatchObject({
      ownLogin: true,
    });
    expect(
      readRemoteBackgroundService({ ...health.getStatus(), ownLogin: 'yes' }),
    ).toBeUndefined();
    for (const platform of ['darwin', 'win32'] as const) {
      health.noteOwnLogin(true, undefined, route, platform);
      const paired = readRemoteBackgroundService(health.getStatus());
      expect(paired).toMatchObject({ serviceChatsUnavailable: true });
      if (!paired) throw new Error('Missing paired status');
      const local = shown(() => Promise.resolve());
      const remote = renderToStaticMarkup(
        createElement(BackgroundServiceNotice, { status: paired }),
      );
      expect(local).toContain('on this computer');
      expect(remote).toContain('on the paired computer');
      for (const markup of [local, remote]) {
        expect(markup).toContain('Claude chats are unavailable');
        expect(markup).not.toContain('Claude login');
      }
    }
    health.noteOwnLogin(true, undefined, 'in_process');
    expect(shown(() => Promise.resolve())).not.toContain('own-login-notice');
    expect(readRemoteBackgroundService(health.getStatus())).toBeUndefined();
    health.noteOwnLogin(false);
    expect(health.getStatus()).not.toHaveProperty('ownLogin');
    expect(shown()).not.toContain('own-login-notice');
  });

  it.each([
    ['none', undefined],
    ['desktop', 'desktop'],
    ['shared', 'shared'],
  ] as const)(
    'opens the channel for a daemon that asks the app (reported custody: %s)',
    async (_name, reported) => {
      agentCustody = reported;
      await owner.ensureDaemonAgentOwnerSettlement(() => true, {
        forHelper: true,
      });
      expect(onFrame).toBeDefined();
      expect(openParams).toEqual({ proxyFreeHelperRoutes: true });
      const seen: boolean[] = [];
      owner.onDaemonSelfCustodyChanged((self) => seen.push(self))();
      expect(seen).toEqual([false]);
    },
  );

  it.each([11, 12])(
    'L3-OFF3 negotiates scheduled offers at revision %i',
    async (revision) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(onFrame).toBeDefined();
      expect(openParams).toMatchObject({ botOriginOffers: true });
      if (revision >= 12)
        expect(openParams).toMatchObject({ scheduleOffers: true });
      else expect(openParams).not.toHaveProperty('scheduleOffers');
    },
  );

  it.each([41, 44, 45])(
    'CAN-9908: offers to read the history of steered messages from revision 45 (revision %i)',
    async (revision) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(onFrame).toBeDefined();
      expect(openParams).toMatchObject({ scheduleOffers: true });
      if (revision >= 45)
        expect(openParams).toMatchObject({ inputHistory: true });
      else expect(openParams).not.toHaveProperty('inputHistory');
    },
  );

  it.each([13, 14])(
    'CAN-9909 takes comment notices only from revision 14 (a daemon at %i)',
    async (revision) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toMatchObject({ turnBilling: true });
      if (revision >= 14)
        expect(openParams).toMatchObject({ commentNotices: true });
      else expect(openParams).not.toHaveProperty('commentNotices');
    },
  );

  it.each([
    12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 25, 26, 27, 28, 29, 30, 31, 32,
    33, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52,
    53, 54, 59, 60, 61, 63, 64,
  ])(
    'CAN-9909 tells a daemon that lists request number %i only of what it knows',
    async (revision) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      const flags = [
        'scheduleOffers',
        'turnBilling',
        'commentNotices',
        'interfaceRequests',
        'turnCapabilities',
        'appTools',
        'voiceRoutes',
        'voiceCreditsUntilReset',
        'editorTools',
        'botTools',
        'turnModelGateways',
        'turnMcpServers',
        'agentSecrets',
        'visualRenders',
        'autoDeleteTool',
        'botAgents',
        'baseBranchTool',
        'delegatePayers',
        'delegateItems',
        'turnShellVariables',
        'openCodeSignIn',
        'inputHistory',
        'cursorFeedback',
        'copilotTurns',
        'coworkMcpServers',
        'coworkCopilot',
        'copilotSignIn',
        'unrecordedStarters',
      ];
      const known = [
        12, 13, 14, 15, 16, 19, 20, 21, 22, 25, 26, 28, 28, 29, 29, 30, 32, 36,
        37, 39, 40, 45, 48, 52, 53, 54, 61, 64,
      ].filter((since) => since <= revision);
      expect(
        flags.filter((flag) =>
          Object.entries(openParams ?? {}).some(
            ([name, value]) => name === flag && value === true,
          ),
        ),
      ).toEqual(flags.slice(0, known.length));
      if (revision < 33)
        expect(openParams).not.toHaveProperty('codexSecretsRevision');
      else
        expect(openParams).toHaveProperty(
          'codexSecretsRevision',
          revision >= 50 ? 50 : revision >= 46 ? 46 : 33,
        );
    },
  );

  const NOTICE = { projectId: 'notice-project', worktreeId: 'notice-worktree' };
  const takeNotice = async (
    requestId: string,
    request: Protocol.WorkerAgentHostRequest['request'],
  ): Promise<unknown> => {
    hostRequestsRevision = 14;
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    onFrame?.({
      kind: 'item',
      item: {
        requestId,
        deadlineAt: new Date(Date.now() + 60_000).toISOString(),
        request,
      },
    });
    await waitForRespondId(requestId);
    return mockRespond.mock.calls.find(
      ([, params]) => params.requestId === requestId,
    )?.[1].result;
  };

  it("CAN-9909 sends the windows a file's comments as they are now after a daemon turn's reply, and nothing when they can't be read", async () => {
    const file = {
      kind: 'root',
      rootId: NOTICE.projectId,
      path: 'src/a.ts',
    } as const;
    const document = {
      file,
      revision: 2,
      annotations: [],
      commentThreads: [],
    };
    const query = jest.fn(() => Promise.resolve({ document }));
    const sent = jest
      .spyOn(windowSend, 'sendToAllWindows')
      .mockImplementation(() => undefined);
    const roots = jest
      .spyOn(annotationAdapter, 'readAnnotationFileRoots')
      .mockResolvedValue([
        { id: NOTICE.projectId, absolutePath: join(dataRoot, 'checkout') },
      ]);
    const RUNTIME = '../../canopy-runtime/desktop-runtime';
    jest.doMock(RUNTIME, () => ({
      getActiveDesktopRuntimeIfAccepting: (): unknown => ({ query }),
    }));
    const request = {
      kind: 'owner.interface.fileCommentsChanged',
      ...NOTICE,
      file,
    } as const;
    try {
      await expect(takeNotice('file-1', request)).resolves.toEqual({
        status: 'interface.fileCommentsAnnounced',
      });
      expect(query).toHaveBeenCalledWith(
        'core.annotation.document.get',
        { scope: NOTICE, file },
        {
          caller: expect.objectContaining({
            grants: ['core.annotation.read'],
          }) as unknown,
        },
      );
      const events = [
        [
          IPC_CHANNELS.fileAnnotationsUpdated,
          {
            ...NOTICE,
            document: {
              filePath: join(dataRoot, 'checkout', 'src', 'a.ts'),
              revision: 2,
              annotations: [],
              commentThreads: [],
            },
          },
        ],
      ];
      expect(sent.mock.calls).toEqual(events);
      query.mockRejectedValueOnce(new Error('unreadable'));
      await takeNotice('file-2', request);
      expect(sent.mock.calls).toEqual(events);
    } finally {
      forgetDoMock(jest, RUNTIME);
      roots.mockRestore();
      sent.mockRestore();
    }
  });

  it("CAN-9911 draws a visual's page for a daemon turn through the app's own render operation, and says so when it can't", async () => {
    const page = {
      scope: {},
      mode: 'measure',
      prepared: { html: '<p>Hi</p>' },
      maxHeight: 400,
      widths: [360],
      deadlineMs: 3_000,
    } as const;
    const answer = {
      mode: 'measure',
      status: 'ok',
      heights: [[360, 120]],
    };
    const query = jest.fn(() => Promise.resolve(answer));
    const operations = jest
      .spyOn(activeAgentOperations, 'activeAgentCoreOperations')
      .mockReturnValue({ query, instruction: jest.fn() } as never);
    const request = {
      kind: 'owner.visual.render' as const,
      page: { ...page, widths: [...page.widths] },
    };
    try {
      await expect(takeNotice('visual-1', request)).resolves.toEqual({
        status: 'visual.rendered',
        page: answer,
      });
      expect(operations).toHaveBeenCalledWith('visuals');
      expect(query).toHaveBeenCalledWith(
        'worker.visual.render',
        page,
        expect.objectContaining({
          caller: expect.objectContaining({
            grants: ['worker.visual.render'],
          }) as unknown,
        }),
      );
      query.mockRejectedValueOnce(new Error('No window can draw it.'));
      await expect(takeNotice('visual-2', request)).resolves.toEqual({
        status: 'failure',
        message: 'No window can draw it.',
      });
    } finally {
      operations.mockRestore();
    }
  });

  it("CAN-9909 sends the windows the saved plan once after a daemon turn's reply, and nothing for a plan that is gone", async () => {
    const saved = await createPlanEngine({
      statePath: ({ projectId, worktreeId }) =>
        resolveTrackedPlansFilePath(projectId, worktreeId),
    }).create({
      ...NOTICE,
      source: 'claude',
      title: 'Ship',
      content: 'Ship it',
    });
    const plan = await getTrackedPlan(
      NOTICE.projectId,
      NOTICE.worktreeId,
      saved.id,
    );
    expect(plan).toMatchObject({ id: saved.id });
    const sent = jest
      .spyOn(windowSend, 'sendToAllWindows')
      .mockImplementation(() => undefined);
    try {
      const request = {
        kind: 'owner.interface.planCommentsChanged',
        ...NOTICE,
        planId: saved.id,
      } as const;
      await expect(takeNotice('plan-1', request)).resolves.toEqual({
        status: 'interface.planCommentsAnnounced',
      });
      const events = [
        [
          IPC_CHANNELS.trackedPlansUpdated,
          { ...NOTICE, plan, change: 'upsert' },
        ],
      ];
      expect(sent.mock.calls).toEqual(events);
      await takeNotice('plan-2', { ...request, planId: 'gone' });
      expect(sent.mock.calls).toEqual(events);
    } finally {
      sent.mockRestore();
    }
  });

  it('CAN-6997 attests a "My subscription" chat native while the global AI Credits mode is on, and leases it nothing', async () => {
    const facts = {
      route: 'native_subscription',
      quota: 'clear',
      userCredential: false,
      nativeAccountChangedAtMs: null,
      modAdmission: false,
      modSurface: false,
    };
    const mockLeases: { options: Record<string, unknown> }[] = [];
    await jest.isolateModulesAsync(async () => {
      jest.doMock('../../agents/work-owner', () => ({
        prepareSessionWorkOwner: (): unknown => ({
          owner: Promise.resolve({ kind: 'personal' }),
          commit: (): boolean => true,
        }),
      }));
      jest.doMock('../../agents/user-supplied-credential', () => ({
        hasUserSuppliedProviderCredential: (): boolean => false,
        holdsClaudeSignInToken: (): boolean => false,
      }));
      jest.doMock('../../auth/provider-auth-state', () => ({
        isProviderNativelyAuthenticatedForRouting: (): Promise<boolean> =>
          Promise.resolve(true),
      }));
      jest.doMock('../../agent-runs/turn-launch-routing', () => ({
        nativeClaudeTurnRouting: (): unknown => facts,
      }));
      jest.doMock('../../ollama/helper-invocation', () => ({
        resolveHelperInvocation: (
          _model: string,
          _routing: unknown,
          options: Record<string, unknown>,
        ): Promise<unknown> => {
          mockLeases.push({ options });
          return Promise.resolve({
            harness: 'claude',
            providerType: 'claude',
            source: 'claude-managed',
            sdkModel: 'gw-claude',
            aiCreditsRouted: true,
            envOverride: {
              ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'d'.repeat(48)}`,
              ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
              ANTHROPIC_API_KEY: '',
            },
            dispose: (): void => undefined,
          });
        },
      }));
      mockResolveAiCreditsRoutingOverride.mockImplementation((...args) =>
        Promise.resolve(
          (args[4] as { subscriptionBillingOverride?: boolean })
            .subscriptionBillingOverride === true
            ? null
            : { provider: 'claude', model: 'gw-claude', env: {} },
        ),
      );
      hostRequestsRevision = 13;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toMatchObject({ turnBilling: true });
      const send = async (
        requestId: string,
        route: Protocol.WorkerAgentTurnCredentialRoute,
        override: boolean,
      ): Promise<Protocol.WorkerAgentHostResult | undefined> => {
        onFrame?.({
          kind: 'item',
          item: {
            requestId,
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              kind: 'owner.turnCredential.attest',
              binding: {
                attemptRef: requestId,
                admissionGeneration: 1,
                scope: { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' },
                provider: 'claude',
                route,
              },
              model: 'claude-opus-5',
              ...(override && { subscriptionBillingOverride: true }),
            },
          },
        });
        await waitFor(
          () =>
            mockRespond.mock.calls.some(
              ([, params]) => params.requestId === requestId,
            ),
          `respond(${requestId})`,
          30_000,
        );
        return mockRespond.mock.calls.find(
          ([, params]) => params.requestId === requestId,
        )?.[1].result;
      };

      const native = await send('req-sub', 'native', true);
      expect(native).toMatchObject({
        status: 'turnCredential.attested',
        attestation: { binding: { route: 'native' }, claudeRouting: facts },
      });
      expect(JSON.stringify(native)).not.toContain('lease');
      expect(mockResolveAiCreditsRoutingOverride).toHaveBeenLastCalledWith(
        'claude-opus-5',
        'claude',
        undefined,
        expect.stringMatching(/^daemon-agent-owner:/),
        expect.objectContaining({
          subscriptionBillingOverride: true,
          accountProxyParentSessionId: 'ws/wt/chat',
        }),
      );
      expect(mockLeases).toEqual([]);

      await expect(send('req-sub-credits', 'aiCredits', true)).resolves.toEqual(
        {
          status: 'failure',
          message: 'The desktop sees a different billing route for this turn.',
        },
      );
      expect(mockLeases).toEqual([]);

      await expect(
        send('req-credits', 'aiCredits', false),
      ).resolves.toMatchObject({ status: 'turnCredential.attested' });
      expect(mockLeases).toEqual([
        {
          options: expect.not.objectContaining({
            accountProxyParentSessionId: expect.anything() as unknown,
          }) as unknown,
        },
      ]);
      expect(mockLeases[0]?.options).toMatchObject({
        retainGatewayRoutes: true,
      });

      mockResolveAiCreditsRoutingOverride.mockImplementationOnce((...args) => {
        (
          args[4] as { onModeCreditsUnavailable?: () => void }
        ).onModeCreditsUnavailable?.();
        return Promise.resolve(null);
      });
      await expect(send('req-unpaid', 'aiCredits', false)).resolves.toEqual({
        status: 'failure',
        message: 'The desktop sees a different billing route for this turn.',
        reason: 'credits_unavailable',
      });
      expect(mockLeases).toHaveLength(1);

      const limited = {
        status: 'failure',
        message: 'The provider usage limit is reached for this turn.',
      };
      jest.doMock('../../agents/ai-credits-quota-state', () => ({
        isProviderQuotaReached: (): boolean => true,
      }));
      await expect(send('req-limit', 'native', false)).resolves.toEqual({
        ...limited,
        reason: 'usage_limit',
      });
    });
  }, 60_000);

  it.each<[number, boolean]>([
    [29, false],
    [37, false],
    [38, true],
  ])(
    'answers a worker that lists revision %i when a sign-in token in the app pays, and names that reason: %s (CAN-9911)',
    async (revision, named) => {
      hostRequestsRevision = revision;
      mockResolveAiCreditsRoutingOverride.mockResolvedValue(null);
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../agents/work-owner', () => ({
          prepareSessionWorkOwner: (): unknown => ({
            owner: Promise.resolve({ kind: 'personal' }),
            commit: (): boolean => true,
          }),
        }));
        jest.doMock('../../agents/user-supplied-credential', () => ({
          hasUserSuppliedProviderCredential: (): boolean => false,
          holdsClaudeSignInToken: (): boolean => true,
        }));
        await owner.ensureDaemonAgentOwnerSettlement(() => true);
        onFrame?.({
          kind: 'item',
          item: {
            requestId: 'req-app-token',
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              kind: 'owner.turnCredential.attest',
              binding: {
                attemptRef: 'req-app-token',
                admissionGeneration: 1,
                scope: { workspaceId: 'ws', worktreeId: 'wt', chatId: 'chat' },
                provider: 'claude',
                route: 'native',
              },
              model: 'claude-opus-5',
            },
          },
        });
        await waitFor(
          () => mockRespond.mock.calls.length > 0,
          'respond(req-app-token)',
          30_000,
        );
      });
      expect(mockRespond.mock.calls.map(([, params]) => params)).toEqual([
        {
          requestId: 'req-app-token',
          result: {
            status: 'failure',
            message:
              'A sign-in token that stays in the desktop app pays for this turn.',
            ...(named && { reason: 'app_token' }),
          },
        },
      ]);
    },
    60_000,
  );

  describe('the payers core-daemon can use for a direct send (CAN-9911)', () => {
    afterEach(() => {
      endMock('../../pipelines/config-paths');
      endMock('../../canopy-runtime/agent-chat-route');
      endMock('../../agents/codex-gateway-proxy-service');
      endMock('../../canopy-runtime/daemon-chat-hosted-turn-settings');
    });

    const CHAT = { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' };
    const CREDITS = {
      aiCreditsRouting: { active: true, scope: 'persistent', activatedAt: 1 },
    };
    const PAYERS = {
      aiCredits: {},
      accountProxy: { accountProxyRouted: true },
      modelGateway: { modelGatewayRouted: true },
      native: null,
    } as const;
    const unserved = async (
      provider: 'claude' | 'codex',
      model: string,
      payer: keyof typeof PAYERS,
      revision: number,
      chat: object = {},
    ): Promise<unknown> => {
      hostRequestsRevision = revision;
      const routed = PAYERS[payer];
      mockResolveAiCreditsRoutingOverride.mockResolvedValue(
        routed && { provider, model, env: {}, ...routed },
      );
      let answer: unknown;
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../agents/user-supplied-credential', () => ({
          hasUserSuppliedProviderCredential: (): boolean => false,
          holdsClaudeSignInToken: (): boolean => false,
        }));
        await owner.ensureDaemonAgentOwnerSettlement(() => true);
        answer = await owner.unservedTurnBilling(
          provider,
          { ...CHAT, ...chat },
          model,
        );
      });
      return answer;
    };
    const stubCodexSettings = (read: () => Promise<object>): void => {
      jest.doMock('../../lib/resolve-worktree', () => ({
        resolveWorktreeCwd: (): string => '/repo',
      }));
      jest.doMock('../../codex/runtime-service', () => ({
        getCodexRuntimeService: (): object => ({
          admin: (): object => ({ request: read }),
        }),
      }));
    };
    const MODEL = { claude: 'claude-opus-5', codex: 'gpt-5.5' } as const;
    const ORG_MODEL = 'team-model@11111111-1111-4111-8111-111111111111';

    it.each([
      ['Claude in a chat on AI Credits', 'claude', 'aiCredits', CREDITS],
      ['Codex in a chat on AI Credits', 'codex', 'aiCredits', CREDITS],
      ['Codex through the account proxy', 'codex', 'accountProxy', {}],
      ['Codex on AI Credits for every chat', 'codex', 'aiCredits', {}],
      [
        'Codex in a chat on the subscription',
        'codex',
        'native',
        { subscriptionBillingOverride: true },
      ],
      [
        'Claude in a chat on the subscription',
        'claude',
        'native',
        { subscriptionBillingOverride: true },
      ],
    ] as const)(
      'takes %s, but not with a core-daemon that reads no billing',
      async (_what, provider, payer, chat) => {
        const model = MODEL[provider];
        await expect(
          unserved(provider, model, payer, 13, chat),
        ).resolves.toBeUndefined();
      },
    );

    it.each(['claude', 'codex'] as const)(
      "CAN-9907: a test build says that a %s chat's chosen credits cannot pay, as a real build does",
      async (provider) => {
        const standIn = '@canopy/execution-engine/node/e2e-mock-env';
        jest.doMock(standIn, () => ({
          resolveAnthropicMockEnvOverride: (): object => ({ KEY: 'mock' }),
          resolveCodexMockAppServerOverride: (): object => ({}),
        }));
        try {
          await expect(
            unserved(provider, MODEL[provider], 'native', 47, CREDITS),
          ).resolves.toBe('credits_cannot_pay');
          await expect(
            unserved(provider, MODEL[provider], 'aiCredits', 47, CREDITS),
          ).resolves.toBeUndefined();
        } finally {
          endMock(standIn);
        }
      },
    );

    it.each([
      ['Claude in a chat on AI Credits', 'claude', 'aiCredits', CREDITS],
      ['Codex through the account proxy', 'codex', 'accountProxy', {}],
      [
        'Codex in a chat on the subscription',
        'codex',
        'native',
        { subscriptionBillingOverride: true },
      ],
    ] as const)(
      'leaves %s in the app while core-daemon is too old to read billing',
      async (_what, provider, payer, chat) => {
        await expect(
          unserved(provider, MODEL[provider], payer, 12, chat),
        ).resolves.toBe('billed_route');
      },
    );

    const KEPT = {
      claude: { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-canary' },
      codex: { OPENAI_API_KEY: 'sk-canary' },
      key: { ANTHROPIC_API_KEY: 'sk-ant-key-canary' },
      none: {},
    } as const;
    const LOOPBACK = `http://127.0.0.1:41234/codex-gateway/${'e'.repeat(48)}`;
    const CODEX_PROVIDER = {
      aiCredits: 'canopy_ai_credits',
      accountProxy: 'canopy_account_proxy',
      modelGateway: 'canopy_org_gateway',
    } as const;

    it.each([
      ['AI Credits', 'claude', 'none', 'aiCredits', 'aiCredits'],
      ['AI Credits', 'codex', 'none', 'aiCredits', 'aiCredits'],
      ['a gateway', 'claude', 'none', 'modelGateway', 'modelGateway'],
      ['a gateway', 'codex', 'none', 'modelGateway', 'modelGateway'],
      ['the account proxy', 'claude', 'none', 'accountProxy', 'accountProxy'],
      ['the account proxy', 'codex', 'none', 'accountProxy', 'accountProxy'],
      ["the person's own key", 'claude', 'key', 'native', 'apiKey'],
      ['the sign-in token', 'claude', 'claude', 'native', 'apiKey'],
      ['the saved Codex sign-in', 'codex', 'codex', 'native', 'native'],
    ] as const)(
      'moves a turn paid by %s for %s (%s), and vouches for no other payer',
      async (_what, provider, kept, payer, route) => {
        hostRequestsRevision = 47;
        const routed = PAYERS[payer];
        const model = MODEL[provider];
        mockResolveAiCreditsRoutingOverride.mockResolvedValue(
          routed && { provider, model, env: {}, ...routed },
        );
        const environment: Record<string, string> = { ...KEPT[kept] };
        const registered: { forwardHeaders: readonly string[] }[] = [];
        const tokens: (() => Promise<string | null>)[] = [];
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../agents/work-owner', () => ({
            prepareSessionWorkOwner: (): unknown => ({
              owner: Promise.resolve({ kind: 'personal' }),
              commit: (): boolean => true,
            }),
          }));
          jest.doMock('../../agents/user-supplied-credential', () => ({
            hasUserSuppliedProviderCredential: (): boolean =>
              kept === 'key' || kept === 'codex',
            holdsClaudeSignInToken: (): boolean => kept === 'claude',
          }));
          jest.doMock('../../pipelines/config-paths', () => ({
            ...jest.requireActual<object>('../../pipelines/config-paths'),
            getEnhancedEnv: (): Record<string, string> => environment,
          }));
          jest.doMock('../../auth/provider-auth-state', () => ({
            isProviderNativelyAuthenticatedForRouting: (): Promise<boolean> =>
              Promise.resolve(true),
          }));
          jest.doMock('../../agent-runs/turn-launch-routing', () => ({
            nativeClaudeTurnRouting: (): unknown => ({
              route: 'native_subscription',
              quota: 'clear',
              userCredential: kept === 'key',
              nativeAccountChangedAtMs: null,
              modAdmission: false,
              modSurface: false,
            }),
          }));
          jest.doMock('../../agents/codex-gateway-proxy-service', () => ({
            getCodexGatewayProxyService: (): unknown => ({
              registerRoute: (route: {
                forwardHeaders: readonly string[];
                resolveToken: () => Promise<string | null>;
              }): Promise<{ baseUrl: string }> => {
                registered.push(route);
                tokens.push(route.resolveToken);
                return Promise.resolve({ baseUrl: LOOPBACK });
              },
              retainRoutesForSession: () => (): void => undefined,
              unregisterRoutesForSession: (): void => undefined,
            }),
          }));
          jest.doMock('../../ollama/helper-invocation', () => ({
            resolveHelperInvocation: (): Promise<unknown> => {
              const name =
                CODEX_PROVIDER[payer === 'native' ? 'aiCredits' : payer];
              return Promise.resolve({
                harness: provider,
                providerType: provider,
                aiCreditsRouted: payer !== 'accountProxy',
                ...routed,
                ...(provider === 'claude'
                  ? {
                      envOverride: {
                        ANTHROPIC_BASE_URL: LOOPBACK,
                        ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
                        ANTHROPIC_API_KEY: '',
                      },
                    }
                  : {
                      ...(payer !== 'accountProxy' && { sdkModel: 'gw' }),
                      codexConfig: {
                        model_provider: name,
                        ...(payer !== 'accountProxy' && { model: 'gw' }),
                        model_providers: {
                          [name]: {
                            name,
                            base_url: LOOPBACK,
                            wire_api: 'responses',
                            requires_openai_auth: false,
                          },
                        },
                      },
                    }),
                dispose: (): void => undefined,
              });
            },
          }));
          stubCodexSettings(() => Promise.resolve({ config: {} }));
          await owner.ensureDaemonAgentOwnerSettlement(() => true);
          await expect(
            owner.unservedTurnBilling(provider, CHAT, model),
          ).resolves.toBeUndefined();
          const answers: Record<string, unknown> = {};
          for (const asked of [
            'native',
            'apiKey',
            'accountProxy',
            'modelGateway',
            'aiCredits',
          ] as const) {
            const requestId = `req-${provider}-${kept}-${payer}-${asked}`;
            onFrame?.({
              kind: 'item',
              item: {
                requestId,
                deadlineAt: new Date(Date.now() + 60_000).toISOString(),
                request: {
                  kind: 'owner.turnCredential.attest',
                  binding: {
                    attemptRef: requestId,
                    admissionGeneration: 1,
                    scope: {
                      workspaceId: CHAT.projectId,
                      worktreeId: CHAT.worktreeId,
                      chatId: CHAT.chatId,
                    },
                    provider,
                    route: asked,
                  },
                  model,
                },
              },
            });
            await waitFor(
              () =>
                mockRespond.mock.calls.some(
                  ([, params]) => params.requestId === requestId,
                ),
              `respond(${requestId})`,
              30_000,
            );
            answers[asked] = mockRespond.mock.calls.find(
              ([, params]) => params.requestId === requestId,
            )?.[1].result;
          }
          const vouched = Object.entries(answers).filter(
            ([, answer]) =>
              (answer as { status?: string }).status ===
              'turnCredential.attested',
          );
          expect(vouched.map(([asked]) => asked)).toEqual([route]);
          expect(vouched[0]?.[1]).toMatchObject({
            attestation: { binding: { provider, route } },
          });
          expect(JSON.stringify(answers)).not.toContain('canary');
          expect(await Promise.all(tokens.map((resolve) => resolve()))).toEqual(
            route === 'apiKey' ? Object.values(environment) : [],
          );
        });
        expect(registered).toHaveLength(route === 'apiKey' ? 1 : 0);
      },
      60_000,
    );

    it("CAN-9909: says that a chat's AI Credits can't pay, whoever else would", async () => {
      for (const payer of ['native', 'accountProxy'] as const)
        for (const provider of ['claude', 'codex'] as const)
          await expect(
            unserved(provider, MODEL[provider], payer, 13, CREDITS),
          ).resolves.toBe('credits_cannot_pay');
    });

    it('CAN-9909: leaves a chat whose billing choice is damaged in the app', async () => {
      await expect(
        unserved('claude', MODEL.claude, 'native', 47, {
          aiCreditsRouting: { active: true, scope: 'weekly' },
        }),
      ).resolves.toBe('billed_route');
    });

    it('CAN-9909: lets the own sign-in pay once a new sign-in has ended the AI Credits of the chat', async () => {
      hostRequestsRevision = 47;
      mockResolveAiCreditsRoutingOverride.mockResolvedValue(null);
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../agents/user-supplied-credential', () => ({
          hasUserSuppliedProviderCredential: (): boolean => false,
          holdsClaudeSignInToken: (): boolean => false,
        }));
        jest.doMock('../../agents/native-account-change', () => ({
          getNativeAccountChangedAt: (): number => 5,
          getNativeSubscriptionRestoredAt: (): undefined => undefined,
        }));
        await owner.ensureDaemonAgentOwnerSettlement(() => true);
        await expect(
          owner.unservedTurnBilling(
            'claude',
            {
              ...CHAT,
              aiCreditsRouting: {
                active: true,
                scope: 'session',
                activatedAt: 1,
              },
            },
            MODEL.claude,
          ),
        ).resolves.toBeUndefined();
      });
    });

    it.each([
      ['own key', { ANTHROPIC_API_KEY: 'sk-ant-key-canary' }],
      ['sign-in token', { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-canary' }],
    ])(
      "never swaps a chat's AI Credits for the person's %s when the credits would not pay",
      async (what, environment) => {
        hostRequestsRevision = 47;
        mockResolveAiCreditsRoutingOverride.mockResolvedValue(null);
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../agents/user-supplied-credential', () => ({
            hasUserSuppliedProviderCredential: (): boolean =>
              what === 'own key',
            holdsClaudeSignInToken: (): boolean => what === 'sign-in token',
          }));
          jest.doMock('../../pipelines/config-paths', () => ({
            ...jest.requireActual<object>('../../pipelines/config-paths'),
            getEnhancedEnv: (): Record<string, string> => ({ ...environment }),
          }));
          await owner.ensureDaemonAgentOwnerSettlement(() => true);
          const asks = (chat: object): Promise<unknown> =>
            owner.unservedTurnBilling(
              'claude',
              { ...CHAT, ...chat },
              MODEL.claude,
            );
          await expect(asks(CREDITS)).resolves.toBe('credits_cannot_pay');
          await expect(asks({})).resolves.toBeUndefined();
        });
      },
    );

    it.each([
      ['core-daemon', 'AI Credits', 'aiCredits', 47],
      ['core-daemon', 'the account proxy', 'accountProxy', 47],
      ['core-daemon', 'a gateway', 'modelGateway', 47],
      ['core-daemon', 'the Codex sign-in', 'native', 47],
      ['app', 'a payer an older core-daemon cannot use', 'aiCredits', 12],
    ] as const)(
      'CAN-9909: runs a Codex Bot in %s when %s pays for it',
      async (place, _what, payer, revision) => {
        hostRequestsRevision = revision;
        const routed = PAYERS[payer];
        mockResolveAiCreditsRoutingOverride.mockResolvedValue(
          routed && {
            provider: 'codex',
            model: MODEL.codex,
            env: {},
            ...routed,
          },
        );
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../agents/user-supplied-credential', () => ({
            hasUserSuppliedProviderCredential: (): boolean => false,
            holdsClaudeSignInToken: (): boolean => false,
          }));
          jest.doMock(
            '../../canopy-runtime/daemon-chat-hosted-turn-settings',
            () => ({
              ...jest.requireActual<typeof HostedTurnSettings>(
                '../../canopy-runtime/daemon-chat-hosted-turn-settings',
              ),
              readHostedTurnSettings:
                (): Promise<HostedTurnSettings.HostedTurnSettings> =>
                  Promise.resolve({
                    status: 'read',
                    stored: {},
                    answered: [
                      'subscriptionBillingOverride',
                      'aiCreditsRouting',
                    ],
                    unreadable: [],
                  }),
            }),
          );
          const reader = jest.requireMock<typeof DaemonOwner>(
            '../../canopy-runtime/electron-daemon-owner',
          );
          const asked = jest.fn(owner.unservedTurnBilling);
          jest.spyOn(reader, 'unservedTurnBilling').mockImplementation(asked);
          const { botPayer } = jest.requireActual<typeof BotPayer>(
            '../../bots/bot-payer',
          );
          await owner.ensureDaemonAgentOwnerSettlement(() => true);
          await expect(botPayer('codex', CHAT, MODEL.codex)).resolves.toBe(
            place,
          );
          expect(asked).toHaveBeenCalledTimes(1);
        });
      },
    );

    it('takes a turn on a billed route only when it needs no payer of its own', async () => {
      await expect(
        unserved('codex', MODEL.codex, 'accountProxy', 13, {
          ownSignInOnly: true,
        }),
      ).resolves.toBe('billed_route');
      await expect(
        unserved('codex', MODEL.codex, 'native', 13, { ownSignInOnly: true }),
      ).resolves.toBeUndefined();
    });

    it.each([
      ['a sign-in token', 'claude', 46, 'app_token'],
      ['a sign-in token', 'claude', 47, undefined],
      ['a key no Codex provider names', 'codex', 46, 'own_key'],
      ['a key no Codex provider names', 'codex', 47, undefined],
      ['that key, and no Codex sign-in', 'codex', 47, 'own_key'],
      ['a key the Codex settings name', 'codex', 47, 'own_key'],
      ['a key, and Codex settings nobody can read', 'codex', 47, 'own_key'],
    ] as const)(
      'CAN-9909: with %s for %s and revision %i answers %s',
      async (what, provider, revision, answer) => {
        hostRequestsRevision = revision;
        mockResolveAiCreditsRoutingOverride.mockResolvedValue(null);
        const environment: Record<string, string> =
          provider === 'claude'
            ? { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-canary' }
            : { OPENAI_API_KEY: 'sk-canary' };
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../agents/user-supplied-credential', () => ({
            hasUserSuppliedProviderCredential: (): boolean =>
              provider === 'codex',
            holdsClaudeSignInToken: (): boolean => provider === 'claude',
          }));
          jest.doMock('../../pipelines/config-paths', () => ({
            ...jest.requireActual<object>('../../pipelines/config-paths'),
            getEnhancedEnv: (): Record<string, string> => environment,
          }));
          jest.doMock('../../auth/provider-auth-state', () => ({
            isProviderNativelyAuthenticatedForRouting: (): Promise<boolean> =>
              Promise.resolve(!what.includes('no Codex sign-in')),
          }));
          stubCodexSettings(() =>
            what.includes('nobody can read')
              ? Promise.reject(new Error('No answer.'))
              : Promise.resolve({
                  config: what.includes('settings name')
                    ? {
                        model_provider: 'mine',
                        model_providers: {
                          mine: { env_key: 'OPENAI_API_KEY' },
                        },
                      }
                    : {},
                }),
          );
          await owner.ensureDaemonAgentOwnerSettlement(() => true);
          await expect(
            owner.unservedTurnBilling(provider, CHAT, MODEL[provider]),
          ).resolves.toBe(answer);
        });
      },
    );

    const OPENAI = { OPENAI_API_KEY: 'sk-canary' };
    const CODEX = { CODEX_API_KEY: 'sk-canary' };
    const AZURE = { AZURE_OPENAI_API_KEY: 'sk-canary' };
    const ASSISTANT = { ...CHAT, projectId: 'pipeline-editor' };
    const whoPaysForCodex = async (
      env: Record<string, string>,
      provider: object | undefined,
      {
        older = 0,
        kind = 'personal',
        chat = CHAT,
      }: {
        older?: number;
        kind?: 'personal' | 'organization';
        chat?: typeof CHAT;
      } = {},
    ): Promise<{ sent: unknown; native: unknown; reads: number }> => {
      hostRequestsRevision =
        WORKER_AGENT_HOST_REQUEST_CODEX_OWN_KEY_REVISION - older;
      mockResolveAiCreditsRoutingOverride.mockResolvedValue(null);
      const read = jest.fn(() =>
        provider === undefined
          ? Promise.reject(new Error('No answer.'))
          : Promise.resolve({
              config: {
                model_provider: 'mine',
                model_providers: { mine: provider },
              },
            }),
      );
      let sent: unknown;
      let native: unknown;
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../../agents/user-supplied-credential', () => ({
          hasUserSuppliedProviderCredential: (): boolean =>
            'OPENAI_API_KEY' in env,
          holdsClaudeSignInToken: (): boolean => false,
        }));
        jest.doMock('../../agents/work-owner', () => ({
          prepareSessionWorkOwner: (): unknown => ({
            owner: Promise.resolve({
              kind,
              ...(kind === 'organization' && { organizationId: 'org-1' }),
            }),
            commit: (): boolean => true,
          }),
        }));
        jest.doMock('../../pipelines/config-paths', () => ({
          ...jest.requireActual<object>('../../pipelines/config-paths'),
          getEnhancedEnv: (): Record<string, string> => env,
        }));
        jest.doMock('../../auth/provider-auth-state', () => ({
          isProviderNativelyAuthenticatedForRouting: (): Promise<boolean> =>
            Promise.resolve(true),
        }));
        stubCodexSettings(read);
        await owner.ensureDaemonAgentOwnerSettlement(() => true);
        sent = await owner
          .unservedTurnBilling('codex', chat, MODEL.codex)
          .catch((error: unknown) =>
            error instanceof Error ? error.name : 'unknown',
          );
        const requestId = `req-codex-key-${String(mockRespond.mock.calls.length)}`;
        onFrame?.({
          kind: 'item',
          item: {
            requestId,
            deadlineAt: new Date(Date.now() + 60_000).toISOString(),
            request: {
              kind: 'owner.turnCredential.attest',
              binding: {
                attemptRef: requestId,
                admissionGeneration: 1,
                scope: {
                  workspaceId: chat.projectId,
                  worktreeId: chat.worktreeId,
                  chatId: chat.chatId,
                },
                provider: 'codex',
                route: 'native',
              },
              model: MODEL.codex,
            },
          },
        });
        const answered = (): unknown =>
          mockRespond.mock.calls.find(
            ([, params]) => params.requestId === requestId,
          )?.[1].result;
        await waitFor(
          () => answered() !== undefined,
          `respond(${requestId})`,
          30_000,
        );
        const result = Object(answered()) as Record<string, unknown>;
        expect(JSON.stringify(result)).not.toContain('sk-canary');
        native =
          result.status === 'turnCredential.attested'
            ? 'attested'
            : result.reason;
      });
      return { sent, native, reads: read.mock.calls.length };
    };
    const OTHER_SERVICE = { older: 1 } as const;
    const ORGANIZATION = { kind: 'organization' } as const;
    const IN_ASSISTANT = { chat: ASSISTANT };
    const BY_KEY = {
      openai: { env_key: 'OPENAI_API_KEY' },
      codex: { env_key: 'CODEX_API_KEY' },
      azure: { env_key: 'AZURE_OPENAI_API_KEY' },
      other: { env_key: 'OTHER' },
    } as const;
    const inHeader = (name: string): object => ({
      requires_openai_auth: true,
      env_http_headers: { 'x-key': name },
    });
    type WhoPays = [
      string,
      Record<string, string>,
      object | undefined,
      Parameters<typeof whoPaysForCodex>[2],
    ];
    it.each<[...WhoPays, unknown, string]>([
      ['named by env_key', OPENAI, BY_KEY.openai, {}, undefined, 'app_token'],
      [
        'named by a header',
        OPENAI,
        inHeader('OPENAI_API_KEY'),
        {},
        undefined,
        'app_token',
      ],
      [
        'next to the Codex key, which is named',
        { ...OPENAI, ...CODEX },
        BY_KEY.codex,
        {},
        undefined,
        'app_token',
      ],
      [
        'and unreadable settings',
        OPENAI,
        undefined,
        {},
        'CodexSettingsUnreadError',
        'codex_settings_unread',
      ],
      [
        'and an older service',
        OPENAI,
        BY_KEY.openai,
        OTHER_SERVICE,
        'own_key',
        'app_token',
      ],
      [
        'in the Workflow Assistant',
        OPENAI,
        BY_KEY.openai,
        IN_ASSISTANT,
        'own_key',
        'app_token',
      ],
      [
        'for an organization, named by env_key',
        OPENAI,
        BY_KEY.openai,
        ORGANIZATION,
        'own_key',
        'organization_key',
      ],
      [
        'for an organization, named by a header',
        OPENAI,
        inHeader('OPENAI_API_KEY'),
        ORGANIZATION,
        'own_key',
        'organization_key',
      ],
      [
        'for an organization, next to the Codex key, which is named',
        { ...OPENAI, ...CODEX },
        BY_KEY.codex,
        ORGANIZATION,
        'own_key',
        'organization_key',
      ],
      [
        'for an organization, next to a named variable that is not set',
        { ...OPENAI, ...AZURE },
        { ...BY_KEY.azure, env_http_headers: { 'x-org': 'OPENAI_PROJECT' } },
        ORGANIZATION,
        'own_key',
        'organization_key',
      ],
      [
        'for an organization, and unreadable settings',
        OPENAI,
        undefined,
        ORGANIZATION,
        'CodexSettingsUnreadError',
        'codex_settings_unread',
      ],
    ])(
      'CAN-9909: who pays for Codex with OPENAI_API_KEY %s',
      async (_what, env, provider, more, sent, native) => {
        await expect(
          whoPaysForCodex({ ...env }, provider, more),
        ).resolves.toMatchObject({ sent, native });
      },
    );

    it.each<WhoPays>([
      ['the Codex key by env_key', CODEX, BY_KEY.codex, {}],
      ['the Codex key in a header', CODEX, inHeader('CODEX_API_KEY'), {}],
      ['the Codex key and unreadable settings', CODEX, undefined, {}],
      [
        'the Codex key and an older service',
        CODEX,
        BY_KEY.codex,
        OTHER_SERVICE,
      ],
      [
        'the Codex key in the Workflow Assistant',
        CODEX,
        BY_KEY.codex,
        IN_ASSISTANT,
      ],
      [
        'the Codex key by env_key for an organization',
        CODEX,
        BY_KEY.codex,
        ORGANIZATION,
      ],
      [
        'the Codex key in a header for an organization',
        CODEX,
        inHeader('CODEX_API_KEY'),
        ORGANIZATION,
      ],
      [
        'the Codex key and unreadable settings for an organization',
        CODEX,
        undefined,
        ORGANIZATION,
      ],
      ['a key of another name', AZURE, BY_KEY.azure, {}],
      [
        'a key of another name next to OPENAI_API_KEY',
        { ...AZURE, ...OPENAI },
        BY_KEY.azure,
        {},
      ],
      [
        'a key of another name for an organization',
        AZURE,
        BY_KEY.azure,
        ORGANIZATION,
      ],
      ['OPENAI_API_KEY nothing names', OPENAI, BY_KEY.other, {}],
    ])(
      'CAN-9909: core-daemon runs Codex as before with %s',
      async (_what, env, provider, more) => {
        const { sent, native, reads } = await whoPaysForCodex(
          { ...env },
          provider,
          more,
        );
        expect({ sent, native }).toEqual({
          sent: undefined,
          native: 'attested',
        });
        if (!('OPENAI_API_KEY' in env)) expect(reads).toBe(0);
      },
    );

    const BEDROCK_SET_UP = {
      CLAUDE_CODE_USE_BEDROCK: '1',
      AWS_REGION: 'us-east-1',
      AWS_ACCESS_KEY_ID: 'AKIACANARY',
      AWS_SECRET_ACCESS_KEY: 'aws-canary',
      CLAUDE_CONFIG_DIR: '/no/such/claude/folder',
    };
    it.each([
      ['a key', { ANTHROPIC_API_KEY: 'sk-canary' }, 12, false],
      ['a key', { ANTHROPIC_API_KEY: 'sk-canary' }, 13, true],
      ['a sign-in token', { CLAUDE_CODE_OAUTH_TOKEN: 'oat-canary' }, 46, false],
      ['a sign-in token', { CLAUDE_CODE_OAUTH_TOKEN: 'oat-canary' }, 47, true],
      [
        'a key next to a token',
        { ANTHROPIC_API_KEY: 'sk', CLAUDE_CODE_OAUTH_TOKEN: 'oat' },
        47,
        false,
      ],
      ['only an endpoint', { ANTHROPIC_BASE_URL: 'https://a.test' }, 47, false],
      [
        'Bedrock',
        BEDROCK_SET_UP,
        WORKER_AGENT_HOST_REQUEST_CLOUD_PAYERS_REVISION - 1,
        false,
      ],
      [
        'Bedrock',
        BEDROCK_SET_UP,
        WORKER_AGENT_HOST_REQUEST_CLOUD_PAYERS_REVISION,
        true,
      ],
      [
        'Bedrock without a region',
        { ...BEDROCK_SET_UP, AWS_REGION: '' },
        WORKER_AGENT_HOST_REQUEST_CLOUD_PAYERS_REVISION,
        false,
      ],
    ] as const)(
      'CAN-9909: with %s (%j) and revision %i lends core-daemon a Claude credential: %s',
      async (_what, environment, revision, lends) => {
        hostRequestsRevision = revision;
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../pipelines/config-paths', () => ({
            ...jest.requireActual<object>('../../pipelines/config-paths'),
            getEnhancedEnv: (): Record<string, string> => ({ ...environment }),
          }));
          await owner.ensureDaemonAgentOwnerSettlement(() => true);
          await expect(
            owner.lendsClaudeCredential(CHAT.projectId),
          ).resolves.toBe(lends);
        });
      },
    );

    it('leaves a Claude gateway model the app does not list to core-daemon', async () => {
      await expect(
        unserved('claude', ORG_MODEL, 'native', 39),
      ).resolves.toBeUndefined();
    });

    it.each([
      ['a sign-in token in the app pays', true, 'app_token'],
      ['no token is set', false, undefined],
    ] as const)(
      'never lets a turn go on when its Agent cannot be read and %s',
      async (_what, token, answer) => {
        hostRequestsRevision = 39;
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../agents/user-supplied-credential', () => ({
            hasUserSuppliedProviderCredential: (): boolean => false,
            holdsClaudeSignInToken: (): boolean => token,
          }));
          jest.doMock('../../canopy-runtime/agent-chat-route', () => ({
            modelPaidFor: (): Promise<never> =>
              Promise.reject(new Error('The Agent cannot be read.')),
          }));
          await owner.ensureDaemonAgentOwnerSettlement(() => true);
          const read = owner.unservedTurnBilling(
            'claude',
            CHAT,
            'agent_model_reviewer',
          );
          if (answer) await expect(read).resolves.toBe(answer);
          else await expect(read).rejects.toThrow('cannot be read');
        });
        expect(mockResolveAiCreditsRoutingOverride).not.toHaveBeenCalled();
      },
    );
  });

  it.each<[number, boolean]>([
    [12, false],
    [13, true],
  ])(
    'says to a worker that lists revision %i that it reads what a turn is billed to: %s (CAN-6997)',
    async (revision, reads) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toMatchObject({ scheduleOffers: true });
      const sent = JSON.stringify(openParams);
      expect(sent.includes('"turnBilling"')).toBe(reads);
      expect(sent.includes('"turnBilling":true')).toBe(reads);
    },
  );

  describe('the route of a voice reply (CAN-9909 W89)', () => {
    const VOICE_ROUTES = '../../voice-call/provider-language-model';
    const LEASE_ID = '00000000-0000-4000-8000-0000000000ee';
    const answered: unknown[] = [];
    let released = 0;

    beforeEach(async () => {
      answered.length = 0;
      released = 0;
      jest.doMock(VOICE_ROUTES, () => ({
        answerVoiceRoute: (request: unknown): Promise<object> => {
          answered.push(request);
          const route = {
            leaseId: LEASE_ID,
            harness: 'claude',
            providerType: 'claude',
            source: 'claude-managed',
            aiCreditsRouted: true,
          };
          const release = (): void => {
            released += 1;
          };
          return Promise.resolve({
            result: { status: 'route', route },
            lease: [LEASE_ID, { ...route, release }],
          });
        },
      }));
      hostRequestsRevision = 20;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
    });

    afterEach(() => forgetDoMock(jest, VOICE_ROUTES));

    const send = async (
      requestId: string,
      request: Protocol.WorkerAgentHostRequest['request'],
    ): Promise<Protocol.WorkerAgentHostResult | undefined> => {
      onFrame?.({
        kind: 'item',
        item: {
          requestId,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request,
        },
      });
      await waitForRespondId(requestId);
      return mockRespond.mock.calls.find(
        ([, params]) => params.requestId === requestId,
      )?.[1].result;
    };

    const ask = (
      requestId: string,
      onDeviceOnly = false,
    ): Promise<Protocol.WorkerAgentHostResult | undefined> =>
      send(requestId, {
        kind: 'helper.route.resolve',
        model: 'sonnet',
        workspaceId: 'ws',
        workOwner: { kind: 'personal' },
        routing: { onDeviceOnly },
        voice: {
          chat: { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' },
          thinkingLevel: 'high',
        },
      });

    it('holds a leased voice route until core-daemon is done with it', async () => {
      await expect(ask('req-voice')).resolves.toMatchObject({
        status: 'route',
        route: { leaseId: LEASE_ID },
      });
      expect(answered).toHaveLength(1);
      expect(mockHelperRouteResolve).not.toHaveBeenCalled();
      expect(released).toBe(0);
      await send('req-voice-release', {
        kind: 'helper.route.release',
        leaseId: LEASE_ID,
      });
      expect(released).toBe(1);
    });

    it('lets a voice route go when the connection to core-daemon ends', async () => {
      await ask('req-voice');
      expect(released).toBe(0);
      onFrame?.({ kind: 'end' });
      expect(released).toBe(1);
    });

    it('never leases a paid route for an on-device model', async () => {
      const release = jest.fn();
      mockHelperRouteResolve.mockResolvedValue({
        harness: 'claude',
        providerType: 'claude',
        source: 'claude-managed',
        aiCreditsRouted: true,
        release,
      });
      await expect(ask('req-device', true)).resolves.toEqual({
        status: 'unavailable',
        reason: 'aiCreditsRouted',
      });
      expect(answered).toEqual([]);
      expect(release).toHaveBeenCalledTimes(1);
    });
  });

  it.each<[number, boolean]>([
    [13, false],
    [14, false],
    [15, false],
    [16, false],
    [17, false],
    [19, false],
    [20, true],
  ])(
    'says to a worker that lists revision %i that it leases routes to voice replies: %s, and still leases none to a request without the field (CAN-9909 W89)',
    async (revision, leases) => {
      hostRequestsRevision = revision;
      const release = jest.fn();
      mockHelperRouteResolve.mockResolvedValue({
        harness: 'claude',
        providerType: 'claude',
        source: 'claude-managed',
        aiCreditsRouted: true,
        release,
      });
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(JSON.stringify(openParams).includes('"voiceRoutes":true')).toBe(
        leases,
      );
      onFrame?.({
        kind: 'item',
        item: {
          requestId: 'req-without-voice',
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request: {
            kind: 'helper.route.resolve',
            model: 'sonnet',
            routing: { onDeviceOnly: false },
          },
        },
      });
      await waitForRespondId('req-without-voice');
      expect(mockRespond.mock.calls[0]?.[1].result).toEqual({
        status: 'unavailable',
        reason: 'aiCreditsRouted',
      });
      expect(release).toHaveBeenCalledTimes(1);
    },
  );

  it('does not opt in to proxy-free helper routes with a worker that does not advertise revision 2', async () => {
    hostRequestsRevision = undefined;
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    expect(onFrame).toBeDefined();
    expect(openParams).toEqual({});
  });

  it.each<[number, boolean]>([
    [6, false],
    [7, true],
  ])(
    'says to a worker that lists revision %i that it takes suggested prompts: %s (CAN-9909 row 222)',
    async (revision, takes) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toMatchObject({ modelDefaults: true });
      const sent = JSON.stringify(openParams);
      expect(sent.includes('"promptSuggestions"')).toBe(takes);
      expect(sent.includes('"promptSuggestions":true')).toBe(takes);
    },
  );

  it.each<[number, boolean]>([
    [7, false],
    [9, false],
    [10, true],
  ])(
    'says to a worker that lists revision %i that it reads the Bots of an offered message: %s (CAN-9908)',
    async (revision, reads) => {
      hostRequestsRevision = revision;
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      expect(openParams).toMatchObject({ promptSuggestions: true });
      const sent = JSON.stringify(openParams);
      expect(sent.includes('"botOriginOffers"')).toBe(reads);
      expect(sent.includes('"botOriginOffers":true')).toBe(reads);
    },
  );

  it.each<[number, boolean]>([
    [6, false],
    [7, true],
  ])(
    "main's real gate: a Codex attestation to a worker that lists revision %i carries promptSuggestions: %s (CAN-9909 row 222)",
    async (revision, carries) => {
      hostRequestsRevision = revision;
      const testGlobals = globalThis as { __CANOPY_E2E__?: boolean };
      const savedE2e = testGlobals.__CANOPY_E2E__;
      const savedBaseUrl = process.env.CANOPY_MOCK_LLM_BASE_URL;
      testGlobals.__CANOPY_E2E__ = true;
      process.env.CANOPY_MOCK_LLM_BASE_URL = 'http://127.0.0.1:9';
      try {
        const requestId = `req-attest-codex-${revision}`;
        mockResolveAiCreditsRoutingOverride.mockResolvedValue(null);
        await jest.isolateModulesAsync(async () => {
          jest.doMock('../../agents/work-owner', () => ({
            prepareSessionWorkOwner: (): unknown => ({
              owner: Promise.resolve({ kind: 'personal' }),
              commit: (): boolean => true,
            }),
          }));
          jest.doMock('../../agents/user-supplied-credential', () => ({
            hasUserSuppliedProviderCredential: (): boolean => false,
            holdsClaudeSignInToken: (): boolean => false,
          }));
          jest.doMock('../../auth/provider-auth-state', () => ({
            isProviderNativelyAuthenticatedForRouting: (): Promise<boolean> =>
              Promise.resolve(true),
          }));
          await owner.ensureDaemonAgentOwnerSettlement(() => true);
          onFrame?.({
            kind: 'item',
            item: {
              requestId,
              deadlineAt: new Date(Date.now() + 60_000).toISOString(),
              request: {
                kind: 'owner.turnCredential.attest',
                binding: {
                  attemptRef: `attempt-codex-${revision}`,
                  admissionGeneration: 1,
                  scope: {
                    workspaceId: 'project-1',
                    worktreeId: 'worktree-1',
                    chatId: 'chat-1',
                  },
                  provider: 'codex',
                  route: 'native',
                },
              },
            },
          });
          await waitForRespondId(requestId);
        });
        const result = mockRespond.mock.calls.find(
          ([, params]) => params.requestId === requestId,
        )?.[1].result;
        expect(result).toMatchObject({ status: 'turnCredential.attested' });
        const attestation =
          result?.status === 'turnCredential.attested'
            ? result.attestation
            : undefined;
        expect(attestation?.promptSuggestions === true).toBe(carries);
        expect(attestation).not.toHaveProperty('claudeRouting');
      } finally {
        testGlobals.__CANOPY_E2E__ = savedE2e;
        if (savedBaseUrl === undefined)
          delete process.env.CANOPY_MOCK_LLM_BASE_URL;
        else process.env.CANOPY_MOCK_LLM_BASE_URL = savedBaseUrl;
      }
    },
  );

  it('CAN-9908: answers a steered message history request, and records a steer once it is picked up', async () => {
    const { held } =
      await import('../../canopy-runtime/daemon-chat-main-hosted-inputs');
    const observability = await import('../../observability/ingest');
    const observeSteeringInput = jest.fn();
    const ingest = jest
      .spyOn(observability, 'getExecutionObservabilityIngest')
      .mockReturnValue({ observeSteeringInput } as never);
    const steer = jest.fn(() =>
      Promise.resolve({ kind: 'pending', attemptId: 'attempt-1' }),
    );
    const savedCodexHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = join(tmpdir(), 'can-9908-no-codex-home');
    held.set('run-steered', { steer } as never);
    const ask = async (request: unknown): Promise<unknown> => {
      const requestId = `req-steered-${(request as { kind: string }).kind}`;
      onFrame?.({
        kind: 'item',
        item: {
          requestId,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request: request as Protocol.WorkerAgentHostRequest['request'],
        },
      });
      await waitForRespondId(requestId);
      return mockRespond.mock.calls.find(
        ([, params]) => params.requestId === requestId,
      )?.[1].result;
    };
    try {
      await owner.ensureDaemonAgentOwnerSettlement(() => true);
      await expect(
        ask({
          kind: 'chatTurn.mainHosted.history',
          scope: { workspaceId: 'project-1', worktreeId: 'worktree-1' },
          chatId: 'chat-1',
          messageId: 'message-1',
          attemptCount: 1,
          attempts: [
            {
              attemptId: 'attempt-1',
              createdAtMs: 1,
              provider: 'codex',
              target: { sessionId: 'thread-gone', turnId: 'turn-1' },
            },
          ],
        }),
      ).resolves.toEqual({
        status: 'chatTurn.mainHosted.history',
        messageId: 'message-1',
        attempts: [{ attemptId: 'attempt-1', verdict: 'unreadable' }],
      });
      const input = {
        planMode: false,
        initiationSource: 'user',
        turnSource: 'person',
      };
      await expect(
        ask({
          kind: 'chatTurn.mainHosted.steer',
          turnRunId: 'run-steered',
          params: {
            turnRunId: 'run-steered',
            attemptId: 'attempt-1',
            userMessageId: 'message-1',
            text: 'Follow up',
            expected: { generation: 'generation-1' },
          },
          input,
        }),
      ).resolves.toMatchObject({ result: { kind: 'pending' } });
      const record = (steer.mock.calls as unknown[][])[0]?.[3] as (
        ...args: unknown[]
      ) => void;
      expect(observeSteeringInput).not.toHaveBeenCalled();
      record(
        { projectId: 'project-1', worktreeId: 'worktree-1', chatId: 'chat-1' },
        'codex',
        { messageId: 'message-1', submittedText: 'Follow up', input },
        false,
      );
      const deadline = Date.now() + 5_000;
      while (!observeSteeringInput.mock.calls.length && Date.now() < deadline)
        await new Promise((resolve) => setTimeout(resolve, 5));
      expect(observeSteeringInput.mock.calls).toEqual([
        [
          {
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            chatId: 'chat-1',
            provider: 'codex',
            userMessageId: 'message-1',
            originalUserText: 'Follow up',
            submittedText: 'Follow up',
            ...input,
            startsTurn: false,
          },
        ],
      ]);
    } finally {
      held.delete('run-steered');
      ingest.mockRestore();
      if (savedCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = savedCodexHome;
    }
  });

  it('settles isPackaged, scoped wake locks, and non-secret model routing/invocation on all platforms including win32', async () => {
    expect(owner.DAEMON_AGENT_HELPER_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
    expect(
      owner.ELECTRON_DAEMON_OWNER_DEFINITIONS.streams[
        'worker.agent.hostRequests'
      ].requiredGrants,
    ).toEqual(['worker.agent.host']);
    expect(
      owner.ELECTRON_DAEMON_OWNER_DEFINITIONS.instructions[
        'worker.agent.hostRequest.respond'
      ].requiredGrants,
    ).toEqual(['worker.agent.host']);

    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    expect(onFrame).toBeDefined();
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();

    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-pkg-true',
        deadlineAt,
        request: { kind: 'owner.app.isPackaged' },
      },
    });
    await waitForRespondId('req-pkg-true');
    expect(mockRespond).toHaveBeenCalledWith(
      'worker.agent.hostRequest.respond',
      {
        requestId: 'req-pkg-true',
        result: { status: 'packaged', isPackaged: true },
      },
      { metadata: {} },
    );

    mockAppIsPackaged = false;
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-pkg-false',
        deadlineAt,
        request: { kind: 'owner.app.isPackaged' },
      },
    });
    await waitForRespondId('req-pkg-false');
    expect(mockRespond).toHaveBeenCalledWith(
      'worker.agent.hostRequest.respond',
      {
        requestId: 'req-pkg-false',
        result: { status: 'packaged', isPackaged: false },
      },
      { metadata: {} },
    );

    const turnRunId = 'run-1';
    const controls: [
      Protocol.WorkerAgentHostRequest['request'],
      Protocol.WorkerAgentHostResult,
    ][] = [
      [
        { kind: 'chatTurn.mainHosted.capabilities', turnRunId },
        {
          status: 'chatTurn.mainHosted.capabilities',
          turnRunId,
          capabilities: null,
        },
      ],
      [
        {
          kind: 'chatTurn.mainHosted.steer',
          turnRunId,
          params: {
            turnRunId,
            attemptId: 'attempt-1',
            userMessageId: 'message-1',
            text: 'Follow up',
            expected: { generation: 'generation-1' },
          },
        },
        { status: 'failure', message: 'No matching main-hosted turn.' },
      ],
      [
        { kind: 'chatTurn.mainHosted.stop', turnRunId },
        { status: 'chatTurn.mainHosted.stop', turnRunId, stopped: false },
      ],
    ];
    for (const [request, result] of controls) {
      const requestId = `req-${request.kind}`;
      onFrame?.({ kind: 'item', item: { requestId, deadlineAt, request } });
      await waitForRespondId(requestId);
      expect(mockRespond).toHaveBeenCalledWith(
        'worker.agent.hostRequest.respond',
        { requestId, result },
        { metadata: {} },
      );
    }

    activeWakeLocks.add('chat:in-process-1');
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-acq',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'turn-1',
          reason: 'Active chat',
        },
      },
    });
    await waitForRespondId('req-wl-acq');
    expect(mockWakeLockAcquire).toHaveBeenCalledWith(
      'daemon-agent:turn-1',
      'Active chat',
    );
    expect(activeWakeLocks.has('daemon-agent:turn-1')).toBe(true);

    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-foreign',
        deadlineAt,
        request: { kind: 'owner.wakeLock.release', key: 'chat:in-process-1' },
      },
    });
    await waitForRespondId('req-wl-foreign');
    expect(activeWakeLocks.has('chat:in-process-1')).toBe(true);
    expect(mockWakeLockRelease).not.toHaveBeenCalled();

    mockRespond.mockResolvedValueOnce({
      requestId: 'req-wl-stale',
      outcome: 'already_settled',
      settledAt: new Date().toISOString(),
    });
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-stale',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'stale-turn',
          reason: 'Stale',
        },
      },
    });
    await waitForRespondId('req-wl-stale');
    expect(mockWakeLockRelease).toHaveBeenCalledWith('daemon-agent:stale-turn');
    expect(activeWakeLocks.has('daemon-agent:stale-turn')).toBe(false);

    let resolveDeferredRespond:
      | ((value: {
          requestId: string;
          outcome: 'applied';
          settledAt: string;
        }) => void)
      | undefined;
    mockRespond.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeferredRespond = resolve;
        }),
    );
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-wl-withdraw',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'withdrawn-turn',
          reason: 'Withdrawn',
        },
      },
    });
    await waitFor(
      () => activeWakeLocks.has('daemon-agent:withdrawn-turn'),
      'withdrawn-turn acquired before withdrawal',
    );
    onFrame?.({
      kind: 'item',
      item: { withdrawn: true, requestId: 'req-wl-withdraw' },
    });
    resolveDeferredRespond?.({
      requestId: 'req-wl-withdraw',
      outcome: 'applied',
      settledAt: new Date().toISOString(),
    });
    await waitFor(
      () =>
        mockWakeLockRelease.mock.calls.some(
          ([key]) => key === 'daemon-agent:withdrawn-turn',
        ),
      'withdrawn-turn released on withdrawal',
    );
    expect(activeWakeLocks.has('daemon-agent:withdrawn-turn')).toBe(false);

    mockResolveAiCreditsRoutingOverride.mockResolvedValueOnce({
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'secret-never-sent' },
      codexConfig: { token: 'secret-never-sent' },
      modelGatewayRouted: true,
      accountProxyRouted: false,
      accountProxyConnectionId: 'conn-secret',
    });
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-route',
        deadlineAt,
        request: {
          kind: 'owner.model.routing',
          turnRunId: 'turn-1',
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          routeSessionId: 'caller-route-1',
          workspaceId: 'ws-1',
        },
      },
    });
    await waitForRespondId('req-route');
    expect(mockResolveAiCreditsRoutingOverride).toHaveBeenCalledWith(
      'claude-sonnet-4-6',
      'claude',
      undefined,
      expect.stringMatching(/^daemon-agent-owner:/),
      expect.objectContaining({
        environmentRuntime: 'agent',
        workspaceId: 'ws-1',
      }),
    );
    const routingSessionId =
      mockResolveAiCreditsRoutingOverride.mock.calls[0]?.[3];
    expect(typeof routingSessionId).toBe('string');
    expect(routingSessionId).not.toBe('caller-route-1');
    expect(mockUnregisterRoutesForSession).toHaveBeenCalledWith(
      routingSessionId,
    );
    const routingRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-route',
    );
    expect(routingRespondCall?.[1]).toEqual({
      requestId: 'req-route',
      result: {
        status: 'model.routing',
        override: {
          provider: 'claude',
          model: 'claude-sonnet-4-6',
          modelGatewayRouted: true,
          accountProxyRouted: false,
        },
      },
    });
    expect(JSON.stringify(routingRespondCall?.[1])).not.toContain('secret');

    mockResolveAiCreditsRoutingOverride.mockRejectedValueOnce(
      new Error('internal billing token xyz-secret'),
    );
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-route-err',
        deadlineAt,
        request: {
          kind: 'owner.model.routing',
          turnRunId: 'turn-1',
          provider: 'claude',
          routeSessionId: 'caller-route-err',
        },
      },
    });
    await waitForRespondId('req-route-err');
    const errSessionId = mockResolveAiCreditsRoutingOverride.mock.calls[1]?.[3];
    expect(mockUnregisterRoutesForSession).toHaveBeenCalledWith(errSessionId);
    const errRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-route-err',
    );
    expect(errRespondCall?.[1]).toEqual({
      requestId: 'req-route-err',
      result: {
        status: 'failure',
        message: 'The desktop could not resolve model routing for this turn.',
      },
    });
    expect(JSON.stringify(errRespondCall?.[1])).not.toContain('xyz-secret');

    mockResolveAiCreditsRoutingOverride.mockResolvedValueOnce({
      provider: 'claude',
      model: 'claude-sonnet-4-6',
      env: { ANTHROPIC_API_KEY: 'secret-never-sent' },
      modelGatewayRouted: false,
      accountProxyRouted: false,
    });
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-inv',
        deadlineAt,
        request: {
          kind: 'owner.model.invocation',
          turnRunId: 'turn-1',
          harness: 'claude',
          model: 'claude-sonnet-4-6',
          routeSessionId: 'caller-route-2',
        },
      },
    });
    await waitForRespondId('req-inv');
    const invSessionId = mockResolveAiCreditsRoutingOverride.mock.calls[2]?.[3];
    expect(typeof invSessionId).toBe('string');
    expect(mockUnregisterRoutesForSession).toHaveBeenCalledWith(invSessionId);
    const invRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-inv',
    );
    expect(invRespondCall?.[1]).toEqual({
      requestId: 'req-inv',
      result: {
        status: 'model.invocation',
        invocation: {
          source: 'claude-managed',
          harness: 'claude',
          runtimeModel: 'claude-sonnet-4-6',
          aiCreditsRouted: true,
          modelGatewayRouted: false,
          accountProxyRouted: false,
        },
      },
    });
    expect(JSON.stringify(invRespondCall?.[1])).not.toContain('secret');

    mockResolveAiCreditsRoutingOverride.mockResolvedValueOnce(null);
    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'req-inv-codex',
        deadlineAt,
        request: {
          kind: 'owner.model.invocation',
          turnRunId: 'turn-2',
          harness: 'codex',
          routeSessionId: 'caller-route-3',
        },
      },
    });
    await waitForRespondId('req-inv-codex');
    const codexRespondCall = mockRespond.mock.calls.find(
      ([, params]) => params.requestId === 'req-inv-codex',
    );
    expect(codexRespondCall?.[1]).toEqual({
      requestId: 'req-inv-codex',
      result: {
        status: 'model.invocation',
        invocation: {
          source: 'codex-managed',
          harness: 'codex',
          runtimeModel: '',
          aiCreditsRouted: false,
          modelGatewayRouted: false,
          accountProxyRouted: false,
        },
      },
    });

    onFrame?.({ kind: 'end' });
    expect(streamClosed).toBe(true);
    expect(activeWakeLocks.has('daemon-agent:turn-1')).toBe(false);
    expect(activeWakeLocks.has('chat:in-process-1')).toBe(true);
  });

  it('enforces the wake-lock holder cap and releases held locks on disposeDaemonPipelineOwner', async () => {
    await owner.ensureDaemonAgentOwnerSettlement(() => true);
    const deadlineAt = new Date(Date.now() + 60_000).toISOString();

    for (let i = 0; i < 256; i += 1) {
      onFrame?.({
        kind: 'item',
        item: {
          requestId: `cap-${i}`,
          deadlineAt,
          request: {
            kind: 'owner.wakeLock.acquire',
            key: `k-${i}`,
            reason: 'Active',
          },
        },
      });
    }
    await waitFor(
      () => mockRespond.mock.calls.length >= 256,
      '256 wake-lock acquires',
    );

    onFrame?.({
      kind: 'item',
      item: {
        requestId: 'cap-overflow',
        deadlineAt,
        request: {
          kind: 'owner.wakeLock.acquire',
          key: 'k-overflow',
          reason: 'Overflow',
        },
      },
    });
    await waitForRespondId('cap-overflow');
    expect(
      mockRespond.mock.calls.find(
        ([, params]) => params.requestId === 'cap-overflow',
      )?.[1],
    ).toEqual({
      requestId: 'cap-overflow',
      result: {
        status: 'failure',
        message: 'Too many wake locks are held by the agent worker.',
      },
    });

    activeWakeLocks.add('chat:survives-dispose');
    await owner.disposeDaemonPipelineOwner();
    expect(activeWakeLocks.has('daemon-agent:k-0')).toBe(false);
    expect(activeWakeLocks.has('daemon-agent:k-255')).toBe(false);
    expect(activeWakeLocks.has('chat:survives-dispose')).toBe(true);
  });
});

import type * as QuitOwnerDaemonOwner from '../../canopy-runtime/electron-daemon-owner';
import type * as QuitOwnerCoreClient from '@canopy/core-client';
import type * as QuitOwnerProtocolCanopyCore from '@canopy/protocol/canopy-core';

describe('the owner session during a quit (CAN-6986, the quit hang)', () => {
  const { CORE_RUNTIME_CLAIM_OWNER_CODES } = jest.requireActual<
    typeof QuitOwnerProtocolCanopyCore
  >('@canopy/protocol/canopy-core');
  const DAEMON_ACCESS = '../../canopy-runtime/electron-daemon-access';
  const DAEMON_CONNECTION = '../../canopy-runtime/electron-daemon-connection';
  const DAEMON_OWNER = '../../canopy-runtime/electron-daemon-owner';
  const MOCKED = [
    'node:timers/promises',
    DAEMON_ACCESS,
    '@canopy/core-client/node',
    DAEMON_CONNECTION,
  ];

  const mockIsSpawnedDaemon = jest.fn<Promise<boolean>, [AbortSignal]>();
  const mockOwnerConnect = jest.fn<Promise<unknown>, [unknown]>();
  const mockSend = jest.fn<Promise<void>, [string]>();
  const mockClaimInstruction = jest.fn<Promise<unknown>, [string, unknown]>();
  const mockClaimOffered = jest.fn<boolean, []>();
  const mockClaimClose = jest.fn<Promise<void>, []>();
  const mockClaimBefore = jest.fn<Promise<void>, []>();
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
        await mockClaimBefore();
        await send('b'.repeat(64));
        await mockSend('b'.repeat(64));
      },
      connectClaim: (options: unknown): Promise<unknown> =>
        mockConnectClaim(options),
    },
  };
  let mockNow = 1_000_000;
  const mockSleeps: number[] = [];
  const ownerClient = { close: (): Promise<void> => Promise.resolve() };

  type ClaimCode =
    (typeof CORE_RUNTIME_CLAIM_OWNER_CODES)[keyof typeof CORE_RUNTIME_CLAIM_OWNER_CODES];

  async function withOwner(
    run: (
      owner: typeof QuitOwnerDaemonOwner,
      client: typeof QuitOwnerCoreClient,
    ) => Promise<void> | void,
  ): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      const owner =
        jest.requireActual<typeof QuitOwnerDaemonOwner>(DAEMON_OWNER);
      const client = jest.requireActual<typeof QuitOwnerCoreClient>(
        '@canopy/core-client',
      );
      try {
        await run(owner, client);
      } finally {
        await owner.disposeDaemonPipelineOwner();
      }
    });
  }

  function refusal(
    client: typeof QuitOwnerCoreClient,
    code: ClaimCode,
    retry: 'never' | 'same_request',
  ): Error {
    return new client.CanopyClientError({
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
    mockCurrentDaemonHost = mockHost;
    jest.doMock('node:timers/promises', () => ({
      ...jest.requireActual<object>('node:timers/promises'),
      setTimeout: (ms: number): Promise<void> => {
        mockSleeps.push(ms);
        mockNow += ms;
        return Promise.resolve();
      },
    }));
    jest.doMock(DAEMON_ACCESS, () => ({
      getElectronDaemonHost: (): Promise<unknown> =>
        Promise.resolve(mockCurrentDaemonHost),
      peekElectronDaemonHost: (): unknown => mockCurrentDaemonHost,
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
    jest.doMock(DAEMON_CONNECTION, () => ({
      ...jest.requireActual<object>(DAEMON_CONNECTION),
      createElectronDaemonConnectionService: (options: {
        attach: (signal: AbortSignal) => Promise<unknown>;
      }): unknown => ({
        get: async (): Promise<unknown> => ({
          client: await options.attach(new AbortController().signal),
        }),
        dispose: (): Promise<void> => Promise.resolve(),
      }),
    }));
    mockSleeps.length = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => mockNow);
    mockIsSpawnedDaemon.mockReset();
    mockOwnerConnect.mockReset().mockResolvedValue(ownerClient);
    mockSend.mockReset().mockResolvedValue(undefined);
    mockClaimInstruction.mockReset().mockResolvedValue({ ownerGeneration: 1 });
    mockClaimOffered.mockReset().mockReturnValue(true);
    mockClaimClose.mockReset().mockResolvedValue(undefined);
    mockClaimBefore.mockReset().mockResolvedValue(undefined);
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
    for (const name of MOCKED) forgetDoMock(jest, name);
    jest.restoreAllMocks();
  });

  it('stops a takeover already retrying when the quit begins, with no further claim', async () => {
    await withOwner(async (owner, client) => {
      mockIsSpawnedDaemon.mockResolvedValue(false);
      mockClaimInstruction.mockImplementation(() => {
        owner.beginDaemonOwnerQuit();
        return Promise.reject(
          new client.CanopyClientError({
            kind: 'unavailable',
            code: CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
            message: 'Refused.',
            retry: { kind: 'same_request', delayMs: 2000 },
          }),
        );
      });

      const error = await owner
        .getDaemonPipelineOwnerClient()
        .catch((thrown: unknown) => thrown);
      expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
      expect(mockClaimInstruction).toHaveBeenCalledTimes(1);
      expect(mockOwnerConnect).not.toHaveBeenCalled();
    });
  });

  it('sends no claim when the quit begins while the claim reads its descriptor', async () => {
    await withOwner(async (owner) => {
      mockIsSpawnedDaemon.mockResolvedValue(false);
      mockClaimBefore.mockImplementation(() => {
        owner.beginDaemonOwnerQuit();
        return Promise.resolve();
      });

      const error = await owner
        .getDaemonPipelineOwnerClient()
        .catch((thrown: unknown) => thrown);
      expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
      expect(mockClaimInstruction).not.toHaveBeenCalled();
      expect(mockOwnerConnect).not.toHaveBeenCalled();
    });
  });

  it('runs each quit hook once, when the quit begins', async () => {
    await withOwner((owner) => {
      const hook = jest.fn();
      owner.onDaemonOwnerQuit(hook);
      expect(hook).not.toHaveBeenCalled();
      expect(owner.isDaemonOwnerQuitting()).toBe(false);
      owner.beginDaemonOwnerQuit();
      owner.beginDaemonOwnerQuit();
      expect(hook).toHaveBeenCalledTimes(1);
      expect(owner.isDaemonOwnerQuitting()).toBe(true);
      const late = jest.fn();
      owner.onDaemonOwnerQuit(late);
      expect(late).toHaveBeenCalledTimes(1);
    });
  });

  it('refuses at once, without a takeover, a daemon it did not spawn whose owner is unknown', async () => {
    await withOwner(async (owner, client) => {
      owner.beginDaemonOwnerQuit();
      mockIsSpawnedDaemon.mockResolvedValue(false);
      mockClaimInstruction.mockRejectedValue(
        refusal(
          client,
          CORE_RUNTIME_CLAIM_OWNER_CODES.ownerUnknown,
          'same_request',
        ),
      );

      const error = await owner
        .getDaemonPipelineOwnerClient()
        .catch((thrown: unknown) => thrown);
      expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
      expect(mockConnectClaim).not.toHaveBeenCalled();
      expect(mockClaimInstruction).not.toHaveBeenCalled();
      expect(mockSleeps).toEqual([]);
      expect(mockOwnerConnect).not.toHaveBeenCalled();
    });
  });

  it('still attaches to the daemon it spawned', async () => {
    await withOwner(async (owner) => {
      owner.beginDaemonOwnerQuit();
      mockIsSpawnedDaemon.mockResolvedValue(true);

      await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBe(
        ownerClient,
      );
      expect(mockConnectClaim).not.toHaveBeenCalled();
    });
  });
});

import type * as RecoveryRegistry from '../usage-limited-chats-registry';
import type * as RecoverySettlement from '../persisted-chat-settle';

describe('CAN-9909 8a-5 startup recovery', () => {
  it('derives an interrupted turn from persisted state without a shutdown event', async () => {
    const registry = jest.requireActual<typeof RecoveryRegistry>(
      '../usage-limited-chats-registry',
    );
    const { buildPersistedTurnSettlement } = jest.requireActual<
      typeof RecoverySettlement
    >('../persisted-chat-settle');
    const runtime = {
      status: 'streaming' as const,
      activeTurn: { userMessageId: 'last-input', startedAt: 10 },
      queuedMessageIds: [],
    };
    const target = {
      projectId: PERSONAL,
      worktreeId: 'tree',
      chatId: 'lost-host',
    };
    const settlement = await buildPersistedTurnSettlement(
      target.chatId,
      [],
      runtime,
      100,
      [],
      undefined,
      {
        terminalActive: false,
        pendingQuestion: false,
        hasShutdownRecord: () => Promise.resolve(false),
      },
    );
    expect(settlement.outcome).toBe('interrupted');
    await registry.recordInterruptedChats([
      {
        ...target,
        provider: 'claude',
        detectedAt: 100,
        resumeReason: 'app_shutdown',
        interruptedUserMessageId: runtime.activeTurn.userMessageId,
        turnStartedAt: runtime.activeTurn.startedAt,
        workspaceName: '',
        chatTitle: 'Recovered',
      },
    ]);
    expect(await registry.readUsageLimitedChats()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...target,
          interruptedUserMessageId: 'last-input',
          resumeReason: 'app_shutdown',
        }),
      ]),
    );
  });
});

describe('CAN-9909 8a-5 desktop owner writers', () => {
  it('resolves display snapshots locally and dispatches each reduced event once', async () => {
    const usage = jest.fn(),
      mark = jest.fn(),
      recordSessionDiagnostic = jest.fn(),
      flushWorktreeNow = jest.fn(),
      ended = jest.fn(),
      retry = jest.fn();
    const mainStore = jest.fn(() =>
      Promise.reject(new Error('Core-daemon owns the chats.')),
    );
    const query = jest.fn(() =>
      Promise.resolve({
        tabs: {
          items: [
            { chatId: 'other', title: 'Another chat' },
            { chatId: 'chat', title: 'Renamed', storedTitle: 'Local tab' },
          ],
        },
      }),
    );
    const bindings: Record<string, object> = {
      '../../canopy-runtime/desktop-runtime-access': {
        getDesktopCanopyRuntime: () => ({ query }),
        peekDesktopCanopyRuntime: () => ({ query }),
      },
      '../usage-limited-chats-registry': { recordUsageLimitedChat: usage },
      '../resolve-workspace-display-name': {
        resolveWorkspaceRecordingSnapshot: () =>
          Promise.resolve({
            name: 'Local workspace',
          }),
      },
      '../chat-tabs-reader': { readChatTabsFile: mainStore },
      '../transient-error-retry-service': {
        noteChatSessionEvent: retry,
      },
      '../session-ended-background-tasks': {
        emitSessionEndedBackgroundTaskNotification: ended,
      },
      '../../services/attention-tracker': {
        getAttentionTracker: () => ({ mark }),
      },
      '../../services/telemetry-sync-service': {
        getTelemetrySyncService: () => ({ flushWorktreeNow }),
      },
      '../../observability/ingest': {
        getExecutionObservabilityIngest: () => ({ recordSessionDiagnostic }),
      },
      '@canopy/core-runtime/node/agent/session': {
        buildChatSessionKey: () => 'key',
        getLiveBackgroundTasksForChat: () => [{ taskId: 'task' }],
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, value] of Object.entries(bindings))
          jest.doMock(path, () => value);
        const { writeDaemonSessionEvent: write } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        const scope = {
          workspaceId: PERSONAL,
          worktreeId: 'tree',
          chatId: 'chat',
          turnRunId: 'run',
        };
        await write({
          kind: 'usageLimited',
          scope,
          provider: 'claude',
          limit: 'session',
          resetAtMs: 1000,
        });
        await write({ kind: 'attention', scope, reason: 'error' });
        await write({
          kind: 'diagnostic',
          scope,
          code: 'claude_binding_limit',
          severity: 'error',
          count: 3,
        });
        await write({
          kind: 'sessionEnded',
          scope,
          reason: 'failed',
          flushTelemetry: true,
        });
        await write({
          kind: 'transientRetry',
          turnId: 'message',
          scope,
          attempt: 1,
          retryAfterMs: null,
          verdict: 'retryable',
          errorClass: 'provider_temporarily_unavailable',
        });
      });
      for (const sink of [
        usage,
        mark,
        recordSessionDiagnostic,
        flushWorktreeNow,
        ended,
      ])
        expect(sink).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      expect(usage).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: PERSONAL,
          workspaceName: 'Local workspace',
          chatTitle: 'Local tab',
          resetsAt: 1000,
        }),
      );
      expect(query.mock.calls).toEqual([
        [
          'core.chat.snapshot.get',
          {
            scope: { workspaceId: PERSONAL, worktreeId: 'tree' },
            chatId: 'chat',
          },
          expect.anything(),
        ],
      ]);
      expect(mainStore).not.toHaveBeenCalled();
      expect(mark).toHaveBeenCalledWith(
        expect.objectContaining({ state: 'blocked', reason: 'error' }),
      );
      expect(recordSessionDiagnostic).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'chat_event_dropped',
          severity: 'error',
          count: 3,
        }),
      );
      expect(flushWorktreeNow).toHaveBeenCalledWith(PERSONAL, 'tree');
    } finally {
      for (const path of Object.keys(bindings)) forgetDoMock(jest, path);
    }
  });
});

describe('CAN-9905 a usage limit whose chat cannot be read', () => {
  it.each([
    [
      'the read fails',
      (): Promise<unknown> => Promise.reject(new Error('Not reachable.')),
    ],
    [
      'the chat is gone',
      (): Promise<unknown> => Promise.resolve({ tabs: { items: [] } }),
    ],
    [
      'the runtime is not up',
      (): Promise<unknown> => {
        throw new Error('No runtime.');
      },
    ],
  ])('is still recorded when %s', async (_name, query) => {
    const usage = jest.fn();
    const bindings: Record<string, object> = {
      '../usage-limited-chats-registry': { recordUsageLimitedChat: usage },
      '../resolve-workspace-display-name': {
        resolveWorkspaceRecordingSnapshot: () =>
          Promise.resolve({ name: 'Local workspace' }),
      },
      '../../canopy-runtime/desktop-runtime-access': {
        getDesktopCanopyRuntime: () => ({ query }),
        peekDesktopCanopyRuntime: () => ({ query }),
      },
      '../chat-tabs-reader': {
        readChatTabsFile: () => Promise.reject(new Error('Refused.')),
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, value] of Object.entries(bindings))
          jest.doMock(path, () => value);
        const { writeDaemonSessionEvent: write } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        await write({
          kind: 'usageLimited',
          scope: {
            workspaceId: PERSONAL,
            worktreeId: 'tree',
            chatId: 'chat',
            turnRunId: 'run',
          },
          provider: 'claude',
          limit: 'session',
          resetAtMs: 1000,
        });
      });
      expect(usage.mock.calls).toEqual([
        [
          expect.objectContaining({
            projectId: PERSONAL,
            worktreeId: 'tree',
            chatId: 'chat',
            provider: 'claude',
            resumeReason: 'usage_limit',
            resetsAt: 1000,
            workspaceName: 'Local workspace',
            chatTitle: '',
          }),
        ],
      ]);
    } finally {
      for (const path of Object.keys(bindings)) forgetDoMock(jest, path);
    }
  });
});

describe('CAN-9905 a usage limit whose labels are slow to read', () => {
  const START = Date.parse('2026-12-22T00:00:00.000Z');
  const never = (): Promise<never> => new Promise(() => undefined);
  const after = <T>(ms: number, value: T): Promise<T> =>
    new Promise((resolve) => {
      setTimeout(() => resolve(value), ms);
    });
  const tab = (chatId: string): unknown => ({
    tabs: { items: [{ chatId, title: 'Local tab' }] },
  });
  const scope = {
    workspaceId: PERSONAL,
    worktreeId: 'tree',
    chatId: 'chat',
    turnRunId: 'run',
  };
  const limit = {
    kind: 'usageLimited',
    scope,
    provider: 'claude',
    limit: 'session',
    resetAtMs: 1000,
  };
  const attention = { kind: 'attention', scope, reason: 'error' };

  afterEach(() => {
    jest.useRealTimers();
  });

  async function withReads(
    reads: {
      readonly title: (chatId: string) => Promise<unknown>;
      readonly name?: () => Promise<unknown>;
    },
    test: (context: {
      readonly usage: jest.Mock;
      readonly mark: jest.Mock;
      readonly signals: (AbortSignal | undefined)[];
      readonly deliver: (events: readonly unknown[]) => AbortController;
    }) => Promise<void>,
  ): Promise<void> {
    const usage = jest.fn();
    const mark = jest.fn();
    const signals: (AbortSignal | undefined)[] = [];
    const query = (
      _operation: string,
      { chatId }: { chatId: string },
      options: { signal?: AbortSignal },
    ): Promise<unknown> => {
      signals.push(options.signal);
      return reads.title(chatId);
    };
    const bindings: Record<string, object> = {
      '../usage-limited-chats-registry': { recordUsageLimitedChat: usage },
      '../resolve-workspace-display-name': {
        resolveWorkspaceRecordingSnapshot:
          reads.name ??
          ((): Promise<unknown> =>
            Promise.resolve({ name: 'Local workspace' })),
      },
      '../../canopy-runtime/desktop-runtime-access': {
        getDesktopCanopyRuntime: () => ({ query }),
        peekDesktopCanopyRuntime: () => ({ query }),
      },
      '../../services/attention-tracker': {
        getAttentionTracker: () => ({ mark }),
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, value] of Object.entries(bindings))
          jest.doMock(path, () => value);
        const { subscribeDaemonSessionEvents } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        jest.useFakeTimers({ now: START });
        await test({
          usage,
          mark,
          signals,
          deliver: (events) => {
            const connection = new AbortController();
            void Reflect.apply(subscribeDaemonSessionEvents, undefined, [
              {
                identity: { daemonEpoch: 'epoch' },
                signal: connection.signal,
                openStream: (): Promise<unknown> =>
                  Promise.resolve({
                    close: jest.fn(),
                    frames: [
                      ...events.map((event, index) => ({
                        kind: 'item',
                        item: { seq: index + 1, event },
                      })),
                      { kind: 'end', outcome: 'cancelled' },
                    ],
                  }),
              },
              connection.signal,
            ]);
            return connection;
          },
        });
      });
    } finally {
      for (const path of Object.keys(bindings)) forgetDoMock(jest, path);
    }
  }

  it.each([
    ['records the limit without a title when nothing answers', null, 5_000, ''],
    [
      'dates the limit before a read that takes two seconds',
      2_000,
      2_000,
      'Local tab',
    ],
  ])(
    '%s, then handles the next session event',
    async (_name, answersAfterMs, waitMs, chatTitle) => {
      await withReads(
        {
          title: (chatId) =>
            answersAfterMs === null
              ? never()
              : after(answersAfterMs, tab(chatId)),
        },
        async ({ usage, mark, signals, deliver }) => {
          deliver([limit, attention]);
          await jest.advanceTimersByTimeAsync(waitMs - 1);
          expect(mark).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);
          expect(usage.mock.calls).toEqual([
            [expect.objectContaining({ chatTitle, detectedAt: START })],
          ]);
          expect(mark).toHaveBeenCalledTimes(1);
          expect(signals.map((signal) => signal?.aborted)).toEqual([
            answersAfterMs === null,
          ]);
          expect(jest.getTimerCount()).toBe(0);
        },
      );
    },
  );

  it.each([
    ['with the title that arrived', true, 'Local tab'],
    ['with neither label', false, ''],
  ])(
    'records the limit within the same five seconds when the workspace name never answers, %s',
    async (_name, titled, chatTitle) => {
      await withReads(
        {
          title: (chatId) => (titled ? after(1_000, tab(chatId)) : never()),
          name: () =>
            after(6_000, null).then(() => {
              throw new Error('Too late.');
            }),
        },
        async ({ usage, mark, deliver }) => {
          deliver([limit, attention]);
          await jest.advanceTimersByTimeAsync(4_999);
          expect(usage).not.toHaveBeenCalled();
          await jest.advanceTimersByTimeAsync(1);
          expect(usage.mock.calls).toEqual([
            [
              expect.objectContaining({
                workspaceName: '',
                workspaceType: undefined,
                chatTitle,
                detectedAt: START,
              }),
            ],
          ]);
          expect(mark).toHaveBeenCalledTimes(1);
          await jest.advanceTimersByTimeAsync(1_000);
          expect(usage).toHaveBeenCalledTimes(1);
        },
      );
    },
  );

  it('dates a limit that waited behind a slow event by its own arrival', async () => {
    await withReads(
      {
        title: (chatId) =>
          chatId === 'chat' ? never() : Promise.resolve(tab(chatId)),
      },
      async ({ usage, deliver }) => {
        deliver([limit, { ...limit, scope: { ...scope, chatId: 'next' } }]);
        await jest.advanceTimersByTimeAsync(4_999);
        expect(usage).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(11);
        expect(usage.mock.calls).toEqual([
          [expect.objectContaining({ chatId: 'chat', detectedAt: START })],
          [expect.objectContaining({ chatId: 'next', detectedAt: START })],
        ]);
      },
    );
  });

  it('leaves the events behind a slow one to the next connection once this one ends', async () => {
    await withReads({ title: never }, async ({ usage, mark, deliver }) => {
      const connection = deliver([limit, attention]);
      await jest.advanceTimersByTimeAsync(1_000);
      connection.abort();
      await jest.advanceTimersByTimeAsync(4_000);
      expect(usage).toHaveBeenCalledTimes(1);
      expect(mark).not.toHaveBeenCalled();
      deliver([limit, attention]);
      await jest.advanceTimersByTimeAsync(10);
      expect(usage).toHaveBeenCalledTimes(1);
      expect(mark).toHaveBeenCalledTimes(1);
    });
  });
});

describe('CAN-9909 8a-5 writer failure isolation', () => {
  it('continues past a failed writer and acknowledges the batch without logging payloads', async () => {
    const warn = jest.fn();
    const mark = jest.fn().mockImplementationOnce(() => {
      throw new Error('private payload');
    });
    const close = jest.fn();
    const controller = new AbortController();
    const scope = {
      workspaceId: PERSONAL,
      worktreeId: 'tree',
      chatId: 'chat',
      turnRunId: 'run',
    };
    const openStream = jest
      .fn()
      .mockResolvedValueOnce({
        close,
        frames: [
          ...[1, 2].map((seq) => ({
            kind: 'item',
            item: { seq, event: { kind: 'attention', scope, reason: 'error' } },
          })),
          { kind: 'end', outcome: 'completed' },
        ],
      })
      .mockResolvedValueOnce({
        close,
        frames: [{ kind: 'end', outcome: 'cancelled' }],
      });
    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('../main-process-logging', () => ({
          logMainProcessWarn: warn,
        }));
        jest.doMock('../../services/attention-tracker', () => ({
          getAttentionTracker: (): { mark: typeof mark } => ({ mark }),
        }));
        const { subscribeDaemonSessionEvents } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        await Reflect.apply(subscribeDaemonSessionEvents, undefined, [
          {
            identity: { daemonEpoch: 'epoch' },
            signal: controller.signal,
            openStream,
          },
          controller.signal,
        ]);
        for (const daemonEpoch of ['epoch', 'restarted']) {
          openStream.mockResolvedValueOnce({
            close,
            frames: [
              {
                kind: 'item',
                item: {
                  seq: 1,
                  event: { kind: 'attention', scope, reason: 'error' },
                },
              },
              { kind: 'end', outcome: 'cancelled' },
            ],
          });
          await Reflect.apply(subscribeDaemonSessionEvents, undefined, [
            {
              identity: { daemonEpoch },
              signal: controller.signal,
              openStream,
            },
            controller.signal,
          ]);
        }
      });
      expect(mark).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('private payload');
      expect(openStream).toHaveBeenNthCalledWith(
        2,
        'worker.agent.session.events',
        { ack: 2 },
      );
      expect(openStream).toHaveBeenNthCalledWith(
        3,
        'worker.agent.session.events',
        { ack: 2 },
      );
      expect(openStream).toHaveBeenNthCalledWith(
        4,
        'worker.agent.session.events',
        { ack: undefined },
      );
      expect(close).toHaveBeenCalledTimes(4);
    } finally {
      forgetDoMock(jest, '../main-process-logging');
      forgetDoMock(jest, '../../services/attention-tracker');
    }
  });
});

describe('CAN-9909 8a-5 retry ownership', () => {
  it("never feeds main's scheduler a daemon turn's retry signal: the daemon schedules its own (CAN-9908)", async () => {
    const retry = jest.fn();
    const readChatTabRow = jest.fn();
    const scope = {
      workspaceId: PERSONAL,
      worktreeId: 'tree',
      chatId: 'chat',
      turnRunId: 'run-A',
    };
    const bindings: Record<string, object> = {
      '../transient-error-retry-service': { noteChatSessionEvent: retry },
      '../chat-snapshot-reader': {
        readChatTabRow,
        desktopChatReader: () => ({}),
      },
    };
    try {
      await jest.isolateModulesAsync(async () => {
        for (const [path, value] of Object.entries(bindings))
          jest.doMock(path, () => value);
        const { writeDaemonSessionEvent: write } =
          await import('../../canopy-runtime/daemon-agent-session-events');
        for (const errorClass of [
          'provider_temporarily_unavailable',
          'activity',
          'completed',
        ] as const)
          await write({
            kind: 'transientRetry',
            scope,
            turnId: 'message-A',
            verdict: 'retryable',
            attempt: 1,
            retryAfterMs: null,
            errorClass,
          });
      });
      expect(retry).not.toHaveBeenCalled();
      expect(readChatTabRow).not.toHaveBeenCalled();
    } finally {
      for (const path of Object.keys(bindings)) forgetDoMock(jest, path);
    }
  });
});

describe('cowork empty-entry reuse panel-layout verification (CAN-9905)', () => {
  it('skips reusing candidates whose panel-layout.json is oversized, corrupt, or a symlink, and reuses only confirmed absent or uncustomized layouts', async () => {
    const { mkdir, symlink, writeFile } = await import('node:fs/promises');
    const { getWorktreeDataDir } = await import('../paths');
    const { CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES } =
      await import('@canopy/protocol/canopy-core');

    const wsOversized = 'cowork-reuse-oversized';
    const wsCorrupt = 'cowork-reuse-corrupt';
    const wsSymlink = 'cowork-reuse-symlink';
    const wsDeep = 'cowork-reuse-deep';
    const wsLiteralNull = 'cowork-reuse-null';
    const wsAbsent = 'cowork-reuse-absent';
    publishWorkspaceRegistry(
      beginWorkspaceRegistryRead(getWorkspacesRootDir()),
      new Map([
        [PERSONAL, 'cowork'],
        [wsOversized, 'cowork'],
        [wsCorrupt, 'cowork'],
        [wsSymlink, 'cowork'],
        [wsDeep, 'cowork'],
        [wsLiteralNull, 'cowork'],
        [wsAbsent, 'cowork'],
      ]),
      new Map([
        [PERSONAL, null],
        [wsOversized, null],
        [wsCorrupt, null],
        [wsSymlink, null],
        [wsDeep, null],
        [wsLiteralNull, null],
        [wsAbsent, null],
      ]),
      { completeIndex: true },
    );

    const firstOversized = await createWorkEntry(wsOversized);
    const oversizedDir = getWorktreeDataDir(
      wsOversized,
      firstOversized.entry.id,
    );
    await mkdir(oversizedDir, { recursive: true });
    await writeFile(
      join(oversizedDir, 'panel-layout.json'),
      JSON.stringify({
        pad: 'a'.repeat(CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES + 64),
      }),
      'utf8',
    );
    const secondOversized = await createWorkEntry(wsOversized);
    expect(secondOversized.entry.id).not.toBe(firstOversized.entry.id);

    const firstCorrupt = await createWorkEntry(wsCorrupt);
    const corruptDir = getWorktreeDataDir(wsCorrupt, firstCorrupt.entry.id);
    await mkdir(corruptDir, { recursive: true });
    await writeFile(join(corruptDir, 'panel-layout.json'), '{bad-json', 'utf8');
    const secondCorrupt = await createWorkEntry(wsCorrupt);
    expect(secondCorrupt.entry.id).not.toBe(firstCorrupt.entry.id);

    const firstSymlink = await createWorkEntry(wsSymlink);
    const symlinkDir = getWorktreeDataDir(wsSymlink, firstSymlink.entry.id);
    await mkdir(symlinkDir, { recursive: true });
    const outsideTarget = join(dataRoot, '..', 'outside-panel-layout.json');
    await writeFile(
      outsideTarget,
      JSON.stringify({ hasUserChanges: false }),
      'utf8',
    );
    await symlink(outsideTarget, join(symlinkDir, 'panel-layout.json'));
    const secondSymlink = await createWorkEntry(wsSymlink);
    expect(secondSymlink.entry.id).not.toBe(firstSymlink.entry.id);

    const firstDeep = await createWorkEntry(wsDeep);
    const deepDir = getWorktreeDataDir(wsDeep, firstDeep.entry.id);
    await mkdir(deepDir, { recursive: true });
    let deep: unknown = { leaf: true };
    for (let i = 0; i < 70; i += 1) deep = { child: deep };
    await writeFile(
      join(deepDir, 'panel-layout.json'),
      JSON.stringify(deep),
      'utf8',
    );
    const secondDeep = await createWorkEntry(wsDeep);
    expect(secondDeep.entry.id).not.toBe(firstDeep.entry.id);

    const firstNull = await createWorkEntry(wsLiteralNull);
    const nullDir = getWorktreeDataDir(wsLiteralNull, firstNull.entry.id);
    await mkdir(nullDir, { recursive: true });
    await writeFile(join(nullDir, 'panel-layout.json'), 'null', 'utf8');
    const secondNull = await createWorkEntry(wsLiteralNull);
    expect(secondNull.entry.id).not.toBe(firstNull.entry.id);

    const firstAbsent = await createWorkEntry(wsAbsent);
    const secondAbsent = await createWorkEntry(wsAbsent);
    expect(secondAbsent.entry.id).toBe(firstAbsent.entry.id);
    const forcedFresh = await createWorkEntry(wsAbsent, {
      skipEmptyEntryReuse: true,
    });
    expect(forcedFresh.entry.id).not.toBe(firstAbsent.entry.id);
  });
});

registerWorkEntryLifecycleDaemonRouteSuite();
registerPersonalUpgradeConversionDaemonRouteSuite();
registerWorkspaceBoundCreateRouteSuite();
registerBackgroundServiceTryAgainSuite();
registerBackgroundServiceAgentRoomSuite();
registerBackgroundServiceIdleRoomSuite();
registerCoworkFolderCheckSuite();
registerWatcherToolArgumentsSuite();
registerBotFileCommentsRouteSuite();
registerDaemonUsageLimitNoticeSuite();
registerQueuedInTerminalNoticeSuite();
registerDaemonTurnCapabilitiesSuite();
registerDaemonTurnShellVariablesSuite();
registerDaemonAppToolsSuite();
registerDaemonBotToolsSuite();
registerNamesInRequestsSuite();
registerDaemonBotTurnSuite();
registerDaemonTurnModelGatewaySuite();
registerMemoryUpkeepRefusalSuite();
registerClaudeProjectServersRouteSuite();
registerClaudeProjectServersAppSuite();
registerDaemonWorkersListSuite();
registerToolsOnRouteSuite();

jest.setTimeout(60_000);
registerInstalledServiceLoginSuite();
