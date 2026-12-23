/**
 * The production chat repository's format 4 construction seam (CAN-6192):
 * normal builds handle format 4 and promote only while
 * `canopy-desktop-chat-format4-promotion` is on; E2E builds keep their
 * CANOPY_E2E_CHAT_FORMAT4 opt-in.
 */
import { AGENT_HOST_NAMESPACES } from '@canopy/core-runtime/node/agent/hosting';
import {
  STORAGE_OWNERSHIP,
  StorageWriteRefusedError,
  type StorageOwnershipRow,
  type StorageTransitionOwner,
} from '@canopy/core-runtime/storage';
import { selectAgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  ChatStateService,
  getAdmittedChatStateService,
  getChatStateService,
  resetChatStateServiceForTests,
} from '../chat-state-service';
import {
  assertChatStateConstructionAllowed,
  isChatStateConstructionAdmitted,
} from '../chat-state-construction-gate';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { drainChatStateThenShutdown } from '../../lifecycle/chat-state-quit-drain';
import {
  RuntimeCleanupStages,
  type RuntimeCleanupDiagnostic,
} from '../../lifecycle/runtime-cleanup';
import { registerChatStateHandlers } from '../../ipc/chat-state';
import { registerChatHandlers } from '../../ipc/chat';
import type { WindowAccessors } from '../../ipc';
import { installSlackThreadUpdatesNotifier } from '../../app-advisor/slack-thread-updates';
import { installChatAutoArchiver } from '../chat-auto-archive';
import { registerWindowChatState } from '../../ipc/register-window-chat-state';
import { registerChatPersistenceHandlers } from '../../ipc/chat-persistence';
import {
  disposeDesktopSessionSnapshotHandlers,
  registerDesktopSessionSnapshotHandlers,
} from '../../ipc/desktop-session-snapshot';
import { SessionSnapshotParamsSchema } from '@canopy/protocol/canopy-core';
import {
  readSessionChats,
  relayDesktopSessionInputs,
} from '../desktop-session-snapshot-relay';
import { observeMissingWindowSends } from '../../lib/window-send';
import {
  invalidateSessionSnapshotOnDaemon,
  readSessionSnapshotOnDaemon,
} from '../../canopy-runtime/daemon-session-snapshot';
import { registerIpcHandler } from '../../ipc/register';
import {
  archivedTabForDisplay,
  listChatArchivesOnDaemon,
  readChatArchiveOnDaemon,
  routesChatArchiveReadToDaemon,
} from '../../canopy-runtime/daemon-chat-archive-route';
import {
  CHAT_COMMAND_ROUTES,
  dispatchTrustedChatCommand,
} from '../../canopy-runtime/core-chat-command-adapter';
import {
  createChatScopeRoute,
  flushDaemonChatScope,
} from '../../canopy-runtime/daemon-chat-scope-route';
import {
  IPC_CHANNELS,
  type ApprovalMode,
  type ChatStateCommandPort,
  type ChatStateSnapshot,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import type * as RecoveryModule from '../../canopy-runtime/desktop-w5-recovery';
import type * as ArchiveRouteModule from '../../canopy-runtime/daemon-chat-archive-route';
import type * as CommandAdapterModule from '../../canopy-runtime/core-chat-command-adapter';
import type * as ScopeRouteModule from '../../canopy-runtime/daemon-chat-scope-route';
import type * as SessionChatScopeReadsModule from '../session-chat-scope-reads';
import { readSessionChatScope } from '../session-chat-scope-reads';
import type * as RegisterModule from '../../ipc/register';
import type * as RepositoryModule from '../chat-state-v2-repository';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type * as SlackThreadUpdatesModule from '../../app-advisor/slack-thread-updates';
import type * as ChatAutoArchiveModule from '../chat-auto-archive';
import type { ChatStateV2RepositoryOptions } from '../chat-state-v2-repository';
import { isE2eBuild } from '../../lib/e2e-gate';
import { isChatFormat4PromotionEnabled } from '../chat-format4-promotion-flag';
import {
  replaceClaudeModAdmissionSessionRecords,
  spawnWithClaudeModsSkippedEvent,
} from '@canopy/desktop-shared/node/lib/claude-mod-admission-session';
import {
  flushChatScopeIfAdmitted,
  ingestTerminalChatEventIfAdmitted,
} from '../../lib/admitted-chat-state-guards';
import { findSharedArtifactVisual } from '../../shared-artifacts/chat-visuals';
import * as migrations from '../../lib/migrations';
import * as turnRuns from '../../agent-runs/turn-runs';
import * as approvalModeResolution from '../../lib/approval-mode-resolution';
import * as coworkFolderGuard from '../../lib/cowork-folder-guard';
import * as resolveWorktree from '../../lib/resolve-worktree';
import {
  beginApprovalModeTransition,
  clearLiveApprovalMode,
} from '../../approvals/live-approval-modes';
import { CHAT_SEND_STEERED_REASON } from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  COWORK_WORK_ENTRIES_MIGRATION_KEY,
  migrateCoworkChatsToWorkEntries,
} from '../../lib/cowork-work-entry-migration';
import {
  APP_ADVISOR_WORK_ENTRIES_MIGRATION_KEY,
  migrateAppAdvisorChatsToWorkEntries,
} from '../../lib/app-advisor-work-entry-migration';

const mockOptions: ChatStateV2RepositoryOptions[] = [];
// Unset: this build's compiled rows. Set: the rows a flip would compile.
// The holder lives in the factory: the import graph reads the rows before
// this file's own declarations run.
jest.mock('@canopy/core-runtime/storage', () => {
  const actual = jest.requireActual<typeof StorageModule>(
    '@canopy/core-runtime/storage',
  );
  const ownership: OwnershipOverride = { rows: undefined };
  return {
    ...actual,
    mockOwnership: ownership,
    get STORAGE_OWNERSHIP(): readonly StorageOwnershipRow[] {
      return ownership.rows ?? actual.STORAGE_OWNERSHIP;
    },
  };
});
interface OwnershipOverride {
  rows: readonly StorageOwnershipRow[] | undefined;
}
const mockOwnership = jest.requireMock<{ mockOwnership: OwnershipOverride }>(
  '@canopy/core-runtime/storage',
).mockOwnership;
jest.mock('../../canopy-runtime/desktop-w5-recovery', () => ({
  ...jest.requireActual<typeof RecoveryModule>(
    '../../canopy-runtime/desktop-w5-recovery',
  ),
  peekDesktopW5RecoveryForRemote: (): ReturnType<
    typeof RecoveryModule.peekDesktopW5RecoveryForRemote
  > => ({
    state: 'hidden',
    canRecover: false,
    entries: [],
  }),
}));
jest.mock('../../canopy-runtime/daemon-session-snapshot', () => ({
  invalidateSessionSnapshotOnDaemon: jest.fn(),
  readSessionSnapshotOnDaemon: jest.fn(),
}));
jest.mock('../../ipc/chat-state', () => ({
  registerChatStateHandlers: jest.fn(() => (): void => undefined),
  // No window port is installed: a send falls back to the dispatcher's.
  getChatStateCommandPort: (): null => null,
}));
// Main-only chat hooks that registerChatHandlers installs on its service.
jest.mock('../../app-advisor/slack-thread-updates', () => ({
  ...jest.requireActual<typeof SlackThreadUpdatesModule>(
    '../../app-advisor/slack-thread-updates',
  ),
  installSlackThreadUpdatesNotifier: jest.fn(),
}));
jest.mock('../chat-auto-archive', () => ({
  ...jest.requireActual<typeof ChatAutoArchiveModule>('../chat-auto-archive'),
  installChatAutoArchiver: jest.fn(),
}));
// CAN-9909 G3: the chat-persistence handlers are read off registration,
// and their daemon routes are stubbed at the module seams they call.
// The real registration still runs, so G2's IPC registration test is unchanged.
jest.mock('../../ipc/register', () => {
  const actual =
    jest.requireActual<typeof RegisterModule>('../../ipc/register');
  return {
    ...actual,
    registerIpcHandler: jest.fn(actual.registerIpcHandler),
  };
});
jest.mock('../../canopy-runtime/daemon-chat-archive-route', () => {
  const actual = jest.requireActual<typeof ArchiveRouteModule>(
    '../../canopy-runtime/daemon-chat-archive-route',
  );
  return {
    ...actual,
    archivedTabForDisplay: jest.fn(),
    listChatArchivesOnDaemon: jest.fn(),
    readChatArchiveOnDaemon: jest.fn(),
    routesChatArchiveReadToDaemon: jest.fn(),
  };
});
jest.mock('../../canopy-runtime/core-chat-command-adapter', () => ({
  ...jest.requireActual<typeof CommandAdapterModule>(
    '../../canopy-runtime/core-chat-command-adapter',
  ),
  dispatchTrustedChatCommand: jest.fn(),
}));
jest.mock('../../canopy-runtime/daemon-chat-scope-route', () => {
  const actual = jest.requireActual<typeof ScopeRouteModule>(
    '../../canopy-runtime/daemon-chat-scope-route',
  );
  // Main's service builds the real route; chat-persistence's is stubbed.
  return {
    ...actual,
    createChatScopeRoute: jest.fn(actual.createChatScopeRoute),
    // CAN-9908: chat:flush-scope sends a daemon-served flush here.
    flushDaemonChatScope: jest.fn(() => Promise.resolve()),
  };
});
// CAN-9908 I2p2: a daemon-served summary reads its scope here.
jest.mock('../session-chat-scope-reads', () => {
  const actual = jest.requireActual<typeof SessionChatScopeReadsModule>(
    '../session-chat-scope-reads',
  );
  return {
    ...actual,
    readSessionChatScope: jest.fn(actual.readSessionChatScope),
  };
});
jest.mock('../../lib/e2e-gate', () => ({ isE2eBuild: jest.fn() }));
jest.mock('../chat-format4-promotion-flag', () => ({
  isChatFormat4PromotionEnabled: jest.fn(),
}));
jest.mock('../chat-state-v2-repository', () => {
  const actual = jest.requireActual<typeof RepositoryModule>(
    '../chat-state-v2-repository',
  );
  return {
    ...actual,
    ChatStateV2Repository: class extends actual.ChatStateV2Repository {
      constructor(options: ChatStateV2RepositoryOptions) {
        super(options);
        mockOptions.push(options);
      }
    },
  };
});

const scope = { projectId: 'project', worktreeId: 'scope' };

describe('the production chat repository format 4 construction seam', () => {
  const original = process.env.CANOPY_E2E_CHAT_FORMAT4;
  afterEach(() => {
    if (original === undefined) delete process.env.CANOPY_E2E_CHAT_FORMAT4;
    else process.env.CANOPY_E2E_CHAT_FORMAT4 = original;
    mockOptions.length = 0;
    jest.mocked(isChatFormat4PromotionEnabled).mockReset();
  });

  function construct(
    e2e: boolean,
    option: string | undefined,
  ): ChatStateV2RepositoryOptions {
    jest.mocked(isE2eBuild).mockReturnValue(e2e);
    if (option === undefined) delete process.env.CANOPY_E2E_CHAT_FORMAT4;
    else process.env.CANOPY_E2E_CHAT_FORMAT4 = option;
    // Do not inject a repository: exercise the real construction seam.
    new ChatStateService();
    expect(mockOptions).toHaveLength(1);
    const [options] = mockOptions;
    if (!options) throw new Error('No repository was constructed');
    return options;
  }

  test.each([undefined, '0', '1'])(
    'a normal build handles format 4 and promotes only while the flag is on (option=%s)',
    (option) => {
      const options = construct(false, option);
      expect(options.enableFormat4).toBe(true);
      expect(options.deltaJournalIncrementalStreamMetadata).toBe(true);
      const promotion = options.format4Promotion;
      if (!promotion) throw new Error('A normal build needs a promotion gate');
      jest.mocked(isChatFormat4PromotionEnabled).mockReturnValue(false);
      expect(promotion(scope)).toBe(false);
      jest.mocked(isChatFormat4PromotionEnabled).mockReturnValue(true);
      expect(promotion(scope)).toBe(true);
    },
  );

  test.each([
    [undefined, false],
    ['0', false],
    ['1', true],
  ])(
    'an E2E build keeps its opt-in (option=%s enables=%s)',
    (option, enabled) => {
      const options = construct(true, option);
      expect(options.enableFormat4 === true).toBe(enabled);
      expect(options.deltaJournalIncrementalStreamMetadata === true).toBe(
        enabled,
      );
      expect(options.format4Promotion).toBeUndefined();
      expect(isChatFormat4PromotionEnabled).not.toHaveBeenCalled();
    },
  );
});

/*
 * CAN-9909 Slice G: Electron main builds its chat state service only while
 * the agent host route stays in process. Partial, offline and absent chat
 * rows stay in process; only a full flip keeps main from constructing it,
 * and then the daemon's chat port still serves the windows. CAN-6995: a
 * split flip (exactly one chat writer row on the daemon) is refused too.
 */
describe('the chat state construction gate', () => {
  const agentHost: ReadonlySet<string> = new Set(AGENT_HOST_NAMESPACES);
  const others = STORAGE_OWNERSHIP.filter((row) => !agentHost.has(row.id));
  const rowsWith = (
    owner: (id: string) => StorageTransitionOwner | undefined,
  ): StorageOwnershipRow[] => [
    ...others,
    ...AGENT_HOST_NAMESPACES.flatMap((id): StorageOwnershipRow[] => {
      const transitionOwner = owner(id);
      if (transitionOwner === undefined) return [];
      return [
        {
          id,
          transitionOwner,
          currentWriters:
            transitionOwner === 'daemon' ? ['daemon'] : ['electron_main'],
          schemaVersion: 1,
          backupPolicy: 'required_before_flip',
        },
      ];
    }),
  ];
  const fullFlip = rowsWith(() => 'daemon');

  beforeEach(() => {
    jest.mocked(isE2eBuild).mockReturnValue(false);
  });

  afterEach(() => {
    mockOwnership.rows = undefined;
    mockOptions.length = 0;
    resetChatStateServiceForTests();
    jest.mocked(registerChatStateHandlers).mockClear();
    jest.mocked(installSlackThreadUpdatesNotifier).mockClear();
    jest.mocked(installChatAutoArchiver).mockClear();
  });

  it.each([
    ['absent: no agent host row is compiled', rowsWith(() => undefined)],
    ['every agent host row is legacy', rowsWith(() => 'legacy')],
    [
      'partial: only the chat writer rows are daemon',
      rowsWith((id) =>
        id === 'chat_storage_v2' || id === 'chat_storage_manifests'
          ? 'daemon'
          : 'legacy',
      ),
    ],
    [
      'partial: every row but one is daemon',
      rowsWith((id) => (id === 'chat_plugins' ? undefined : 'daemon')),
    ],
    ['offline: every agent host row is offline', rowsWith(() => 'offline')],
    [
      'offline: one non-writer row is offline and the rest are daemon',
      rowsWith((id) => (id === 'chat_plugins' ? 'offline' : 'daemon')),
    ],
  ] as const)(
    'stays in process and admits construction (%s)',
    (_name, rows) => {
      expect(selectAgentHostRoute(rows)).toBe('in_process');
      expect(isChatStateConstructionAdmitted(rows)).toBe(true);
      expect(() => assertChatStateConstructionAllowed(rows)).not.toThrow();
    },
  );

  // CAN-6995: the two chat writer rows flip atomically. Exactly one of them
  // on the daemon would split chat writes between the daemon and main.
  it.each([
    ['chat_storage_v2', 'legacy'],
    ['chat_storage_manifests', 'legacy'],
    ['chat_storage_v2', undefined],
    ['chat_storage_manifests', undefined],
    ['chat_storage_v2', 'offline'],
    ['chat_storage_manifests', 'offline'],
  ] as const)(
    'refuses a split flip: only %s is daemon, the other chat writer row %s',
    (flipped, otherOwner) => {
      const other =
        flipped === 'chat_storage_v2'
          ? 'chat_storage_manifests'
          : 'chat_storage_v2';
      for (const rest of ['legacy', 'daemon'] as const) {
        const rows = rowsWith((id) =>
          id === flipped ? 'daemon' : id === other ? otherOwner : rest,
        );
        expect(selectAgentHostRoute(rows)).toBe('in_process');
        expect(isChatStateConstructionAdmitted(rows)).toBe(false);
        expectSplitRefusal(rows, flipped);
      }
    },
  );

  function expectSplitRefusal(
    rows: readonly StorageOwnershipRow[],
    namespaceId: string,
  ): void {
    let refusal: unknown;
    try {
      assertChatStateConstructionAllowed(rows);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(StorageWriteRefusedError);
    expect(refusal).toMatchObject({
      namespaceId,
      writer: 'electron_main',
      reason: 'daemon_owned',
    });
  }

  it('admits construction while neither chat writer row is daemon, even when they differ', () => {
    const rows = rowsWith((id) =>
      id === 'chat_storage_v2'
        ? 'offline'
        : id === 'chat_storage_manifests'
          ? 'legacy'
          : 'daemon',
    );
    expect(isChatStateConstructionAdmitted(rows)).toBe(true);
    expect(() => assertChatStateConstructionAllowed(rows)).not.toThrow();
  });

  it('refuses a chat writer row that splits on one platform only, on every host', () => {
    const scoped = (rows: StorageOwnershipRow[]): StorageOwnershipRow[] =>
      rows.map((row) =>
        row.id === 'chat_storage_manifests'
          ? { ...row, legacyPlatforms: ['win32'] }
          : row,
      );
    // Manifests daemon off win32 only, v2 legacy: a split off win32.
    const offWin32 = scoped(
      rowsWith((id) => (id === 'chat_storage_manifests' ? 'daemon' : 'legacy')),
    );
    expect(isChatStateConstructionAdmitted(offWin32)).toBe(false);
    expectSplitRefusal(offWin32, 'chat_storage_manifests');
    // Both daemon, but manifests stays legacy on win32: a split on win32.
    const onWin32 = scoped(
      rowsWith((id) =>
        id === 'chat_storage_v2' || id === 'chat_storage_manifests'
          ? 'daemon'
          : 'legacy',
      ),
    );
    expect(isChatStateConstructionAdmitted(onWin32)).toBe(false);
    expectSplitRefusal(onWin32, 'chat_storage_v2');
  });

  it('never builds the service, nor opens a repository, on a split flip', () => {
    mockOwnership.rows = rowsWith((id) =>
      id === 'chat_storage_manifests' ? 'daemon' : 'legacy',
    );
    expect(isChatStateConstructionAdmitted()).toBe(false);
    expect(getAdmittedChatStateService()).toBeNull();
    expect(() => getChatStateService()).toThrow(
      'Storage write to chat_storage_manifests by electron_main refused: daemon_owned',
    );
    expect(mockOptions).toEqual([]);
  });

  it('refuses construction with the typed writer refusal on a full flip', () => {
    expect(selectAgentHostRoute(fullFlip)).toBe('daemon');
    expect(isChatStateConstructionAdmitted(fullFlip)).toBe(false);
    expect(() => assertChatStateConstructionAllowed(fullFlip)).toThrow(
      new StorageWriteRefusedError(
        'chat_storage_v2',
        'electron_main',
        'daemon_owned',
      ),
    );
  });

  it('is inert on this build: the compiled rows keep chats in process', () => {
    expect(selectAgentHostRoute()).toBe('in_process');
    expect(isChatStateConstructionAdmitted()).toBe(true);
    expect(getChatStateService()).toBeInstanceOf(ChatStateService);
    expect(getAdmittedChatStateService()).toBe(getChatStateService());
    expect(mockOptions).toHaveLength(1);
  });

  it('never builds the service, nor opens a repository, on a full flip', () => {
    mockOwnership.rows = fullFlip;
    expect(isChatStateConstructionAdmitted()).toBe(false);
    expect(getAdmittedChatStateService()).toBeNull();
    expect(() => getChatStateService()).toThrow(StorageWriteRefusedError);
    expect(() => getChatStateService()).toThrow(
      'Storage write to chat_storage_v2 by electron_main refused: daemon_owned',
    );
    expect(mockOptions).toEqual([]);
    // A partial flip still builds main's service.
    mockOwnership.rows = rowsWith((id) =>
      id === 'chat_plugins' ? 'legacy' : 'daemon',
    );
    expect(getChatStateService()).toBeInstanceOf(ChatStateService);
  });

  it('still registers the daemon chat port when main injects none', () => {
    const daemonChatStatePort = new ChatStateService();
    const installScopePinProvider = jest.fn(() => (): void => undefined);
    const runtime = {
      dispatcher: { daemonChatStatePort },
      resolveCaller: jest.fn(),
      installScopePinProvider,
    };
    registerWindowChatState(
      null,
      () => [],
      // The handlers are mocked; only the dispatcher's daemon port is read.
      runtime as unknown as Parameters<typeof registerWindowChatState>[2],
    );
    expect(registerChatStateHandlers).toHaveBeenCalledTimes(1);
    const [port, , registered] =
      jest.mocked(registerChatStateHandlers).mock.calls[0] ?? [];
    expect(port).toBe(daemonChatStatePort);
    // A flipped host has no main scope residency to pin.
    expect(registered?.installScopePinProvider).toBeUndefined();
    expect(installScopePinProvider).not.toHaveBeenCalled();
  });

  // registerAllIpcHandlers calls registerChatHandlers, then registers the
  // window chat state with main's port, which is null on a full flip.
  const chatAccessors = {
    getMainWindow: (): null => null,
    getAppAdvisorWindow: (): null => null,
    chatStatePort: null,
  };

  it('registers chat IPC on a full flip without main-only hooks, then the daemon port', () => {
    mockOwnership.rows = fullFlip;
    expect(() =>
      registerChatHandlers(chatAccessors as unknown as WindowAccessors),
    ).not.toThrow();
    expect(installChatAutoArchiver).not.toHaveBeenCalled();
    expect(installSlackThreadUpdatesNotifier).not.toHaveBeenCalled();
    expect(mockOptions).toEqual([]);
    const daemonChatStatePort = new ChatStateService();
    registerWindowChatState(
      chatAccessors.chatStatePort,
      () => [],
      // The handlers are mocked; only the dispatcher's daemon port is read.
      {
        dispatcher: { daemonChatStatePort },
        resolveCaller: jest.fn(),
      } as unknown as Parameters<typeof registerWindowChatState>[2],
    );
    const [port] = jest.mocked(registerChatStateHandlers).mock.calls[0] ?? [];
    expect(port).toBe(daemonChatStatePort);
  });

  it('still installs the auto-archiver and Slack notifier on this build', () => {
    registerChatHandlers(chatAccessors as unknown as WindowAccessors);
    expect(installChatAutoArchiver).toHaveBeenCalledTimes(1);
    expect(installSlackThreadUpdatesNotifier).toHaveBeenCalledTimes(1);
    expect(mockOptions).toHaveLength(1);
  });

  it('drains main chat state at quit only while chats stay in process', async () => {
    // Runs main's real quit composition (lifecycle/chat-state-quit-drain).
    const quit = async (): Promise<{
      steps: string[];
      stages: RuntimeCleanupDiagnostic[];
    }> => {
      const steps: string[] = [];
      const stages: RuntimeCleanupDiagnostic[] = [];
      const chatState = isChatStateConstructionAdmitted()
        ? getChatStateService()
        : null;
      let finishDrain = (): void => undefined;
      if (chatState)
        jest.spyOn(chatState, 'drain').mockImplementation(() => {
          steps.push('drain');
          return new Promise<void>((resolve) => {
            finishDrain = (): void => {
              steps.push('drained');
              resolve();
            };
          });
        });
      const cleanup = new RuntimeCleanupStages(
        (event) => stages.push(event),
        'app-quit',
      );
      const done = drainChatStateThenShutdown(cleanup, () => {
        steps.push('shutdown');
        return Promise.resolve();
      });
      // Shutdown waits for a pending drain.
      await new Promise((resolve) => setImmediate(resolve));
      finishDrain();
      await done;
      return { steps, stages };
    };
    const chatStateStatuses = (stages: RuntimeCleanupDiagnostic[]): string[] =>
      stages
        .filter((event) => event.cleanupStage === 'chat-state')
        .map((event) => event.cleanupStatus);
    const inProcess = await quit();
    expect(inProcess.steps).toEqual(['drain', 'drained', 'shutdown']);
    expect(chatStateStatuses(inProcess.stages)).toEqual([
      'started',
      'completed',
    ]);
    resetChatStateServiceForTests();
    mockOptions.length = 0;
    mockOwnership.rows = fullFlip;
    // A drain through getChatStateService() would fail the stage here.
    const flipped = await quit();
    expect(flipped.steps).toEqual(['shutdown']);
    expect(chatStateStatuses(flipped.stages)).toEqual(['started', 'completed']);
    expect(mockOptions).toEqual([]);
  });

  it("main's cleanupRuntimeResources quits only through that composition", () => {
    const source = readFileSync(join(__dirname, '../../index.ts'), 'utf8');
    const start = source.indexOf('async function cleanupRuntimeResources(');
    // The function body ends at the first top-level closing brace.
    const body = source.slice(start, source.indexOf('\n}\n', start));
    expect(body).toContain('await drainChatStateThenShutdown(stages, ');
    expect(body).not.toMatch(
      /ChatStateService\(\)\??\.drain\(|drainChatStateBeforeRuntimeShutdown/,
    );
  });
});

/*
 * CAN-9909 G3: the lazy callers left after G2. On a full flip the
 * chat-persistence handlers read and command through the dispatcher's
 * daemon chat port, never building main's service; a scope the daemon does
 * not serve gets main's typed writer refusal before any command.
 */
describe('the lazy chat-persistence callers on a full flip', () => {
  const agentHost: ReadonlySet<string> = new Set(AGENT_HOST_NAMESPACES);
  const fullFlip: StorageOwnershipRow[] = [
    ...STORAGE_OWNERSHIP.filter((row) => !agentHost.has(row.id)),
    ...AGENT_HOST_NAMESPACES.map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
  const req = { projectId: 'project', worktreeId: 'scope' };
  const tab = {
    id: 'chat-1',
    title: 'Restored',
    createdAt: 1,
    messages: [],
  } as unknown as PersistedChatTab;
  const snapshot = {
    schemaVersion: 1,
    ...req,
    revision: 5,
    tabsFile: { version: 1, tabs: [tab], activeTabId: 'chat-1' },
    archives: [],
    runtimeByChatId: {},
    queue: [],
  } as ChatStateSnapshot;
  // Main's window for sender 1 (daemon-routable-caller.ts).
  const event = { sender: { id: 1 } };
  const caller = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:1',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop' as const,
    grants: ['core.chat.read'],
  };
  const scopeRoute = {
    captureStaging: jest.fn(),
    importStaging: jest.fn(),
    isDaemon: jest.fn(() => true),
    flush: jest.fn(() => Promise.resolve()),
    withFence: jest.fn(),
    archiveWorkEntry: jest.fn(),
    wipe: jest.fn(),
  };
  let daemonPort: { getState: jest.Mock; command: jest.Mock };
  let legacyStateQuery: jest.Mock;

  const register = (): void => {
    jest.mocked(registerIpcHandler).mockClear();
    daemonPort = {
      getState: jest.fn(() => Promise.resolve(snapshot)),
      command: jest.fn(),
    };
    legacyStateQuery = jest.fn(() =>
      Promise.resolve({ legacyResult: snapshot }),
    );
    registerChatPersistenceHandlers(undefined, {
      dispatcher: {
        daemonChatStatePort: daemonPort as unknown as ChatStateCommandPort,
        queryChatStateForLegacyIpc: legacyStateQuery,
      },
      resolveCaller: () => caller,
    } as unknown as Parameters<typeof registerChatPersistenceHandlers>[1]);
  };
  const invoke = (channel: string, request: object): Promise<unknown> => {
    const call = jest
      .mocked(registerIpcHandler)
      .mock.calls.find(([name]) => name === channel);
    if (!call) throw new Error(`${channel} was not registered`);
    const handler = call[1] as (e: unknown, r: object) => Promise<unknown>;
    return handler(event, request);
  };

  beforeAll(() => {
    // The flush handler builds its route once and keeps it: this stub.
    jest.mocked(createChatScopeRoute).mockReturnValueOnce(scopeRoute);
  });

  beforeEach(() => {
    jest.mocked(isE2eBuild).mockReturnValue(false);
    scopeRoute.isDaemon.mockReturnValue(true);
    jest.mocked(dispatchTrustedChatCommand).mockResolvedValue({
      outcome: 'applied',
      revision: 5,
    } as Awaited<ReturnType<typeof dispatchTrustedChatCommand>>);
    jest.mocked(readChatArchiveOnDaemon).mockResolvedValue({} as never);
    // The archive viewer's projection, never the restore reply.
    jest.mocked(archivedTabForDisplay).mockReturnValue({
      ...tab,
      title: 'Archive projection',
    });
    jest.mocked(listChatArchivesOnDaemon).mockResolvedValue({
      archives: [],
    });
  });

  afterEach(() => {
    mockOwnership.rows = undefined;
    mockOptions.length = 0;
    resetChatStateServiceForTests();
    jest.restoreAllMocks();
    jest.mocked(dispatchTrustedChatCommand).mockReset();
    jest.mocked(routesChatArchiveReadToDaemon).mockReset();
    scopeRoute.flush.mockClear();
    jest.mocked(flushDaemonChatScope).mockClear();
  });

  it('serves tabs, flush, restore and mark-read through the daemon', async () => {
    mockOwnership.rows = fullFlip;
    jest.mocked(routesChatArchiveReadToDaemon).mockResolvedValue(true);
    register();

    // chat:load-tabs reads core.chat.snapshot.get.
    await expect(invoke(IPC_CHANNELS.chatLoadTabs, req)).resolves.toEqual(
      snapshot.tabsFile,
    );
    // As this sender, so the daemon route admits it as chat:get-state.
    expect(legacyStateQuery).toHaveBeenCalledWith(
      { scope: { workspaceId: 'project', worktreeId: 'scope' } },
      { caller },
    );
    expect(daemonPort.getState).not.toHaveBeenCalled();

    // chat:flush-scope sends core.chat.scope.flush for the scope the route
    // serves (CAN-9908: named where the census proves it).
    await invoke(IPC_CHANNELS.chatFlushScope, req);
    expect(flushDaemonChatScope).toHaveBeenCalledWith(req);

    // chat:restore-archive commands core.chat.archive; chat:mark-archive-read
    // and chat:mark-all-archives-read command core.chat.update.
    await expect(
      invoke(IPC_CHANNELS.chatRestoreArchive, { ...req, chatId: 'chat-1' }),
    ).resolves.toEqual({ tab });
    await expect(
      invoke(IPC_CHANNELS.chatMarkArchiveRead, { ...req, chatId: 'chat-1' }),
    ).resolves.toEqual([]);
    await expect(
      invoke(IPC_CHANNELS.chatMarkAllArchivesRead, req),
    ).resolves.toEqual([]);
    const dispatched = jest.mocked(dispatchTrustedChatCommand).mock.calls;
    expect(dispatched.map(([request]) => request.command.type)).toEqual([
      'chat.restore_archive',
      'chat.mark_archive_read',
      'chat.mark_all_archives_read',
    ]);
    expect(
      dispatched.map(
        ([request]) => CHAT_COMMAND_ROUTES[request.command.type]?.instruction,
      ),
    ).toEqual(['core.chat.archive', 'core.chat.update', 'core.chat.update']);
    for (const [, options] of dispatched) {
      expect(options.port).toBe(daemonPort);
      expect(options.daemonOnly).toBe(true);
      expect(options.archiveHost).toBe('daemon');
    }
    // No workflow restore start without main's service; the restore reply
    // is the daemon snapshot read after the commit.
    expect(dispatched[0]?.[1].executionOptions).toBeUndefined();
    expect(daemonPort.getState).toHaveBeenCalledTimes(1);
    expect(
      Math.max(...daemonPort.getState.mock.invocationCallOrder),
    ).toBeGreaterThan(
      jest.mocked(dispatchTrustedChatCommand).mock.invocationCallOrder[0] ?? 0,
    );
    // A later commit moved the restored tab: it fails as the in-process
    // read does rather than install the archive projection as a live tab.
    daemonPort.getState.mockResolvedValueOnce({
      ...snapshot,
      tabsFile: { ...snapshot.tabsFile, tabs: [] },
    });
    await expect(
      invoke(IPC_CHANNELS.chatRestoreArchive, { ...req, chatId: 'chat-1' }),
    ).rejects.toThrow('Archived chat could not be restored');
    // Main never built its service or opened a chat repository.
    expect(mockOptions).toEqual([]);
  });

  it('refuses a scope the daemon does not serve before any command', async () => {
    mockOwnership.rows = fullFlip;
    jest.mocked(routesChatArchiveReadToDaemon).mockResolvedValue(false);
    scopeRoute.isDaemon.mockReturnValue(false);
    register();
    const refusal = new StorageWriteRefusedError(
      'chat_storage_v2',
      'electron_main',
      'daemon_owned',
    );

    await expect(invoke(IPC_CHANNELS.chatFlushScope, req)).rejects.toThrow(
      refusal,
    );
    // A sender the daemon read route refuses never reaches main's own port.
    legacyStateQuery.mockRejectedValueOnce(new Error('not served'));
    await expect(invoke(IPC_CHANNELS.chatLoadTabs, req)).rejects.toThrow(
      'not served',
    );
    expect(daemonPort.getState).not.toHaveBeenCalled();
    await expect(
      invoke(IPC_CHANNELS.chatRestoreArchive, { ...req, chatId: 'chat-1' }),
    ).rejects.toThrow(refusal);
    await expect(
      invoke(IPC_CHANNELS.chatMarkArchiveRead, { ...req, chatId: 'chat-1' }),
    ).rejects.toThrow(refusal);
    expect(scopeRoute.flush).not.toHaveBeenCalled();
    expect(flushDaemonChatScope).not.toHaveBeenCalled();
    expect(dispatchTrustedChatCommand).not.toHaveBeenCalled();
    expect(daemonPort.command).not.toHaveBeenCalled();
    expect(mockOptions).toEqual([]);
  });

  it('registers the session snapshot handlers at startup without main', () => {
    mockOwnership.rows = fullFlip;
    jest.mocked(registerIpcHandler).mockClear();
    // registerAllIpcHandlers runs this at startup; a throw would stop every
    // handler registered after it.
    expect(() =>
      registerDesktopSessionSnapshotHandlers(() => null),
    ).not.toThrow();
    expect(
      jest.mocked(registerIpcHandler).mock.calls.map(([channel]) => channel),
    ).toEqual(
      expect.arrayContaining([
        IPC_CHANNELS.desktopSessionSnapshot,
        IPC_CHANNELS.desktopSessionSnapshotInvalidate,
      ]),
    );
    expect(mockOptions).toEqual([]);
    mockOwnership.rows = undefined;
    // Built first: the service subscribes its own turn ownership listener.
    getChatStateService();
    const subscribe = jest.spyOn(
      ChatStateService.prototype,
      'onTurnStateChange',
    );
    registerDesktopSessionSnapshotHandlers(() => null);
    expect(subscribe).toHaveBeenCalledTimes(1);
  });

  it('keeps outage notices local and forwards only the daemon stale event with the window closed', async () => {
    mockOwnership.rows = fullFlip;
    jest.mocked(registerIpcHandler).mockClear();
    const invalidate = jest.mocked(invalidateSessionSnapshotOnDaemon);
    invalidate.mockReset();
    jest.mocked(readSessionSnapshotOnDaemon).mockClear();
    const signal =
      Promise.withResolvers<Awaited<ReturnType<typeof invalidate>>>();
    invalidate.mockReturnValueOnce(signal.promise);
    const pushes: string[] = [];
    const stop = observeMissingWindowSends((channel) => {
      pushes.push(channel);
    });
    jest.useFakeTimers();
    try {
      registerDesktopSessionSnapshotHandlers(() => null);
      await expect(
        invoke(IPC_CHANNELS.desktopSessionSnapshot, { noticesOnly: true }),
      ).resolves.toMatchObject({ workspaces: [], chatSummaries: [] });
      await expect(
        invoke(IPC_CHANNELS.desktopSessionSnapshot, {
          noticesOnly: true,
          chats: {},
        }),
      ).rejects.toThrow();
      expect(readSessionSnapshotOnDaemon).not.toHaveBeenCalled();
      await invoke(IPC_CHANNELS.desktopSessionSnapshotInvalidate, {
        revision: 99,
      });
      await invoke(IPC_CHANNELS.desktopSessionSnapshotInvalidate, {});
      await jest.advanceTimersByTimeAsync(50);
      expect(invalidate.mock.calls).toEqual([[]]);
      expect(pushes).toEqual([]);
      signal.resolve({ type: 'stale', revision: 1 });
      await jest.advanceTimersByTimeAsync(0);
      expect(pushes).toEqual([IPC_CHANNELS.desktopSessionSnapshotStale]);
      invalidate
        .mockRejectedValueOnce(new Error('deadline'))
        .mockRejectedValueOnce(new Error('deadline'))
        .mockResolvedValueOnce({ type: 'stale', revision: 2 });
      await invoke(IPC_CHANNELS.desktopSessionSnapshotInvalidate, {});
      await jest.advanceTimersByTimeAsync(50);
      await jest.advanceTimersByTimeAsync(250);
      expect(invalidate).toHaveBeenCalledTimes(3);
      expect(pushes).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(500);
      expect(invalidate).toHaveBeenCalledTimes(4);
      expect(pushes).toHaveLength(2);
      invalidate.mockRejectedValueOnce(new Error('deadline'));
      await invoke(IPC_CHANNELS.desktopSessionSnapshotInvalidate, {});
      await jest.advanceTimersByTimeAsync(50);
      disposeDesktopSessionSnapshotHandlers();
      await jest.advanceTimersByTimeAsync(30000);
      expect(invalidate).toHaveBeenCalledTimes(5);
    } finally {
      disposeDesktopSessionSnapshotHandlers();
      stop();
      jest.useRealTimers();
    }
  });

  it('restores host details only on matching daemon rows and keeps compact chats small', async () => {
    const pair = { workspaceLocalId: 'repo', worktreeLocalId: 'tree' };
    const summary = {
      ...pair,
      scope: 'worktree' as const,
      localId: 'row',
      chatId: 'chat',
      title: 'Recent',
      turnActive: true,
      inputDelivery: [],
      availableModels: [],
    };
    const input: Parameters<typeof relayDesktopSessionInputs>[0] = {
      args: { includeChatSummaries: true, compactChats: true },
      workspaces: [
        {
          localId: 'repo',
          type: 'single-repo',
          name: 'Repo',
          rootPath: '/private/repo',
        },
      ],
      worktrees: [
        {
          workspaceLocalId: 'repo',
          localId: 'tree',
          branch: 'main',
          isStreaming: true,
        },
      ],
      ...(await readSessionChats(
        {
          sidebarSnapshot: {
            file: { version: 1, items: [] },
            authority: 'ok',
            indexAuthority: 'ok',
            indexedWorkspaceIds: [],
            indexedCoworkWorkspaceIds: [],
            workspaceReads: new Map(),
            storedFields: [],
          },
          workspaces: [],
          worktrees: [],
          includeStandalone: true,
          includeChatSummaries: true,
        },
        () =>
          Promise.resolve({
            standaloneChats: [],
            summaries: [{ target: pair, summaries: [summary] }],
            activity: [{ ...pair, isStreaming: true }],
          }),
      )),
    };
    const read = jest.mocked(readSessionSnapshotOnDaemon);
    read.mockImplementationOnce((request) => {
      const relay = SessionSnapshotParamsSchema.parse(request);
      expect(relay.workspaces[0]).not.toHaveProperty('rootPath');
      expect(relay.chats.activity[0]).toMatchObject({
        ...pair,
        isStreaming: true,
      });
      const chats = relay.chats.summaries.flatMap(({ summaries }, batch) =>
        summaries.map((chat, row) => ({ ...chat, batch, row })),
      );
      expect(chats[0]).not.toHaveProperty('availableModels');
      expect(chats[0]).not.toHaveProperty('inputDelivery');
      return Promise.resolve({
        revision: 1,
        compactChats: true,
        workspaces: relay.workspaces.map((item, row) => ({ ...item, row })),
        worktrees: [],
        standaloneChats: [],
        chatSummaries: chats,
      });
    });
    const answer = await relayDesktopSessionInputs(input);
    expect(answer.worktrees).toEqual([]);
    expect(answer.workspaces[0]?.rootPath).toBe('/private/repo');
    expect(answer.chatSummaries[0]).toMatchObject({
      turnActive: true,
      title: 'Recent',
    });
    expect(answer.chatSummaries[0]).not.toHaveProperty('availableModels');
    expect(answer.chatSummaries[0]).not.toHaveProperty('inputDelivery');
    read.mockResolvedValueOnce({
      revision: 2,
      compactChats: true,
      workspaces: [
        { row: 0, localId: 'other', name: 'Other', type: 'single-repo' },
      ],
      worktrees: [],
      standaloneChats: [],
      chatSummaries: [],
    });
    await expect(relayDesktopSessionInputs(input)).rejects.toThrow(
      'Invalid session snapshot row',
    );
  });

  it("keeps main's own service while chats stay in process", async () => {
    const getState = jest
      .spyOn(ChatStateService.prototype, 'getState')
      .mockResolvedValue(snapshot);
    const flushScope = jest
      .spyOn(ChatStateService.prototype, 'flushScope')
      .mockResolvedValue(undefined);
    register();

    await expect(invoke(IPC_CHANNELS.chatLoadTabs, req)).resolves.toEqual(
      snapshot.tabsFile,
    );
    await invoke(IPC_CHANNELS.chatFlushScope, req);
    expect(getState).toHaveBeenCalledWith(req);
    expect(flushScope).toHaveBeenCalledWith('project', 'scope');
    // The daemon routes the dispatcher carries are never used here.
    expect(daemonPort.getState).not.toHaveBeenCalled();
    expect(legacyStateQuery).not.toHaveBeenCalled();
    expect(scopeRoute.flush).not.toHaveBeenCalled();
    expect(flushDaemonChatScope).not.toHaveBeenCalled();
  });

  it('answers a daemon-served summary plan review without main chat state (CAN-9908 I2p2)', async () => {
    mockOwnership.rows = fullFlip;
    const planTab = {
      ...tab,
      planMode: true,
      pendingPlanExit: { source: 'claude' },
      pendingPlanExitRequestId: 'request-1',
      trackedPlanId: 'plan-1',
      trackedPlanSource: 'claude',
      trackedPlanReviewStatus: 'pending',
      latestRevisionNumber: 2,
    } as unknown as PersistedChatTab;
    jest.mocked(readSessionChatScope).mockResolvedValueOnce({
      tabsFile: { version: 1, tabs: [planTab], activeTabId: planTab.id },
      daemon: { runtimeByChatId: {}, queue: [], turnByChatId: {} },
    });
    const { listWorktreeChatSummaries } = await import('../chat-service');

    const summaries = await listWorktreeChatSummaries({
      workspaceId: req.projectId,
      worktreeId: req.worktreeId,
    });

    expect(summaries[0]?.planReview).toEqual({
      source: 'claude',
      requestId: 'request-1',
      planId: 'plan-1',
      revisionNumber: 2,
    });
    expect(mockOptions).toEqual([]);
  });

  it("sends at the daemon chat's saved approval mode, and asks when that chat cannot be read (CAN-9909)", async () => {
    mockOwnership.rows = fullFlip;
    jest
      .spyOn(coworkFolderGuard, 'assertCoworkChatRootPresent')
      .mockResolvedValue(undefined);
    jest.spyOn(resolveWorktree, 'resolveWorktreeCwd').mockReturnValue('/repo');
    jest
      .spyOn(turnRuns, 'findWorkerRoot')
      .mockResolvedValue({ id: 'root-1', path: '/repo' });
    // The workspace default is full access, so a read that fell back to it
    // would show.
    const defaults = jest
      .spyOn(approvalModeResolution, 'resolvePersistedApprovalMode')
      .mockImplementation((_project, _worktree, mode) =>
        Promise.resolve(mode ?? 'full-access'),
      );
    const getState = jest.fn<Promise<ChatStateSnapshot>, [unknown]>();
    // The daemon's answer to a send it already steered: no launch follows.
    const instruction = jest.fn<Promise<unknown>, unknown[]>(() =>
      Promise.resolve({
        outcome: 'already_applied',
        reason: CHAT_SEND_STEERED_REASON,
      }),
    );
    jest.mocked(registerIpcHandler).mockClear();
    registerChatHandlers(
      {
        getMainWindow: (): null => null,
        getAppAdvisorWindow: (): null => null,
      } as unknown as WindowAccessors,
      {
        dispatcher: { daemonChatStatePort: { getState }, instruction },
        resolveCaller: () => caller,
      } as unknown as Parameters<typeof registerChatHandlers>[1],
    );
    const saved = (approvalMode?: ApprovalMode): void => {
      getState.mockResolvedValueOnce({
        ...snapshot,
        tabsFile: {
          ...snapshot.tabsFile,
          tabs: [{ ...tab, approvalMode }],
        },
      });
    };
    const sentMode = async (approvalMode: ApprovalMode): Promise<unknown> => {
      instruction.mockClear();
      defaults.mockClear();
      await expect(
        invoke(IPC_CHANNELS.chatSendMessage, {
          ...req,
          chatId: tab.id,
          userMessageId: 'message-1',
          text: 'Run the checks',
          approvalMode,
        }),
      ).resolves.toEqual({ disposition: 'already_accepted' });
      expect(instruction).toHaveBeenCalledTimes(1);
      const [operation, params] = instruction.mock.calls[0] ?? [];
      expect(operation).toBe('core.chat.message.send');
      return (params as { launchIntent: { approval: { mode: string } } })
        .launchIntent.approval.mode;
    };

    // A saved Auto chat stays on Auto; a stricter send keeps its own mode.
    saved('auto');
    await expect(sentMode('full-access')).resolves.toBe('auto');
    expect(getState).toHaveBeenLastCalledWith(req);
    saved('full-access');
    await expect(sentMode('full-access')).resolves.toBe('full-access');
    saved('auto');
    await expect(sentMode('ask')).resolves.toBe('ask');
    // A pending switch to a stricter mode still bounds the saved one.
    beginApprovalModeTransition(req.projectId, req.worktreeId, tab.id, 'ask');
    try {
      saved('auto');
      await expect(sentMode('full-access')).resolves.toBe('ask');
    } finally {
      clearLiveApprovalMode(req.projectId, req.worktreeId, tab.id);
    }
    // A readable chat that stores no mode takes the workspace default.
    saved();
    await expect(sentMode('full-access')).resolves.toBe('full-access');
    expect(defaults).toHaveBeenCalledTimes(1);
    // A failed read, or a chat the daemon does not have, asks: the default is
    // never read.
    getState.mockRejectedValueOnce(new Error('daemon unavailable'));
    await expect(sentMode('full-access')).resolves.toBe('ask');
    expect(defaults).not.toHaveBeenCalled();
    getState.mockResolvedValueOnce({
      ...snapshot,
      tabsFile: { ...snapshot.tabsFile, tabs: [] },
    });
    await expect(sentMode('full-access')).resolves.toBe('ask');
    expect(defaults).not.toHaveBeenCalled();
    // Main's own chat state stayed forbidden, and was never built.
    expect(() => getChatStateService()).toThrow(StorageWriteRefusedError);
    expect(mockOptions).toEqual([]);
  });
});

/*
 * CAN-9909 Z-P0: the main-process chat state calls that run outside an
 * awaited IPC handler neither throw nor reject on a full flip, and behave as
 * before while chats stay in process.
 */
describe('main chat state guards on a full flip (Z-P0)', () => {
  const agentHost: ReadonlySet<string> = new Set(AGENT_HOST_NAMESPACES);
  const fullFlip: StorageOwnershipRow[] = [
    ...STORAGE_OWNERSHIP.filter((row) => !agentHost.has(row.id)),
    ...AGENT_HOST_NAMESPACES.map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
  const chat = { ...scope, chatId: 'chat' };
  const event = (
    mutationId: string,
  ): Parameters<typeof ingestTerminalChatEventIfAdmitted>[0] => ({
    ...chat,
    mutationId,
    data: { type: 'notice' },
    source: 'terminal' as const,
  });
  const settle = (): Promise<void> =>
    new Promise((resolve) => setImmediate(resolve));

  beforeEach(() => {
    jest.mocked(isE2eBuild).mockReturnValue(false);
  });

  afterEach(() => {
    mockOwnership.rows = undefined;
    mockOptions.length = 0;
    resetChatStateServiceForTests();
    jest.restoreAllMocks();
  });

  it("keeps a terminal's skipped-Mods notice from escaping its synchronous callback", async () => {
    mockOwnership.rows = fullFlip;
    // The unguarded callback: the typed refusal is thrown synchronously.
    expect(() => getChatStateService()).toThrow(StorageWriteRefusedError);
    const onApplied = jest.fn();
    expect(() =>
      ingestTerminalChatEventIfAdmitted(event('direct'), onApplied),
    ).not.toThrow();
    // Through the launch's real spawn helper, the terminal still starts.
    replaceClaudeModAdmissionSessionRecords('session', [
      {
        pluginId: 'plugin@inline',
        source: 'selected',
        contentDigest: null,
        reason: 'not-admitted',
      },
    ]);
    const emitted: unknown[] = [];
    const terminal = spawnWithClaudeModsSkippedEvent(
      'session',
      () => ({ id: 'terminal' }),
      (data) => {
        emitted.push(data);
        ingestTerminalChatEventIfAdmitted(
          { ...chat, mutationId: data.sourceEventId, data, source: 'terminal' },
          onApplied,
        );
      },
    );
    await settle();
    expect(terminal).toEqual({ id: 'terminal' });
    expect(emitted).toHaveLength(1);
    expect(onApplied).not.toHaveBeenCalled();
    expect(mockOptions).toEqual([]);
  });

  it("routes the launch's skipped-Mods callback through that guard", () => {
    const source = readFileSync(
      join(__dirname, '../../integration/claude-terminal-session-service.ts'),
      'utf8',
    );
    const start = source.indexOf('spawnWithClaudeModsSkippedEvent(\n');
    // The call ends where terminalId is taken from it.
    const call = source.slice(start, source.indexOf('terminalId =', start));
    expect(call).toContain('ingestTerminalChatEventIfAdmitted(');
    expect(call).not.toContain('getChatStateService()');
  });

  it('still ingests a terminal event in process, delivering only applied ones', async () => {
    const ingest = jest
      .spyOn(getChatStateService(), 'ingestProviderEvent')
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error('ingest failed'));
    const ids = ['applied', 'ignored', 'failed'] as const;
    const delivered = ids.map(() =>
      jest.fn(() => {
        throw new Error('window gone');
      }),
    );
    ids.forEach((id, index) =>
      expect(() =>
        ingestTerminalChatEventIfAdmitted(event(id), delivered[index]),
      ).not.toThrow(),
    );
    await settle();
    expect(ingest.mock.calls.map(([input]) => input)).toEqual(
      ids.map((id) => event(id)),
    );
    expect(delivered.map((deliver) => deliver.mock.calls.length)).toEqual([
      1, 0, 0,
    ]);
  });

  it('answers a shared artifact visual lookup with not found, never the refusal', async () => {
    mockOwnership.rows = fullFlip;
    await expect(
      findSharedArtifactVisual(scope, 'chat', { visualId: 'vis_1' }),
    ).resolves.toBeUndefined();
    expect(mockOptions).toEqual([]);
    mockOwnership.rows = undefined;
    const found = {
      messageId: 'message',
      toolUseId: 'tool',
      reference: { visualId: 'vis_1' },
    };
    const locate = jest
      .spyOn(getChatStateService(), 'findVisualReference')
      .mockResolvedValueOnce(
        found as unknown as Awaited<
          ReturnType<ChatStateService['findVisualReference']>
        >,
      )
      .mockRejectedValueOnce(new Error('unreadable'));
    await expect(
      findSharedArtifactVisual(scope, 'chat', { visualId: 'vis_1' }),
    ).resolves.toBe(found);
    await expect(
      findSharedArtifactVisual(scope, 'chat', { visualId: 'vis_1' }),
    ).resolves.toBeUndefined();
    expect(locate).toHaveBeenCalledWith(scope, 'chat', { visualId: 'vis_1' });
  });

  it('never rejects the scope flush that ends an external project import', async () => {
    mockOwnership.rows = fullFlip;
    await expect(
      flushChatScopeIfAdmitted('project', 'scope'),
    ).resolves.toBeUndefined();
    expect(mockOptions).toEqual([]);
    mockOwnership.rows = undefined;
    const flush = jest
      .spyOn(getChatStateService(), 'flushScope')
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined);
    await expect(
      flushChatScopeIfAdmitted('project', 'scope'),
    ).resolves.toBeUndefined();
    await expect(
      flushChatScopeIfAdmitted('project', 'scope'),
    ).resolves.toBeUndefined();
    expect(flush.mock.calls).toEqual([
      ['project', 'scope'],
      ['project', 'scope'],
    ]);
    // importChats ends with this flush, after its tabs land and before it
    // returns the outcome, never through the unguarded getter.
    const importer = readFileSync(
      join(__dirname, '../../external-projects/import.ts'),
      'utf8',
    );
    const start = importer.indexOf('async function importChats(');
    const body = importer.slice(start, importer.indexOf('\n}\n', start));
    const flushAt = body.indexOf(
      'await flushChatScopeIfAdmitted(workspace.id, destination.worktreeId);',
    );
    expect(flushAt).toBeGreaterThan(
      body.indexOf('await upsertPersistedChatTabs('),
    );
    expect(body.indexOf('return outcome;', flushAt)).toBeGreaterThan(flushAt);
    expect(importer).not.toContain('getChatStateService');
  });
});

describe('main startup and always-on chat state work on a full flip (Z-STRT)', () => {
  const agentHost: ReadonlySet<string> = new Set(AGENT_HOST_NAMESPACES);
  const fullFlip: StorageOwnershipRow[] = [
    ...STORAGE_OWNERSHIP.filter((row) => !agentHost.has(row.id)),
    ...AGENT_HOST_NAMESPACES.map(
      (id): StorageOwnershipRow => ({
        id,
        transitionOwner: 'daemon',
        currentWriters: ['daemon'],
        schemaVersion: 1,
        backupPolicy: 'required_before_flip',
      }),
    ),
  ];
  // The body of the function or method that opens at `start`.
  const body = (file: string, start: string): string => {
    const source = readFileSync(join(__dirname, '../..', file), 'utf8');
    const at = source.indexOf(start);
    expect(at).toBeGreaterThanOrEqual(0);
    return source.slice(at, source.indexOf('\n  }\n', at) + 1 || undefined);
  };
  const guardedBefore = (code: string, guard: string, read: string): void => {
    const guardAt = code.indexOf(guard);
    expect(guardAt).toBeGreaterThanOrEqual(0);
    expect(code.indexOf(read)).toBeGreaterThan(guardAt);
  };

  afterEach(() => {
    mockOwnership.rows = undefined;
    mockOptions.length = 0;
    resetChatStateServiceForTests();
    jest.restoreAllMocks();
  });

  it.each([
    [
      'Cowork',
      migrateCoworkChatsToWorkEntries,
      COWORK_WORK_ENTRIES_MIGRATION_KEY,
    ],
    [
      'App Advisor',
      migrateAppAdvisorChatsToWorkEntries,
      APP_ADVISOR_WORK_ENTRIES_MIGRATION_KEY,
    ],
  ] as const)(
    'skips the %s chat split without marking it once the daemon hosts chats',
    async (_name, migrate, key) => {
      const ran = jest
        .spyOn(migrations, 'hasMigrationRun')
        .mockResolvedValue(true);
      const marked = jest
        .spyOn(migrations, 'markMigrationRun')
        .mockResolvedValue(undefined);
      mockOwnership.rows = fullFlip;
      await expect(migrate()).resolves.toBeUndefined();
      expect(ran).not.toHaveBeenCalled();
      expect(marked).not.toHaveBeenCalled();
      expect(mockOptions).toEqual([]);
      // In process the migration still consults its marker first.
      mockOwnership.rows = undefined;
      await expect(migrate()).resolves.toBeUndefined();
      expect(ran.mock.calls).toEqual([[key]]);
      expect(marked).not.toHaveBeenCalled();
    },
  );

  it('gates every startup and always-on chat state read before main builds the service', () => {
    // Foreign activity: a saved chat operation is not re-read at startup.
    guardedBefore(
      body(
        'services/foreign-activity-carryover-service.ts',
        'private async hydrate(',
      ),
      'const chatState = getAdmittedChatStateService();\n        if (!chatState) continue;',
      'await chatState.getState(',
    );
    // Linear trigger replies wait instead of discarding a pending reply.
    const turn = body(
      'bots/bot-trigger-reply.ts',
      'async function desktopTurn(',
    );
    guardedBefore(
      turn,
      "if (!chatState) return { kind: 'wait' };",
      'await chatState.settledTurn(',
    );
    expect(turn).not.toContain('getChatStateService');
    // The skill suggestion pass runs neither the backfill nor a scan; its
    // state is core-daemon's since CAN-9911.
    guardedBefore(
      body('skill-suggestions/index.ts', 'runPass: async ({ slicer })'),
      'if (!isChatStateConstructionAdmitted()) return;',
      'await skillSuggestionClient.readScanState()',
    );
    // App Advisor's canonical watcher reconcile keeps the watcher armed.
    guardedBefore(
      body(
        'app-advisor/watchers.ts',
        'private async reconcileCanonicalChatWatcher(',
      ),
      'if (!isChatStateConstructionAdmitted()) return;',
      'await readChatRecoveryState(recoveryTarget)',
    );
    // The deferred startup delegation stream repair never starts.
    const startup = readFileSync(
      join(__dirname, '../../startup-background-tasks.ts'),
      'utf8',
    );
    expect(startup).toContain(
      'if (runStreamRepair && isChatStateConstructionAdmitted())\n        runStartupStreamRepair();',
    );
    expect(startup.match(/runStartupStreamRepair\(\);/g)).toHaveLength(1);
  });
});
