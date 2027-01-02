/**
 * @jest-environment-options {"releaseFinishedTests": true}
 */
import { dataRoot, previousDataDir } from './fixtures/work-entry-registry-root';
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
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
import type * as BotPayer from '../../bots/bot-payer';
import type { RecordSteeredInput } from '../../canopy-runtime/daemon-chat-main-hosted-inputs';
import type * as DaemonHealth from '../../canopy-runtime/electron-daemon-health';
import type * as MainProcessLogging from '../main-process-logging';
import type * as DaemonOwner from '../../canopy-runtime/electron-daemon-owner';
import type * as SessionEvents from '../../canopy-runtime/daemon-agent-session-events';
import type * as CoreClient from '@canopy/core-client';
import {
  CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES,
  CORE_RUNTIME_CLAIM_OWNER_CODES,
  type CanopyJsonValue,
  type WorkerAgentCursorFeedback,
  type WorkerAgentHostRequest,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentHostResult,
  type WorkerAgentSessionEvent,
  type WorkerAgentTurnCredentialRoute,
} from '@canopy/protocol/canopy-core';
import {
  beginWorkspaceRegistryRead,
  publishWorkspaceRegistry,
  registerWorkspaceTypes,
} from '../workspace-registry';
import {
  createWorkEntry,
  listWorkEntryIds,
  probeWorkEntryRegistryInstalled,
  setWorkEntryRegistryReconciler,
} from '../cowork-work-entries';
import { panelLayoutModePersistenceStore } from '../../panels/layout-mode-persistence';
import { getWorkspacesRootDir, getWorktreeDataDir } from '../paths';
import { createPlanEngine } from '@canopy/core-runtime/node/plans';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import * as annotationAdapter from '../../canopy-runtime/core-annotation-adapter';
import * as activeAgentOperations from '../../canopy-tools/active-agent-core-operations';
import { getTrackedPlan } from '../plan-persistence';
import { resolveTrackedPlansFilePath } from '../resolve-worktree';
import * as windowSend from '../window-send';
import { buildPersistedTurnSettlement } from '@canopy/core-runtime/node/chat/state/lib/persisted-chat-settle';
import {
  readUsageLimitedChats,
  recordInterruptedChats,
} from '../usage-limited-chats-registry';
import { forgetDoMock } from '../../../__tests__/forgetDoMock';
import { registerDaemonBotTurnSuite } from '../../app-advisor/__tests__/daemon-bot-turn-suite';
import { registerNamesInRequestsSuite } from '../../browser/__tests__/names-in-requests-suite';
import { registerBackgroundServiceAgentRoomSuite } from './background-service-agent-room-suite';
import { registerBackgroundServiceIdleRoomSuite } from './background-service-idle-room-suite';
import { registerBackgroundServiceTryAgainSuite } from './background-service-try-again-suite';
import { registerCoworkFolderCheckSuite } from './cowork-folder-check-suite';
import { registerClaudeProjectServersAppSuite } from './claude-project-servers-app-suite';
import { registerClaudeProjectServersRouteSuite } from './claude-project-servers-route-suite';
import { registerClaudeStartsSuite } from './claude-starts-suite';
import { registerCodexSettingsSuite } from './codex-settings-suite';
import { registerPersonalUpgradeConversionDaemonRouteSuite } from './personal-upgrade-conversion-daemon-route-suite';
import { registerWorkspaceBoundCreateRouteSuite } from './daemon-workspace-bound-create-route-suite';
import { registerBotFileCommentsRouteSuite } from '../../canopy-runtime/__tests__/bot-file-comments-route-suite';
import { registerDaemonBotToolsSuite } from '../../canopy-runtime/__tests__/daemon-bot-tools-suite';
import { registerDaemonTurnModelGatewaySuite } from '../../canopy-runtime/__tests__/daemon-turn-model-gateway-suite';
import { registerDaemonTurnShellVariablesSuite } from '../../canopy-runtime/__tests__/daemon-turn-shell-variables-suite';
import { registerInstalledServiceLoginSuite } from '../../canopy-runtime/__tests__/installed-service-login-suite';
import { registerQueuedInTerminalNoticeSuite } from '../../canopy-runtime/__tests__/queued-in-terminal-notice-suite';
import { registerDaemonAppToolsSuite } from '../../canopy-runtime/__tests__/daemon-app-tools-suite';
import { registerDaemonTurnCapabilitiesSuite } from '../../canopy-runtime/__tests__/daemon-turn-capabilities-suite';
import { registerToolsOnRouteSuite } from '../../canopy-runtime/__tests__/tools-on-route-suite';
import { registerMemoryUpkeepRefusalSuite } from './memory-upkeep-refusal-suite';
import { registerWatcherToolArgumentsSuite } from '../../canopy-runtime/__tests__/watcher-tool-arguments-suite';
import { registerDaemonUsageLimitNoticeSuite } from '../../canopy-runtime/__tests__/daemon-usage-limit-notice-suite';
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
const openWorkspaces = (...ids: string[]): void => {
  publishWorkspaceRegistry(
    beginWorkspaceRegistryRead(getWorkspacesRootDir()),
    new Map(ids.map((id) => [id, 'cowork'])),
    new Map(ids.map((id) => [id, null])),
    { completeIndex: true },
  );
};
const until = async (done: () => boolean): Promise<void> => {
  while (!done()) await new Promise((resolve) => setImmediate(resolve));
};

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
  openWorkspaces(PERSONAL);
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

const anyString: unknown = expect.any(String);
const field = (value: unknown, name: string): unknown =>
  typeof value === 'object' && value ? Reflect.get(value, name) : undefined;

describe('creating a task in Home', () => {
  it.each([
    ['cannot be reached', 'connection_lost', 1],
    ['is already known to be down', 'latched', 0],
  ])(
    'fails, retryable as the same create, and leaves no task behind when the background service %s',
    async (_case, reason, calls) => {
      const session = jest.fn(() =>
        Promise.reject(
          markUnreachable(new Error('Service down'), 'connection_lost'),
        ),
      );
      const unregister = registerDaemonWorktreeSettingsRoute(
        createDaemonWorktreeSettingsRoute({
          session,
          reachable: () => reason !== 'latched',
          unreachableReason: daemonUnreachableReason,
          readWorktreeRevision: () => Promise.resolve(null),
        }),
      );
      try {
        await expect(
          createWorkEntryOnDaemon(PERSONAL, { projectId: PERSONAL }),
        ).rejects.toMatchObject({
          payload: {
            kind: 'unavailable',
            details: { reason, idempotencyKey: anyString },
            retry: { kind: 'same_idempotency_key' },
          },
        });
        expect(session).toHaveBeenCalledTimes(calls);
        expect(mockOwnerConnection).not.toHaveBeenCalled();
        await expect(listWorkEntryIds(PERSONAL)).resolves.toEqual([]);
        await expect(probeWorkEntryRegistryInstalled(PERSONAL)).resolves.toBe(
          false,
        );
      } finally {
        unregister();
      }
    },
  );

  describe('while saving its panel mode is slow', () => {
    const SLOW = 'cowork-slow-mode-save';
    let calls: string[];
    let settleSave: (error?: Error) => void;
    let warn: jest.SpyInstance;

    beforeEach(async () => {
      const route = await import('../../panels/daemon-panel-layout-route');
      const logging = await import('../main-process-logging');
      openWorkspaces(PERSONAL, SLOW);
      await mkdir(dataRoot, { recursive: true });
      await writeFile(
        join(dataRoot, 'preferences.json'),
        JSON.stringify({
          preferences: { workspaceDefaultLayoutMode: 'minimal' },
        }),
      );
      const recorded: string[] = [];
      calls = recorded;
      const answer = new Promise<void>((resolve, reject) => {
        settleSave = (error): void => (error ? reject(error) : resolve());
      });
      jest
        .spyOn(route, 'initializeWorktreeModeInDaemon')
        .mockImplementation(async (_workspaceId, _entryId, mode) => {
          recorded.push(`first ${mode}`);
          await answer;
          return mode;
        });
      jest
        .spyOn(route, 'saveWorktreeModeInDaemon')
        .mockImplementation((_workspaceId, _entryId, mode) => {
          recorded.push(`then ${mode}`);
          return Promise.resolve();
        });
      warn = jest.spyOn(logging, 'logMainProcessWarn').mockReturnValue();
    });

    afterEach(async () => {
      settleSave();
      panelLayoutModePersistenceStore.resetForTests();
      jest.restoreAllMocks();
      await rm(join(dataRoot, 'preferences.json'), { force: true });
    });

    it('answers without waiting, and saves a mode chosen meanwhile after it', async () => {
      const { entry: first } = await createWorkEntry(SLOW, { title: 'First' });
      const chosen = panelLayoutModePersistenceStore.save(
        SLOW,
        first.id,
        'advanced',
      );
      const { entry: second } = await createWorkEntry(SLOW, {
        title: 'Second',
      });
      await expect(listWorkEntryIds(SLOW)).resolves.toEqual([
        second.id,
        first.id,
      ]);
      await until(() => calls.length >= 2);
      expect(calls).toEqual(['first minimal', 'first minimal']);
      settleSave();
      await chosen;
      expect(calls.slice(2)).toEqual(['then advanced']);
    });

    it('keeps the mode for later when saving it fails late', async () => {
      const { CanopyOperationError } = await import('@canopy/core-runtime');
      const { entry } = await createWorkEntry(SLOW, { title: 'Failed' });
      await until(() => calls.length > 0);
      settleSave(
        new CanopyOperationError({
          kind: 'unavailable',
          message: 'Too late.',
          retry: { kind: 'same_request' },
        }),
      );
      await until(() => warn.mock.calls.length > 0);
      const outbox: unknown = JSON.parse(
        await readFile(join(dataRoot, 'panel-layout-mode-outbox.json'), 'utf8'),
      );
      const pending: unknown = expect.arrayContaining([
        {
          projectId: SLOW,
          worktreeId: entry.id,
          mode: 'minimal',
          createdAt: entry.createdAt,
        },
      ]);
      expect(outbox).toMatchObject({ pending });
    });
  });

  const deep = (): unknown => {
    let value: unknown = { leaf: true };
    for (let level = 0; level < 70; level += 1) value = { child: value };
    return value;
  };
  it.each<[string, 'reuses' | 'leaves', string | undefined]>([
    ['with no panel layout', 'reuses', undefined],
    [
      'with an untouched panel layout',
      'reuses',
      JSON.stringify({ hasUserChanges: false }),
    ],
    [
      'whose panels were rearranged',
      'leaves',
      JSON.stringify({ hasUserChanges: true }),
    ],
    [
      'whose panel layout is too large to read',
      'leaves',
      JSON.stringify({
        hasUserChanges: false,
        pad: 'a'.repeat(CORE_PANEL_LAYOUT_WORKTREE_MAX_BYTES),
      }),
    ],
    ['whose panel layout is damaged', 'leaves', '{bad-json'],
    ['whose panel layout is empty', 'leaves', 'null'],
    [
      'whose panel layout is nested too deeply',
      'leaves',
      JSON.stringify(deep()),
    ],
    ['whose panel layout is a link', 'leaves', 'link'],
  ])('%s: %s the empty task already there', async (name, outcome, layout) => {
    const workspace = `cowork-${name.replaceAll(' ', '-')}`;
    openWorkspaces(PERSONAL, workspace);
    const { entry } = await createWorkEntry(workspace);
    const folder = getWorktreeDataDir(workspace, entry.id);
    await mkdir(folder, { recursive: true });
    const file = join(folder, 'panel-layout.json');
    if (layout === 'link') {
      const target = join(dataRoot, 'elsewhere.json');
      await writeFile(target, JSON.stringify({ hasUserChanges: false }));
      await symlink(target, file);
    } else if (layout !== undefined) await writeFile(file, layout);
    const next = await createWorkEntry(workspace);
    expect(next.entry.id === entry.id).toBe(outcome === 'reuses');
    const fresh = await createWorkEntry(workspace, {
      skipEmptyEntryReuse: true,
    });
    expect([entry.id, next.entry.id]).not.toContain(fresh.entry.id);
  });

  it('lets the background service reuse the empty task only when no title or fresh task is asked for', async () => {
    const workspace = 'cowork-reuse-in-service';
    openWorkspaces(PERSONAL, workspace);
    const { entry } = await createWorkEntry(workspace);
    const offered: unknown[] = [];
    const unregister = registerDaemonWorktreeSettingsRoute(
      createDaemonWorktreeSettingsRoute({
        session: () =>
          Promise.resolve({
            instruction: (
              _operation: string,
              request: unknown,
            ): Promise<never> => {
              offered.push(request);
              return Promise.reject(new Error('Enough was seen.'));
            },
            signal: new AbortController().signal,
            manifest: {
              has: (): boolean => true,
              schemaRevisions: new Map([['core.workEntry.create', 2]]),
            },
          }),
        unreachableReason: () => null,
        readWorktreeRevision: () => Promise.resolve(null),
      }),
    );
    try {
      for (const request of [
        {},
        { title: 'Notes' },
        { skipEmptyEntryReuse: true },
      ])
        await expect(
          createWorkEntryOnDaemon(workspace, {
            projectId: workspace,
            ...request,
          }),
        ).rejects.toThrow();
    } finally {
      unregister();
    }
    const reuseInspection: unknown = expect.objectContaining({
      emptyEntryId: entry.id,
    });
    expect(offered).toEqual([
      { workspaceId: workspace, reuseInspection },
      { workspaceId: workspace, title: 'Notes' },
      { workspaceId: workspace },
    ]);
  });
});

describe("this app as the background service's owner", () => {
  type Approval = { sessionKey: string; getWindow?: () => unknown };
  const DOUBLES: Record<string, () => object> = {
    '../../canopy-runtime/daemon-turn-capabilities': () => ({
      capabilitiesForDaemonTurn: skills,
    }),
    '../../voice/voice-bridge': () => ({ checkVoicePairing: voicePairing }),
    '../../voice-call/provider-language-model': () => ({
      answerVoiceRoute: voiceRoute,
    }),
    'node:timers/promises': () => ({
      ...jest.requireActual<object>('node:timers/promises'),
      setTimeout: (ms: number): Promise<void> => {
        sleeps.push(ms);
        now += ms;
        return Promise.resolve();
      },
    }),
    '../../canopy-runtime/electron-daemon-access': () => ({
      getElectronDaemonHost: () => Promise.resolve(host),
      peekElectronDaemonHost: () => host,
      onElectronDaemonLeaseActive: (): (() => void) => () => undefined,
      refuseAnotherBuild: (): Promise<void> => Promise.resolve(),
    }),
    '@canopy/core-client/node': () => ({
      ...jest.requireActual<object>('@canopy/core-client/node'),
      probeCanopyDaemon: async (options: {
        connect: (endpoint: unknown, setup: unknown) => Promise<unknown>;
      }) => ({
        kind: 'live',
        descriptor: {},
        value: await options.connect(
          { kind: 'socket', path: '/run/core.sock', auth: {} },
          { timeoutMs: 1_000, signal: new AbortController().signal },
        ),
      }),
    }),
    '../../canopy-runtime/electron-daemon-connection': () => ({
      ...jest.requireActual<object>(
        '../../canopy-runtime/electron-daemon-connection',
      ),
      createElectronDaemonConnectionService: (options: {
        attach: (signal: AbortSignal) => Promise<unknown>;
      }) => ({
        get: async () => ({
          signal: lease.signal,
          close: () => Promise.resolve(),
          client: await options.attach(new AbortController().signal),
        }),
        dispose: () => Promise.resolve(),
      }),
    }),
    '@canopy/core-runtime/node/agent/hosting': () => ({
      ...jest.requireActual<object>('@canopy/core-runtime/node/agent/hosting'),
      isAgentDaemonHostingRequired: () => runsAgents,
    }),
    '../../power/wake-lock-service': () => ({
      getWakeLockService: () => ({
        acquire: (key: string) => awake.add(key),
        release: (key: string) => awake.delete(key),
      }),
    }),
    '../../agents/ai-credits-routing': () => ({
      resolveAiCreditsRoutingOverride: routing,
      subscribeAiCreditsRoutingModeChanges: () => () => undefined,
    }),
    '../../agents/codex-gateway-proxy-service': () => ({
      getCodexGatewayProxyService: () => ({
        unregisterRoutesForSession: forgetRoute,
      }),
    }),
    '../../helper-runs/structured-helper-ports': () => ({
      ...jest.requireActual<object>(
        '../../helper-runs/structured-helper-ports',
      ),
      createDesktopStructuredHelperPorts: () => ({
        routes: { resolve: helperRoute },
      }),
    }),
    '../../approvals/approval-service': () => ({
      createApprovalSession: (context: Approval) => {
        approvals.push(context);
        return {
          check: (check: { kind: string }) => {
            checked.push(check.kind);
            return Promise.resolve(
              check.kind === 'command'
                ? { decision: 'deny', message: 'Saved rule.', stopTurn: true }
                : { decision: 'allow' },
            );
          },
          dispose: () => ended.push(context.sessionKey),
        };
      },
    }),
  };

  let owner: typeof DaemonOwner;
  let health: typeof DaemonHealth;
  let CanopyClientError: typeof CoreClient.CanopyClientError;
  let now: number;
  const sleeps: number[] = [];

  let otherCopy = 0;
  let ours: boolean;
  let offersClaim: boolean;
  let runsAgents: boolean;
  const opened: string[] = [];
  let lease: AbortController;
  let connection: AbortController;
  let custody: 'desktop' | 'daemon' | 'shared' | undefined;
  let daemonEpoch: string;
  let revision: number | undefined;
  const beforeClaim = jest.fn<void, []>();
  const claim = jest.fn<Promise<void>, [string, { secret: string }]>();
  const approached = jest.fn<void, [unknown]>();
  const claimClosed = jest.fn<Promise<void>, []>();
  const connected = jest.fn<void, []>();
  const channel: {
    params?: unknown;
    closed: boolean;
    onFrame?: (
      frame:
        | { kind: 'item'; item: WorkerAgentHostRequestsItem }
        | { kind: 'end' },
    ) => void;
  } = { closed: false };

  const logged = jest.fn<void, [string, unknown?]>();
  const skills = jest.fn<Promise<object>, []>();
  const voiceRoute = jest.fn<Promise<object>, []>();
  const voicePairing = jest.fn<object, unknown[]>();
  const awake = new Set<string>();
  const routing = jest.fn<Promise<unknown>, unknown[]>();
  const forgetRoute = jest.fn<void, [unknown]>();
  const helperRoute = jest.fn<Promise<unknown>, [{ model: string }]>();
  const approvals: Approval[] = [];
  const checked: string[] = [];
  const ended: string[] = [];
  const respond = jest.fn<
    Promise<{ outcome: 'applied' | 'already_settled' }>,
    [string, { requestId: string; result: WorkerAgentHostResult }, unknown]
  >();

  const host = {
    authorityId: 'authority-1',
    launch: {
      dataRootHash: 'a'.repeat(64),
      ports: {
        supervisor: {
          inspectProcess: (): Promise<object> =>
            Promise.resolve({ startIdentity: `copy-${otherCopy}` }),
        },
      },
    },
    owner: {
      isSpawnedDaemon: (): Promise<boolean> => Promise.resolve(ours),
      hasSpawned: (): boolean => true,
      claim: async (
        _signal: AbortSignal,
        send: (secret: string) => Promise<void>,
      ): Promise<void> => {
        beforeClaim();
        await send('secret');
      },
      connectClaim: (options: unknown): Promise<object> => {
        approached(options);
        return Promise.resolve({
          manifest: { has: () => offersClaim },
          instruction: claim,
          close: claimClosed,
        });
      },
      connect: (): Promise<object> => {
        connected();
        const epoch = daemonEpoch;
        return Promise.resolve({
          signal: connection.signal,
          identity: { runtimeId: 'daemon', daemonEpoch },
          runtime: custody ? { agentCustody: custody } : {},
          manifest: {
            schemaRevisions: new Map(
              revision ? [['worker.agent.hostRequests', revision]] : [],
            ),
          },
          close: () => Promise.resolve(),
          openStream: (
            name: string,
            params: unknown,
            { onFrame }: { onFrame?: typeof channel.onFrame } = {},
          ) => {
            opened.push(`${epoch}: ${name}`);
            Object.assign(channel, { params, onFrame });
            return Promise.resolve({ close: () => (channel.closed = true) });
          },
          instruction: respond,
        });
      },
    },
  };

  beforeEach(async () => {
    for (const list of [sleeps, approvals, checked, ended, opened])
      list.length = 0;
    awake.clear();
    for (const mock of [
      routing,
      forgetRoute,
      helperRoute,
      approached,
      connected,
      logged,
      skills,
      voiceRoute,
      voicePairing,
    ])
      mock.mockReset();
    claimClosed.mockReset().mockResolvedValue(undefined);
    beforeClaim.mockReset();
    claim.mockReset().mockImplementation(() => {
      ours = true;
      return Promise.resolve();
    });
    respond.mockReset().mockResolvedValue({ outcome: 'applied' });
    Object.assign(channel, {
      params: undefined,
      onFrame: undefined,
      closed: false,
    });
    ours = true;
    offersClaim = true;
    runsAgents = false;
    custody = undefined;
    daemonEpoch = 'first';
    revision = 3;
    lease = new AbortController();
    connection = new AbortController();
    mockAppIsPackaged = true;
    await jest.isolateModulesAsync(() => {
      for (const [path, double] of Object.entries(DOUBLES))
        jest.doMock(path, double);
      jest
        .spyOn(
          jest.requireActual<typeof MainProcessLogging>(
            '../main-process-logging',
          ),
          'logMainProcessWarn',
        )
        .mockImplementation(logged);
      owner = jest.requireActual<typeof DaemonOwner>(
        '../../canopy-runtime/electron-daemon-owner',
      );
      health = jest.requireActual<typeof DaemonHealth>(
        '../../canopy-runtime/electron-daemon-health',
      );
      ({ CanopyClientError } = jest.requireActual<typeof CoreClient>(
        '@canopy/core-client',
      ));
      return Promise.resolve();
    });
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await owner.disposeDaemonPipelineOwner();
    for (const path of Object.keys(DOUBLES)) forgetDoMock(jest, path);
  });

  describe('when it did not start the service itself', () => {
    const attach = (): Promise<unknown> =>
      owner.getDaemonPipelineOwnerClient().catch((error: unknown) => error);
    type ClaimCode =
      (typeof CORE_RUNTIME_CLAIM_OWNER_CODES)[keyof typeof CORE_RUNTIME_CLAIM_OWNER_CODES];
    const refused = (code: ClaimCode, ownerPid?: number): Error =>
      new CanopyClientError({
        kind: 'unavailable',
        code,
        message: 'Refused.',
        ...(ownerPid !== undefined && { details: { ownerPid } }),
        retry: { kind: 'never' },
      });
    const { ownerAlive, ownerUnknown, peerRefused, invalidState } =
      CORE_RUNTIME_CLAIM_OWNER_CODES;

    beforeEach(() => {
      ours = false;
      now = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });

    it('takes the service over, waiting for an earlier window that is still closing', async () => {
      claim
        .mockRejectedValueOnce(refused(ownerAlive))
        .mockRejectedValueOnce(refused(ownerUnknown));
      await expect(attach()).resolves.toHaveProperty('identity');
      expect(claim).toHaveBeenCalledTimes(3);
      expect(approached.mock.calls).toEqual([
        [
          expect.objectContaining({
            endpoint: { kind: 'socket', path: '/run/core.sock', auth: {} },
            clientName: 'desktop',
          }),
        ],
      ]);
      expect(claimClosed).toHaveBeenCalledTimes(1);
      expect(connected).toHaveBeenCalledTimes(1);
      expect(claim).toHaveBeenLastCalledWith('core.runtime.claimOwner', {
        secret: 'secret',
      });
      expect(sleeps).toEqual([2_000, 2_000]);
      await attach();
      expect(owner.daemonOwnerClaims()).toBe(1);
    });

    it('names another copy of the app that holds the service only while the service just said so', async () => {
      for (const [answer, named] of [
        [refused(ownerAlive, process.ppid), { pid: process.ppid }],
        [refused(ownerAlive), { pid: null }],
        [refused(ownerAlive, process.pid), undefined],
        [refused(ownerAlive, process.ppid), { pid: process.ppid }],
        [refused(ownerUnknown), undefined],
        [refused(ownerAlive, process.ppid), { pid: process.ppid }],
      ] as const) {
        const asked = performance.now();
        otherCopy += 1;
        claim.mockRejectedValue(answer);
        await attach();
        const other = owner.otherDaemonOwner(asked);
        if (named) expect(other).toMatchObject(named);
        else expect(other).toBeUndefined();
      }
      expect(
        owner.otherDaemonOwner(performance.now() + 60_000),
      ).toBeUndefined();
      expect(owner.daemonOwnerClaims()).toBe(0);
      otherCopy += 1;
      claim.mockReset().mockImplementation(() => {
        ours = true;
        return Promise.resolve();
      });
      await expect(attach()).resolves.toHaveProperty('identity');
      expect(owner.otherDaemonOwner(0)).toBeUndefined();
    });

    it('takes back a service another copy took while this app was away, once that copy is gone', async () => {
      ours = true;
      const turnedAway = new CanopyClientError({
        kind: 'unauthenticated',
        message: 'The owner proof was refused.',
        retry: { kind: 'never' },
      });
      const turnAway = (): never => {
        throw turnedAway;
      };
      connected.mockImplementation(turnAway);
      claim.mockRejectedValue(refused(ownerAlive, process.ppid));
      const asked = performance.now();
      await expect(attach()).resolves.toBe(turnedAway);
      expect(owner.isDaemonOwnerRefusedForGood(turnedAway)).toBe(true);
      expect(claim).toHaveBeenCalledTimes(1);
      expect(sleeps).toEqual([]);
      expect(owner.otherDaemonOwner(asked)).toMatchObject({
        pid: process.ppid,
      });
      claim.mockReset().mockResolvedValue();
      const held = await attach();
      expect(held).toMatchObject({
        payload: {
          message:
            'Another app window still owns the background service. Quit it, then try again.',
        },
      });
      expect(owner.isDaemonOwnerUnavailable(held)).toBe(true);
      expect(claim).not.toHaveBeenCalled();

      otherCopy += 1;
      connected.mockReset().mockImplementationOnce(turnAway);
      await expect(attach()).resolves.toHaveProperty('identity');
      expect(claim).toHaveBeenCalledTimes(1);
      expect(owner.otherDaemonOwner(asked)).toBeUndefined();
    });

    it('gives up after 30 s with the reason, asks once at the next try, and takes over once it can', async () => {
      const answer = claim.getMockImplementation();
      claim.mockImplementation(() => Promise.reject(refused(ownerAlive)));
      const error = await attach();
      expect(error).toMatchObject({
        payload: {
          kind: 'failed_precondition',
          message:
            'Another app window still owns the background service. Quit it, then try again.',
          retry: { kind: 'never' },
        },
      });
      expect(owner.isDaemonOwnerUnavailable(error)).toBe(true);
      expect(claim).toHaveBeenCalledTimes(15);
      expect(sleeps).toHaveLength(14);
      await expect(attach()).resolves.toMatchObject({
        payload: { kind: 'failed_precondition' },
      });
      expect(claim).toHaveBeenCalledTimes(16);
      expect(sleeps).toHaveLength(14);
      expect(connected).not.toHaveBeenCalled();
      if (answer) claim.mockImplementation(answer);
      await expect(attach()).resolves.toHaveProperty('identity');
    });

    it.each<[string, () => unknown]>([
      [
        'refuses this user',
        (): unknown => claim.mockRejectedValue(refused(peerRefused)),
      ],
      [
        'is in no state to be taken over',
        (): unknown => claim.mockRejectedValue(refused(invalidState)),
      ],
      ['does not offer it', (): boolean => (offersClaim = false)],
      ['still names another owner', (): unknown => claim.mockResolvedValue()],
    ])('does not act as owner when the service %s', async (_case, prepare) => {
      prepare();
      expect(owner.isDaemonOwnerUnavailable(await attach())).toBe(true);
      expect(connected).not.toHaveBeenCalled();
      expect(sleeps).toEqual([]);
    });

    it.each<[string, () => unknown, number]>([
      ['before it asks', (): void => owner.beginDaemonOwnerQuit(), 0],
      [
        'as it is about to ask',
        (): unknown =>
          beforeClaim.mockImplementation(() => owner.beginDaemonOwnerQuit()),
        0,
      ],
      [
        'while it is asking again',
        (): unknown =>
          claim.mockImplementation(() => {
            owner.beginDaemonOwnerQuit();
            return Promise.reject(refused(ownerUnknown));
          }),
        1,
      ],
    ])(
      'never takes the service over once a quit begins %s',
      async (_case, prepare, asked) => {
        prepare();
        expect(owner.isDaemonOwnerUnavailable(await attach())).toBe(true);
        expect(claim).toHaveBeenCalledTimes(asked);
        expect(connected).not.toHaveBeenCalled();
      },
    );

    it('reaches only a service it started during a quit, and runs each quit step once', async () => {
      const step = jest.fn();
      owner.onDaemonOwnerQuit(() => {
        throw new Error('broken step');
      });
      owner.onDaemonOwnerQuit(step);
      expect(owner.isDaemonOwnerQuitting()).toBe(false);
      expect(step).not.toHaveBeenCalled();
      owner.beginDaemonOwnerQuit();
      owner.beginDaemonOwnerQuit();
      expect(owner.isDaemonOwnerQuitting()).toBe(true);
      expect(step).toHaveBeenCalledTimes(1);
      owner.onDaemonOwnerQuit(step);
      expect(step).toHaveBeenCalledTimes(2);
      expect(owner.isDaemonOwnerUnavailable(await attach())).toBe(true);
      expect(approached).not.toHaveBeenCalled();
      ours = true;
      await expect(attach()).resolves.toHaveProperty('identity');
      expect(claim).not.toHaveBeenCalled();
    });
  });

  it("follows the service's turns only once agents run in it", async () => {
    await owner.getDaemonPipelineOwnerClient();
    custody = 'daemon';
    daemonEpoch = 'second';
    runsAgents = true;
    await owner.getDaemonPipelineOwnerClient();
    await until(() => opened.length > 0);
    expect(opened).toEqual(['second: worker.agent.session.events']);
  });

  describe("answering its agents' requests", () => {
    let requests = 0;
    const send = (request: WorkerAgentHostRequest['request']): string => {
      const requestId = `request-${(requests += 1)}`;
      channel.onFrame?.({
        kind: 'item',
        item: {
          requestId,
          deadlineAt: new Date(Date.now() + 60_000).toISOString(),
          request,
        },
      });
      return requestId;
    };
    const ask = async (
      request: WorkerAgentHostRequest['request'],
    ): Promise<WorkerAgentHostResult | undefined> => {
      const requestId = send(request);
      const answers = (): WorkerAgentHostResult[] =>
        respond.mock.calls
          .filter(([, answer]) => answer.requestId === requestId)
          .map(([, { result }]) => result);
      await until(() => answers().length > 0);
      return answers()[0];
    };
    const open = (): Promise<void> =>
      owner.ensureDaemonAgentOwnerSettlement(() => true);
    const said = (): string => JSON.stringify(respond.mock.calls);

    const SINCE: [revision: number, ...offers: string[]][] = [
      [2, 'proxyFreeHelperRoutes'],
      [3, 'claudeWorkerToolApprovals'],
      [4, 'turnCredentialAttestations'],
      [5, 'modelDefaults'],
      [6, 'claudeTerminalHooks'],
      [7, 'voicePairing', 'promptSuggestions', 'modelDefaultsAnyProvider'],
      [10, 'botOriginOffers'],
      [12, 'scheduleOffers'],
      [13, 'turnBilling'],
      [14, 'commentNotices'],
      [15, 'interfaceRequests'],
      [16, 'turnCapabilities'],
      [19, 'appTools'],
      [20, 'voiceRoutes'],
      [21, 'voiceCreditsUntilReset'],
      [22, 'editorTools'],
      [25, 'botTools'],
      [26, 'turnModelGateways'],
      [28, 'turnMcpServers', 'agentSecrets'],
      [29, 'visualRenders', 'autoDeleteTool'],
      [30, 'botAgents'],
      [32, 'baseBranchTool'],
      [36, 'delegatePayers'],
      [37, 'delegateItems'],
      [39, 'turnShellVariables'],
      [40, 'openCodeSignIn'],
      [45, 'inputHistory'],
      [48, 'cursorFeedback'],
      [52, 'copilotTurns'],
      [53, 'coworkMcpServers'],
      [54, 'coworkCopilot'],
      [61, 'copilotSignIn'],
      [64, 'unrecordedStarters'],
      [66, 'billedHelperRoutes'],
    ];
    const CODEX_SECRETS = [50, 46, 33];
    const EDGES = [...SINCE.map(([since]) => since), ...CODEX_SECRETS].flatMap(
      (since) => [since - 1, since],
    );
    it.each<[number | undefined, typeof custody]>([
      [undefined, undefined],
      [2, 'desktop'],
      [2, 'shared'],
      ...[...new Set(EDGES)]
        .sort((left, right) => left - right)
        .map((since): [number, undefined] => [since, undefined]),
    ])(
      'offers a service at revision %s only what it understands',
      async (offered, reported) => {
        revision = offered;
        custody = reported;
        await owner.ensureDaemonAgentOwnerSettlement(() => true, {
          forHelper: true,
        });
        const secrets = CODEX_SECRETS.find((since) => since <= (offered ?? 1));
        expect(channel.params).toEqual({
          ...(secrets && { codexSecretsRevision: secrets }),
          ...Object.fromEntries(
            SINCE.filter(([since]) => since <= (offered ?? 1)).flatMap(
              ([, ...offers]) => offers.map((offer) => [offer, true]),
            ),
          ),
        });
      },
    );

    it('leaves a service that runs on its own alone, and says why a helper cannot run', async () => {
      custody = 'daemon';
      const seen: boolean[] = [];
      const stop = owner.onDaemonSelfCustodyChanged((own): void => {
        seen.push(own);
      });
      try {
        await open();
        expect(seen).toEqual([false, true]);
      } finally {
        stop();
      }
      expect(channel.onFrame).toBeUndefined();
      const helper = owner.ensureDaemonAgentOwnerSettlement(
        (): boolean => true,
        {
          forHelper: true,
        },
      );
      await expect(helper).rejects.toMatchObject({
        name: 'DaemonSelfCustodyHelperError',
      });
      await expect(helper).rejects.toThrow(
        'while the background service runs on its own',
      );
      await expect(owner.getDaemonPipelineOwnerClient()).resolves.toBeDefined();
    });

    it('lends a helper its own login, never a route through a local proxy or credits', async () => {
      const LOOPBACK = 'http://127.0.0.1:41234/proxy';
      const released: string[] = [];
      const routes: Record<string, object> = {
        accountProxyRouted: { accountProxyRouted: true },
        modelGatewayRouted: { aiCreditsRouted: true, modelGatewayRouted: true },
        aiCreditsRouted: { aiCreditsRouted: true },
        native: { envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' } },
      };
      helperRoute.mockImplementation(({ model }) =>
        Promise.resolve({
          harness: 'claude',
          providerType: 'claude',
          source: 'claude-subscription',
          sdkModel: 'claude-haiku',
          envOverride: { ANTHROPIC_BASE_URL: LOOPBACK },
          aiCreditsRouted: false,
          ...routes[model],
          release: () => released.push(model),
        }),
      );
      const resolve = (
        model: string,
      ): Promise<WorkerAgentHostResult | undefined> =>
        ask({
          kind: 'helper.route.resolve',
          model,
          routing: { onDeviceOnly: false, personalGatewaySwap: false },
        });
      await open();
      const refusals = [
        'accountProxyRouted',
        'modelGatewayRouted',
        'aiCreditsRouted',
      ];
      for (const reason of refusals)
        expect(await resolve(reason)).toEqual({
          status: 'unavailable',
          reason,
        });
      expect(released).toEqual(refusals);
      expect(said()).not.toContain(LOOPBACK);

      const native = await resolve('native');
      expect(native).toEqual({
        status: 'route',
        route: {
          leaseId: anyString,
          harness: 'claude',
          providerType: 'claude',
          source: 'claude-subscription',
          sdkModel: 'claude-haiku',
          envOverride: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
          aiCreditsRouted: false,
        },
      });
      expect(released).toEqual(refusals);
      await ask({
        kind: 'helper.route.release',
        leaseId: native?.status === 'route' ? native.route.leaseId : '',
      });
      expect(released).toEqual([...refusals, 'native']);
      await resolve('native');
      channel.onFrame?.({ kind: 'end' });
      expect(released).toEqual([...refusals, 'native', 'native']);
    });

    it('decides a worker tool use only in the session opened for it, with no window to ask', async () => {
      const cwd = join(dataRoot, 'worker-cwd');
      const openSession = (
        workerSessionId: string,
        fields: object = {},
      ): Extract<
        WorkerAgentHostRequest['request'],
        { kind: 'claudeWorker.approval.open' }
      > => ({
        kind: 'claudeWorker.approval.open',
        workerSessionId,
        cwd,
        mode: 'ask',
        planMode: false,
        allowances: [],
        ...fields,
      });
      const check = (
        workerSessionId: string,
        toolName: string,
        toolInput: CanopyJsonValue,
      ): Promise<WorkerAgentHostResult | undefined> =>
        ask({
          kind: 'claudeWorker.approval.check',
          workerSessionId,
          toolName,
          toolInput,
          toolUseId: `toolu-${toolName}`,
        });
      const close = (
        workerSessionId: string,
      ): Promise<WorkerAgentHostResult | undefined> =>
        ask({ kind: 'claudeWorker.approval.close', workerSessionId });
      const decision = (fields: object): object => ({
        status: 'claudeWorker.approval.decision',
        ...fields,
      });
      const unknown = decision({
        decision: 'deny',
        message: 'Approval session is unavailable.',
      });
      const opened = { status: 'claudeWorker.approval.opened' };
      const path = { file_path: join(cwd, 'a') };
      await open();
      expect(await check('w-1', 'Read', path)).toEqual(unknown);

      expect(
        await ask(
          openSession('w-1', {
            workspaceId: 'project-1',
            worktreeId: 'worktree-1',
            allowances: ['toolSearch', 'reportStructuredResult'],
          }),
        ),
      ).toEqual(opened);
      const key = (id: string): string => `daemon-claude-worker:${id}`;
      const allow = (target: object): unknown =>
        expect.objectContaining({ behavior: 'allow', target });
      expect(approvals).toEqual([
        expect.objectContaining({
          sessionKey: key('w-1'),
          chatId: key('w-1'),
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          workspaceRoot: cwd,
          mode: 'ask',
          provider: 'claude',
          chatTurn: false,
          trackChatTurn: false,
          sessionRules: [
            allow({ kind: 'tool', toolName: 'ToolSearch' }),
            allow({
              kind: 'mcp',
              server: anyString,
              tool: 'ReportStructuredResult',
            }),
          ],
        }),
      ]);
      const [context] = approvals;
      expect(context?.getWindow?.()).toBe(null);
      expect(await ask(openSession('w-1', { mode: 'full-access' }))).toEqual({
        status: 'failure',
        message: 'This Claude worker approval session is already open.',
      });
      expect(approvals).toHaveLength(1);

      expect(await check('w-1', 'Read', path)).toEqual(
        decision({ decision: 'allow' }),
      );
      expect(await check('w-1', 'Bash', { command: 'rm -rf /' })).toEqual(
        decision({ decision: 'deny', message: 'Saved rule.', stopTurn: true }),
      );
      const before = checked.length;
      expect(await check('w-1', 'Read', 'not-an-object')).toEqual(
        decision({ decision: 'deny', message: 'Invalid tool name or input.' }),
      );
      expect(checked).toHaveLength(before);
      expect(said()).not.toContain('rm -rf');
      await close('w-1');
      expect(ended).toEqual([key('w-1')]);
      expect(await check('w-1', 'Read', path)).toEqual(unknown);

      respond.mockRejectedValueOnce(new Error('connection lost'));
      send(openSession('w-lost'));
      await until(() => ended.includes(key('w-lost')));
      expect(await ask(openSession('w-lost'))).toEqual(opened);
      await close('w-lost');

      await ask(openSession('w-2', { mode: 'auto' }));
      expect(approvals.at(-1)).toMatchObject({
        projectId: 'workers',
        worktreeId: 'workers',
        mode: 'auto',
      });
      channel.onFrame?.({ kind: 'end' });
      expect(ended).toEqual(['w-1', 'w-lost', 'w-lost', 'w-2'].map(key));
      expect(channel.closed).toBe(true);
    });

    it('says whether the app is packaged, and which model a turn runs on, never its keys', () =>
      jest.isolateModulesAsync(async () => {
        await open();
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
        for (const isPackaged of [true, false]) {
          mockAppIsPackaged = isPackaged;
          expect(await ask({ kind: 'owner.app.isPackaged' })).toEqual({
            status: 'packaged',
            isPackaged,
          });
        }
        const model = 'claude-sonnet-4-6';
        const turn = {
          turnRunId: 'turn-1',
          routeSessionId: 'their-route',
          workspaceId: 'ws-1',
        };
        const route = {
          ...turn,
          kind: 'owner.model.routing',
          provider: 'claude',
          model,
        } as const;
        const override = {
          provider: 'claude',
          model,
          env: { ANTHROPIC_API_KEY: 'secret-key' },
          codexConfig: { token: 'secret-token' },
          accountProxyConnectionId: 'secret-connection',
        };
        routing.mockResolvedValueOnce({
          ...override,
          modelGatewayRouted: true,
        });
        expect(await ask(route)).toEqual({
          status: 'model.routing',
          override: {
            provider: 'claude',
            model,
            modelGatewayRouted: true,
            accountProxyRouted: false,
          },
        });
        expect(routing).toHaveBeenLastCalledWith(
          model,
          'claude',
          undefined,
          expect.any(String),
          expect.objectContaining({
            environmentRuntime: 'agent',
            workspaceId: 'ws-1',
          }),
        );
        routing.mockResolvedValueOnce(override);
        const invocation = {
          source: 'claude-managed',
          harness: 'claude',
          runtimeModel: model,
          aiCreditsRouted: true,
          modelGatewayRouted: false,
          accountProxyRouted: false,
        };
        expect(
          await ask({
            ...turn,
            kind: 'owner.model.invocation',
            harness: 'claude',
            model,
          }),
        ).toEqual({ status: 'model.invocation', invocation });
        routing.mockResolvedValueOnce(null);
        expect(
          await ask({
            ...turn,
            kind: 'owner.model.invocation',
            harness: 'codex',
          }),
        ).toEqual({
          status: 'model.invocation',
          invocation: {
            ...invocation,
            source: 'codex-managed',
            harness: 'codex',
            runtimeModel: '',
            aiCreditsRouted: false,
          },
        });
        for (const failed of [
          (): unknown =>
            routing.mockRejectedValueOnce(new Error('secret-bill')),
          (): unknown =>
            routing.mockResolvedValueOnce({ ...override, provider: 'cursor' }),
        ]) {
          failed();
          expect(await ask(route)).toEqual({
            status: 'failure',
            message:
              'The desktop could not resolve model routing for this turn.',
          });
        }
        expect(said()).not.toContain('secret');
        const used = routing.mock.calls.map(([, , , session]) => session);
        expect(new Set(used).size).toBe(5);
        expect(used).not.toContain('their-route');
        expect(forgetRoute.mock.calls.map(([session]) => session)).toEqual(
          used,
        );
      }));

    const chat = {
      workspaceId: 'ws',
      worktreeId: 'wt',
      chatId: 'chat',
    };
    const attest = (
      attemptRef: string,
      provider: 'claude' | 'codex',
      route: WorkerAgentTurnCredentialRoute,
      fields: object = {},
      scope: typeof chat = chat,
    ): Promise<WorkerAgentHostResult | undefined> =>
      ask({
        kind: 'owner.turnCredential.attest',
        binding: {
          attemptRef,
          admissionGeneration: 1,
          scope,
          provider,
          route,
        },
        ...fields,
      });

    const NATIVE = {
      route: 'native_subscription',
      quota: 'clear',
      userCredential: false,
      nativeAccountChangedAtMs: null,
      modAdmission: false,
      modSurface: false,
    };

    describe('who pays for a turn it runs', () => {
      const MODEL = { claude: 'claude-opus-5', codex: 'gpt-5.5' } as const;
      const CHAT = { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' };
      const CREDITS = {
        aiCreditsRouting: { active: true, scope: 'persistent', activatedAt: 1 },
      };
      const OWN = { subscriptionBillingOverride: true };
      const SIGN_IN_ONLY = { ownSignInOnly: true };
      const PAID = {
        native: null,
        aiCredits: {},
        accountProxy: { accountProxyRouted: true },
        modelGateway: { modelGatewayRouted: true },
      } as const;
      const KEY = { ANTHROPIC_API_KEY: 'sk-ant-key-canary' };
      const TOKEN = { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat-canary' };
      const OPENAI = { OPENAI_API_KEY: 'sk-canary' };
      const CODEX = { CODEX_API_KEY: 'sk-canary' };
      const AZURE = { AZURE_OPENAI_API_KEY: 'sk-canary' };
      type Agent = keyof typeof MODEL;
      interface World {
        at?: number;
        payer?: keyof typeof PAID;
        env?: Record<string, string>;
        signedIn?: boolean;
        codexProvider?: object | 'unreadable';
        organization?: boolean;
        doubles?: Record<string, () => object>;
      }
      const readsCodex = jest.fn();
      const inWorld = async (
        agent: Agent,
        world: World,
        run: () => Promise<void>,
      ): Promise<void> => {
        revision = world.at ?? 47;
        const paid = PAID[world.payer ?? 'native'];
        routing.mockResolvedValue(
          paid && { provider: agent, model: MODEL[agent], env: {}, ...paid },
        );
        readsCodex.mockReset().mockImplementation(() =>
          world.codexProvider === 'unreadable'
            ? Promise.reject(new Error('No answer.'))
            : Promise.resolve({
                config: world.codexProvider
                  ? {
                      model_provider: 'mine',
                      model_providers: { mine: world.codexProvider },
                    }
                  : {},
              }),
        );
        const doubles: Record<string, () => object> = {
          '../../pipelines/config-paths': () => ({
            ...jest.requireActual<object>('../../pipelines/config-paths'),
            getEnhancedEnv: () => ({ ...world.env }),
          }),
          '../../agents/work-owner': () => ({
            prepareSessionWorkOwner: () => ({
              owner: Promise.resolve(
                world.organization
                  ? { kind: 'organization', organizationId: 'org-1' }
                  : { kind: 'personal' },
              ),
              commit: () => true,
            }),
          }),
          '../../auth/provider-auth-state': () => ({
            isProviderNativelyAuthenticatedForRouting: () =>
              Promise.resolve(world.signedIn ?? true),
          }),
          '../resolve-worktree': () => ({ resolveWorktreeCwd: () => '/repo' }),
          '../../codex/runtime-service': () => ({
            getCodexRuntimeService: () => ({
              admin: () => ({ request: readsCodex }),
            }),
          }),
          ...world.doubles,
        };
        try {
          await jest.isolateModulesAsync(async () => {
            for (const [path, double] of Object.entries(doubles))
              jest.doMock(path, double);
            await open();
            await run();
          });
        } finally {
          for (const path of Object.keys(doubles)) forgetDoMock(jest, path);
        }
      };
      const unserved = async (
        agent: Agent,
        world: World,
        chat: object = {},
        model: string = MODEL[agent],
      ): Promise<unknown> => {
        let answer: unknown;
        await inWorld(agent, world, async () => {
          answer = await owner.unservedTurnBilling(
            agent,
            { ...CHAT, ...chat },
            model,
          );
        });
        return answer;
      };

      it.each<[string, Agent, World, object, unknown]>([
        [
          'AI Credits',
          'claude',
          { at: 13, payer: 'aiCredits' },
          CREDITS,
          undefined,
        ],
        [
          'AI Credits',
          'codex',
          { at: 13, payer: 'aiCredits' },
          CREDITS,
          undefined,
        ],
        [
          'AI Credits, for every chat',
          'codex',
          { at: 13, payer: 'aiCredits' },
          {},
          undefined,
        ],
        [
          'the account proxy',
          'codex',
          { at: 13, payer: 'accountProxy' },
          {},
          undefined,
        ],
        ['"My subscription"', 'codex', { at: 13 }, OWN, undefined],
        ['"My subscription"', 'claude', { at: 13 }, OWN, undefined],
        [
          'AI Credits, in a service that reads no billing',
          'claude',
          { at: 12, payer: 'aiCredits' },
          CREDITS,
          'billed_route',
        ],
        [
          'the account proxy, in a service that reads no billing',
          'codex',
          { at: 12, payer: 'accountProxy' },
          {},
          'billed_route',
        ],
        [
          '"My subscription", in a service that reads no billing',
          'codex',
          { at: 12 },
          OWN,
          'billed_route',
        ],
        [
          'AI Credits that cannot pay',
          'claude',
          { at: 13 },
          CREDITS,
          'credits_cannot_pay',
        ],
        [
          'AI Credits that cannot pay',
          'codex',
          { at: 13 },
          CREDITS,
          'credits_cannot_pay',
        ],
        [
          'AI Credits that cannot pay, though the proxy would',
          'claude',
          { at: 13, payer: 'accountProxy' },
          CREDITS,
          'credits_cannot_pay',
        ],
        [
          'AI Credits that cannot pay, though the proxy would',
          'codex',
          { at: 13, payer: 'accountProxy' },
          CREDITS,
          'credits_cannot_pay',
        ],
        [
          'AI Credits that cannot pay, though a key would',
          'claude',
          { env: KEY },
          CREDITS,
          'credits_cannot_pay',
        ],
        [
          'AI Credits that cannot pay, though a sign-in token would',
          'claude',
          { env: TOKEN },
          CREDITS,
          'credits_cannot_pay',
        ],
        ['a key', 'claude', { env: KEY }, {}, undefined],
        ['a sign-in token', 'claude', { env: TOKEN }, {}, undefined],
        [
          'a sign-in token an older service cannot use',
          'claude',
          { at: 46, env: TOKEN },
          {},
          'app_token',
        ],
        [
          'a damaged billing choice',
          'claude',
          {},
          { aiCreditsRouting: { active: true, scope: 'weekly' } },
          'billed_route',
        ],
        [
          'the proxy, where only the own sign-in may',
          'codex',
          { at: 13, payer: 'accountProxy' },
          SIGN_IN_ONLY,
          'billed_route',
        ],
        [
          'the own sign-in, where only it may',
          'codex',
          { at: 13 },
          SIGN_IN_ONLY,
          undefined,
        ],
        [
          'the Codex sign-in, next to a key no provider names',
          'codex',
          { env: OPENAI },
          {},
          undefined,
        ],
        [
          'that sign-in, in an older service',
          'codex',
          { at: 46, env: OPENAI },
          {},
          'own_key',
        ],
        [
          'a key no provider names, and no sign-in',
          'codex',
          { env: OPENAI, signedIn: false },
          {},
          'own_key',
        ],
        [
          'a key the Codex settings name, in an older service',
          'codex',
          { env: OPENAI, codexProvider: { env_key: 'OPENAI_API_KEY' } },
          {},
          'own_key',
        ],
        [
          'a key, with Codex settings nobody can read, in an older service',
          'codex',
          { env: OPENAI, codexProvider: 'unreadable' },
          {},
          'own_key',
        ],
      ])(
        '%s (%s, %j, %j) leaves the turn in the app for: %s',
        async (_payer, agent, world, chat, answer) => {
          await expect(unserved(agent, world, chat)).resolves.toBe(answer);
        },
      );

      it('leaves a gateway model this app does not list to the service', async () => {
        const model = 'team-model@11111111-1111-4111-8111-111111111111';
        await expect(
          unserved('claude', { at: 39 }, {}, model),
        ).resolves.toBeUndefined();
      });

      it.each<Agent>(['claude', 'codex'])(
        'says in a test build too that the credits chosen for a %s chat cannot pay',
        async (agent) => {
          const doubles = {
            '@canopy/execution-engine/node/e2e-mock-env': (): object => ({
              resolveAnthropicMockEnvOverride: (): { KEY: string } => ({
                KEY: 'mock',
              }),
              resolveCodexMockAppServerOverride: (): object => ({}),
            }),
          };
          await expect(unserved(agent, { doubles }, CREDITS)).resolves.toBe(
            'credits_cannot_pay',
          );
          await expect(
            unserved(agent, { payer: 'aiCredits', doubles }, CREDITS),
          ).resolves.toBeUndefined();
        },
      );

      it('lets the own sign-in pay once a new sign-in has ended the AI Credits of the chat', async () => {
        const doubles = {
          '../../agents/native-account-change': (): object => ({
            getNativeAccountChangedAt: (): number => 5,
            getNativeSubscriptionRestoredAt: (): undefined => undefined,
          }),
        };
        const session = {
          aiCreditsRouting: { active: true, scope: 'session', activatedAt: 1 },
        };
        await expect(
          unserved('claude', { doubles }, session),
        ).resolves.toBeUndefined();
      });

      it('never lets a turn go on when its Agent cannot be read', async () => {
        const doubles = {
          '../../canopy-runtime/agent-chat-route': (): object => ({
            modelPaidFor: (): Promise<never> => {
              const error = new Error('The Agent cannot be read.');
              error.name = 'Unreadable';
              return Promise.reject(error);
            },
          }),
        };
        const read = (env: Record<string, string>): Promise<unknown> =>
          unserved(
            'claude',
            { at: 39, env, doubles },
            {},
            'agent_model_reviewer',
          );
        await expect(read(TOKEN)).resolves.toBe('app_token');
        await expect(read({})).rejects.toMatchObject({
          name: 'Unreadable',
          message: 'The Agent cannot be read.',
        });
        expect(routing).not.toHaveBeenCalled();
      });

      it.each([
        ['core-daemon', 'aiCredits', 47],
        ['core-daemon', 'accountProxy', 47],
        ['core-daemon', 'modelGateway', 47],
        ['core-daemon', 'native', 47],
        ['app', 'aiCredits', 12],
      ] as const)(
        'runs a Codex Bot in the %s when its payer is %s and the service is at %i',
        async (place, payer, at) => {
          const settings =
            '../../canopy-runtime/daemon-chat-hosted-turn-settings';
          const doubles = {
            [settings]: (): object => ({
              ...jest.requireActual<object>(settings),
              readHostedTurnSettings: (): Promise<object> =>
                Promise.resolve({
                  status: 'read',
                  stored: {},
                  answered: ['subscriptionBillingOverride', 'aiCreditsRouting'],
                  unreadable: [],
                }),
            }),
          };
          await inWorld('codex', { at, payer, doubles }, async () => {
            const asked = jest
              .spyOn(
                jest.requireMock<typeof DaemonOwner>(
                  '../../canopy-runtime/electron-daemon-owner',
                ),
                'unservedTurnBilling',
              )
              .mockImplementation(owner.unservedTurnBilling);
            const { botPayer } = jest.requireActual<typeof BotPayer>(
              '../../bots/bot-payer',
            );
            await expect(botPayer('codex', CHAT, MODEL.codex)).resolves.toBe(
              place,
            );
            expect(asked).toHaveBeenCalledTimes(1);
          });
        },
      );

      const byKey = (name: string): object => ({ env_key: name });
      const inHeader = (name: string): object => ({
        requires_openai_auth: true,
        env_http_headers: { 'x-key': name },
      });
      const OLDER = { at: 61 };
      const ORGANIZATION = { organization: true };
      const UNREAD = ['CodexSettingsUnreadError', 'codex_settings_unread'];
      const LENT = [undefined, 'app_token'];
      const KEPT = ['own_key', 'app_token'];
      const FOR_ONE = ['own_key', 'organization_key'];
      const AS_BEFORE = [undefined, undefined];
      it.each<
        [
          string,
          Record<string, string>,
          object | 'unreadable',
          World & { assistant?: true },
          (string | undefined)[],
        ]
      >([
        ['by env_key', OPENAI, byKey('OPENAI_API_KEY'), {}, LENT],
        ['in a header', OPENAI, inHeader('OPENAI_API_KEY'), {}, LENT],
        [
          'beside the Codex key, which is named',
          { ...OPENAI, ...CODEX },
          byKey('CODEX_API_KEY'),
          {},
          LENT,
        ],
        ['in settings nobody can read', OPENAI, 'unreadable', {}, UNREAD],
        ['with an older service', OPENAI, byKey('OPENAI_API_KEY'), OLDER, KEPT],
        [
          'in the Workflow Assistant',
          OPENAI,
          byKey('OPENAI_API_KEY'),
          { assistant: true },
          KEPT,
        ],
        [
          'by env_key, for an organization',
          OPENAI,
          byKey('OPENAI_API_KEY'),
          ORGANIZATION,
          FOR_ONE,
        ],
        [
          'in a header, for an organization',
          OPENAI,
          inHeader('OPENAI_API_KEY'),
          ORGANIZATION,
          FOR_ONE,
        ],
        [
          'beside the named Codex key, for an organization',
          { ...OPENAI, ...CODEX },
          byKey('CODEX_API_KEY'),
          ORGANIZATION,
          FOR_ONE,
        ],
        [
          'beside a named variable that is not set, for an organization',
          { ...OPENAI, ...AZURE },
          {
            ...byKey('AZURE_OPENAI_API_KEY'),
            env_http_headers: { 'x-org': 'OPENAI_PROJECT' },
          },
          ORGANIZATION,
          FOR_ONE,
        ],
        [
          'in settings nobody can read, for an organization',
          OPENAI,
          'unreadable',
          ORGANIZATION,
          UNREAD,
        ],
        ['by nothing', OPENAI, byKey('OTHER'), {}, AS_BEFORE],
        [
          'by nothing, beside a named key of another name',
          { ...AZURE, ...OPENAI },
          byKey('AZURE_OPENAI_API_KEY'),
          {},
          AS_BEFORE,
        ],
        ['only as the Codex key', CODEX, byKey('CODEX_API_KEY'), {}, AS_BEFORE],
        [
          'only as the Codex key in a header',
          CODEX,
          inHeader('CODEX_API_KEY'),
          {},
          AS_BEFORE,
        ],
        [
          'only as the Codex key, in unreadable settings',
          CODEX,
          'unreadable',
          {},
          AS_BEFORE,
        ],
        [
          'only as the Codex key, with an older service',
          CODEX,
          byKey('CODEX_API_KEY'),
          OLDER,
          AS_BEFORE,
        ],
        [
          'only as the Codex key, in the Workflow Assistant',
          CODEX,
          byKey('CODEX_API_KEY'),
          { assistant: true },
          AS_BEFORE,
        ],
        [
          'only as the Codex key, for an organization',
          CODEX,
          byKey('CODEX_API_KEY'),
          ORGANIZATION,
          AS_BEFORE,
        ],
        [
          'only as the Codex key in a header, for an organization',
          CODEX,
          inHeader('CODEX_API_KEY'),
          ORGANIZATION,
          AS_BEFORE,
        ],
        [
          'only as the Codex key in unreadable settings, for an organization',
          CODEX,
          'unreadable',
          ORGANIZATION,
          AS_BEFORE,
        ],
        [
          'as another name',
          AZURE,
          byKey('AZURE_OPENAI_API_KEY'),
          {},
          AS_BEFORE,
        ],
        [
          'as another name, for an organization',
          AZURE,
          byKey('AZURE_OPENAI_API_KEY'),
          ORGANIZATION,
          AS_BEFORE,
        ],
      ])(
        'decides who pays for Codex when its key is named %s',
        async (_how, env, codexProvider, { assistant, ...world }, answers) => {
          const workspaceId = assistant ? 'pipeline-editor' : CHAT.projectId;
          await inWorld(
            'codex',
            { at: 62, env, codexProvider, ...world },
            async () => {
              const sent: unknown = await owner
                .unservedTurnBilling(
                  'codex',
                  { ...CHAT, projectId: workspaceId },
                  MODEL.codex,
                )
                .catch((error: unknown) => field(error, 'name'));
              const native = await attest(
                'codex-key',
                'codex',
                'native',
                { model: MODEL.codex },
                { ...chat, workspaceId },
              );
              expect([sent, field(native, 'reason')]).toEqual(answers);
              expect(native?.status).toBe(
                answers[1] ? 'failure' : 'turnCredential.attested',
              );
              expect(JSON.stringify(native)).not.toContain('sk-canary');
              if (!('OPENAI_API_KEY' in env))
                expect(readsCodex).not.toHaveBeenCalled();
            },
          );
        },
      );

      const BEDROCK = {
        CLAUDE_CODE_USE_BEDROCK: '1',
        AWS_REGION: 'us-east-1',
        AWS_ACCESS_KEY_ID: 'AKIACANARY',
        AWS_SECRET_ACCESS_KEY: 'aws-canary',
        CLAUDE_CONFIG_DIR: '/no/such/claude/folder',
      };
      it.each<[boolean, string, Record<string, string>, number]>([
        [false, 'a key', KEY, 12],
        [true, 'a key', KEY, 13],
        [false, 'a sign-in token', TOKEN, 46],
        [true, 'a sign-in token', TOKEN, 47],
        [false, 'a key next to a token', { ...KEY, ...TOKEN }, 47],
        [
          false,
          'only an endpoint',
          { ANTHROPIC_BASE_URL: 'https://a.test' },
          47,
        ],
        [false, 'Bedrock', BEDROCK, 57],
        [true, 'Bedrock', BEDROCK, 58],
        [false, 'Bedrock without a region', { ...BEDROCK, AWS_REGION: '' }, 58],
      ])(
        'lends a Claude credential: %s, with %s (%j) and a service at %i',
        async (lends, _what, env, at) => {
          await inWorld('claude', { at, env }, async () => {
            await expect(
              owner.lendsClaudeCredential(CHAT.projectId),
            ).resolves.toBe(lends);
          });
        },
      );

      it.each<[number, object]>([
        [29, {}],
        [37, {}],
        [38, { reason: 'app_token' }],
      ])(
        'refuses a turn a sign-in token in the app pays for, and to a service at %i says it with %j',
        async (at, reason) => {
          await inWorld('claude', { at, env: TOKEN }, async () => {
            await expect(
              attest('token', 'claude', 'native', { model: MODEL.claude }),
            ).resolves.toEqual({
              status: 'failure',
              message:
                'A sign-in token that stays in the desktop app pays for this turn.',
              ...reason,
            });
          });
        },
      );

      const LOOPBACK = `http://127.0.0.1:41234/codex-gateway/${'e'.repeat(48)}`;
      const PROVIDER = {
        aiCredits: 'canopy_ai_credits',
        accountProxy: 'canopy_account_proxy',
        modelGateway: 'canopy_org_gateway',
      } as const;
      it.each<
        [string, Agent, keyof typeof PAID, Record<string, string>, string]
      >([
        ['AI Credits', 'claude', 'aiCredits', {}, 'aiCredits'],
        ['AI Credits', 'codex', 'aiCredits', {}, 'aiCredits'],
        ['a gateway', 'claude', 'modelGateway', {}, 'modelGateway'],
        ['a gateway', 'codex', 'modelGateway', {}, 'modelGateway'],
        ['the account proxy', 'claude', 'accountProxy', {}, 'accountProxy'],
        ['the account proxy', 'codex', 'accountProxy', {}, 'accountProxy'],
        ['a key', 'claude', 'native', KEY, 'apiKey'],
        ['a sign-in token', 'claude', 'native', TOKEN, 'apiKey'],
        ['the Codex sign-in', 'codex', 'native', OPENAI, 'native'],
      ])(
        'vouches for %s of a %s turn and for no other payer',
        async (_what, agent, payer, env, route) => {
          const tokens: (() => Promise<string | null>)[] = [];
          const lease = (): object => {
            const name = PROVIDER[payer === 'native' ? 'aiCredits' : payer];
            const model = payer === 'accountProxy' ? undefined : 'gw';
            return {
              harness: agent,
              providerType: agent,
              aiCreditsRouted: payer !== 'accountProxy',
              ...PAID[payer],
              ...(agent === 'claude'
                ? {
                    envOverride: {
                      ANTHROPIC_BASE_URL: LOOPBACK,
                      ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
                      ANTHROPIC_API_KEY: '',
                    },
                  }
                : {
                    ...(model && { sdkModel: model }),
                    codexConfig: {
                      model_provider: name,
                      ...(model && { model }),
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
              dispose: () => undefined,
            };
          };
          const doubles = {
            '../../agent-runs/turn-launch-routing': (): object => ({
              nativeClaudeTurnRouting: (): object => ({
                ...NATIVE,
                userCredential: env === KEY,
              }),
            }),
            '../../agents/codex-gateway-proxy-service': (): object => ({
              getCodexGatewayProxyService: (): object => ({
                registerRoute: (registered: {
                  resolveToken: () => Promise<string | null>;
                }): Promise<{ baseUrl: string }> => {
                  tokens.push(registered.resolveToken);
                  return Promise.resolve({ baseUrl: LOOPBACK });
                },
                retainRoutesForSession: () => (): undefined => undefined,
                unregisterRoutesForSession: (): undefined => undefined,
              }),
            }),
            '../../ollama/helper-invocation': (): object => ({
              resolveHelperInvocation: (): Promise<object> =>
                Promise.resolve(lease()),
            }),
          };
          await inWorld(agent, { payer, env, doubles }, async () => {
            await expect(
              owner.unservedTurnBilling(agent, CHAT, MODEL[agent]),
            ).resolves.toBeUndefined();
            const vouched: unknown[] = [];
            for (const asked of [
              'native',
              'apiKey',
              'accountProxy',
              'modelGateway',
              'aiCredits',
            ] as const) {
              const answer = await attest(asked, agent, asked, {
                model: MODEL[agent],
              });
              if (answer?.status === 'turnCredential.attested')
                vouched.push([asked, answer.attestation.binding]);
            }
            expect(vouched).toEqual([
              [route, expect.objectContaining({ provider: agent, route })],
            ]);
            expect(said()).not.toContain('canary');
            expect(await Promise.all(tokens.map((read) => read()))).toEqual(
              route === 'apiKey' ? Object.values(env) : [],
            );
          });
        },
        60_000,
      );
    });

    it('bills a "My subscription" chat to its own login while credits are on for the rest, and says why a turn cannot run', async () => {
      const leased: unknown[] = [];
      let limited = false;
      const accounts: Record<string, object> = {
        '../../agents/work-owner': {
          prepareSessionWorkOwner: () => ({
            owner: Promise.resolve({ kind: 'personal' }),
            commit: () => true,
          }),
        },
        '../../agents/user-supplied-credential': {
          hasUserSuppliedProviderCredential: () => false,
          holdsClaudeSignInToken: () => false,
        },
        '../../auth/provider-auth-state': {
          isProviderNativelyAuthenticatedForRouting: () =>
            Promise.resolve(true),
        },
        '../../agent-runs/turn-launch-routing': {
          nativeClaudeTurnRouting: () => NATIVE,
        },
        '../../agents/ai-credits-quota-state': {
          isProviderQuotaReached: () => limited,
        },
        '../../ollama/helper-invocation': {
          resolveHelperInvocation: (
            _model: string,
            _routing: unknown,
            options: object,
          ) => {
            leased.push(options);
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
              dispose: () => undefined,
            });
          },
        },
      };
      const paid = { provider: 'claude', model: 'gw-claude', env: {} };
      const own = { subscriptionBillingOverride: true };
      routing.mockImplementation((...args) =>
        Promise.resolve(
          field(args[4], 'subscriptionBillingOverride') === true ? null : paid,
        ),
      );
      const model = { model: 'claude-opus-5' };
      const refused = {
        status: 'failure',
        message: 'The desktop sees a different billing route for this turn.',
      };
      try {
        await jest.isolateModulesAsync(async () => {
          for (const [path, double] of Object.entries(accounts))
            jest.doMock(path, () => double);
          revision = 13;
          await open();
          const mine = await attest('mine', 'claude', 'native', {
            ...model,
            ...own,
          });
          expect(mine).toMatchObject({
            status: 'turnCredential.attested',
            attestation: {
              binding: { route: 'native' },
              claudeRouting: NATIVE,
            },
          });
          expect(JSON.stringify(mine)).not.toContain('lease');
          expect(routing).toHaveBeenLastCalledWith(
            'claude-opus-5',
            'claude',
            undefined,
            expect.stringMatching(/^daemon-agent-owner:/),
            expect.objectContaining({
              ...own,
              accountProxyParentSessionId: 'ws/wt/chat',
            }),
          );
          await expect(
            attest('mine-paid', 'claude', 'aiCredits', { ...model, ...own }),
          ).resolves.toEqual(refused);
          expect(leased).toEqual([]);

          await expect(
            attest('paid', 'claude', 'aiCredits', model),
          ).resolves.toMatchObject({ status: 'turnCredential.attested' });
          expect(leased).toEqual([
            expect.objectContaining({ retainGatewayRoutes: true }),
          ]);
          expect(leased[0]).not.toHaveProperty('accountProxyParentSessionId');

          routing.mockImplementationOnce((...args) => {
            const noCredits = field(args[4], 'onModeCreditsUnavailable');
            if (typeof noCredits === 'function')
              Reflect.apply(noCredits, undefined, []);
            return Promise.resolve(null);
          });
          await expect(
            attest('unpaid', 'claude', 'aiCredits', model),
          ).resolves.toEqual({ ...refused, reason: 'credits_unavailable' });
          limited = true;
          await expect(
            attest('limited', 'claude', 'native', model),
          ).resolves.toEqual({
            status: 'failure',
            message: 'The provider usage limit is reached for this turn.',
            reason: 'usage_limit',
          });
          expect(leased).toHaveLength(1);
        });
      } finally {
        for (const path of Object.keys(accounts)) forgetDoMock(jest, path);
      }
    }, 60_000);

    it.each([
      [6, undefined],
      [7, true],
    ])(
      'tells a service at revision %i whether Codex may suggest prompts: %s',
      async (offered, promptSuggestions) => {
        const e2e: unknown = Reflect.get(globalThis, '__CANOPY_E2E__');
        const url = process.env.CANOPY_MOCK_LLM_BASE_URL;
        Reflect.set(globalThis, '__CANOPY_E2E__', true);
        process.env.CANOPY_MOCK_LLM_BASE_URL = 'http://127.0.0.1:9';
        const accounts: Record<string, object> = {
          '../../agents/work-owner': {
            prepareSessionWorkOwner: () => ({
              owner: Promise.resolve({ kind: 'personal' }),
              commit: () => true,
            }),
          },
          '../../agents/user-supplied-credential': {
            hasUserSuppliedProviderCredential: () => false,
            holdsClaudeSignInToken: () => false,
          },
          '../../auth/provider-auth-state': {
            isProviderNativelyAuthenticatedForRouting: () =>
              Promise.resolve(true),
          },
        };
        routing.mockResolvedValue(null);
        try {
          revision = offered;
          let answer: WorkerAgentHostResult | undefined;
          await jest.isolateModulesAsync(async () => {
            for (const [path, double] of Object.entries(accounts))
              jest.doMock(path, () => double);
            await open();
            answer = await attest('codex', 'codex', 'native');
          });
          if (answer?.status !== 'turnCredential.attested')
            throw new Error(JSON.stringify(answer));
          expect(answer.attestation.promptSuggestions).toBe(promptSuggestions);
          expect(answer.attestation).not.toHaveProperty('claudeRouting');
        } finally {
          for (const path of Object.keys(accounts)) forgetDoMock(jest, path);
          Reflect.set(globalThis, '__CANOPY_E2E__', e2e);
          if (url === undefined) delete process.env.CANOPY_MOCK_LLM_BASE_URL;
          else process.env.CANOPY_MOCK_LLM_BASE_URL = url;
        }
      },
    );

    it('holds the paid route of a voice reply until it is let go or the connection ends, never for an on-device model', async () => {
      const leaseId = '00000000-0000-4000-8000-0000000000ee';
      const route = {
        leaseId,
        harness: 'claude',
        providerType: 'claude',
        source: 'claude-managed',
        aiCreditsRouted: true,
      };
      const letGo = jest.fn();
      const helperLetGo = jest.fn();
      voiceRoute.mockResolvedValue({
        result: { status: 'route', route },
        lease: [leaseId, { ...route, release: letGo }],
      });
      helperRoute.mockResolvedValue({ ...route, release: helperLetGo });
      const resolve = (
        onDeviceOnly: boolean,
        voice = true,
      ): Promise<WorkerAgentHostResult | undefined> =>
        ask({
          kind: 'helper.route.resolve',
          model: 'sonnet',
          workspaceId: 'ws',
          workOwner: { kind: 'personal' },
          routing: { onDeviceOnly },
          ...(voice && {
            voice: {
              chat: { projectId: 'ws', worktreeId: 'wt', chatId: 'chat' },
              thinkingLevel: 'high',
            },
          }),
        });
      revision = 20;
      await open();
      for (const [onDeviceOnly, voice] of [
        [true, true],
        [false, false],
      ])
        await expect(resolve(onDeviceOnly, voice)).resolves.toEqual({
          status: 'unavailable',
          reason: 'aiCreditsRouted',
        });
      expect(helperLetGo).toHaveBeenCalledTimes(2);
      expect(voiceRoute).not.toHaveBeenCalled();

      await expect(resolve(false)).resolves.toMatchObject({
        status: 'route',
        route: { leaseId },
      });
      expect(helperRoute).toHaveBeenCalledTimes(2);
      expect(letGo).not.toHaveBeenCalled();
      await ask({ kind: 'helper.route.release', leaseId });
      expect(letGo).toHaveBeenCalledTimes(1);
      await resolve(false);
      channel.onFrame?.({ kind: 'end' });
      expect(letGo).toHaveBeenCalledTimes(2);
    });

    it('lends branch naming a paid route until it is let go, and never one that carries a real key, runs a blocked model or has no known payer', async () => {
      const INVOCATION = '../../ollama/helper-invocation';
      const POLICY = '../model-policy-state';
      const brokered = {
        ANTHROPIC_BASE_URL: `http://127.0.0.1:41234/codex-gateway/${'e'.repeat(48)}`,
        ANTHROPIC_AUTH_TOKEN: 'canopy-loopback-broker',
        ANTHROPIC_API_KEY: '',
      };
      let envOverride: Record<string, string> = brokered;
      let resolvedModel = 'haiku';
      const letGo = jest.fn();
      const invoke = jest.fn<Promise<object>, unknown[]>(() =>
        Promise.resolve({
          harness: 'claude',
          providerType: 'claude',
          source: 'claude-managed',
          resolvedModel,
          envOverride,
          aiCreditsRouted: false,
          accountProxyRouted: true,
          dispose: letGo,
        }),
      );
      const resolve = (
        workOwner: { kind: 'personal' } | null = { kind: 'personal' },
      ): Promise<WorkerAgentHostResult | undefined> =>
        ask({
          kind: 'helper.route.resolve',
          model: 'haiku',
          workspaceId: 'ws',
          workOwner,
          routing: { onDeviceOnly: false },
          leaseBilledRoute: true,
        });
      const refused = { status: 'unavailable', reason: 'accountProxyRouted' };
      try {
        await jest.isolateModulesAsync(async () => {
          jest.doMock(INVOCATION, () => ({ resolveHelperInvocation: invoke }));
          jest.doMock(POLICY, () => ({
            isModelBlockedByStoredPolicy: (model: string): Promise<boolean> =>
              Promise.resolve(model === 'blocked-model'),
          }));
          revision = 66;
          await open();
          const lent = await resolve();
          expect(lent).toMatchObject({
            status: 'route',
            route: { accountProxyRouted: true, envOverride: brokered },
          });
          expect(invoke.mock.calls[0]?.[2]).toMatchObject({
            retainRoutesUntilDisposed: true,
            retainGatewayRoutes: true,
          });
          expect(letGo).not.toHaveBeenCalled();
          await ask({
            kind: 'helper.route.release',
            leaseId: lent?.status === 'route' ? lent.route.leaseId : '',
          });
          expect(letGo).toHaveBeenCalledTimes(1);

          envOverride = { ...brokered, ANTHROPIC_AUTH_TOKEN: 'real-key' };
          await expect(resolve()).resolves.toEqual(refused);
          expect(said()).not.toContain('real-key');
          expect(letGo).toHaveBeenCalledTimes(2);

          envOverride = brokered;
          resolvedModel = 'blocked-model';
          await expect(resolve()).resolves.toEqual(refused);
          expect(letGo).toHaveBeenCalledTimes(3);

          helperRoute.mockResolvedValue({
            harness: 'claude',
            providerType: 'claude',
            source: 'claude-managed',
            aiCreditsRouted: false,
            accountProxyRouted: true,
            release: jest.fn(),
          });
          await expect(resolve(null)).resolves.toEqual(refused);
          expect(invoke).toHaveBeenCalledTimes(3);
        });
      } finally {
        forgetDoMock(jest, INVOCATION);
        forgetDoMock(jest, POLICY);
      }
    });

    it.each([
      [
        "open '/Users/ada/Secret Project/plan notes.md'",
        "ENOENT: open '<path>",
      ],
      ['/home/ada/Secret Project/plan notes.md', 'ENOENT: <path>'],
      ['/Users/Ada Secret Project', 'ENOENT: <path>'],
      ['/Volumes/Work/Secret Project/plan notes.md', 'ENOENT: <path>'],
      ['D:\\Work\\Secret Project\\plan notes.md', 'ENOENT: <path>'],
      ['file:///Work/Secret%20Project/plan%20notes.md', 'ENOENT: <path>'],
    ])(
      "says a chat's skills could not be checked, and neither shows nor logs a token, an address or any of %s",
      async (path, redacted) => {
        const token = `ghp_${'a1'.repeat(18)}`;
        const email = 'ada.person@example.com';
        skills.mockRejectedValue(
          new Error(`${email} sent ${token}: ENOENT: ${path} for ${email}`),
        );
        revision = 16;
        await open();
        await expect(
          ask({
            kind: 'owner.turn.capabilities',
            projectId: 'project-1',
            worktreeId: 'worktree-1',
            chatId: 'chat-1',
            provider: 'claude',
            inheritsProjectDefaults: true,
          }),
        ).resolves.toEqual({
          status: 'failure',
          message: "The app couldn't check this chat's skills and plugins.",
        });
        expect(logged.mock.calls).toContainEqual([
          '[agent-owner] Skills and plugins were not checked',
          {
            error: 'Error',
            message: `<redacted-email> sent <redacted-token>: ${redacted}`,
          },
        ]);
        expect(JSON.stringify(logged.mock.calls)).not.toMatch(
          /ghp_|ada|secret|project|notes/i,
        );
      },
    );

    it('shows the windows the comments of a file or a plan as they are now, and nothing once those cannot be read', async () => {
      const where = {
        projectId: 'notice-project',
        worktreeId: 'notice-worktree',
      };
      const file = {
        kind: 'root',
        rootId: where.projectId,
        path: 'src/a.ts',
      } as const;
      const comments = { revision: 2, annotations: [], commentThreads: [] };
      const query = jest.fn(() =>
        Promise.resolve({ document: { file, ...comments } }),
      );
      const sent = jest
        .spyOn(windowSend, 'sendToAllWindows')
        .mockImplementation(() => undefined);
      const checkout = join(dataRoot, 'checkout');
      jest
        .spyOn(annotationAdapter, 'readAnnotationFileRoots')
        .mockResolvedValue([{ id: where.projectId, absolutePath: checkout }]);
      const plan = await createPlanEngine({
        statePath: ({ projectId, worktreeId }) =>
          resolveTrackedPlansFilePath(projectId, worktreeId),
      }).create({
        ...where,
        source: 'claude',
        title: 'Ship',
        content: 'Ship it',
      });
      const runtime = '../../canopy-runtime/desktop-runtime';
      jest.doMock(runtime, () => ({
        getActiveDesktopRuntimeIfAccepting: (): object => ({ query }),
      }));
      const ofFile = {
        kind: 'owner.interface.fileCommentsChanged',
        ...where,
        file,
      } as const;
      try {
        revision = 14;
        await open();
        await expect(ask(ofFile)).resolves.toEqual({
          status: 'interface.fileCommentsAnnounced',
        });
        expect(query.mock.calls).toMatchObject([
          [
            'core.annotation.document.get',
            { scope: where, file },
            { caller: { grants: ['core.annotation.read'] } },
          ],
        ]);
        query.mockRejectedValueOnce(new Error('unreadable'));
        await ask(ofFile);
        for (const planId of [plan.id, 'gone'])
          await expect(
            ask({
              kind: 'owner.interface.planCommentsChanged',
              ...where,
              planId,
            }),
          ).resolves.toEqual({ status: 'interface.planCommentsAnnounced' });
        expect(sent.mock.calls).toEqual([
          [
            IPC_CHANNELS.fileAnnotationsUpdated,
            {
              ...where,
              document: {
                filePath: join(checkout, 'src', 'a.ts'),
                ...comments,
              },
            },
          ],
          [
            IPC_CHANNELS.trackedPlansUpdated,
            {
              ...where,
              plan: await getTrackedPlan(
                where.projectId,
                where.worktreeId,
                plan.id,
              ),
              change: 'upsert',
            },
          ],
        ]);
        expect(sent.mock.calls[1]?.[1]).toMatchObject({
          plan: { id: plan.id },
        });
      } finally {
        forgetDoMock(jest, runtime);
      }
    });

    it('says whether a device is still paired, naming the device only to a service that asks about it', async () => {
      const bridge = {
        controllerDeviceId: 'phone-1',
        bridgeId: 7,
        ownerInstance: 'bdfff8d5-029c-45e0-8a8b-7586ef35c1c7',
      };
      const revoked = {
        status: 'voice.pairing',
        paired: false,
        reason: 'revoked',
      };
      voicePairing.mockReturnValue(revoked);
      for (const [at, device] of [
        [12, false],
        [40, false],
        [41, true],
      ] as const) {
        revision = at;
        connection.abort();
        connection = new AbortController();
        lease.abort();
        lease = new AbortController();
        await open();
        await expect(
          ask({ kind: 'owner.voice.pairing', bridge }),
        ).resolves.toEqual(revoked);
        expect(voicePairing.mock.lastCall).toEqual([
          bridge,
          { fullWindow: undefined, device },
        ]);
      }
    });

    it('takes a refused Cursor sign-in only for the sign-in it saw', async () => {
      revision = 48;
      await open();
      const cursor = (
        feedback: WorkerAgentCursorFeedback,
      ): Promise<WorkerAgentHostResult | undefined> =>
        ask({ kind: 'owner.cursor.feedback', feedback });
      const seen = await cursor({ action: 'observe' });
      if (seen?.status !== 'cursor.feedback' || !seen.observation)
        throw new Error('No Cursor sign-in was seen.');
      const { observation } = seen;
      await expect(
        cursor({
          action: 'refused',
          observation: {
            ...observation,
            generation: observation.generation + 1,
          },
        }),
      ).resolves.toEqual({ status: 'cursor.feedback' });
      await expect(cursor({ action: 'observe' })).resolves.toMatchObject({
        observation: { ...observation, sequence: observation.sequence + 1 },
      });
    });

    it("draws a visual's page through the app's own operation, and says so when it cannot", async () => {
      const page = {
        scope: {},
        mode: 'measure' as const,
        prepared: { html: '<p>Hi</p>' },
        maxHeight: 400,
        widths: [360],
        deadlineMs: 3_000,
      };
      const drawn = { mode: 'measure', status: 'ok', heights: [[360, 120]] };
      const query = jest.fn().mockResolvedValueOnce(drawn);
      const operations = jest
        .spyOn(activeAgentOperations, 'activeAgentCoreOperations')
        .mockImplementation(jest.fn().mockReturnValue({ query }));
      await open();
      await expect(ask({ kind: 'owner.visual.render', page })).resolves.toEqual(
        { status: 'visual.rendered', page: drawn },
      );
      expect(operations).toHaveBeenCalledWith('visuals');
      const call: unknown = query.mock.calls[0];
      expect(call).toMatchObject([
        'worker.visual.render',
        page,
        { caller: { grants: ['worker.visual.render'] } },
      ]);
      query.mockRejectedValueOnce(new Error('No window can draw it.'));
      await expect(ask({ kind: 'owner.visual.render', page })).resolves.toEqual(
        {
          status: 'failure',
          message: 'No window can draw it.',
        },
      );
    });

    it('tells what became of a steered message, and records one once the agent picks it up', () =>
      jest.isolateModulesAsync(async () => {
        const { held, MainHostedInputs } =
          await import('../../canopy-runtime/daemon-chat-main-hosted-inputs');
        const ingest = '../../observability/ingest';
        const observeSteeringInput = jest.fn();
        jest.doMock(ingest, () => ({
          getExecutionObservabilityIngest: (): object => ({
            observeSteeringInput,
          }),
        }));
        const inputs = new MainHostedInputs(
          () => Promise.resolve(true),
          false,
          () => Promise.resolve([]),
          () => 0,
          () => Promise.resolve('same'),
          () => undefined,
        );
        let pickedUp: RecordSteeredInput | undefined;
        jest.spyOn(inputs, 'steer').mockImplementation((...args) => {
          pickedUp = args[3];
          return Promise.resolve({ kind: 'pending', attemptId: 'attempt-1' });
        });
        const codexHome = process.env.CODEX_HOME;
        process.env.CODEX_HOME = join(dataRoot, 'no-codex-home');
        held.set('run-steered', inputs);
        const target = {
          projectId: 'project-1',
          worktreeId: 'worktree-1',
          chatId: 'chat-1',
        };
        const input = {
          planMode: false,
          initiationSource: 'user',
          turnSource: 'person',
        } as const;
        try {
          await open();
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
          expect(observeSteeringInput).not.toHaveBeenCalled();
          pickedUp?.(
            target,
            'codex',
            { messageId: 'message-1', submittedText: 'Follow up', input },
            false,
          );
          await until(() => observeSteeringInput.mock.calls.length > 0);
          expect(observeSteeringInput.mock.calls).toEqual([
            [
              {
                ...target,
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
          forgetDoMock(jest, ingest);
          if (codexHome === undefined) delete process.env.CODEX_HOME;
          else process.env.CODEX_HOME = codexHome;
        }
      }));

    it('takes no part in a turn it does not run', async () => {
      const turnRunId = 'run-1';
      await open();
      await expect(
        ask({ kind: 'chatTurn.mainHosted.capabilities', turnRunId }),
      ).resolves.toEqual({
        status: 'chatTurn.mainHosted.capabilities',
        turnRunId,
        capabilities: null,
      });
      await expect(
        ask({
          kind: 'chatTurn.mainHosted.steer',
          turnRunId,
          params: {
            turnRunId,
            attemptId: 'attempt-1',
            userMessageId: 'message-1',
            text: 'Follow up',
            expected: { generation: 'generation-1' },
          },
        }),
      ).resolves.toEqual({
        status: 'failure',
        message: 'No matching main-hosted turn.',
      });
      await expect(
        ask({ kind: 'chatTurn.mainHosted.stop', turnRunId }),
      ).resolves.toEqual({
        status: 'chatTurn.mainHosted.stop',
        turnRunId,
        stopped: false,
      });
    });

    const wake = (key: string): WorkerAgentHostRequest['request'] => ({
      kind: 'owner.wakeLock.acquire',
      key,
      reason: 'Active chat',
    });

    it('keeps the computer awake for its agents only while they need it, never touching a lock of the app', async () => {
      awake.add('chat:own');
      const held = (): string[] => [...awake].sort();
      await open();
      await ask(wake('turn-1'));
      await ask({ kind: 'owner.wakeLock.release', key: 'chat:own' });
      expect(held()).toEqual(['chat:own', 'daemon-agent:turn-1']);

      respond.mockResolvedValueOnce({ outcome: 'already_settled' });
      await ask(wake('too-late'));
      await until(() => awake.size === 2);

      let answered = (): void => undefined;
      respond.mockReturnValueOnce(
        new Promise(
          (resolve) => (answered = (): void => resolve({ outcome: 'applied' })),
        ),
      );
      const requestId = send(wake('withdrawn'));
      await until(() => awake.has('daemon-agent:withdrawn'));
      channel.onFrame?.({ kind: 'item', item: { withdrawn: true, requestId } });
      answered();
      await until(() => awake.size === 2);
      expect(held()).toEqual(['chat:own', 'daemon-agent:turn-1']);

      await ask(wake('turn-2'));
      await ask({ kind: 'owner.wakeLock.release', key: 'turn-2' });
      expect(held()).toEqual(['chat:own', 'daemon-agent:turn-1']);
      channel.onFrame?.({ kind: 'end' });
      expect(held()).toEqual(['chat:own']);
    });

    it('holds at most 256 wake locks for its agents, and none once the app quits', async () => {
      awake.add('chat:own');
      await open();
      for (let index = 0; index < 256; index += 1) send(wake(`${index}`));
      await until(() => respond.mock.calls.length === 256);
      expect(awake.size).toBe(257);
      expect(await ask(wake('one-more'))).toEqual({
        status: 'failure',
        message: 'Too many wake locks are held by the agent worker.',
      });
      await owner.disposeDaemonPipelineOwner();
      expect([...awake]).toEqual(['chat:own']);
    });
  });

  describe('when the service runs on its own login', () => {
    const newHealth = (): ReturnType<
      typeof DaemonHealth.createElectronDaemonHealth
    > =>
      health.createElectronDaemonHealth({
        warn: () => undefined,
        info: () => undefined,
      });

    it.each([
      [
        'linux',
        'Claude login on this computer',
        'Claude login on that computer',
      ],
      ...(['darwin', 'win32'] as const).map(
        (platform) =>
          [
            platform,
            'run Claude chats on this computer',
            'run Claude chats on the paired computer',
          ] as const,
      ),
    ] as const)(
      'tells the person what that means for Claude chats, here and on a paired device (%s)',
      (platform, here, there) => {
        const status = newHealth();
        const shown = (
          props: Parameters<typeof BackgroundServiceNotice>[0],
        ): string =>
          renderToStaticMarkup(createElement(BackgroundServiceNotice, props))
            .replace(/<[^>]*>/g, ' ')
            .replace(/\s+/g, ' ');
        const local = (): string =>
          shown({
            status: status.getStatus(),
            onRetry: () => Promise.resolve(),
          });
        const remote = (): string => {
          const paired = readRemoteBackgroundService(status.getStatus());
          return paired ? shown({ status: paired }) : '';
        };
        const changes = jest.fn();
        status.onStatusChanged(changes);
        expect([local().trim(), remote()]).toEqual(['', '']);
        status.noteOwnLogin(true, undefined, 'daemon', platform);
        status.noteOwnLogin(true, undefined, 'daemon', platform);
        expect(changes).toHaveBeenCalledTimes(1);
        expect(status.getStatus()).toMatchObject({ state: 'ok' });
        expect(status.isLatched()).toBe(false);
        expect(local()).toContain(here);
        expect(remote()).toContain(there);
        status.noteOwnLogin(true, undefined, 'in_process', platform);
        expect([local().trim(), remote()]).toEqual(['', '']);
        status.noteOwnLogin(false);
        expect([local().trim(), remote()]).toEqual(['', '']);
        expect(
          readRemoteBackgroundService({ state: 'ok', ownLogin: 'yes' }),
        ).toBeUndefined();
      },
    );

    it('shows a dismissed notice again only for a different service', async () => {
      const status = newHealth();
      const stop = owner.onDaemonSelfCustodyChanged((own, id) =>
        status.noteOwnLogin(own, id, 'daemon', 'linux'),
      );
      const { JSDOM } = await import('jsdom');
      const dom = new JSDOM('<div id="root"></div>');
      const globals = {
        window: dom.window,
        document: dom.window.document,
        HTMLElement: dom.window.HTMLElement,
      };
      const saved = Object.keys(globals).map(
        (key) =>
          [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
      );
      for (const [key, value] of Object.entries(globals))
        Object.defineProperty(globalThis, key, { configurable: true, value });
      try {
        const { createRoot } = await import('react-dom/client');
        const { flushSync } = await import('react-dom');
        const container = dom.window.document.body;
        const root = createRoot(container);
        const notice = (): HTMLButtonElement | null => {
          const paired = readRemoteBackgroundService(status.getStatus());
          flushSync(() =>
            root.render(
              createElement(
                BackgroundServiceNotice,
                paired ? { status: paired } : {},
              ),
            ),
          );
          return container.querySelector(
            'button[aria-label="Dismiss Claude login notice"]',
          );
        };
        const reconnect = async (epoch = daemonEpoch): Promise<void> => {
          daemonEpoch = epoch;
          lease = new AbortController();
          connection = new AbortController();
          await owner.getDaemonOwnerSession();
        };
        try {
          custody = 'daemon';
          await reconnect();
          const dismiss = notice();
          flushSync(() => dismiss?.click());
          expect([dismiss === null, notice()]).toEqual([false, null]);
          const earlier = lease;
          connection.abort();
          expect(status.getStatus().ownLogin).toBeUndefined();
          notice();
          await reconnect();
          expect(status.getStatus().ownLogin).toBe(true);
          expect(notice()).toBeNull();
          await reconnect('second');
          earlier.abort();
          expect(notice()).not.toBeNull();
          lease.abort();
          expect(status.getStatus().ownLogin).toBeUndefined();
          await reconnect();
          expect(notice()).not.toBeNull();
          custody = 'desktop';
          await reconnect();
          expect(notice()).toBeNull();
        } finally {
          flushSync(() => root.unmount());
          for (let turn = 0; turn < 3; turn += 1)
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
  });
});

describe("what the background service's own turns do in this app", () => {
  const scope = {
    workspaceId: PERSONAL,
    worktreeId: 'tree',
    chatId: 'chat',
    turnRunId: 'run',
  };
  const attention = { kind: 'attention', scope, reason: 'error' } as const;
  const usageLimit = {
    kind: 'usageLimited',
    scope,
    provider: 'claude',
    limit: 'session',
    resetAtMs: 1000,
  } as const;
  const chats = jest.fn<
    Promise<unknown>,
    [string, { chatId: string }, { signal?: AbortSignal }]
  >();
  const workspaceName = jest.fn<Promise<object>, []>();
  const mainStore = jest.fn();
  const titled = (chatId: string): object => ({
    tabs: {
      items: [
        { chatId: 'other', title: 'Another chat' },
        { chatId, title: 'Renamed', storedTitle: 'Local tab' },
      ],
    },
  });
  const limited = jest.fn();
  const mark = jest.fn();
  const diagnostic = jest.fn();
  const flush = jest.fn();
  const endedTask = jest.fn();
  const retry = jest.fn();
  const warn = jest.fn();
  const sinks = [limited, mark, diagnostic, flush, endedTask, retry, warn];
  const DOUBLES: Record<string, object> = {
    '../main-process-logging': { logMainProcessWarn: warn },
    '../usage-limited-chats-registry': { recordUsageLimitedChat: limited },
    '../resolve-workspace-display-name': {
      resolveWorkspaceRecordingSnapshot: workspaceName,
    },
    '../../canopy-runtime/desktop-runtime-access': {
      getDesktopCanopyRuntime: () => ({ query: chats }),
      peekDesktopCanopyRuntime: () => ({ query: chats }),
    },
    '../chat-tabs-reader': { readChatTabsFile: mainStore },
    '../transient-error-retry-service': { noteChatSessionEvent: retry },
    '../session-ended-background-tasks': {
      emitSessionEndedBackgroundTaskNotification: endedTask,
    },
    '../../services/attention-tracker': {
      getAttentionTracker: () => ({ mark }),
    },
    '../../services/telemetry-sync-service': {
      getTelemetrySyncService: () => ({ flushWorktreeNow: flush }),
    },
    '../../observability/ingest': {
      getExecutionObservabilityIngest: () => ({
        recordSessionDiagnostic: diagnostic,
      }),
    },
    '@canopy/core-runtime/node/agent/session': {
      buildChatSessionKey: () => 'key',
      getLiveBackgroundTasksForChat: () => [{ taskId: 'task' }],
    },
  };
  let subscribe: typeof SessionEvents.subscribeDaemonSessionEvents;
  const openStream = jest.fn<Promise<object>, [name: string, params: object]>();
  const deliver = async (
    events: Array<[seq: number, event: WorkerAgentSessionEvent]>,
    daemonEpoch = 'epoch',
    { signal } = new AbortController(),
  ): Promise<void> => {
    const stream = (outcome: string, frames: object[] = []): object => ({
      close: () => undefined,
      frames: [...frames, { kind: 'end', outcome }],
    });
    openStream
      .mockResolvedValueOnce(
        stream(
          'completed',
          events.map(([seq, event]) => ({
            kind: 'item',
            item: { seq, event },
          })),
        ),
      )
      .mockResolvedValueOnce(stream('cancelled'));
    await Reflect.apply(subscribe, undefined, [
      { identity: { daemonEpoch }, signal, openStream },
      signal,
    ]);
  };
  const acknowledged = (): unknown[] =>
    openStream.mock.calls.map(([, params]): unknown =>
      Reflect.get(params, 'ack'),
    );

  beforeEach(async () => {
    for (const mock of [...sinks, openStream, mainStore]) mock.mockReset();
    workspaceName.mockReset().mockResolvedValue({ name: 'Local workspace' });
    chats
      .mockReset()
      .mockImplementation((_operation, { chatId }) =>
        Promise.resolve(titled(chatId)),
      );
    await jest.isolateModulesAsync(async () => {
      for (const [path, double] of Object.entries(DOUBLES))
        jest.doMock(path, () => double);
      ({ subscribeDaemonSessionEvents: subscribe } =
        await import('../../canopy-runtime/daemon-agent-session-events'));
    });
  });
  afterEach(() => {
    for (const path of Object.keys(DOUBLES)) forgetDoMock(jest, path);
  });

  it('shows each event once, with the names used here, and leaves retries to the service', async () => {
    await deliver([
      [1, usageLimit],
      [2, attention],
      [
        3,
        {
          kind: 'diagnostic',
          scope,
          code: 'claude_binding_limit',
          severity: 'error',
          count: 3,
        },
      ],
      [
        4,
        { kind: 'sessionEnded', scope, reason: 'failed', flushTelemetry: true },
      ],
      [
        5,
        {
          kind: 'transientRetry',
          scope,
          turnId: 'message',
          attempt: 1,
          retryAfterMs: null,
          verdict: 'retryable',
          errorClass: 'provider_temporarily_unavailable',
        },
      ],
    ]);
    const chat = { projectId: PERSONAL, worktreeId: 'tree', chatId: 'chat' };
    expect(sinks.map((sink): unknown => sink.mock.calls)).toEqual([
      [
        [
          expect.objectContaining({
            ...chat,
            provider: 'claude',
            workspaceName: 'Local workspace',
            chatTitle: 'Local tab',
            resumeReason: 'usage_limit',
            resetsAt: 1000,
          }),
        ],
      ],
      [[expect.objectContaining({ ...chat, state: 'blocked' })]],
      [
        [
          expect.objectContaining({
            ...chat,
            kind: 'chat_event_dropped',
            severity: 'error',
            count: 3,
          }),
        ],
      ],
      [[PERSONAL, 'tree']],
      [[chat, { taskId: 'task' }]],
      [],
      [],
    ]);
    expect(chats.mock.calls).toEqual([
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
  });

  it.each<[string, () => Promise<unknown>]>([
    [
      'cannot be read',
      (): Promise<never> => Promise.reject(new Error('Not reachable.')),
    ],
    [
      'is gone',
      (): Promise<object> => Promise.resolve({ tabs: { items: [] } }),
    ],
    [
      'is asked for too early',
      (): never => {
        throw new Error('No runtime.');
      },
    ],
  ])(
    'still offers to resume a chat at its usage limit when the chat %s',
    async (_case, read) => {
      chats.mockImplementation(read);
      await deliver([[1, usageLimit]]);
      expect(limited.mock.calls).toEqual([
        [
          expect.objectContaining({
            chatId: 'chat',
            resumeReason: 'usage_limit',
            resetsAt: 1000,
            workspaceName: 'Local workspace',
            chatTitle: '',
          }),
        ],
      ]);
    },
  );

  describe('while the names of a chat at its usage limit are slow to read', () => {
    const START = Date.parse('2026-12-22T00:00:00.000Z');
    const after = <T>(ms: number, value: () => T): Promise<T> =>
      new Promise((resolve, reject) => {
        setTimeout(() => {
          try {
            resolve(value());
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        }, ms);
      });
    const never = (): Promise<never> => new Promise(() => undefined);

    beforeEach(() => {
      jest.useFakeTimers({ now: START });
    });
    afterEach(() => {
      jest.useRealTimers();
    });

    it.each<
      [
        title: number | undefined,
        name: number | undefined,
        waits: number,
        shown: { chatTitle: string; workspaceName: string },
      ]
    >([
      [
        undefined,
        0,
        5_000,
        { chatTitle: '', workspaceName: 'Local workspace' },
      ],
      [
        2_000,
        0,
        2_000,
        { chatTitle: 'Local tab', workspaceName: 'Local workspace' },
      ],
      [1_000, undefined, 5_000, { chatTitle: 'Local tab', workspaceName: '' }],
      [undefined, undefined, 5_000, { chatTitle: '', workspaceName: '' }],
    ])(
      'records the limit as of when it came, with what arrived in time (title %s ms, name %s ms), then goes on',
      async (title, name, waits, shown) => {
        chats.mockImplementation((_operation, { chatId }) =>
          title === undefined ? never() : after(title, () => titled(chatId)),
        );
        if (name === undefined)
          workspaceName.mockImplementation(() =>
            after(6_000, () => {
              throw new Error('Too late.');
            }),
          );
        const delivered = deliver([
          [1, usageLimit],
          [2, attention],
        ]);
        await jest.advanceTimersByTimeAsync(waits - 1);
        expect(limited).not.toHaveBeenCalled();
        expect(mark).not.toHaveBeenCalled();
        await jest.advanceTimersByTimeAsync(1);
        const recorded = [
          [expect.objectContaining({ ...shown, detectedAt: START })],
        ];
        expect(limited.mock.calls).toEqual(recorded);
        expect(mark).toHaveBeenCalledTimes(1);
        expect(chats.mock.calls[0]?.[2].signal?.aborted).toBe(waits === 5_000);
        await delivered;
        await jest.advanceTimersByTimeAsync(1_000);
        expect(limited.mock.calls).toEqual(recorded);
        expect(jest.getTimerCount()).toBe(0);
      },
    );

    it('dates a limit that waited behind another by its own arrival', async () => {
      chats.mockImplementation((_operation, { chatId }) =>
        chatId === 'chat' ? never() : Promise.resolve(titled(chatId)),
      );
      const next = { ...usageLimit, scope: { ...scope, chatId: 'next' } };
      const delivered = deliver([
        [1, usageLimit],
        [2, next],
      ]);
      await jest.advanceTimersByTimeAsync(5_010);
      await delivered;
      expect(limited.mock.calls).toEqual(
        ['chat', 'next'].map((chatId): unknown[] => [
          expect.objectContaining({ chatId, detectedAt: START }),
        ]),
      );
    });

    it('leaves what waits behind a slow limit to the next connection once this one ends', async () => {
      chats.mockImplementation(never);
      const connection = new AbortController();
      const events: Parameters<typeof deliver>[0] = [
        [1, usageLimit],
        [2, attention],
      ];
      const ended = deliver(events, 'epoch', connection);
      await jest.advanceTimersByTimeAsync(1_000);
      connection.abort();
      await jest.advanceTimersByTimeAsync(4_000);
      await ended;
      openStream.mockReset();
      expect(limited).toHaveBeenCalledTimes(1);
      expect(mark).not.toHaveBeenCalled();
      await deliver(events);
      expect(limited).toHaveBeenCalledTimes(1);
      expect(mark).toHaveBeenCalledTimes(1);
    });
  });

  it('goes on past an event it could not show, repeats none after a reconnect, and starts over with a restarted service', async () => {
    mark.mockImplementationOnce(() => {
      throw new Error('private payload');
    });
    await deliver([
      [1, attention],
      [2, attention],
    ]);
    expect(mark).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private payload');
    await deliver([[2, attention]]);
    expect(mark).toHaveBeenCalledTimes(2);
    await deliver([[1, attention]], 'restarted');
    expect(mark).toHaveBeenCalledTimes(3);
    expect(acknowledged()).toEqual([undefined, 2, 2, 2, undefined, 1]);
  });

  it('offers to resume a chat whose service vanished without saying it stopped', async () => {
    const chat = { projectId: PERSONAL, worktreeId: 'tree', chatId: 'lost' };
    const activeTurn = { userMessageId: 'last-input', startedAt: 10 };
    const settlement = await buildPersistedTurnSettlement(
      chat.chatId,
      [],
      { status: 'streaming', activeTurn, queuedMessageIds: [] },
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
    const interrupted = {
      ...chat,
      provider: 'claude',
      detectedAt: 100,
      resumeReason: 'app_shutdown',
      interruptedUserMessageId: activeTurn.userMessageId,
      workspaceName: '',
      chatTitle: 'Recovered',
    } as const;
    await recordInterruptedChats([
      { ...interrupted, turnStartedAt: activeTurn.startedAt },
    ]);
    expect(await readUsageLimitedChats()).toContainEqual(
      expect.objectContaining(interrupted),
    );
  });
});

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
registerClaudeStartsSuite();
registerCodexSettingsSuite();
registerDaemonWorkersListSuite();
registerToolsOnRouteSuite();

jest.setTimeout(60_000);
registerInstalledServiceLoginSuite();
