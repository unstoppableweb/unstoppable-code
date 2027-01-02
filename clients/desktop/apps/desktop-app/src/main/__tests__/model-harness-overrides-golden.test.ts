import { z } from 'zod';
import { standIn } from '@canopy/core-runtime/platform/testing';
import { EventEmitter } from 'node:events';
import type * as FsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type * as CoreClientModule from '@canopy/core-client';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import { createCoreModelHarnessAssignmentsModule } from '@canopy/core-runtime/node/model-harnesses/assignments';
import { createModelHarnessOverrideFileStore } from '@canopy/core-runtime/node/model-harnesses/overrides';
import {
  AI_GATEWAY_MODEL_CATALOG_CACHE_VERSION,
  AI_GATEWAY_MODEL_CATALOG_TTL_MS,
} from '@canopy/desktop-shared/node/ai-gateway-model-catalog';
import {
  createCopilotConsumerHandle,
  type CopilotConsumerPort,
} from '@canopy/desktop-shared/node/copilot/consumer-transport';
import {
  getExecutionHarnessForModel,
  initClaudeModels,
  initOllamaModels,
  IPC_CHANNELS,
} from '@canopy/desktop-shared/types';
import type { CopilotConnectionStatus } from '@canopy/desktop-shared/types/copilot-connection';
import { getModelHarnessAssignmentSnapshot } from '@canopy/execution-engine/model-harnesses';
import { resetResolvedCanopyDataDirCache } from '@canopy/execution-engine/canopy-paths';
import {
  AI_GATEWAY_MODEL_CATALOG_VERSION,
  type AiGatewayModelCatalogResponse,
} from '@canopy/protocol/ai-gateway-models';
import {
  CORE_MODEL_GATEWAY_CATALOG_GRANT,
  CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS,
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
  type CoreModelGatewayCatalogState,
} from '@canopy/protocol/canopy-core';
import { CopilotLocalRequestSchema } from '@canopy/protocol/copilot-recipient';
import { createWorkerAgentCopilotConnectionModule } from '../../../../../packages/core-runtime/src/node/agent/providers/copilot-connection-admission';
import { daemonModelHarnessPolicy } from '../../../../core-daemon/src/model-harness-assignments';
import {
  createDaemonModelGatewayCatalog,
  daemonGatewayCatalogCacheFilePath,
} from '../../../../core-daemon/src/model-gateway-catalog';
import {
  createAiGatewayModelCatalogFollower,
  type AiGatewayCatalogDaemonRoute,
} from '../ai-gateway-models/follower';
import type * as DaemonConnectionModule from '../canopy-runtime/electron-daemon-connection';
import { electronDaemonRefusal } from '../canopy-runtime/electron-daemon-connection';
import { registerCopilotServiceRepairGoldenSuite } from '../copilot/__tests__/copilot-service-repair-golden-suite';
import { registerDaemonCopilotVaultGoldenSuite } from '../copilot/__tests__/daemon-copilot-vault-golden-suite';
import type { CopilotConnectionBackend } from '../copilot/connection-proxy';
import {
  registerModelHarnessAssignmentHandlers,
  setModelHarnessAssignmentController,
} from '../ipc/model-harness-assignments';
import type * as PathsModule from '../lib/paths';
import { gatewayCatalogDaemonRoute } from '../models/daemon-model-gateway-catalog-route';
import { setModelHarnessOverridesDeadlinesForTests } from '../models/daemon-model-harness-assignments-route';
import {
  MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
  MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR,
  ModelHarnessAssignmentsRefusedBeforeSaveError,
  resolveFreshPinHarness,
} from '../models/fresh-pin-harness';
import { hasReadModelHarnessAssignments } from '../models/model-harness-read-state';
import {
  buildModelRegistrySnapshot,
  initializeModelHarnessRegistry,
  modelHarnessAssignmentController,
  resetModelHarnessRegistryForTests,
  setModelHarnessReadRequestIntervalForTests,
  setModelHarnessReadRetryDelayForTests,
} from '../models/model-registry';
import type * as OpenCodeAvailabilityModule from '../opencode/runtime-availability';
import type { ModelRegistrySnapshot } from '@canopy/desktop-shared';

const including = (...items: unknown[]): unknown =>
  expect.arrayContaining(items);
const having = (fields: object): unknown => expect.objectContaining(fields);

const mockFaults: { read?: string; rename?: string } = {};
jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const fault = (code: string): Promise<never> =>
    Promise.reject(Object.assign(new Error(`${code}: injected`), { code }));
  const isOverrides = (path: unknown): boolean =>
    String(path).endsWith('model-harness-overrides.json');
  return {
    __esModule: true,
    ...actual,
    readFile: (
      ...args: Parameters<typeof actual.readFile>
    ): ReturnType<typeof actual.readFile> =>
      mockFaults.read && isOverrides(args[0])
        ? fault(mockFaults.read)
        : actual.readFile(...args),
    rename: (
      ...args: Parameters<typeof actual.rename>
    ): ReturnType<typeof actual.rename> =>
      mockFaults.rename &&
      isOverrides(args[0]) &&
      String(args[1]).includes('.corrupt-')
        ? fault(mockFaults.rename)
        : actual.rename(...args),
  };
});
const { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } =
  jest.requireActual<typeof FsPromises>('node:fs/promises');

type Setup = 'answer' | 'refused' | 'latched' | 'stall' | 'dropped';
interface Dispatcher {
  query(name: string, params: unknown, options: unknown): Promise<unknown>;
  instruction(
    name: string,
    params: unknown,
    options: unknown,
  ): Promise<unknown>;
}
const mockDaemon: {
  setup: Setup;
  refusals: number;
  wire: { name: string; params: unknown }[];
  beforeChange?: () => Promise<void>;
  beforeReplace?: () => Promise<void>;
  loseChangeReply?: boolean;
  leaseActive: Set<() => void>;
  dispatcher?: Dispatcher;
  connections?: object;
  preferences?: object;
} = { setup: 'answer', refusals: 0, wire: [], leaseActive: new Set() };
const mockOpenCode: { gate?: Promise<void>; probes: number } = { probes: 0 };
const mockAdoptOwner = jest.fn<Promise<unknown>, []>();
const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();

const mockListCursorModels = jest.fn((): Promise<never[]> =>
  Promise.resolve([]),
);
jest.mock('../cursor/models', () => ({
  listCursorModels: (): Promise<never[]> => mockListCursorModels(),
}));
jest.mock('../opencode/runtime-availability', () => ({
  ...jest.requireActual<typeof OpenCodeAvailabilityModule>(
    '../opencode/runtime-availability',
  ),
  isOpenCodeRuntimeAvailable: async (): Promise<boolean> => {
    mockOpenCode.probes += 1;
    await mockOpenCode.gate;
    return false;
  },
}));
jest.mock('../canopy-runtime/electron-daemon-health', () => ({
  getElectronDaemonHealth: (): object => ({
    isLatched: (): boolean => mockDaemon.setup === 'latched',
    getHold: (): string => 'none',
    setConsumerEnabled: (): void => undefined,
    noteFallback: (): void => undefined,
  }),
}));
jest.mock('../canopy-runtime/electron-daemon-owner', () => ({
  getDaemonOwnerSession: (): Promise<unknown> => mockAdoptOwner(),
  isDaemonOwnerQuitting: (): boolean => false,
}));
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));
jest.mock('../canopy-runtime/electron-daemon-access', () => {
  const { getDataDir } = jest.requireActual<typeof PathsModule>('../lib/paths');
  const { markUnreachable } = jest.requireActual<typeof DaemonConnectionModule>(
    '../canopy-runtime/electron-daemon-connection',
  );
  const { CanopyClientError } = jest.requireActual<typeof CoreClientModule>(
    '@canopy/core-client',
  );
  const { CanopyOperationError } = jest.requireActual<typeof CoreRuntimeModule>(
    '@canopy/core-runtime',
  );
  const connect = (requested: object): Promise<object> => {
    if (mockDaemon.setup === 'refused') {
      mockDaemon.refusals += 1;
      const refused = new Error('connect refused');
      markUnreachable(refused, 'start_failed');
      return Promise.reject(refused);
    }
    const caller = { ...requested, authorityId: 'daemon-authority' };
    const connection = new AbortController();
    const call =
      (kind: 'query' | 'instruction') =>
      async (
        name: string,
        params: unknown,
        options?: { signal?: AbortSignal },
      ): Promise<unknown> => {
        if (mockDaemon.setup === 'dropped') {
          connection.abort();
          throw new Error('connection closed');
        }
        if (mockDaemon.setup === 'stall')
          return new Promise((_resolve, reject) => {
            options?.signal?.addEventListener('abort', () =>
              reject(new Error('call dropped')),
            );
          });
        const sent: unknown = JSON.parse(JSON.stringify(params));
        mockDaemon.wire.push({ name, params: sent });
        if (/harnessAssignments\.(set|reset)$/.test(name))
          await mockDaemon.beforeChange?.();
        try {
          const result = await mockDaemon.dispatcher?.[kind](name, sent, {
            caller,
          });
          if (
            mockDaemon.loseChangeReply &&
            name.endsWith('harnessAssignments.set')
          ) {
            mockDaemon.setup = 'dropped';
            connection.abort();
            throw new Error('connection closed');
          }
          return JSON.parse(JSON.stringify(result));
        } catch (error) {
          throw error instanceof CanopyOperationError
            ? new CanopyClientError(error.payload)
            : error;
        }
      };
    return Promise.resolve({
      client: {
        manifest: { has: (): boolean => true },
        signal: connection.signal,
        query: call('query'),
        instruction: call('instruction'),
      },
    });
  };
  return {
    getElectronDaemonPreferenceSessions: (): object => {
      if (!mockDaemon.preferences) throw new Error('No preferences session');
      return mockDaemon.preferences;
    },
    onElectronDaemonLeaseActive: (listener: () => void): (() => void) => {
      mockDaemon.leaseActive.add(listener);
      return () => mockDaemon.leaseActive.delete(listener);
    },
    getElectronDaemonFilesContext: async (): Promise<object> => ({
      authorityId: 'daemon-authority',
      canonicalDataRoot: await jest
        .requireActual<typeof FsPromises>('node:fs/promises')
        .realpath(getDataDir()),
    }),
    onElectronDaemonConnectionsDisposed: (): (() => void) => () => undefined,
    getElectronDaemonConnections: (): object =>
      mockDaemon.connections ?? { get: connect },
  };
});

const SAVED = 'ollama-saved-model';
const EDITED = 'ollama-edited-model';
const OTHER = 'ollama-other-model';
const NATIVE = 'claude-sonnet-4-6';
const SET = 'core.model.harnessAssignments.set';
const PUBLISH = 'core.model.catalog.hostFacts.publish';
const file = (overrides: Record<string, string>): string =>
  `${JSON.stringify({ version: 1, overrides }, null, 2)}\n`;
const SAVED_FILE = file({ [SAVED]: 'claude' });
const desktopCaller = (grant: string): object => ({
  principalId: 'local-desktop-user',
  clientInstanceId: 'test',
  authorityId: 'daemon-authority',
  interfaceKind: 'desktop',
  grants: [grant],
});
const fakeTimers = {
  doNotFake: ['setImmediate', 'nextTick', 'hrtime'],
} satisfies Parameters<typeof jest.useFakeTimers>[0];

let root = '';
let finishHeldChange: (() => Promise<void>) | undefined;
const savedEnvironment = { ...process.env };
const overridesPath = (): string => join(root, 'model-harness-overrides.json');
const onDisk = (): Promise<string> => readFile(overridesPath(), 'utf8');

function invoke(
  channel: string,
  request?: unknown,
  event: unknown = { sender: {} },
): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`Missing ${channel} handler`);
  return handler(event, request);
}
const load = (): Promise<unknown> =>
  invoke(IPC_CHANNELS.harnessAssignmentsLoad);
const setHarness = (modelId: string, harness = 'claude'): Promise<unknown> =>
  invoke(IPC_CHANNELS.harnessAssignmentsSet, { modelId, harness });
const resetHarness = (modelId: string): Promise<unknown> =>
  invoke(IPC_CHANNELS.harnessAssignmentsReset, { modelId });
const assigned = (modelId: string, harness: string): unknown =>
  expect.objectContaining({
    assignments: including(expect.objectContaining({ modelId, harness })),
  });
const unavailable = (text: string): RegExp =>
  new RegExp(`MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*${text}`);

async function until(condition: () => boolean): Promise<void> {
  const start = process.hrtime.bigint();
  while (!condition()) {
    if (process.hrtime.bigint() - start > 5_000_000_000n)
      throw new Error(`Timed out waiting for ${String(condition)}`);
    await new Promise((resolve) => setImmediate(resolve));
  }
}
async function settle(): Promise<void> {
  for (let turn = 0; turn < 50; turn += 1)
    await new Promise((resolve) => setImmediate(resolve));
}

function bootDaemon(): void {
  const store = createModelHarnessOverrideFileStore({
    filePath: overridesPath(),
    platform: { flushDirectory: () => Promise.resolve() },
  });
  const assignments = createCoreModelHarnessAssignmentsModule({
    store: {
      get: () => store.get(),
      replace: async (expectedHash, overrides) => {
        await mockDaemon.beforeReplace?.();
        return store.replace(expectedHash, overrides);
      },
    },
    policy: daemonModelHarnessPolicy,
  });
  mockDaemon.dispatcher = createCanopyDispatcher({
    profile: 'core+worker',
    definitions: {
      queries: CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS,
      instructions: {
        ...CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
        ...WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
      },
      streams: CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: assignments.handlers.queries,
      instructions: {
        ...assignments.handlers.instructions,
        ...createWorkerAgentCopilotConnectionModule().handlers.instructions,
      },
      streams: assignments.handlers.streams,
    },
  });
}

async function startDesktop(setup: Setup = 'answer'): Promise<void> {
  mockDaemon.setup = setup;
  resetModelHarnessRegistryForTests();
  await initializeModelHarnessRegistry();
  setModelHarnessAssignmentController(modelHarnessAssignmentController);
}

const listOllamaModels = (...ids: string[]): void =>
  initOllamaModels(
    ids.map((id) => ({
      id,
      rawModelId: id.replace(/^ollama-/, ''),
      label: id,
      show: { capabilities: ['completion', 'tools'] },
    })),
  );

beforeAll(() => {
  registerModelHarnessAssignmentHandlers();
  initClaudeModels([{ id: NATIVE, label: NATIVE }]);
  listOllamaModels(SAVED, EDITED, OTHER);
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-overrides-golden-'));
  process.env.CANOPY_DATA_DIR = root;
  process.env.CANOPY_SECURE_DATA_DIR = join(root, 'secure-storage');
  resetResolvedCanopyDataDirCache();
  mockDaemon.setup = 'answer';
  mockDaemon.wire = [];
  mockAdoptOwner.mockRejectedValue(new Error('not the owner'));
  setModelHarnessReadRetryDelayForTests(60_000);
  await writeFile(overridesPath(), SAVED_FILE);
  bootDaemon();
});

afterEach(async () => {
  jest.useRealTimers();
  await finishHeldChange?.();
  finishHeldChange = undefined;
  for (const name of ['CANOPY_DATA_DIR', 'CANOPY_SECURE_DATA_DIR']) {
    const before = savedEnvironment[name];
    if (before === undefined) Reflect.deleteProperty(process.env, name);
    else process.env[name] = before;
  }
  resetResolvedCanopyDataDirCache();
  resetModelHarnessRegistryForTests();
  setModelHarnessReadRetryDelayForTests(undefined);
  setModelHarnessReadRequestIntervalForTests(undefined);
  setModelHarnessOverridesDeadlinesForTests(undefined);
  setModelHarnessAssignmentController(undefined);
  delete mockFaults.read;
  delete mockFaults.rename;
  delete mockDaemon.beforeChange;
  delete mockDaemon.beforeReplace;
  delete mockDaemon.loseChangeReply;
  mockListCursorModels.mockReset().mockResolvedValue([]);
  delete mockDaemon.connections;
  delete mockDaemon.preferences;
  delete mockOpenCode.gate;
  await rm(root, { recursive: true, force: true });
});

describe('choosing which agent runs a model', () => {
  it('saves and resets choices one after another without losing any', async () => {
    const link = `${root}-link`;
    await symlink(root, link);
    try {
      process.env.CANOPY_DATA_DIR = link;
      resetResolvedCanopyDataDirCache();
      const stale = Object.fromEntries(
        Array.from({ length: 3_000 }, (_, index) => [
          `ollama-stale-${String(index).padStart(4, '0')}`,
          'claude',
        ]),
      );
      await writeFile(
        overridesPath(),
        file({
          ...stale,
          [SAVED]: 'claude',
          'bad id': 'claude',
          [OTHER]: 'nope',
        }),
      );
      await startDesktop();
      await expect(load()).resolves.toEqual(assigned(SAVED, 'claude'));
      expect(getExecutionHarnessForModel(EDITED)).toBe('codex');

      await Promise.all([setHarness(EDITED), resetHarness(SAVED)]);
      await resetHarness(SAVED);
      await expect(onDisk()).resolves.toBe(
        file({ [EDITED]: 'claude', ...stale }),
      );
      await expect(load()).resolves.toEqual(assigned(SAVED, 'codex'));
      expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
      expect(getExecutionHarnessForModel(SAVED)).toBe('codex');
    } finally {
      await rm(link, { force: true });
    }
  });

  it.each<[string, string, () => void, string]>([
    [
      'cannot be read',
      SAVED_FILE,
      (): string => (mockFaults.read = 'EIO'),
      String.raw`could not be read \(EIO\)`,
    ],
    [
      'is damaged and cannot be set aside',
      '{"version": 1, "overrides": {',
      (): string => (mockFaults.rename = 'EACCES'),
      String.raw`could not be set aside \(EACCES\)`,
    ],
    [
      'comes from a newer version',
      '{"version":2,"overrides":{}}\n',
      (): undefined => undefined,
      'version 2 is newer',
    ],
  ])(
    'changes nothing while the saved file %s',
    async (_name, contents, fail, reason) => {
      await writeFile(overridesPath(), contents);
      fail();
      await startDesktop();
      if (mockFaults.read) {
        await expect(load()).rejects.toThrow(unavailable(reason));
        expect(buildModelRegistrySnapshot().harnessAssignments).toBeUndefined();
      }
      await expect(setHarness(EDITED)).rejects.toThrow(unavailable(reason));
      await expect(resetHarness(SAVED)).rejects.toThrow(unavailable(''));
      await expect(onDisk()).resolves.toBe(contents);

      delete mockFaults.read;
      if (reason.startsWith('version')) return;
      const damaged = mockFaults.rename !== undefined;
      delete mockFaults.rename;
      await setHarness(EDITED);
      await expect(onDisk()).resolves.toBe(
        file({ [EDITED]: 'claude', ...(damaged ? {} : { [SAVED]: 'claude' }) }),
      );
      const copies = (await readdir(root)).filter((name) =>
        name.includes('.json.corrupt-'),
      );
      expect(
        await Promise.all(
          copies.map((name) => readFile(join(root, name), 'utf8')),
        ),
      ).toEqual(damaged ? [contents] : []);
    },
  );

  it.each<[Setup, string]>([
    ['refused', MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND],
    ['latched', MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR],
    ['stall', MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND],
    ['dropped', MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND],
  ])(
    'starts with the background service %s, guesses no saved choice, and recovers',
    async (setup, message) => {
      setModelHarnessOverridesDeadlinesForTests({ readMs: 50, replaceMs: 50 });
      setModelHarnessReadRequestIntervalForTests(0);
      await startDesktop(setup);
      await expect(load()).rejects.toThrow(
        unavailable("Couldn't load your model harness settings"),
      );
      await expect(setHarness(EDITED)).rejects.toThrow(unavailable(''));
      expect(buildModelRegistrySnapshot().harnessAssignments).toBeUndefined();
      for (const resolved of [undefined, 'claude'] as const)
        expect(() =>
          resolveFreshPinHarness(SAVED, { intent: 'send', resolved }),
        ).toThrow(message);
      expect(
        resolveFreshPinHarness(SAVED, {
          intent: 'auto-route',
          resolved: 'codex',
        }),
      ).toBeUndefined();
      expect(resolveFreshPinHarness(SAVED, { intent: 'turn-routing' })).toBe(
        'codex',
      );
      expect(resolveFreshPinHarness(NATIVE, { intent: 'send' })).toBe('claude');
      await settle();

      mockDaemon.setup = 'answer';
      setModelHarnessOverridesDeadlinesForTests(undefined);
      await Promise.allSettled([load()]);
      await Promise.all([load(), setHarness(EDITED)]);
      expect(resolveFreshPinHarness(SAVED, { intent: 'send' })).toBe('claude');
      expect(resolveFreshPinHarness(EDITED, { intent: 'send' })).toBe('claude');
      expect(resolveFreshPinHarness(OTHER, { intent: 'send' })).toBe('codex');
      await expect(onDisk()).resolves.toBe(
        file({ [EDITED]: 'claude', [SAVED]: 'claude' }),
      );

      mockDaemon.setup = setup;
      setModelHarnessOverridesDeadlinesForTests({ readMs: 50, replaceMs: 50 });
      await expect(setHarness(OTHER)).rejects.toThrow(unavailable(''));
      await expect(onDisk()).resolves.not.toContain(OTHER);
    },
  );

  it.each<[string, () => void]>([
    ['by itself', (): undefined => undefined],
    [
      'when a window opens',
      (): ModelRegistrySnapshot => buildModelRegistrySnapshot(),
    ],
    [
      'when a message is refused',
      (): void =>
        expect(() => resolveFreshPinHarness(SAVED, { intent: 'send' })).toThrow(
          MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
        ),
    ],
  ])(
    'loads the saved choices again %s after a failed start',
    async (how, ask) => {
      if (how === 'by itself') setModelHarnessReadRetryDelayForTests(20);
      setModelHarnessReadRequestIntervalForTests(0);
      await startDesktop('refused');
      mockDaemon.setup = 'answer';
      ask();
      await until(hasReadModelHarnessAssignments);
      expect(buildModelRegistrySnapshot().harnessAssignments).toEqual(
        assigned(SAVED, 'claude'),
      );
    },
  );

  it('uses the saved choice for an Ollama model before the Ollama list is read, then follows the list', async () => {
    listOllamaModels();
    try {
      await startDesktop();
      expect(resolveFreshPinHarness(SAVED, { intent: 'send' })).toBe('claude');
      await expect(load()).resolves.toEqual(assigned(SAVED, 'claude'));

      setModelHarnessReadRequestIntervalForTests(0);
      listOllamaModels(EDITED);
      const listed = (): string[] =>
        (buildModelRegistrySnapshot().harnessAssignments?.assignments ?? [])
          .map(({ modelId }) => modelId)
          .filter((modelId) => modelId.startsWith('ollama-'));
      await until(() => listed().includes(EDITED));
      expect(listed()).toEqual([EDITED]);
    } finally {
      listOllamaModels(SAVED, EDITED, OTHER);
    }
  });

  it('throttles attempts to reload choices across refused messages', async () => {
    await startDesktop('refused');
    mockDaemon.wire = [];
    mockDaemon.setup = 'answer';
    for (let send = 0; send < 20; send += 1)
      expect(() => resolveFreshPinHarness(SAVED, { intent: 'send' })).toThrow(
        MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
      );
    await settle();
    expect(mockDaemon.wire).toEqual([]);
    setModelHarnessReadRequestIntervalForTests(0);
    expect(() => resolveFreshPinHarness(SAVED, { intent: 'send' })).toThrow(
      ModelHarnessAssignmentsRefusedBeforeSaveError,
    );
    await until(hasReadModelHarnessAssignments);
    expect(mockDaemon.wire.map(({ name }) => name)).toEqual([PUBLISH]);
  });
  it.each(['timer', 'snapshot'])(
    'keeps the %s retry after an unconfirmed write while Cursor discovery stalls',
    async (retry) => {
      await writeFile(
        overridesPath(),
        file({ [SAVED]: 'claude', 'ollama-other': 'cursor' }),
      );
      jest.useFakeTimers(fakeTimers);
      setModelHarnessReadRetryDelayForTests(undefined);
      await startDesktop('refused');
      mockDaemon.setup = 'answer';
      const discovering = Promise.withResolvers<void>();
      mockListCursorModels.mockImplementationOnce((): Promise<never[]> => {
        discovering.resolve();
        return new Promise<never[]>(() => undefined);
      });
      mockDaemon.loseChangeReply = true;
      const change = Promise.allSettled([setHarness(EDITED)]);
      await discovering.promise;
      await jest.advanceTimersByTimeAsync(2_000);
      const message: unknown = expect.stringContaining(
        'stopped before it confirmed',
      );
      expect(await change).toMatchObject([
        { status: 'rejected', reason: { message } },
      ]);
      expect(JSON.parse(await onDisk())).toMatchObject({
        overrides: { [EDITED]: 'claude' },
      });
      delete mockDaemon.loseChangeReply;
      mockDaemon.setup = 'answer';
      mockDaemon.wire = [];
      await jest.advanceTimersByTimeAsync(2_000);
      if (retry === 'snapshot') buildModelRegistrySnapshot();
      await jest.advanceTimersByTimeAsync(retry === 'timer' ? 3_000 : 0);
      await until(() => mockDaemon.wire.length > 0);
      expect(mockDaemon.wire.map(({ name }) => name)).toEqual([PUBLISH]);
      await initializeModelHarnessRegistry();
      expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    },
  );

  it('does not guess whether an unconfirmed change was saved', async () => {
    setModelHarnessOverridesDeadlinesForTests({ readMs: 1_000, replaceMs: 50 });
    await startDesktop();
    const held = Promise.withResolvers<void>();
    mockDaemon.beforeChange = (): Promise<void> => held.promise;
    await expect(setHarness(EDITED)).rejects.toThrow(
      unavailable('stopped before it confirmed'),
    );
    delete mockDaemon.beforeChange;
    held.resolve();
    await settle();
    mockDaemon.setup = 'refused';
    await expect(load()).rejects.toThrow(unavailable(''));

    mockDaemon.setup = 'answer';
    setModelHarnessOverridesDeadlinesForTests({
      readMs: 1_000,
      replaceMs: 5_000,
    });
    await setHarness(OTHER);
    await expect(load()).resolves.toEqual(assigned(EDITED, 'claude'));
    await expect(onDisk()).resolves.toBe(
      file({ [EDITED]: 'claude', [OTHER]: 'claude', [SAVED]: 'claude' }),
    );
  });

  it('keeps a confirmed change when an older read finishes after it', async () => {
    await writeFile(
      overridesPath(),
      file({ [SAVED]: 'claude', [OTHER]: 'opencode' }),
    );
    await startDesktop();
    const confirm = Promise.withResolvers<void>();
    const sending = Promise.withResolvers<void>();
    mockDaemon.beforeChange = (): Promise<void> => {
      sending.resolve();
      return confirm.promise;
    };
    const probe = Promise.withResolvers<void>();
    const change = setHarness(EDITED);
    finishHeldChange = async (): Promise<void> => {
      confirm.resolve();
      probe.resolve();
      await Promise.allSettled([change]);
    };
    await sending.promise;
    const { refusals } = mockDaemon;
    mockDaemon.setup = 'refused';
    for (const active of mockDaemon.leaseActive) active();
    await until(() => mockDaemon.refusals > refusals);
    await settle();
    mockDaemon.setup = 'answer';
    mockOpenCode.gate = probe.promise;
    const { probes } = mockOpenCode;
    buildModelRegistrySnapshot();
    await until(() => mockOpenCode.probes > probes);
    confirm.resolve();
    await change;
    probe.resolve();
    await settle();
    expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    expect(getExecutionHarnessForModel(SAVED)).toBe('claude');
  });

  it("keeps the command line's changes, giving up when it keeps losing the race", async () => {
    await startDesktop();
    let races = 0;
    mockDaemon.beforeReplace = async (): Promise<void> => {
      races += 1;
      if (races === 1)
        await writeFile(
          overridesPath(),
          file({ [OTHER]: 'claude', [SAVED]: 'claude' }),
        );
    };
    await setHarness(EDITED);
    const all = { [EDITED]: 'claude', [OTHER]: 'claude', [SAVED]: 'claude' };
    await expect(onDisk()).resolves.toBe(file(all));

    let theirs = '';
    mockDaemon.beforeReplace = async (): Promise<void> => {
      races += 1;
      theirs = file({
        [EDITED]: 'claude',
        [OTHER]: races % 2 === 0 ? 'codex' : 'claude',
      });
      await writeFile(overridesPath(), theirs);
    };
    await expect(resetHarness(EDITED)).rejects.toThrow(
      unavailable('changed since they were read'),
    );
    await expect(onDisk()).resolves.toBe(theirs);
  });

  it('refuses unknown models, locked models and agents that cannot run one', async () => {
    await startDesktop();
    await expect(setHarness('ollama-not-listed')).rejects.toThrow(
      /ASSIGNMENT_UNKNOWN_MODEL.*Unknown model "ollama-not-listed"/,
    );
    await expect(setHarness('copilot:gpt-5', 'codex')).rejects.toThrow(
      /ASSIGNMENT_NOT_CONFIGURABLE.*locked to its managed harness/,
    );
    await expect(
      mockDaemon.dispatcher?.instruction(
        SET,
        { modelId: EDITED, harness: 'copilot' },
        { caller: desktopCaller(CORE_MODEL_HARNESS_OVERRIDES_GRANT) },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.model.harnessAssignments.invalidHarness' },
    });
    await expect(onDisk()).resolves.toBe(SAVED_FILE);
  });

  it('keeps working after the background service restarts, on the newest model list', async () => {
    await expect(
      mockDaemon.dispatcher?.instruction(
        SET,
        { modelId: EDITED, harness: 'claude' },
        { caller: desktopCaller(CORE_MODEL_HARNESS_OVERRIDES_GRANT) },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'core.model.harnessAssignments.catalogPending' },
    });
    await startDesktop();
    const before = getModelHarnessAssignmentSnapshot().revision;
    bootDaemon();
    mockDaemon.wire = [];
    for (const active of mockDaemon.leaseActive) active();
    await until(() => getModelHarnessAssignmentSnapshot().revision > before);
    expect(mockDaemon.wire.map(({ name }) => name)).toEqual([PUBLISH]);
    const loaded = getModelHarnessAssignmentSnapshot().revision;
    bootDaemon();
    mockDaemon.wire = [];
    await setHarness(EDITED);
    expect(mockDaemon.wire.map(({ name }) => name)).toEqual([
      SET,
      PUBLISH,
      SET,
    ]);
    expect(getModelHarnessAssignmentSnapshot().revision).toBeGreaterThan(
      loaded,
    );
    expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    const published = mockDaemon.wire.find(({ name }) => name === PUBLISH);
    const facts = z
      .looseObject({ epoch: z.number(), catalog: z.looseObject({}) })
      .parse(published?.params);
    const publish = (params: object): Promise<unknown> | undefined =>
      mockDaemon.dispatcher?.instruction(PUBLISH, params, {
        caller: desktopCaller(CORE_MODEL_HARNESS_OVERRIDES_GRANT),
      });
    await publish({
      ...facts,
      epoch: facts.epoch + 5,
      catalog: { ...facts.catalog, ollamaModels: [] },
    });
    const answer = await publish(facts);
    expect(answer).toMatchObject({ epoch: facts.epoch + 5 });
    expect(answer).toHaveProperty(
      'snapshot.assignments',
      expect.not.arrayContaining([
        expect.objectContaining({ modelId: EDITED }),
      ]),
    );

    bootDaemon();
    mockDaemon.wire = [];
    for (const active of mockDaemon.leaseActive) active();
    await until(() => mockDaemon.wire.some(({ name }) => name === PUBLISH));
  });
});

describe('the Copilot connection', () => {
  const connected: CopilotConnectionStatus = {
    supported: true,
    installed: true,
    enabled: true,
    version: '1.0.0',
    phase: 'connected',
    account: null,
  };

  async function desktop(
    run: (
      call: (channel: string, windowless?: boolean) => Promise<unknown>,
    ) => Promise<void>,
    { stub, vault }: { stub?: object; vault?: CopilotConnectionBackend } = {},
  ): Promise<void> {
    await jest.isolateModulesAsync(async () => {
      if (stub) {
        jest.doMock('../copilot/connection', () => stub);
        jest.doMock('../ipc/app-error-policy', () => ({
          ipcShowsRawErrorDetail: (): boolean => false,
        }));
      }
      const { BrowserWindow } = await import('electron');
      Reflect.set(
        BrowserWindow,
        'fromWebContents',
        (contents: { windowless: boolean }) =>
          contents.windowless ? null : {},
      );
      const access =
        await import('../copilot/daemon-copilot-connection-access');
      try {
        const { createCopilotConnectionDaemonRoute } =
          await import('../copilot/daemon-copilot-connection-route');
        const { getElectronDaemonConnections } =
          await import('../canopy-runtime/electron-daemon-access');
        access.setCopilotConnectionDaemonRouteForTests(
          createCopilotConnectionDaemonRoute({
            daemonHeldElsewhere: () => Promise.resolve(false),
            sessions: {
              run: async (_operation, call) => {
                const signal = AbortSignal.timeout(10_000);
                const session = await getElectronDaemonConnections().get(
                  {
                    principalId: 'local-desktop-user',
                    clientInstanceId: 'electron-main:copilot-connection',
                    authorityId: 'daemon-authority',
                    interfaceKind: 'desktop',
                    grants: [WORKER_AGENT_COPILOT_CONNECTION_GRANT],
                  },
                  signal,
                );
                const deadlineAt = new Date(Date.now() + 10_000).toISOString();
                return call(session.client, {
                  metadata: { deadlineAt },
                  signal,
                });
              },
            },
          }),
        );
        if (vault) {
          const { bindCopilotVaultConnection } =
            await import('../copilot/connection');
          bindCopilotVaultConnection(vault);
        }
        const { registerCopilotConnectionHandlers } =
          await import('../ipc/copilot-connection');
        registerCopilotConnectionHandlers();
        await run((channel, windowless = false) => {
          const mainFrame = {};
          const sender = Object.assign(new EventEmitter(), {
            id: 1,
            mainFrame,
            windowless,
            isDestroyed: () => false,
          });
          return invoke(channel, undefined, { sender, senderFrame: mainFrame });
        });
      } finally {
        access.setCopilotConnectionDaemonRouteForTests(undefined);
        Reflect.deleteProperty(BrowserWindow, 'fromWebContents');
        jest.dontMock('../copilot/connection');
        jest.dontMock('../ipc/app-error-policy');
      }
    });
  }
  const admitted = (action: string): void =>
    expect(mockDaemon.wire).toContainEqual({
      name: 'worker.agent.copilotConnection.admit',
      params: having({ action }),
    });

  it('shows the account and models to a window, and says how a sign-in ended', async () => {
    const account = { host: 'github.com', login: 'person' };
    const models = [{ id: 'copilot-gpt', label: 'GPT' }];
    const { copilotSignInDeclinedError } =
      await import('@canopy/desktop-shared/node/copilot/setup-flow');
    const { CopilotSetupCancelledError } =
      await import('../copilot/service-errors');
    const connectCopilot = jest
      .fn()
      .mockRejectedValueOnce(copilotSignInDeclinedError())
      .mockRejectedValueOnce(new CopilotSetupCancelledError());
    const stub = {
      COPILOT_SETUP_TIMEOUT_MS: 60_000,
      readCopilotAccount: (): Promise<{ host: string; login: string }> =>
        Promise.resolve(account),
      listCopilotModels: (): Promise<{ id: string; label: string }[]> =>
        Promise.resolve(models),
      connectCopilot,
    };
    await desktop(
      async (call) => {
        await expect(
          call(IPC_CHANNELS.copilotConnectionAccount),
        ).resolves.toEqual(account);
        await expect(
          call(IPC_CHANNELS.copilotConnectionModels),
        ).resolves.toEqual(models);
        admitted('account');
        admitted('models');
        await expect(
          call(IPC_CHANNELS.copilotConnectionAccount, true),
        ).rejects.toThrow('Copilot setup window is unavailable.');

        const { toIpcRejection } = await import('../ipc/app-error-rejection');
        const connect = async (): Promise<unknown> => {
          const channel = IPC_CHANNELS.copilotConnectionConnect;
          const thrown = await call(channel).catch((error: unknown) => error);
          return JSON.parse(toIpcRejection(channel, thrown).message);
        };
        await expect(connect()).resolves.toMatchObject({
          appError: {
            code: 'external.sign_in_declined',
            kind: 'external',
            copy: { title: 'Sign-in was declined.' },
          },
          legacy:
            'Error: Sign-in was declined. Connect again and approve access to continue.',
        });
        const cancelled = await connect();
        expect(cancelled).toMatchObject({
          legacy: 'AbortError: Copilot setup was cancelled.',
        });
        expect(cancelled).not.toHaveProperty('appError');
      },
      { stub },
    );
  });

  it('uses the vault only once it is saved as selected, and never falls back from it', async () => {
    let stored: Record<string, unknown> = {};
    let readable: 'yes' | 'unreachable' | 'corrupt' = 'yes';
    const document = (): object => ({
      revision: `sha256:${(readable === 'corrupt' ? '2' : '1').repeat(64)}`,
      value: readable === 'corrupt' ? {} : stored,
      stored: readable === 'corrupt' ? {} : stored,
      enforcedPaths: [],
      loadError:
        readable === 'corrupt'
          ? {
              timestamp: '2026-12-19T00:00:00.000Z',
              reason: 'parse',
              backedUp: true,
              restored: false,
            }
          : null,
      legacyClientLocal:
        readable === 'corrupt'
          ? { kind: 'pending', served: {} }
          : Object.keys(stored).length > 0
            ? { kind: 'read', values: {} }
            : { kind: 'missing' },
    });
    const client = {
      signal: new AbortController().signal,
      identity: {
        runtimeId: 'copilot-selection',
        authorityId: 'authority-local',
        daemonEpoch: 1,
      },
      manifest: { has: (): boolean => true },
      query: (): Promise<object> =>
        readable === 'unreachable'
          ? Promise.reject(new Error('preferences unreadable'))
          : Promise.resolve(document()),
      instruction: (): Promise<object> => Promise.resolve(document()),
    };
    mockDaemon.preferences = {
      client: (): object => client,
      ownerClient: (): Promise<never> =>
        Promise.reject(new Error('Not the owner.')),
      isAnotherBuild: (): boolean => false,
      attempted: Promise.resolve(),
      onReached: () => (): undefined => undefined,
    };
    let calls: string[] = [];
    const note = <T>(name: string, value: T): Promise<T> => {
      calls.push(name);
      return Promise.resolve(value);
    };
    const vault: CopilotConnectionBackend = {
      copilotConnectionStatus: () => note('status', connected),
      connectCopilot: () => note('connect', connected),
      disconnectCopilot: () => note('disconnect', undefined),
      revokeCopilotRuntimes: () => note('revoke', undefined),
      openManagedCopilotRuntime: () => Promise.reject(new Error('unused')),
      readCopilotAccountUsage: () => Promise.reject(new Error('unused')),
      listCopilotModels: () => Promise.resolve([]),
      shutdownCopilotRuntimes: () => Promise.resolve(),
      recoverCopilotAtStartup: () => Promise.resolve(),
    };
    const status = IPC_CHANNELS.copilotConnectionStatus;
    const refused = 'Copilot runtime is unavailable.';

    await desktop(
      async (call) =>
        expect(call(status)).resolves.toMatchObject({ enabled: false }),
      { vault },
    );
    for (readable of ['unreachable', 'corrupt'] as const)
      await desktop(
        async (call) => expect(call(status)).rejects.toThrow(refused),
        { vault },
      );
    expect(calls).toEqual([]);

    readable = 'yes';
    const selection = {
      copilotVaultSelection: {
        version: 1,
        identity: {
          operationId: 'operation',
          epoch: 'epoch',
          account: { host: 'github.com', login: 'pilot', id: '123' },
          origin: 'setup',
        },
        pinGeneration: 'pin',
        pin: { ref: { vaultId: 'vault', entryId: 'entry' }, revision: 1 },
        state: 'selected',
      },
    };
    stored = selection;
    await desktop(async (call) =>
      expect(call(status)).rejects.toThrow(refused),
    );
    await desktop(
      async (call) => {
        const connection = await import('../copilot/connection');
        const { syncPreferencesFromAuthority } =
          await import('../lib/preferences-store');
        const before = connection.getCopilotAccountGeneration();
        await expect(call(status)).resolves.toMatchObject(connected);
        expect(() =>
          connection.assertCopilotConnectionGeneration(before),
        ).toThrow('Copilot connection was revoked.');
        await call(IPC_CHANNELS.copilotConnectionDisconnect);
        await call(IPC_CHANNELS.copilotConnectionConnect);
        expect(calls).toEqual([
          'status',
          'revoke',
          'disconnect',
          'revoke',
          'connect',
        ]);
        admitted('disconnect');
        admitted('connect');

        calls = [];
        stored = {};
        await syncPreferencesFromAuthority();
        await expect(call(status)).resolves.toMatchObject(connected);
        readable = 'unreachable';
        await syncPreferencesFromAuthority();
        await expect(call(status)).rejects.toThrow(refused);
        expect(calls).toEqual(['status']);
      },
      { vault },
    );
  }, 30_000);

  it('keeps a long request alive by renewing its lease, and cancels it when a renewal goes unanswered', async () => {
    jest.useFakeTimers();
    for (const answersRenewals of [true, false]) {
      let commands: string[] = [];
      let finish: () => Promise<void> = () => Promise.resolve();
      let disconnected = false;
      const port: CopilotConsumerPort = {
        projectPolicy: () => Promise.resolve('policy'),
        releasePolicy: () => undefined,
        open: (_purpose, _audience, _policy, write) =>
          Promise.resolve({
            opened: { kind: 'opened', handle: 'handle-1', generation: 1 },
            disconnect: () => {
              disconnected = true;
            },
            receive: async (encoded) => {
              const { command, requestId } = CopilotLocalRequestSchema.parse(
                JSON.parse(encoded),
              );
              const respond = (outcome: object): Promise<void> =>
                write(JSON.stringify({ kind: 'response', requestId, outcome }));
              commands.push(command.kind);
              if (command.kind === 'renew') {
                if (answersRenewals || !commands.includes('run'))
                  return respond({ kind: 'accepted' });
                return new Promise<void>(() => undefined);
              }
              const done = Promise.withResolvers<void>();
              finish = async (): Promise<void> => {
                const model = {
                  id: 'gpt-5',
                  name: 'GPT-5',
                  supportsVision: false,
                  reasoningEfforts: ['low'],
                };
                const result = { kind: 'models', models: [model] };
                await respond({ kind: 'completed', result });
                done.resolve();
              };
              return done.promise;
            },
          }),
      };
      const { signal } = new AbortController();
      const outcome = createCopilotConsumerHandle({
        port,
        account: null,
        generation: 1,
        signal,
        purpose: 'models',
        current: () => true,
        reportTurnFailure: () => undefined,
      })
        .listModels(signal)
        .then(
          (models) => models.map(({ rawModelId }) => rawModelId),
          (error: unknown): string => {
            expect(error).toMatchObject({
              name: 'CopilotConsumerUnavailableError',
              code: 'unavailable',
              message: 'Copilot runtime is unavailable.',
            });
            return 'cancelled';
          },
        );
      await jest.advanceTimersByTimeAsync(59_999);
      expect(commands).toEqual(['renew', 'run']);
      await jest.advanceTimersByTimeAsync(1);
      expect(commands).toEqual(['renew', 'run', 'renew']);
      if (answersRenewals) {
        await jest.advanceTimersByTimeAsync(60_000);
        expect(commands).toHaveLength(4);
        commands = [];
        await finish();
        await expect(outcome).resolves.toEqual(['gpt-5']);
        await jest.advanceTimersByTimeAsync(180_000);
        expect(commands).toEqual([]);
      } else {
        await jest.advanceTimersByTimeAsync(29_000);
        expect(disconnected).toBe(false);
        await jest.advanceTimersByTimeAsync(1_000);
        await expect(outcome).resolves.toBe('cancelled');
        expect(disconnected).toBe(true);
      }
    }
  });
});

describe('the AI Gateway model list', () => {
  const ORIGIN = 'https://cloud.example.test';
  const source = { serverOrigin: ORIGIN, brandApiNamespace: 'canopy' };
  const cachePath = (): string => daemonGatewayCatalogCacheFilePath(root);
  const catalog = (label: string): AiGatewayModelCatalogResponse => ({
    version: AI_GATEWAY_MODEL_CATALOG_VERSION,
    models: [
      {
        id: 'gateway-model',
        gatewayId: 'vendor/gateway-model',
        label,
        family: 'custom',
        familyLabel: 'Custom',
        recommendedHarness: 'codex',
        contextWindow: 200_000,
        supportsPromptCaching: false,
        requiresLocalHarnessSupport: false,
        showMoreOnly: false,
        supportedThinkingLevels: [],
        toolSchemaProfile: 'standard',
      },
    ],
  });
  const serve = (label: string) => (): Response =>
    new Response(JSON.stringify(catalog(label)), { headers: { etag: '"v1"' } });
  const state = (
    instance: string,
    revision: number,
    status: CoreModelGatewayCatalogState['status'],
    label?: string,
  ): CoreModelGatewayCatalogState => ({
    instance,
    source: status === 'unconfigured' ? null : source,
    revision,
    status,
    catalogRevision: label === undefined ? 0 : revision,
    catalog: label === undefined ? null : catalog(label),
  });
  const cleanup: (() => void)[] = [];
  afterEach(() => {
    for (const stop of cleanup.splice(0)) stop();
  });

  interface Service {
    route: AiGatewayCatalogDaemonRoute;
    fetches: string[];
    signals: (AbortSignal | null | undefined)[];
    respond?: () => Response | Promise<Response>;
    reachable: boolean;
  }

  function startService(baseUrl: string | null = ORIGIN): Service {
    const composed = createDaemonModelGatewayCatalog({
      dataRoot: root,
      cloud: baseUrl
        ? { baseUrl, wellKnownNamespace: 'canopy', apiNamespace: 'canopy' }
        : null,
      fetch: async (input, init) => {
        service.signals.push(init?.signal);
        service.fetches.push(input instanceof Request ? input.url : `${input}`);
        expect(init?.redirect).toBe('error');
        if (!service.respond) throw new Error('offline');
        return service.respond();
      },
    });
    cleanup.push(() => composed.peekService()?.dispose());
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
        instructions: CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
        streams: CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
      },
      handlers: composed.module.handlers,
    });
    const options = {
      caller: {
        principalId: 'local-desktop-user',
        clientInstanceId: 'electron-main:model-gateway-catalog',
        authorityId: 'daemon-authority',
        interfaceKind: 'desktop' as const,
        grants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
      },
    };
    const reach = (): void => {
      if (!service.reachable) throw new Error('daemon unreachable');
    };
    const events = standIn<
      (
        params: unknown,
        context: unknown,
        sink: { emit(item: CoreModelGatewayCatalogState): number | null },
      ) => Promise<(() => void) | undefined>
    >(composed.module.handlers.streams?.['core.model.gatewayCatalog.events']);
    const service: Service = {
      fetches: [],
      signals: [],
      reachable: true,
      route: {
        get: async (expectedSource) => {
          reach();
          return dispatcher.query(
            'core.model.gatewayCatalog.get',
            { expectedSource },
            options,
          );
        },
        retry: async (expectedSource) => {
          reach();
          return dispatcher.instruction(
            'core.model.gatewayCatalog.retry',
            { expectedSource },
            options,
          );
        },
        follow: (handlers, expectedSource) => {
          if (!service.reachable) {
            handlers.onUnavailable();
            return () => undefined;
          }
          let open = true;
          const attached = events(
            { cursor: null, expectedSource },
            {},
            {
              emit: (item) => {
                if (!open) return null;
                handlers.onItem(structuredClone(item));
                return 1;
              },
            },
          );
          void attached.then(() => handlers.onAttached());
          return () => {
            open = false;
            void attached.then((stop) => stop?.());
          };
        },
      },
    };
    return service;
  }

  function follow(
    route: AiGatewayCatalogDaemonRoute,
    apply: (label: string) => void = () => undefined,
  ): {
    main: ReturnType<typeof createAiGatewayModelCatalogFollower>;
    applied: string[];
  } {
    const applied: string[] = [];
    const main = createAiGatewayModelCatalogFollower({
      ...source,
      cacheFilePath: cachePath(),
      route,
      onCatalog: async (next) => {
        const label = next.models[0]?.label ?? '';
        applied.push(label);
        await Promise.resolve();
        apply(label);
      },
    });
    cleanup.push(() => main.dispose());
    return { main, applied };
  }

  function stream(
    current: CoreModelGatewayCatalogState,
    apply?: (label: string) => void,
  ): ReturnType<typeof follow> & {
    send: Parameters<AiGatewayCatalogDaemonRoute['follow']>[0];
  } {
    const followed: Parameters<AiGatewayCatalogDaemonRoute['follow']>[0][] = [];
    const followedBy = follow(
      {
        follow: (handlers) => {
          followed.push(handlers);
          return (): undefined => undefined;
        },
        get: () => Promise.resolve(current),
        retry: () => Promise.reject(new Error('unused')),
      },
      apply,
    );
    followedBy.main.start();
    return { ...followedBy, send: followed[0] };
  }

  async function writeCache(label: string): Promise<string> {
    const contents = JSON.stringify({
      cacheVersion: AI_GATEWAY_MODEL_CATALOG_CACHE_VERSION,
      ...source,
      fetchedAt: new Date().toISOString(),
      catalog: catalog(label),
    });
    await mkdir(dirname(cachePath()), { recursive: true });
    await writeFile(cachePath(), contents);
    return contents;
  }

  it('fetches the list, saves it for the next start and refreshes it when it expires', async () => {
    jest.useFakeTimers(fakeTimers);
    const service = startService();
    service.respond = serve('First');
    const { main, applied } = follow(service.route);
    await main.hydrate();
    expect(main.getStatus()).toBe('loading');
    main.start();
    await until(() => main.getStatus() === 'ready');
    expect(service.fetches).toEqual([
      `${ORIGIN}/api/v1/canopy/ai-gateway/models?catalogVersion=${AI_GATEWAY_MODEL_CATALOG_VERSION}`,
    ]);
    expect(JSON.parse(await readFile(cachePath(), 'utf8'))).toMatchObject({
      ...source,
      etag: '"v1"',
      catalog: catalog('First'),
    });

    const restarted = startService();
    const next = follow(restarted.route);
    await next.main.hydrate();
    expect(next.applied).toEqual(['First']);
    next.main.start();
    await settle();
    expect(next.main.getStatus()).toBe('ready');
    expect(next.applied).toEqual(['First']);
    expect(restarted.fetches).toEqual([]);

    service.respond = serve('Second');
    await jest.advanceTimersByTimeAsync(AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await until(() => applied.length === 2);
    expect(applied).toEqual(['First', 'Second']);
  });

  it('stops the last follower’s pending fetch and timer until another follower starts', async () => {
    jest.useFakeTimers(fakeTimers);
    const service = startService();
    const late = Promise.withResolvers<Response>();
    service.respond = (): Promise<Response> => late.promise;
    const { main } = follow(service.route);
    main.start();
    await until(() => service.fetches.length === 1);
    main.dispose();
    await settle();
    expect(service.signals[0]?.aborted).toBe(true);
    late.resolve(serve('Late')());
    await settle();
    await jest.advanceTimersByTimeAsync(2 * AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await settle();
    expect(service.fetches).toHaveLength(1);
    await expect(readFile(cachePath(), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    });

    service.respond = serve('Retried');
    await service.route.retry(source);
    expect(service.fetches).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(2 * AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await settle();
    expect(service.fetches).toHaveLength(2);
    const next = follow(service.route);
    next.main.start();
    await until(() => next.applied.length === 1);
    await jest.advanceTimersByTimeAsync(AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await until(() => service.fetches.length === 3);
  });

  it('shows a failure while offline or without the service, and Retry fetches once', async () => {
    const service = startService();
    service.reachable = false;
    const alone = follow(service.route);
    await alone.main.hydrate();
    alone.main.start();
    await alone.main.retry();
    expect(alone.main.getStatus()).toBe('failed');
    expect(service.fetches).toEqual([]);

    service.reachable = true;
    const { main, applied } = follow(service.route);
    main.start();
    await until(() => main.getStatus() === 'failed');
    service.respond = serve('After retry');
    await Promise.all([main.retry(), main.retry(), main.retry()]);
    await main.retry();
    expect(main.getStatus()).toBe('ready');
    expect(applied).toEqual(['After retry']);
    expect(service.fetches).toHaveLength(2);

    const { main: dropped, send } = stream(state('a', 3, 'loading'));
    send.onItem(state('a', 3, 'loading'));
    send.onUnavailable();
    expect(dropped.getStatus()).toBe('failed');
    send.onAttached();
    await until(() => dropped.getStatus() === 'loading');
  });

  it.each(['Retry', 'a minute'])(
    'installs a list it failed to install after %s, without fetching it again',
    async (after) => {
      jest.useFakeTimers(fakeTimers);
      const service = startService();
      service.respond = serve('Late');
      let failing = true;
      const { main, applied } = follow(service.route, () => {
        if (failing) throw new Error('registry busy');
      });
      main.start();
      await until(() => main.getStatus() === 'failed');
      await settle();
      failing = false;
      applied.length = 0;
      if (after === 'Retry') await main.retry();
      else await jest.advanceTimersByTimeAsync(60_000);
      await until(() => main.getStatus() === 'ready');
      expect(applied).toEqual(['Late']);
      expect(service.fetches).toHaveLength(1);
    },
  );

  it('installs only newer lists from its own server', async () => {
    const { main, applied, send } = stream(
      state('b', 2, 'ready', 'B2'),
      (label) => {
        if (label === 'A3') throw new Error('refresh failed');
      },
    );
    for (const [instance, revision, label] of [
      ['a', 2, 'A2'],
      ['a', 1, 'A1 late'],
      ['a', 3, 'A3'],
      ['a', 4, 'A2'],
      ['a', 5, 'A2'],
      ['b', 1, 'B1'],
    ] as const)
      send.onItem(state(instance, revision, 'ready', label));
    await until(() => applied.includes('B1'));
    expect(applied).toEqual(['A2', 'A3', 'A2', 'B1']);
    expect(main.getStatus()).toBe('ready');

    const elsewhere = {
      ...state('a', 1, 'ready', 'Elsewhere'),
      source: { ...source, serverOrigin: 'https://staging.example.test' },
    };
    for (const item of [elsewhere, state('b', 1, 'unconfigured')]) {
      const other = stream(item);
      other.send.onItem(item);
      await settle();
      other.send.onUnavailable();
      expect(other.applied).toEqual([]);
      expect(other.main.getStatus()).toBeUndefined();
    }
    const service = startService(null);
    const unconfigured = follow(service.route).main;
    unconfigured.start();
    await until(() => unconfigured.getStatus() === undefined);
    expect(service.fetches).toEqual([]);
  });

  it("never replaces the saved list with another server's", async () => {
    const contents = await writeCache('Local');
    const stale = startService('https://old.example.test');
    stale.respond = serve('Foreign');
    const { main, applied } = follow(stale.route);
    main.start();
    await main.retry();
    await settle();
    expect(stale.fetches).toEqual([]);
    expect(applied).toEqual([]);
    await expect(readFile(cachePath(), 'utf8')).resolves.toBe(contents);

    await rm(cachePath());
    const service = startService();
    const late = Promise.withResolvers<Response>();
    service.respond = (): Promise<Response> => late.promise;
    const refreshing = service.route.retry(source);
    await until(() => service.fetches.length > 0);
    await service.route.get({
      ...source,
      serverOrigin: 'https://new.example.test',
    });
    late.resolve(serve('Late')());
    await refreshing;
    await expect(readFile(cachePath(), 'utf8')).rejects.toThrow('ENOENT');
  });

  describe('when an older app left its background service running', () => {
    let clock = 0;
    let adopted = false;
    let leased = 0;
    beforeEach(async () => {
      jest.useFakeTimers(fakeTimers);
      clock += 5 * 60_000;
      await jest.advanceTimersByTimeAsync(clock);
      adopted = false;
      leased = 0;
      mockDaemon.connections = {
        get: (
          _caller: unknown,
          _owner: AbortSignal,
          options?: { acceptClient?: (client: object) => boolean },
        ): Promise<object> => {
          const client = {
            manifest: { has: (): boolean => adopted },
            signal: new AbortController().signal,
            query: (): Promise<object> =>
              Promise.resolve(state('cli', 1, 'ready', 'Adopted')),
            openStream: (): Promise<{
              onFrame: () => () => undefined;
              close: () => undefined;
            }> =>
              Promise.resolve({
                onFrame: () => (): undefined => undefined,
                close: () => undefined,
              }),
          };
          if (options?.acceptClient && !options.acceptClient(client))
            return Promise.reject(electronDaemonRefusal());
          leased += 1;
          return Promise.resolve({ client });
        },
      };
    });

    it.each([0, 5_000])(
      'shows the list once that service is taken over after %s ms',
      async (delay) => {
        const adoption = Promise.withResolvers<void>();
        mockAdoptOwner.mockReturnValue(adoption.promise);
        const { main, applied } = follow(gatewayCatalogDaemonRoute);
        const { length } = mockAdoptOwner.mock.calls;
        main.start();
        await until(() => mockAdoptOwner.mock.calls.length > length);
        await jest.advanceTimersByTimeAsync(delay);
        if (delay) await until(() => main.getStatus() === 'failed');
        expect(leased).toBe(0);
        adopted = true;
        adoption.resolve();
        await until(() => main.getStatus() === 'ready');
        expect(applied).toEqual(['Adopted']);
      },
    );

    it('does not keep that service alive when it cannot be taken over', async () => {
      const { main } = follow(gatewayCatalogDaemonRoute);
      main.start();
      await until(() => main.getStatus() === 'failed');
      await main.retry();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(main.getStatus()).toBe('failed');
      expect(leased).toBe(0);
    });
  });
});

registerDaemonCopilotVaultGoldenSuite();
registerCopilotServiceRepairGoldenSuite();
