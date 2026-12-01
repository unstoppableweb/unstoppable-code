import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { isPathInside } from '@canopy/execution-engine/node/lib/path-safety';
import {
  MEMORY_GRANTS,
  type BotRecord,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type {
  LocalMemoryConsolidationStatus,
  LocalMemoryScopeRequest,
} from '@canopy/desktop-shared/types';
import type * as BotGate from '../../bots/gate';
import type * as BotRegistry from '../../bots/registry-store';
import type * as ConsolidationState from '../../memory/local/consolidation-state';
import type * as ConsolidationTask from '../../memory/local/consolidation-task';
import type * as HelperModel from '../../memory/local/helper-model';
import type { LocalMemoryImportSource } from '../../memory/local/import/import-job';
import type { LocalMemoryStore } from '../../memory/local/memory-store';
import type * as MemoryFiles from '@canopy/memory-store/memory-files';
import {
  listMemoryReplacementFiles,
  type MemoryReplacementFile,
} from '../../memory/local/rebuild';
import { isBotId, projectIdForBotId } from '@canopy/protocol/chat-targets';
import type { BotMemoryTurn, CoreMemoryHost } from '../core-memory-adapter';
import type { CoreMemoryMaintenanceHost } from '../core-memory-maintenance-adapter';
import { createCoreOperationAdapter } from '../core-operation-adapter';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../desktop-runtime-identity';
import { INTERFACE_RELAY_ALLOWLIST } from '../renderer-relay/interface-allowlist.generated';
import {
  RENDERER_RELAY_SURFACES,
  relayAllows,
} from '../renderer-relay/surface-allowlist';

const caller = (
  grants: CanopyCallerDescriptor['grants'],
): CanopyCallerDescriptor => ({
  principalId: 'local-desktop-user',
  clientInstanceId: 'agent-action:advisor-chat',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'mcp',
  grants,
});
const READ = caller([MEMORY_GRANTS.read]);
const WRITE = caller([MEMORY_GRANTS.write]);
const meta = (key: string): { idempotencyKey: string } => ({
  idempotencyKey: key,
});
const PROJECT = { scope: 'workspace' as const, workspaceId: 'ws' };

const STATUS: LocalMemoryConsolidationStatus = {
  pendingNotes: 2,
  running: false,
  rebuilding: false,
  lastRunAt: '2026-11-09T00:00:00.000Z',
  lastResult: 'success',
  lastReason: null,
  lastConsolidatedAt: '2026-11-09T00:00:00.000Z',
};

const DEFAULT_BOT_CHAT = {
  projectId: 'app-advisor',
  worktreeId: 'app-advisor',
};
const CUSTOM_BOT_PROJECT = 'bot--01arfzjdektsv4rrffq69g5fav';
const CUSTOM_BOT_ID = 'bot_01arfzjdektsv4rrffq69g5fav';

function botPolicyFixtures(): {
  absent: () => Promise<string>;
  customBot: BotRecord;
  defaultBot: BotRecord;
  enabled: jest.SpiedFunction<typeof BotGate.isBotsExperimentEnabled>;
  getRegistry: jest.SpiedFunction<typeof BotRegistry.getBotRegistryStore>;
  store: (readFile: () => Promise<string>) => BotRegistry.BotRegistryStore;
} {
  const registry = jest.requireActual<typeof BotRegistry>(
    '../../bots/registry-store',
  );
  const gate = jest.requireActual<typeof BotGate>('../../bots/gate');
  const enabled = jest.spyOn(gate, 'isBotsExperimentEnabled');
  const getRegistry = jest.spyOn(registry, 'getBotRegistryStore');
  const store = (
    readFile: () => Promise<string>,
  ): BotRegistry.BotRegistryStore =>
    registry.createBotRegistryStore({
      filePath: join(root, 'bots.json'),
      now: () => new Date('2026-11-17T00:00:00Z'),
      isEnabled: () => true,
      projectExists: () => Promise.resolve(true),
      log: () => undefined,
      fileSystem: {
        readFile,
        rename: () => Promise.reject(new Error('Quarantine refused')),
      },
    });
  const absent = (): Promise<string> =>
    Promise.reject(
      Object.assign(new Error('Registry absent'), { code: 'ENOENT' }),
    );
  const [defaultBot] = store(absent).snapshot();
  const customBot: BotRecord = {
    ...defaultBot,
    botId: CUSTOM_BOT_ID,
    kind: 'custom',
    name: 'Custom Bot',
  };
  return { absent, customBot, defaultBot, enabled, getRegistry, store };
}

test('Bot memory policy blocks custom Bots when the experiment is off', async () => {
  const { customBot, enabled, getRegistry, store } = botPolicyFixtures();
  const { resolveLocalMemoryPolicy } =
    await import('../../memory/local/policy');
  const projectId = CUSTOM_BOT_PROJECT;
  const chat = { projectId, worktreeId: projectId };
  try {
    getRegistry.mockReturnValue(
      store(() =>
        Promise.resolve(JSON.stringify({ version: 1, bots: [customBot] })),
      ),
    );
    enabled.mockReturnValue(true);
    await expect(resolveLocalMemoryPolicy(chat)).resolves.toEqual({
      kind: 'bot',
      botId: CUSTOM_BOT_ID,
    });
    enabled.mockReturnValue(false);
    await expect(resolveLocalMemoryPolicy(chat)).resolves.toEqual({
      kind: 'blocked',
      workspaceId: projectId,
    });
    await expect(
      resolveLocalMemoryPolicy({
        projectId: 'app-advisor',
        worktreeId: 'app-advisor',
      }),
    ).resolves.toEqual({ kind: 'unscoped' });
  } finally {
    enabled.mockRestore();
    getRegistry.mockRestore();
  }
});

test('Bot memory policy refuses unreadable registries and inactive Bots', async () => {
  const { absent, customBot, defaultBot, enabled, getRegistry, store } =
    botPolicyFixtures();
  const { resolveLocalMemoryPolicy } =
    await import('../../memory/local/policy');
  const customChat = {
    projectId: CUSTOM_BOT_PROJECT,
    worktreeId: CUSTOM_BOT_PROJECT,
  };
  const loaded = (): Promise<string> =>
    Promise.resolve(
      JSON.stringify({ version: 1, bots: [defaultBot, customBot] }),
    );
  try {
    enabled.mockReturnValue(true);
    const readAbsent = jest.fn(absent);
    getRegistry.mockReturnValue(store(readAbsent));
    await expect(
      Promise.all([
        resolveLocalMemoryPolicy(DEFAULT_BOT_CHAT),
        resolveLocalMemoryPolicy(DEFAULT_BOT_CHAT),
      ]),
    ).resolves.toEqual([
      { kind: 'bot', botId: 'app_advisor' },
      { kind: 'bot', botId: 'app_advisor' },
    ]);
    expect(readAbsent).toHaveBeenCalledTimes(1);
    await expect(resolveLocalMemoryPolicy(customChat)).resolves.toEqual({
      kind: 'blocked',
      workspaceId: CUSTOM_BOT_PROJECT,
    });

    for (const readFile of [
      (): Promise<string> =>
        Promise.reject(
          Object.assign(new Error('Unreadable registry'), {
            code: 'EACCES',
          }),
        ),
      (): Promise<string> =>
        Promise.resolve(JSON.stringify({ version: 999, bots: [] })),
      (): Promise<string> => Promise.resolve('{invalid'),
    ]) {
      getRegistry.mockReturnValue(store(readFile));
      await expect(resolveLocalMemoryPolicy(DEFAULT_BOT_CHAT)).resolves.toEqual(
        {
          kind: 'blocked',
          workspaceId: 'app-advisor',
        },
      );
    }

    getRegistry.mockReturnValue(
      store(() => Promise.resolve(JSON.stringify({ version: 1, bots: [] }))),
    );
    await expect(resolveLocalMemoryPolicy(DEFAULT_BOT_CHAT)).resolves.toEqual({
      kind: 'bot',
      botId: 'app_advisor',
    });

    const readLoaded = jest.fn(loaded);
    getRegistry.mockReturnValue(store(readLoaded));
    await expect(resolveLocalMemoryPolicy(DEFAULT_BOT_CHAT)).resolves.toEqual({
      kind: 'bot',
      botId: 'app_advisor',
    });
    await expect(resolveLocalMemoryPolicy(customChat)).resolves.toEqual({
      kind: 'bot',
      botId: CUSTOM_BOT_ID,
    });
    expect(readLoaded).toHaveBeenCalledTimes(1);

    getRegistry.mockReturnValue(
      store(() =>
        Promise.resolve(
          JSON.stringify({
            version: 1,
            bots: [
              defaultBot,
              { ...customBot, deletedAt: '2026-11-17T00:00:00.000Z' },
            ],
          }),
        ),
      ),
    );
    await expect(resolveLocalMemoryPolicy(customChat)).resolves.toEqual({
      kind: 'blocked',
      workspaceId: CUSTOM_BOT_PROJECT,
    });
  } finally {
    enabled.mockRestore();
    getRegistry.mockRestore();
  }
});

test('Bot consolidation skips a remote helper without sending a saved note', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'bot-consolidation-model-'));
  if (dirname(dataDir) !== resolve(tmpdir())) {
    throw new Error('Bot model fixture must stay under the temp directory');
  }
  const previous = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = dataDir;
  // A Bot note is saved only while the policy admits the Bot (BOTS-25 I3):
  // Bots on, with the default Bot active on a first launch.
  const { absent, enabled, getRegistry, store } = botPolicyFixtures();
  enabled.mockReturnValue(true);
  getRegistry.mockReturnValue(store(absent));
  try {
    const { localMemoryStore } =
      await import('../../memory/local/memory-store');
    const { runLocalMemoryConsolidation } =
      await import('../../memory/local/consolidation-task');
    await localMemoryStore.saveNote(
      { scope: 'bot', botId: 'app_advisor' },
      {
        text: 'Keep the houseplants by the window.',
        source: { provider: 'claude', chatId: 'bot-chat' },
      },
    );
    const generate = jest.fn().mockResolvedValue({ memoryMd: '# Memory\n' });
    await expect(
      runLocalMemoryConsolidation({
        scopeDir: join(dataDir, 'bots', 'app_advisor', 'memory'),
        model: 'haiku',
        thinkingLevel: 'off',
        generate,
      }),
    ).resolves.toMatchObject({
      status: 'skipped',
      reason: 'Bot memory requires an on-device helper model.',
    });
    expect(generate).not.toHaveBeenCalled();
  } finally {
    enabled.mockRestore();
    getRegistry.mockRestore();
    if (previous === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previous;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

interface Calls {
  consolidated: LocalMemoryScopeRequest[];
  rebuilt: LocalMemoryScopeRequest[];
  restored: Array<{ scope: LocalMemoryScopeRequest; snapshotId: string }>;
  imported: Array<{
    workspaceId: string | undefined;
    sourcePaths: readonly string[];
  }>;
}

/** What runs once the fake takes the scope's write lock, before its check. */
interface Lock {
  onTaken: () => void;
}

function fakeHost(): {
  host: CoreMemoryMaintenanceHost;
  calls: Calls;
  files: MemoryReplacementFile[];
  sources: LocalMemoryImportSource[];
  lock: Lock;
} {
  const calls: Calls = {
    consolidated: [],
    rebuilt: [],
    restored: [],
    imported: [],
  };
  const files: MemoryReplacementFile[] = [
    {
      fileKey: 'MEMORY.md',
      modifiedAt: '2026-11-09T00:00:00.000Z',
      sizeBytes: 10,
    },
  ];
  const sources: LocalMemoryImportSource[] = [
    {
      tool: 'claude-code',
      label: 'canopy: MEMORY.md',
      sourcePath: '/Users/someone/.claude/projects/canopy/memory/MEMORY.md',
    },
  ];
  const lock: Lock = { onTaken: () => undefined };
  /** Runs `write` once the fake lock is taken, as the store's rebuild and restore do. */
  const underLock = <T>(write: () => Promise<T>): Promise<T> => {
    lock.onTaken();
    return write();
  };
  const host: CoreMemoryMaintenanceHost = {
    workspaceExists: (workspaceId) => Promise.resolve(workspaceId === 'ws'),
    replaceableFiles: () => Promise.resolve(files.map((file) => ({ ...file }))),
    listSnapshots: () =>
      Promise.resolve([
        {
          id: 'snap-1',
          createdAt: '2026-11-08T00:00:00.000Z',
          reason: 'consolidation',
          topicCount: 3,
        },
      ]),
    consolidateNow: (scope) => {
      calls.consolidated.push(scope);
      return Promise.resolve(STATUS);
    },
    rebuild: (scope, unchanged) =>
      underLock(async () => {
        if (!(await unchanged())) return 'stale';
        calls.rebuilt.push(scope);
        return {
          rebuild: {
            status: 'completed',
            snapshotId: 'snap-2',
            restoredInboxNotes: 4,
            restoredImports: 1,
            runs: 2,
          },
          status: STATUS,
        };
      }),
    restoreSnapshot: (scope, snapshotId, unchanged) =>
      underLock(async () => {
        if (!(await unchanged())) return 'stale';
        calls.restored.push({ scope, snapshotId });
        return { status: 'restored', previousSnapshotId: 'snap-3' };
      }),
    importSources: () =>
      Promise.resolve(sources.map((source) => ({ ...source }))),
    importExternal: (workspaceId, sourcePaths) => {
      calls.imported.push({ workspaceId, sourcePaths });
      const [first] = sourcePaths;
      return Promise.resolve({
        disabled: false,
        staged: 1,
        skipped: 0,
        deferred: 0,
        // The importer's messages carry host paths.
        errors: [
          `${first}: EACCES: permission denied, open '${first}'`,
          '/Users/someone/Library/Application Support/Canopy/memory/user: ENOSPC: no space left on device',
        ],
      });
    },
  };
  return { host, calls, files, sources, lock };
}

let root: string;
const runtimes: DesktopCanopyDispatcher[] = [];
function runtimeWith(host: CoreMemoryMaintenanceHost): DesktopCanopyDispatcher {
  const runtime = createDesktopRuntime({
    operationAdapter: createCoreOperationAdapter({
      ledgerPath: () => join(root, `ledger-${runtimes.length}.sqlite`),
    }),
    memoryMaintenanceHost: host,
    shutdownTimeoutMs: 25,
  });
  runtimes.push(runtime);
  return runtime;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'core-memory-maintenance-'));
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.shutdown()));
  expect(isPathInside(tmpdir(), root)).toBe(true);
  rmSync(root, { recursive: true, force: true });
});

async function botSchedulerFixture(): Promise<{
  deleteBot: () => void;
  enabled: jest.SpiedFunction<typeof BotGate.isBotsExperimentEnabled>;
  files: typeof MemoryFiles;
  record: jest.SpiedFunction<typeof ConsolidationState.recordConsolidationRun>;
  request: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>;
  resolveModel: jest.SpiedFunction<
    typeof HelperModel.resolveLocalMemoryRunModel
  >;
  scopeDir: string;
  task: typeof ConsolidationTask;
  pass: () => Promise<void>;
}> {
  const { customBot, enabled, getRegistry, store } = botPolicyFixtures();
  enabled.mockReturnValue(true);
  getRegistry.mockReturnValue(
    store(() =>
      Promise.resolve(JSON.stringify({ version: 1, bots: [customBot] })),
    ),
  );
  const request = { scope: 'bot' as const, botId: customBot.botId };
  const scopeDir = join(root, 'bots', request.botId, 'memory');
  const preferences = await import('../../lib/preferences-store');
  jest.spyOn(preferences, 'readPreferencesFile').mockResolvedValue({
    ...preferences.DEFAULT_PREFERENCES,
    localMemoryEnabled: true,
  });
  const sessions = await import('../../agents/session-manager');
  jest.spyOn(sessions, 'getAllActiveSessionInfos').mockReturnValue([]);
  const e2e = await import('../../lib/e2e-gate');
  jest.spyOn(e2e, 'isE2eBuild').mockReturnValue(true);
  const events = await import('../../memory/local/change-events');
  jest
    .spyOn(events, 'broadcastLocalMemoryChanged')
    .mockImplementation(() => undefined);
  const queue = await import('../../lib/background-helper-queue');
  jest
    .spyOn(queue, 'enqueueBackgroundHelperTask')
    .mockImplementation(({ task }) => task());
  const scope = await import('../../memory/local/scope-resolver');
  jest.spyOn(scope, 'localMemoryScopeDir').mockReturnValue(scopeDir);
  const state = await import('../../memory/local/consolidation-state');
  jest.spyOn(state, 'readConsolidationState').mockResolvedValue(null);
  const record = jest
    .spyOn(state, 'recordConsolidationRun')
    .mockResolvedValue(undefined);
  const model = await import('../../memory/local/helper-model');
  const resolveModel = jest.spyOn(model, 'resolveLocalMemoryRunModel');
  const files = await import('@canopy/memory-store/memory-files');
  jest
    .spyOn(files, 'isBotMemoryScopeDir')
    .mockImplementation((path) => path === scopeDir);
  jest
    .spyOn(files, 'assertBotMemoryScopePathContained')
    .mockImplementation((path) => {
      expect(path).toBe(scopeDir);
      return Promise.resolve();
    });
  const task = await import('../../memory/local/consolidation-task');
  const scheduler = await import('../../memory/local/consolidation-scheduler');
  return {
    deleteBot: (): void => {
      getRegistry.mockReturnValue(
        store(() =>
          Promise.resolve(
            JSON.stringify({
              version: 1,
              bots: [{ ...customBot, deletedAt: '2026-11-18T00:00:00.000Z' }],
            }),
          ),
        ),
      );
    },
    enabled,
    files,
    record,
    request,
    resolveModel,
    scopeDir,
    task,
    pass: (): Promise<void> =>
      scheduler.runLocalMemoryLearningPassForE2e(request),
  };
}

function pendingBotInput(): ConsolidationTask.ConsolidationInput {
  return {
    memoryMd: '',
    topicFiles: [],
    inboxFiles: [],
    importFiles: [],
    inputHash: 'pending-input',
    indexWithinLimits: false,
    usageTrackingSince: null,
  };
}

describe('Bot memory scheduler admission', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test.each(['model refusal', 'cancelled run'])(
    'does not persist a %s after the Bots flag drops',
    async (phase) => {
      const fixture = await botSchedulerFixture();
      jest
        .spyOn(fixture.task, 'collectConsolidationInput')
        .mockResolvedValue(pendingBotInput());
      const run = jest.spyOn(fixture.task, 'runLocalMemoryConsolidation');
      const entered = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      let admitted: boolean | undefined;
      if (phase === 'model refusal') {
        fixture.resolveModel.mockImplementation(async () => {
          entered.resolve();
          await resume.promise;
          return { refusal: { result: 'skipped', reason: 'model-blocked' } };
        });
      } else {
        fixture.resolveModel.mockResolvedValue({
          helperModel: { model: 'ollama-qwen3', thinkingLevel: 'off' },
        });
        run.mockImplementation(async ({ shouldContinue }) => {
          entered.resolve();
          await resume.promise;
          admitted = await shouldContinue?.();
          return { status: 'cancelled' };
        });
      }
      const pass = fixture.pass();
      try {
        await Promise.race([
          entered.promise,
          pass.then(() => {
            throw new Error(`Did not reach ${phase}`);
          }),
        ]);
        fixture.enabled.mockReturnValue(false);
      } finally {
        resume.resolve();
        await pass;
      }
      if (phase === 'model refusal') expect(run).not.toHaveBeenCalled();
      else expect(admitted).toBe(false);
      expect(fixture.record).not.toHaveBeenCalled();
    },
  );

  test('leaves usage and the corrupt import ledger untouched during preflight', async () => {
    const fixture = await botSchedulerFixture();
    const ledger = join(fixture.scopeDir, 'import-state.json');
    expect(isPathInside(root, ledger)).toBe(true);
    mkdirSync(join(fixture.scopeDir, 'imported'), { recursive: true });
    writeFileSync(
      join(fixture.scopeDir, 'imported', 'staged.md'),
      '# Staged\n',
    );
    writeFileSync(ledger, '{corrupt');
    jest
      .spyOn(fixture.files, 'assertMemoryAccessContained')
      .mockImplementation((scope, path) => {
        expect(scope).toBe(fixture.scopeDir);
        expect(isPathInside(scope, path)).toBe(true);
        return Promise.resolve();
      });
    const read = jest
      .spyOn(fixture.files, 'readMemoryFileBytes')
      .mockImplementation((path, scope) => {
        expect(scope).toBe(fixture.scopeDir);
        return Promise.resolve(path === ledger ? readFileSync(ledger) : null);
      });
    const snapshots = await import('../../memory/local/snapshots');
    jest
      .spyOn(snapshots, 'readLocalMemoryState')
      .mockResolvedValue({ memoryMd: null, topicFiles: [] });
    const usage = await import('../../memory/local/usage');
    const readUsage = jest
      .spyOn(usage, 'readUsage')
      .mockResolvedValue({ trackingSince: null, entries: new Map() });
    const flushUsage = jest
      .spyOn(usage, 'flushPendingMemoryUsageForScope')
      .mockResolvedValue(undefined);
    const lock = await import('../../memory/local/scope-lock');
    const acquire = jest
      .spyOn(lock, 'withMemoryScopeLock')
      .mockRejectedValue(new Error('Unexpected preflight write lock'));

    await fixture.pass();

    expect(read).toHaveBeenCalledWith(ledger, fixture.scopeDir);
    expect(readUsage).toHaveBeenCalledWith(fixture.scopeDir, { flush: false });
    expect(flushUsage).not.toHaveBeenCalled();
    expect(acquire).not.toHaveBeenCalled();
    expect(readFileSync(ledger, 'utf8')).toBe('{corrupt');
    expect(existsSync(`${ledger}.corrupt`)).toBe(false);
    expect(fixture.record).not.toHaveBeenCalled();
  });

  test.each([
    {
      trigger: 'scheduled',
      route: 'a LAN host',
      baseUrl: 'http://192.168.1.5:11434',
      model: 'qwen3',
      metadata: null,
    },
    {
      trigger: 'scheduled',
      route: 'localhost',
      baseUrl: 'http://localhost:11434',
      model: 'qwen3',
      metadata: null,
    },
    {
      trigger: 'scheduled',
      route: 'a cloud alias',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3:cloud',
      metadata: null,
    },
    {
      trigger: 'scheduled',
      route: 'a model with a remote host',
      baseUrl: 'http://127.0.0.1:11434',
      model: 'qwen3',
      metadata: { remote_host: 'https://ollama.com', model_info: {} },
    },
    {
      trigger: 'manual',
      route: 'a LAN host',
      baseUrl: 'http://192.168.1.5:11434',
      model: 'qwen3',
      metadata: null,
    },
  ])(
    '$trigger consolidation refuses $route before taking a write lock',
    async ({ trigger, baseUrl, model, metadata }) => {
      const fixture = await botSchedulerFixture();
      jest
        .spyOn(fixture.task, 'collectConsolidationInput')
        .mockResolvedValue(pendingBotInput());
      fixture.resolveModel.mockResolvedValue({
        helperModel: { model: `ollama-${model}`, thinkingLevel: 'off' },
      });
      const helper = await import('../../ollama/helper-invocation');
      const dispose = jest.fn();
      jest.spyOn(helper, 'resolveHelperInvocation').mockResolvedValue({
        providerType: 'ollama',
        source: 'ollama',
        harness: 'claude',
        sdkModel: model,
        envOverride: { ANTHROPIC_BASE_URL: baseUrl },
        aiCreditsRouted: false,
        dispose,
      });
      const fetchMetadata = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(() => Promise.resolve(Response.json(metadata)));
      const lock = await import('../../memory/local/scope-lock');
      const acquire = jest
        .spyOn(lock, 'withMemoryScopeLock')
        .mockRejectedValue(
          new Error('Unexpected write lock for a refused route'),
        );
      const worker = await import('../../helper-runs/helper-runs');
      const dispatch = jest
        .spyOn(worker, 'runHelperThroughWorker')
        .mockRejectedValue(new Error('Unexpected helper dispatch'));
      const refusal = {
        result: 'skipped',
        reason: 'Bot memory requires an on-device helper model.',
      };

      if (trigger === 'manual') {
        const { runManualLocalMemoryConsolidation } =
          await import('../../memory/local/manual-consolidation-trigger');
        await expect(
          runManualLocalMemoryConsolidation(fixture.request),
        ).resolves.toMatchObject({ status: 'skipped', reason: refusal.reason });
      } else {
        await fixture.pass();
      }

      expect(dispose).toHaveBeenCalledTimes(1);
      if (metadata === null) expect(fetchMetadata).not.toHaveBeenCalled();
      else {
        expect(fetchMetadata).toHaveBeenCalledWith(
          new URL('/api/show', baseUrl),
          expect.objectContaining({
            method: 'POST',
            body: JSON.stringify({ model }),
            redirect: 'error',
          }),
        );
      }
      expect(acquire).not.toHaveBeenCalled();
      expect(dispatch).not.toHaveBeenCalled();
      expect(fixture.record).toHaveBeenCalledWith(
        fixture.scopeDir,
        expect.objectContaining(refusal),
      );
    },
  );
});

const BOT_REFUSAL = 'Choose a memory workspace.';
const BOT_INDEX = '# Memory\n\n- [Plants](topics/plants.md)\n';
const BOT_TOPIC = '# Plants\n\n- Water the fern on Sundays.\n';

type BotMemoryChange =
  | 'deleted'
  | 'never existed'
  | 'unreadable registry'
  | 'Bots off';
const BOT_MEMORY_CHANGES: readonly BotMemoryChange[] = [
  'deleted',
  'never existed',
  'unreadable registry',
  'Bots off',
];

/**
 * An active custom Bot with one topic in its real device-local memory folder,
 * read through the real store, policy and registry (CAN-8146).
 */
async function botAdmissionFixture(): Promise<{
  request: Extract<LocalMemoryScopeRequest, { scope: 'bot' }>;
  scopeDir: string;
  store: LocalMemoryStore;
  change: (change: BotMemoryChange) => void;
  reactivate: () => void;
  bytes: () => { index: string; topic: string | null };
  /** Adds a second active custom Bot and returns its ID. */
  addBot: () => string;
}> {
  const { customBot, enabled, getRegistry, store } = botPolicyFixtures();
  const registry = (bots: BotRecord[]): BotRegistry.BotRegistryStore =>
    store(() => Promise.resolve(JSON.stringify({ version: 1, bots })));
  enabled.mockReturnValue(true);
  getRegistry.mockReturnValue(registry([customBot]));
  process.env.CANOPY_DATA_DIR = root;
  const request = { scope: 'bot' as const, botId: customBot.botId };
  const scopeDir = join(root, 'bots', customBot.botId, 'memory');
  mkdirSync(join(scopeDir, 'topics'), { recursive: true });
  writeFileSync(join(scopeDir, 'MEMORY.md'), BOT_INDEX);
  writeFileSync(join(scopeDir, 'topics', 'plants.md'), BOT_TOPIC);
  // The parse worker's script is not built under Jest; parse in process.
  const [parseRunner, { parseMemoryDocument }] = await Promise.all([
    import('../../memory/local/parse-runner'),
    import('../../memory/local/document-parser'),
  ]);
  jest
    .spyOn(parseRunner, 'parseMemoryDocumentInWorker')
    .mockImplementation((fileKey, content) =>
      Promise.resolve(parseMemoryDocument(fileKey, content)),
    );
  const { localMemoryStore } = await import('../../memory/local/memory-store');
  expect(localMemoryStore.resolve(request).dir).toBe(scopeDir);
  return {
    request,
    scopeDir,
    store: localMemoryStore,
    change: (change): void => {
      if (change === 'Bots off') enabled.mockReturnValue(false);
      else if (change === 'deleted')
        getRegistry.mockReturnValue(
          registry([{ ...customBot, deletedAt: '2026-11-18T00:00:00.000Z' }]),
        );
      else if (change === 'never existed')
        getRegistry.mockReturnValue(registry([]));
      else
        getRegistry.mockReturnValue(
          store(() =>
            Promise.reject(
              Object.assign(new Error('Unreadable registry'), {
                code: 'EACCES',
              }),
            ),
          ),
        );
    },
    reactivate: (): void => {
      enabled.mockReturnValue(true);
      getRegistry.mockReturnValue(registry([customBot]));
    },
    addBot: (): string => {
      const botId = 'bot_01arfzjdektsv4rrffq69g5fb0';
      getRegistry.mockReturnValue(
        registry([customBot, { ...customBot, botId, name: 'Second Bot' }]),
      );
      return botId;
    },
    bytes: () => ({
      index: readFileSync(join(scopeDir, 'MEMORY.md'), 'utf8'),
      topic: existsSync(join(scopeDir, 'topics', 'plants.md'))
        ? readFileSync(join(scopeDir, 'topics', 'plants.md'), 'utf8')
        : null,
    }),
  };
}

describe('Bot memory is admitted by the memory policy at return and commit (CAN-8146)', () => {
  let previousDataDir: string | undefined;
  beforeEach(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    const { setLocalMemoryReplicaLocator } =
      await import('../../memory/local/scope-resolver');
    setLocalMemoryReplicaLocator(null);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
  });

  test.each(BOT_MEMORY_CHANGES)(
    'returns no Bot memory once the Bot is %s during the read, with one answer for every case',
    async (change) => {
      const fixture = await botAdmissionFixture();
      const [explorer, snapshots, status] = await Promise.all([
        import('../../memory/local/explorer'),
        import('../../memory/local/snapshots'),
        import('../../memory/local/consolidation-status'),
      ]);
      // Each read changes the Bot after its scope was admitted and before
      // the store returns.
      const during =
        <A extends unknown[], R>(read: (...args: A) => Promise<R>) =>
        async (...args: A): Promise<R> => {
          const result = await read(...args);
          fixture.change(change);
          return result;
        };
      const list = during(explorer.listLocalMemoryFiles);
      const read = during(explorer.readLocalMemoryDocument);
      const listSnapshots = during(snapshots.listLocalMemorySnapshots);
      const readStatus = during(status.readLocalMemoryConsolidationStatus);
      const spies = [
        jest.spyOn(explorer, 'listLocalMemoryFiles').mockImplementation(list),
        jest
          .spyOn(explorer, 'readLocalMemoryDocument')
          .mockImplementation(read),
        jest
          .spyOn(snapshots, 'listLocalMemorySnapshots')
          .mockImplementation(listSnapshots),
        jest
          .spyOn(status, 'readLocalMemoryConsolidationStatus')
          .mockImplementation(readStatus),
      ];
      const reads: Array<() => Promise<unknown>> = [
        () => fixture.store.listDocuments(fixture.request),
        () => fixture.store.readDocument(fixture.request, 'topics/plants.md'),
        () => fixture.store.listSnapshots(fixture.request),
        () => fixture.store.consolidationStatus(fixture.request),
      ];
      for (const read of reads) {
        fixture.reactivate();
        await expect(read()).rejects.toThrow(BOT_REFUSAL);
      }
      expect(fixture.bytes()).toEqual({ index: BOT_INDEX, topic: BOT_TOPIC });

      // The refusal removed nothing: the restored Bot reads its memory again.
      for (const spy of spies) spy.mockRestore();
      fixture.reactivate();
      const document = await fixture.store.readDocument(
        fixture.request,
        'topics/plants.md',
      );
      expect(document.markdown).toBe(BOT_TOPIC);
    },
  );

  test.each(BOT_MEMORY_CHANGES)(
    'commits no Bot memory edit queued behind the scope lock once the Bot is %s, and a retry is refused too',
    async (change) => {
      const fixture = await botAdmissionFixture();
      const { withMemoryWriteLock } =
        await import('../../memory/local/edit-coordination');
      const opened = await fixture.store.readDocument(
        fixture.request,
        'topics/plants.md',
      );
      const [item] = opened.items;
      if (item === undefined) throw new Error('The topic has no item.');
      const edit = {
        fileKey: 'topics/plants.md',
        revision: opened.revision,
      };
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = withMemoryWriteLock(fixture.scopeDir, async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;
      // Three edits at once, each admitted before the change and waiting
      // for the lock.
      const writes = [
        fixture.store.writeDocument(fixture.request, {
          ...edit,
          body: '- Replaced.',
        }),
        fixture.store.mutateItem(fixture.request, {
          ...edit,
          itemId: item.id,
          text: '- Changed.',
        }),
        fixture.store.deleteDocument(fixture.request, edit),
      ];
      fixture.change(change);
      release.resolve();
      await holder;
      const outcomes = await Promise.allSettled(writes);
      expect(
        outcomes.map((outcome) =>
          outcome.status === 'rejected' && outcome.reason instanceof Error
            ? outcome.reason.message
            : outcome.status,
        ),
      ).toEqual([BOT_REFUSAL, BOT_REFUSAL, BOT_REFUSAL]);
      await expect(
        fixture.store.writeDocument(fixture.request, {
          ...edit,
          body: '- Retried.',
        }),
      ).rejects.toThrow(BOT_REFUSAL);
      expect(fixture.bytes()).toEqual({ index: BOT_INDEX, topic: BOT_TOPIC });

      // The refused edit left the revision as it was, so the same edit
      // commits once the Bot is active again.
      fixture.reactivate();
      await fixture.store.writeDocument(fixture.request, {
        ...edit,
        body: '- Retried.',
      });
      expect(fixture.bytes().topic).toContain('- Retried.');
    },
  );

  test.each(['deleted', 'Bots off'] as const)(
    'restores no snapshot over Bot memory once the Bot is %s while the restore waits',
    async (change) => {
      const fixture = await botAdmissionFixture();
      const snapshots = await import('../../memory/local/snapshots');
      const saved = await snapshots.saveLocalMemorySnapshot(
        fixture.scopeDir,
        { memoryMd: '# Older memory\n', topicFiles: [] },
        'consolidation',
      );
      if (saved === null) throw new Error('No snapshot was saved.');
      const { withMemoryWriteLock } =
        await import('../../memory/local/edit-coordination');
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = withMemoryWriteLock(fixture.scopeDir, async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const restore = fixture.store.restoreSnapshot(fixture.request, saved.id);
      fixture.change(change);
      release.resolve();
      await holder;
      await expect(restore).rejects.toThrow(BOT_REFUSAL);
      expect(fixture.bytes()).toEqual({ index: BOT_INDEX, topic: BOT_TOPIC });
    },
  );

  test('keeps Bot memory on this device when the account changes during a read and an edit', async () => {
    const fixture = await botAdmissionFixture();
    const { setLocalMemoryReplicaLocator } =
      await import('../../memory/local/scope-resolver');
    let account = 'account-a';
    const asked: LocalMemoryScopeRequest[] = [];
    setLocalMemoryReplicaLocator({
      signedInAccountId: () => account,
      replicaDir: (accountId, scope) => {
        asked.push(scope);
        return join(root, 'replicas', accountId, scope.scope);
      },
    });
    const opened = await fixture.store.readDocument(
      fixture.request,
      'topics/plants.md',
    );
    const { withMemoryWriteLock } =
      await import('../../memory/local/edit-coordination');
    const held = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const holder = withMemoryWriteLock(fixture.scopeDir, async () => {
      held.resolve();
      await release.promise;
    });
    await held.promise;
    const write = fixture.store.writeDocument(fixture.request, {
      fileKey: 'topics/plants.md',
      revision: opened.revision,
      body: '- Water the fern on Mondays.',
    });
    account = 'account-b';
    release.resolve();
    await holder;
    await write;
    const reread = await fixture.store.readDocument(
      fixture.request,
      'topics/plants.md',
    );
    expect(reread.markdown).toBe('- Water the fern on Mondays.\n');
    expect(fixture.bytes().topic).toBe('- Water the fern on Mondays.\n');
    expect(asked.filter((scope) => scope.scope === 'bot')).toEqual([]);
    expect(existsSync(join(root, 'replicas'))).toBe(false);
  });

  test('leaves user memory edits as they were with Bots off and the Bot deleted', async () => {
    const fixture = await botAdmissionFixture();
    const user = { scope: 'user' as const };
    const userDir = fixture.store.resolve(user).dir;
    expect(isPathInside(root, userDir)).toBe(true);
    mkdirSync(join(userDir, 'topics'), { recursive: true });
    writeFileSync(join(userDir, 'topics', 'garden.md'), BOT_TOPIC);
    fixture.change('deleted');
    fixture.change('Bots off');
    const opened = await fixture.store.readDocument(user, 'topics/garden.md');
    await fixture.store.writeDocument(user, {
      fileKey: 'topics/garden.md',
      revision: opened.revision,
      body: '- Water the roses.',
    });
    expect(readFileSync(join(userDir, 'topics', 'garden.md'), 'utf8')).toBe(
      '- Water the roses.\n',
    );
    expect(
      (await fixture.store.listDocuments(user)).map((file) => file.fileKey),
    ).toContain('topics/garden.md');
  });

  test.each(['deleted', 'Bots off'] as const)(
    'records and writes nothing for a manual Bot consolidation once the Bot is %s while it is queued',
    async (change) => {
      const fixture = await botSchedulerFixture();
      fixture.resolveModel.mockResolvedValue({
        helperModel: { model: 'ollama-qwen3', thinkingLevel: 'off' },
      });
      let admitted: boolean | undefined;
      jest
        .spyOn(fixture.task, 'runLocalMemoryConsolidation')
        .mockImplementation(async ({ shouldContinue }) => {
          if (change === 'deleted') fixture.deleteBot();
          else fixture.enabled.mockReturnValue(false);
          admitted = await shouldContinue?.();
          return { status: 'cancelled', reason: 'cancelled' };
        });
      const { runManualLocalMemoryConsolidation } =
        await import('../../memory/local/manual-consolidation-trigger');
      await runManualLocalMemoryConsolidation(fixture.request);
      expect(admitted).toBe(false);
      expect(fixture.record).not.toHaveBeenCalled();
    },
  );
  test.each(['deleted', 'Bots off'] as const)(
    'rebuilds nothing over Bot memory once the Bot is %s while the rebuild waits',
    async (change) => {
      const fixture = await botSchedulerFixture();
      mkdirSync(join(fixture.scopeDir, 'topics'), { recursive: true });
      writeFileSync(join(fixture.scopeDir, 'MEMORY.md'), BOT_INDEX);
      writeFileSync(join(fixture.scopeDir, 'topics', 'plants.md'), BOT_TOPIC);
      fixture.resolveModel.mockResolvedValue({
        helperModel: { model: 'ollama-qwen3', thinkingLevel: 'off' },
      });
      const helper = await import('../../memory/local/structured-helper');
      jest
        .spyOn(helper, 'assertOnDeviceBotMemoryModel')
        .mockResolvedValue(undefined);
      const run = jest.spyOn(fixture.task, 'runLocalMemoryConsolidation');
      const { withMemoryWriteLock } =
        await import('../../memory/local/edit-coordination');
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = withMemoryWriteLock(fixture.scopeDir, async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;
      const { runManualLocalMemoryRebuild } =
        await import('../../memory/local/manual-consolidation-trigger');
      const rebuild = runManualLocalMemoryRebuild(fixture.request);
      if (change === 'deleted') fixture.deleteBot();
      else fixture.enabled.mockReturnValue(false);
      release.resolve();
      await holder;
      await expect(rebuild).rejects.toThrow(BOT_REFUSAL);
      expect(run).not.toHaveBeenCalled();
      expect(fixture.record).not.toHaveBeenCalled();
      expect(readFileSync(join(fixture.scopeDir, 'MEMORY.md'), 'utf8')).toBe(
        BOT_INDEX,
      );
      expect(
        readFileSync(join(fixture.scopeDir, 'topics', 'plants.md'), 'utf8'),
      ).toBe(BOT_TOPIC);
    },
  );
});

/**
 * Every file and folder under `dir`, with each file's bytes, except a scope
 * lock a test itself holds while it takes the snapshot.
 */
function tree(dir: string): Record<string, string> {
  if (!existsSync(dir)) return {};
  const entries: Record<string, string> = {};
  for (const entry of readdirSync(dir, {
    recursive: true,
    withFileTypes: true,
  })) {
    const path = join(entry.parentPath, entry.name).slice(dir.length + 1);
    if (path === '.lock' || path.startsWith('.lock/')) continue;
    entries[path] = entry.isDirectory()
      ? '<folder>'
      : readFileSync(join(entry.parentPath, entry.name), 'utf8');
  }
  return entries;
}

const BOT_WIRE_REFUSAL = {
  payload: {
    kind: 'failed_precondition',
    code: 'core.memory.policyUnavailable',
    message:
      'Project memory is unavailable because its configuration could not be read.',
  },
};

describe('Bot memory on the memory wire, through the real policy and store (BOTS-25 phase 02a)', () => {
  let previousDataDir: string | undefined;
  beforeEach(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    const { setLocalMemoryReplicaLocator } =
      await import('../../memory/local/scope-resolver');
    setLocalMemoryReplicaLocator(null);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
  });

  const BOT_CHAT = {
    workspaceId: CUSTOM_BOT_PROJECT,
    worktreeId: CUSTOM_BOT_PROJECT,
  };
  const SOURCE = { provider: 'claude', chatId: 'advisor-chat' };
  const RELAY: Omit<CanopyCallerDescriptor, 'grants'> = {
    principalId: 'local-desktop-renderer:app-advisor',
    clientInstanceId: 'renderer-relay:advisor-window',
    authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
    interfaceKind: 'desktop',
  };

  /**
   * The production host shape over the real policy and store, with the
   * phase 02c turn-origin input supplied by the test as the chat service
   * will supply it.
   */
  function memoryRuntime(
    store: CoreMemoryHost['store'],
    localTurn: (turn: BotMemoryTurn) => Promise<boolean> = () =>
      Promise.resolve(true),
  ): DesktopCanopyDispatcher {
    const host: CoreMemoryHost = {
      enabled: () => Promise.resolve(true),
      policy: async (location) =>
        (await import('../../memory/local/policy')).resolveLocalMemoryPolicy(
          location,
        ),
      isLocalPersonBotTurn: localTurn,
      store,
      changed: () => undefined,
    };
    const runtime = createDesktopRuntime({
      operationAdapter: createCoreOperationAdapter({
        ledgerPath: () => join(root, `ledger-${runtimes.length}.sqlite`),
      }),
      memoryHost: host,
      shutdownTimeoutMs: 25,
    });
    runtimes.push(runtime);
    return runtime;
  }

  const append = (
    runtime: DesktopCanopyDispatcher,
    memory: 'user' | 'workspace' | 'bot',
    content: string,
    key: string,
    scope: { workspaceId: string; worktreeId: string } = BOT_CHAT,
    identity: Omit<CanopyCallerDescriptor, 'grants'> = WRITE,
  ): Promise<unknown> =>
    runtime.instruction(
      'core.memory.entry.append',
      { scope, memory, content, source: SOURCE, _meta: meta(key) },
      {
        caller: { ...identity, grants: [MEMORY_GRANTS.write] },
        metadata: meta(key),
      },
    );

  const userDir = async (): Promise<string> =>
    (await import('../../memory/local/memory-store')).localMemoryStore.resolve({
      scope: 'user',
    }).dir;

  test('serves the Bot’s own chat its real Bot folder and user memory on a local person’s turn', async () => {
    const fixture = await botAdmissionFixture();
    const turns: BotMemoryTurn[] = [];
    const runtime = memoryRuntime(fixture.store, (turn) => {
      turns.push(turn);
      return Promise.resolve(true);
    });
    const bot = await append(runtime, 'bot', 'Repot the fern.', 'bot-1');
    const workspace = await append(
      runtime,
      'workspace',
      'Mist the fern.',
      'ws-1',
    );
    const user = await append(runtime, 'user', 'I like ferns.', 'user-1');
    // The result echoes the memory named; `workspace` is the Bot's scope.
    expect([bot, workspace, user]).toMatchObject([
      { memory: 'bot' },
      { memory: 'workspace' },
      { memory: 'user' },
    ]);
    const botFiles = Object.values(tree(fixture.scopeDir)).join('\n');
    expect(botFiles).toContain('Repot the fern.');
    expect(botFiles).toContain('Mist the fern.');
    expect(botFiles).not.toContain('I like ferns.');
    expect(Object.values(tree(await userDir())).join('\n')).toContain(
      'I like ferns.',
    );

    const found = await runtime.query(
      'core.memory.search',
      { scope: BOT_CHAT, query: 'fern' },
      { caller: READ },
    );
    expect(found.hits).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ memory: 'bot', fileKey: 'topics/plants.md' }),
      ]),
    );
    const read = await runtime.query(
      'core.memory.entry.get',
      { scope: BOT_CHAT, memory: 'bot', fileKey: 'topics/plants.md' },
      { caller: READ },
    );
    expect(read.content).toBe(BOT_TOPIC.trimEnd());
    expect(new Set(turns.map((turn) => turn.botId))).toEqual(
      new Set([CUSTOM_BOT_ID]),
    );
    expect(new Set(turns.map((turn) => turn.chatId))).toEqual(
      new Set(['advisor-chat']),
    );
  });

  test('gives a renderer relay of the default or a custom Bot no memory and writes nothing', async () => {
    const fixture = await botAdmissionFixture();
    const runtime = memoryRuntime(fixture.store);
    const before = { bot: tree(fixture.scopeDir), user: tree(await userDir()) };
    for (const projectId of ['app-advisor', CUSTOM_BOT_PROJECT]) {
      const scope = { workspaceId: projectId, worktreeId: projectId };
      for (const memory of ['user', 'workspace', 'bot'] as const)
        await expect(
          append(
            runtime,
            memory,
            'Relay note.',
            `relay-${projectId}-${memory}`,
            scope,
            RELAY,
          ),
        ).rejects.toMatchObject({ payload: { kind: 'failed_precondition' } });
    }
    expect({
      bot: tree(fixture.scopeDir),
      user: tree(await userDir()),
    }).toEqual(before);
  });

  test.each(BOT_MEMORY_CHANGES)(
    'returns no search hit or file once the Bot is %s between admission and return',
    async (change) => {
      const fixture = await botAdmissionFixture();
      const storeFiles = await import('../../memory/local/store');
      const search = storeFiles.searchMemory;
      const readFile = storeFiles.readMemoryFile;
      jest
        .spyOn(storeFiles, 'searchMemory')
        .mockImplementation(async (...args) => {
          const hits = await search(...args);
          fixture.change(change);
          return hits;
        });
      jest
        .spyOn(storeFiles, 'readMemoryFile')
        .mockImplementation(async (...args) => {
          const content = await readFile(...args);
          fixture.change(change);
          return content;
        });
      const runtime = memoryRuntime(fixture.store);
      await expect(
        runtime.query(
          'core.memory.search',
          { scope: BOT_CHAT, query: 'fern' },
          { caller: READ },
        ),
      ).rejects.toMatchObject(BOT_WIRE_REFUSAL);
      fixture.reactivate();
      await expect(
        runtime.query(
          'core.memory.entry.get',
          { scope: BOT_CHAT, memory: 'bot', fileKey: 'topics/plants.md' },
          { caller: READ },
        ),
      ).rejects.toMatchObject(BOT_WIRE_REFUSAL);
      expect(fixture.bytes()).toEqual({ index: BOT_INDEX, topic: BOT_TOPIC });
    },
  );

  test.each(BOT_MEMORY_CHANGES)(
    'commits no save admitted before the Bot is %s, leaves the Bot folder byte for byte, and saves once on a same-key retry after it is admitted again',
    async (change) => {
      const fixture = await botAdmissionFixture();
      const { withMemoryWriteLock } =
        await import('../../memory/local/edit-coordination');
      const admitted = Promise.withResolvers<void>();
      let admissions = 0;
      const runtime = memoryRuntime(fixture.store, () => {
        admissions += 1;
        if (admissions === 2) admitted.resolve();
        return Promise.resolve(true);
      });
      const held = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const holder = withMemoryWriteLock(fixture.scopeDir, async () => {
        held.resolve();
        await release.promise;
      });
      await held.promise;
      // Taken once the holder has the lock, which prepares the scope.
      const before = {
        bot: tree(fixture.scopeDir),
        user: tree(await userDir()),
      };
      // A Bot save and a `workspace` save, both admitted, wait for the lock.
      const saves = [
        append(runtime, 'bot', 'Feed the fern.', 'late-bot'),
        append(runtime, 'workspace', 'Turn the fern.', 'late-ws'),
      ];
      await admitted.promise;
      fixture.change(change);
      release.resolve();
      await holder;
      for (const save of saves)
        await expect(save).rejects.toMatchObject(BOT_WIRE_REFUSAL);
      await expect(
        append(runtime, 'bot', 'Feed the fern.', 'late-bot'),
      ).rejects.toMatchObject(BOT_WIRE_REFUSAL);
      expect({
        bot: tree(fixture.scopeDir),
        user: tree(await userDir()),
      }).toEqual(before);

      fixture.reactivate();
      await expect(
        append(runtime, 'bot', 'Feed the fern.', 'late-bot'),
      ).resolves.toMatchObject({ memory: 'bot' });
      const notes = Object.values(tree(fixture.scopeDir)).filter((content) =>
        content.includes('Feed the fern.'),
      );
      expect(notes).toHaveLength(1);
    },
  );

  test.each(BOT_MEMORY_CHANGES)(
    'replays a saved Bot note for its key only while the Bot is admitted, never once it is %s',
    async (change) => {
      const fixture = await botAdmissionFixture();
      const runtime = memoryRuntime(fixture.store);
      const saved = await append(runtime, 'bot', 'Prune the fern.', 'k');
      // An unknown outcome is retried with the same key: the same note.
      await expect(
        append(runtime, 'bot', 'Prune the fern.', 'k'),
      ).resolves.toEqual(saved);
      const after = tree(fixture.scopeDir);
      fixture.change(change);
      await expect(
        append(runtime, 'bot', 'Prune the fern.', 'k'),
      ).rejects.toMatchObject(BOT_WIRE_REFUSAL);
      expect(tree(fixture.scopeDir)).toEqual(after);
      fixture.reactivate();
      await expect(
        append(runtime, 'bot', 'Prune the fern.', 'k'),
      ).resolves.toEqual(saved);
      expect(tree(fixture.scopeDir)).toEqual(after);
    },
  );

  test('keeps two saves to one Bot, and saves of two Bots at once, apart', async () => {
    const fixture = await botAdmissionFixture();
    const runtime = memoryRuntime(fixture.store);
    const secondBot = fixture.addBot();
    if (!isBotId(secondBot)) throw new Error('Not a Bot ID.');
    const secondProject = projectIdForBotId(secondBot);
    const secondChat = {
      workspaceId: secondProject,
      worktreeId: secondProject,
    };
    const secondDir = fixture.store.resolve({
      scope: 'bot',
      botId: secondBot,
    }).dir;
    const results = await Promise.all([
      append(runtime, 'bot', 'First fern note.', 'one'),
      append(runtime, 'bot', 'Second fern note.', 'two'),
      append(runtime, 'bot', 'Cactus note.', 'three', secondChat),
    ]);
    expect(results).toMatchObject([
      { memory: 'bot' },
      { memory: 'bot' },
      { memory: 'bot' },
    ]);
    const first = Object.values(tree(fixture.scopeDir)).join('\n');
    expect(first).toContain('First fern note.');
    expect(first).toContain('Second fern note.');
    expect(first).not.toContain('Cactus note.');
    const second = Object.values(tree(secondDir)).join('\n');
    expect(second).toContain('Cactus note.');
    expect(second).not.toContain('fern note.');
  });
});

describe('core.memory maintenance on the desktop dispatcher (CAN-6005)', () => {
  it("lists a scope's snapshots with the revision of the files a restore replaces, and only for a listed project", async () => {
    const { host, files } = fakeHost();
    const runtime = runtimeWith(host);
    const first = await runtime.query(
      'core.memory.snapshot.list',
      { target: PROJECT },
      { caller: READ },
    );
    expect(first.snapshots).toEqual([
      {
        snapshotId: 'snap-1',
        createdAt: '2026-11-08T00:00:00.000Z',
        reason: 'consolidation',
        topicCount: 3,
      },
    ]);
    const second = await runtime.query(
      'core.memory.snapshot.list',
      { target: PROJECT },
      { caller: READ },
    );
    expect(second.revision).toBe(first.revision);
    const index = files[0];
    if (index) index.modifiedAt = '2026-11-10T00:00:00.000Z';
    const changed = await runtime.query(
      'core.memory.snapshot.list',
      { target: PROJECT },
      { caller: READ },
    );
    expect(changed.revision).not.toBe(first.revision);
    await expect(
      runtime.query(
        'core.memory.snapshot.list',
        { target: { scope: 'workspace', workspaceId: 'gone' } },
        { caller: READ },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', code: 'core.memory.workspace.notFound' },
    });
  });

  it('rebuilds and restores only the memory the caller read, once per key', async () => {
    const { host, calls, files } = fakeHost();
    const runtime = runtimeWith(host);
    const { revision } = await runtime.query(
      'core.memory.snapshot.list',
      { target: PROJECT },
      { caller: READ },
    );
    await expect(
      runtime.instruction(
        'core.memory.consolidation.rebuild',
        { target: PROJECT, expectedRevision: 'stale', _meta: meta('r0') },
        { caller: WRITE, metadata: meta('r0') },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'conflict', code: 'core.memory.revisionConflict' },
    });
    const params = {
      target: PROJECT,
      expectedRevision: revision,
      _meta: meta('r1'),
    };
    const first = await runtime.instruction(
      'core.memory.consolidation.rebuild',
      params,
      { caller: WRITE, metadata: meta('r1') },
    );
    const replay = await runtime.instruction(
      'core.memory.consolidation.rebuild',
      params,
      { caller: WRITE, metadata: meta('r1') },
    );
    expect(replay).toEqual(first);
    expect(first).toMatchObject({
      status: 'completed',
      reason: null,
      snapshotId: 'snap-2',
      consolidation: { pendingNotes: 2, lastResult: 'success' },
    });
    expect(calls.rebuilt).toEqual([PROJECT]);

    const index = files[0];
    if (index) index.sizeBytes = 99;
    await expect(
      runtime.instruction(
        'core.memory.snapshot.restore',
        {
          target: PROJECT,
          snapshotId: 'snap-1',
          expectedRevision: revision,
          _meta: meta('s1'),
        },
        { caller: WRITE, metadata: meta('s1') },
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'conflict', code: 'core.memory.revisionConflict' },
    });
    expect(calls.restored).toEqual([]);
    const fresh = await runtime.query(
      'core.memory.snapshot.list',
      { target: PROJECT },
      { caller: READ },
    );
    await expect(
      runtime.instruction(
        'core.memory.snapshot.restore',
        {
          target: PROJECT,
          snapshotId: 'snap-1',
          expectedRevision: fresh.revision,
          _meta: meta('s2'),
        },
        { caller: WRITE, metadata: meta('s2') },
      ),
    ).resolves.toEqual({
      status: 'restored',
      reason: null,
      previousSnapshotId: 'snap-3',
    });
    expect(calls.restored).toEqual([{ scope: PROJECT, snapshotId: 'snap-1' }]);
  });

  it('checks the revision under the write lock, so a change after the read replaces nothing', async () => {
    const { host, calls, files, lock } = fakeHost();
    const runtime = runtimeWith(host);
    const { revision } = await runtime.query(
      'core.memory.snapshot.list',
      { target: PROJECT },
      { caller: READ },
    );
    // A write lands between the caller's read and the lock.
    lock.onTaken = (): void => {
      const index = files[0];
      if (index) index.modifiedAt = '2026-11-10T00:00:00.000Z';
    };
    const conflict = {
      payload: { kind: 'conflict', code: 'core.memory.revisionConflict' },
    };
    await expect(
      runtime.instruction(
        'core.memory.consolidation.rebuild',
        { target: PROJECT, expectedRevision: revision, _meta: meta('l1') },
        { caller: WRITE, metadata: meta('l1') },
      ),
    ).rejects.toMatchObject(conflict);
    await expect(
      runtime.instruction(
        'core.memory.snapshot.restore',
        {
          target: PROJECT,
          snapshotId: 'snap-1',
          expectedRevision: revision,
          _meta: meta('l2'),
        },
        { caller: WRITE, metadata: meta('l2') },
      ),
    ).rejects.toMatchObject(conflict);
    expect(calls.rebuilt).toEqual([]);
    expect(calls.restored).toEqual([]);
  });

  it('covers every topic a restore replaces, whatever its name, in the revision checked under the lock', async () => {
    const scopeDir = join(root, 'scope');
    mkdirSync(join(scopeDir, 'topics'), { recursive: true });
    mkdirSync(join(scopeDir, 'inbox'), { recursive: true });
    writeFileSync(join(scopeDir, 'MEMORY.md'), '# Memory\n');
    // Names the memory explorer won't open, but a snapshot keeps.
    writeFileSync(join(scopeDir, 'topics', 'release notes.md'), 'v1\n');
    writeFileSync(join(scopeDir, 'topics', 'café.md'), 'v1\n');
    writeFileSync(join(scopeDir, 'inbox', 'note.md'), 'note\n');
    expect(
      (await listMemoryReplacementFiles(scopeDir)).map((file) => file.fileKey),
    ).toEqual([
      'MEMORY.md',
      'inbox/note.md',
      'topics/café.md',
      'topics/release notes.md',
    ]);
    const { host, calls, lock } = fakeHost();
    host.replaceableFiles = (): Promise<MemoryReplacementFile[]> =>
      listMemoryReplacementFiles(scopeDir);
    const runtime = runtimeWith(host);
    const conflict = {
      payload: { kind: 'conflict', code: 'core.memory.revisionConflict' },
    };
    let attempt = 0;
    for (const name of ['release notes.md', 'café.md'])
      for (const operation of ['rebuild', 'restore'] as const) {
        attempt += 1;
        const key = `u${attempt}`;
        const { revision } = await runtime.query(
          'core.memory.snapshot.list',
          { target: PROJECT },
          { caller: READ },
        );
        // The topic changes while the person is asked.
        lock.onTaken = (): void =>
          appendFileSync(join(scopeDir, 'topics', name), `edit ${attempt}\n`);
        await expect(
          operation === 'rebuild'
            ? runtime.instruction(
                'core.memory.consolidation.rebuild',
                {
                  target: PROJECT,
                  expectedRevision: revision,
                  _meta: meta(key),
                },
                { caller: WRITE, metadata: meta(key) },
              )
            : runtime.instruction(
                'core.memory.snapshot.restore',
                {
                  target: PROJECT,
                  snapshotId: 'snap-1',
                  expectedRevision: revision,
                  _meta: meta(key),
                },
                { caller: WRITE, metadata: meta(key) },
              ),
        ).rejects.toMatchObject(conflict);
      }
    expect(calls.rebuilt).toEqual([]);
    expect(calls.restored).toEqual([]);
  });

  it('lists import sources by label only, and imports only the listed set', async () => {
    const { host, calls, sources } = fakeHost();
    const runtime = runtimeWith(host);
    const listed = await runtime.query(
      'core.memory.import.sources.list',
      { workspaceId: 'ws' },
      { caller: READ },
    );
    expect(listed.sources).toEqual([
      { tool: 'claude-code', label: 'canopy: MEMORY.md' },
    ]);
    expect(JSON.stringify(listed)).not.toContain('/Users/');
    sources.push({
      tool: 'codex',
      label: 'Codex: notes.md',
      sourcePath: '/Users/someone/.codex/memories/notes.md',
    });
    await expect(
      runtime.instruction(
        'core.memory.import.external',
        {
          workspaceId: 'ws',
          expectedSourcesDigest: listed.digest,
          _meta: meta('i1'),
        },
        { caller: WRITE, metadata: meta('i1') },
      ),
    ).rejects.toMatchObject({
      payload: {
        kind: 'conflict',
        code: 'core.memory.import.sourcesChanged',
      },
    });
    expect(calls.imported).toEqual([]);
    const relisted = await runtime.query(
      'core.memory.import.sources.list',
      { workspaceId: 'ws' },
      { caller: READ },
    );
    const params = {
      workspaceId: 'ws',
      expectedSourcesDigest: relisted.digest,
      _meta: meta('i2'),
    };
    const first = await runtime.instruction(
      'core.memory.import.external',
      params,
      { caller: WRITE, metadata: meta('i2') },
    );
    await runtime.instruction('core.memory.import.external', params, {
      caller: WRITE,
      metadata: meta('i2'),
    });
    expect(first).toEqual({
      disabled: false,
      staged: 1,
      skipped: 0,
      deferred: 0,
      errors: [
        'canopy: MEMORY.md could not be imported (EACCES).',
        'A step of the import could not finish (ENOSPC).',
      ],
    });
    expect(JSON.stringify(first)).not.toMatch(/\/Users\/|Application Support/);
    // The import is bound to the files listed, not to whatever the job finds.
    expect(calls.imported).toEqual([
      {
        workspaceId: 'ws',
        sourcePaths: [
          '/Users/someone/.claude/projects/canopy/memory/MEMORY.md',
          '/Users/someone/.codex/memories/notes.md',
        ],
      },
    ]);
  });

  it("consolidates a scope, and refuses without the operation's grant before the store is touched", async () => {
    const { host, calls } = fakeHost();
    const runtime = runtimeWith(host);
    await expect(
      runtime.instruction(
        'core.memory.consolidation.run',
        { target: { scope: 'user' }, _meta: meta('c0') },
        { caller: READ, metadata: meta('c0') },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    await expect(
      runtime.query(
        'core.memory.snapshot.list',
        { target: { scope: 'user' } },
        { caller: WRITE },
      ),
    ).rejects.toMatchObject({ payload: { kind: 'permission_denied' } });
    expect(calls.consolidated).toEqual([]);
    await expect(
      runtime.instruction(
        'core.memory.consolidation.run',
        { target: { scope: 'user' }, _meta: meta('c1') },
        { caller: WRITE, metadata: meta('c1') },
      ),
    ).resolves.toEqual({
      pendingNotes: 2,
      running: false,
      lastRunAt: '2026-11-09T00:00:00.000Z',
      lastResult: 'success',
      lastReason: null,
      lastConsolidatedAt: '2026-11-09T00:00:00.000Z',
    });
    expect(calls.consolidated).toEqual([{ scope: 'user' }]);
  });

  it('no renderer relay can rebuild, restore or import memory; the reads it exposed still reach it', () => {
    const writes = [
      'core.memory.consolidation.rebuild',
      'core.memory.snapshot.restore',
      'core.memory.import.external',
    ];
    for (const mode of Object.values(INTERFACE_RELAY_ALLOWLIST))
      for (const operations of Object.values(mode))
        for (const write of writes) expect(operations).not.toContain(write);
    for (const surface of RENDERER_RELAY_SURFACES)
      for (const write of writes)
        expect(relayAllows(surface, 'instruction', write)).toBe(false);
    for (const read of [
      'core.memory.snapshot.list',
      'core.memory.import.sources.list',
      'core.memory.search',
      'core.memory.entry.get',
    ])
      expect(relayAllows('main', 'query', read)).toBe(true);
  });
});

describe('Main startup binds Bot memory commits to the folder handle helper (CAN-7392)', () => {
  let previousDataDir: string | undefined;
  let root: string;
  beforeEach(() => {
    previousDataDir = process.env.CANOPY_DATA_DIR;
    root = mkdtempSync(join(tmpdir(), 'bot-memory-folder-commit-'));
    process.env.CANOPY_DATA_DIR = root;
  });
  afterEach(async () => {
    const { registerBotMemoryFolderCommit } =
      await import('@canopy/memory-store/bot-memory-commit');
    registerBotMemoryFolderCommit(null);
    if (previousDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
    else process.env.CANOPY_DATA_DIR = previousDataDir;
    rmSync(root, { recursive: true, force: true });
  });

  test('installBotMemoryFolderCommit refuses Bot memory commits on macOS and Linux when the helper cannot be found, and leaves Windows on the by-path commit', async () => {
    const [{ installBotMemoryFolderCommit }, files] = await Promise.all([
      import('../../memory/local/bot-memory-folder-commit'),
      import('@canopy/memory-store/memory-files'),
    ]);
    const scopeDir = join(root, 'bots', CUSTOM_BOT_ID, 'memory');
    const topics = join(scopeDir, 'topics');
    mkdirSync(topics, { recursive: true });
    // The test build has no owned-child addon location, as a dev runtime
    // without `build:owned-child` output has none.
    installBotMemoryFolderCommit();
    const write = files.writeMemoryFileAtomically(
      scopeDir,
      join(topics, 'a.md'),
      'a\n',
    );
    if (process.platform === 'win32') {
      await write;
      expect(readFileSync(join(topics, 'a.md'), 'utf8')).toBe('a\n');
      return;
    }
    await expect(write).rejects.toMatchObject({
      code: 'ERR_MEMORY_FOLDER_COMMIT_UNAVAILABLE',
    });
    expect(readdirSync(topics)).toEqual([]);
  });
});
