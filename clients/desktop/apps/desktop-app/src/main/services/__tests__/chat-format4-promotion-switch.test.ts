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
import type * as RepositoryModule from '../chat-state-v2-repository';
import type * as StorageModule from '@canopy/core-runtime/storage';
import type * as SlackThreadUpdatesModule from '../../app-advisor/slack-thread-updates';
import type * as ChatAutoArchiveModule from '../chat-auto-archive';
import type { ChatStateV2RepositoryOptions } from '../chat-state-v2-repository';
import { isE2eBuild } from '../../lib/e2e-gate';
import { isChatFormat4PromotionEnabled } from '../chat-format4-promotion-flag';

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
jest.mock('../../ipc/chat-state', () => ({
  registerChatStateHandlers: jest.fn(() => (): void => undefined),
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
 * and then the daemon's chat port still serves the windows.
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
      'offline: one row is offline and the rest are daemon',
      rowsWith((id) =>
        id === 'chat_storage_manifests' ? 'offline' : 'daemon',
      ),
    ],
  ] as const)(
    'stays in process and admits construction (%s)',
    (_name, rows) => {
      expect(selectAgentHostRoute(rows)).toBe('in_process');
      expect(isChatStateConstructionAdmitted(rows)).toBe(true);
      expect(() => assertChatStateConstructionAllowed(rows)).not.toThrow();
    },
  );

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
