// Saved model harness overrides survive a state file that can't be read
// (CAN-7094). The registered harness assignment handlers, the desktop
// assignment controller and the override store run as production code over
// the real overrides file under a temporary data root. Only IPC registration
// is captured, and one fs seam fails reads or the corrupt-file set-aside on
// demand, so the failures are deterministic and need no file permissions.
//
// CAN-9905: the daemon is the overrides file's one writer, so every change
// above is the daemon's compare-and-swap write. CAN-4706: it is also the one
// reader. Main never reads the file itself (q-69): while no daemon read has
// succeeded, main has no saved assignments, and a fresh AI Gateway or Ollama
// pin is refused before anything is saved, so a fresh chat never pins a
// default harness over a saved one. The raw
// `core.model.harnessOverrides.{get,replace}` and
// `core.model.harnessAssignments.get` operations had no client and are
// retired (Ruling 20:38 UK Dec 14 Q4).
//
// CAN-9905 (model catalog, CAN-5092): the daemon runs the assignment policy.
// Main publishes its live catalog (`core.model.catalog.hostFacts.publish`),
// takes the daemon's snapshot and sends each change as
// `core.model.harnessAssignments.set` or `.reset`; the daemon reads, applies
// the policy and compare-and-swaps the file under one queue. `store` logs the
// daemon's own file calls, and `beforeReplace` runs right before its write.
import type * as FsPromises from 'node:fs/promises';
import type * as CoreClientModule from '@canopy/core-client';
import type * as CoreRuntimeModule from '@canopy/core-runtime';
import type * as DaemonConnectionModule from '../canopy-runtime/electron-daemon-connection';
import type * as PathsModule from '../lib/paths';
import type * as OpenCodeAvailabilityModule from '../opencode/runtime-availability';
import type * as DesktopTypesModule from '@canopy/desktop-shared/types';
import type { CopilotConnectionBackend } from '../copilot/connection-proxy';
import type * as CopilotConnectionModule from '../copilot/connection';
import type {
  CopilotSelectionRepository,
  createCopilotSelectionReceipt,
} from '../copilot/selection-receipt';
import type { CopilotConnectionStatus } from '@canopy/desktop-shared/types/copilot-connection';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  IPC_CHANNELS,
  getExecutionHarnessForModel,
  initClaudeModels,
  initOllamaModels,
} from '@canopy/desktop-shared/types';
import { resetResolvedCanopyDataDirCache } from '@canopy/execution-engine/canopy-paths';
import {
  CopilotLocalRequestSchema,
  type CopilotRecipientResult,
} from '@canopy/protocol/copilot-recipient';
import type { CopilotConsumerPort } from '@canopy/desktop-shared/node/copilot/consumer-transport';
import type {
  CopilotAuthorityRecord,
  CopilotUseCompletion,
  CopilotVaultGrant,
  MigrationWireFrame,
} from '@canopy/core-runtime/node/vault';
import type { CopilotHostSelection } from '@canopy/protocol/copilot-selection';
import type { CopilotPilotState } from '../../../../../packages/core-runtime/src/node/vault/repository/copilot-pilot-state';
import type { VaultReadRepository } from '../../../../../packages/core-runtime/src/node/vault/repository/read-repository';
import type { VaultStore } from '../../../../../packages/core-runtime/src/node/vault/repository/store';
import type { StoreFolder } from '../../../../../packages/core-runtime/src/node/vault/repository/__tests__/store-fixtures';
import type * as CopilotCleanupModule from '../../../../../packages/core-runtime/src/node/vault/copilot-cleanup';
import type * as CopilotConnectionAccessModule from '../copilot/daemon-copilot-connection-access';
import type * as CopilotConnectionRouteModule from '../copilot/daemon-copilot-connection-route';
import type * as DaemonAccessModule from '../canopy-runtime/electron-daemon-access';

const mockFaults: { read?: string; rename?: string } = {};

function mockFault(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: injected`), { code });
}

jest.mock('node:fs/promises', () => {
  const actual = jest.requireActual<typeof FsPromises>('node:fs/promises');
  const isOverridesFile = (path: unknown): boolean =>
    String(path).endsWith('model-harness-overrides.json');
  return {
    __esModule: true,
    ...actual,
    readFile: (
      ...args: Parameters<typeof actual.readFile>
    ): ReturnType<typeof actual.readFile> =>
      mockFaults.read !== undefined && isOverridesFile(args[0])
        ? Promise.reject(mockFault(mockFaults.read))
        : actual.readFile(...args),
    rename: (
      ...args: Parameters<typeof actual.rename>
    ): ReturnType<typeof actual.rename> =>
      mockFaults.rename !== undefined &&
      isOverridesFile(args[0]) &&
      String(args[1]).includes('.corrupt-')
        ? Promise.reject(mockFault(mockFaults.rename))
        : actual.rename(...args),
  };
});

/** The daemon session: the wire log, and how the next call is answered. */
let mockCatalogConnections: object | undefined;
const mockDaemon: {
  wire: { name: string; params: unknown }[];
  setup: 'answer' | 'refused' | 'latched' | 'stall' | 'dropped';
  /**
   * The data root the daemon reports: main's spelling, or its real path, as
   * daemon host setup canonicalizes it.
   */
  reportedRoot: 'main' | 'canonical';
  /** How many of the next connections are refused, whatever the setup. */
  refuseNext: number;
  /** The signals of reads the daemon held without answering. */
  stalled: AbortSignal[];
  /** Runs before a change reaches the daemon (main's send). */
  beforeChange: (() => Promise<void>) | null;
  /** Runs inside the daemon, between its read and its compare-and-swap. */
  beforeReplace: (() => Promise<void>) | null;
  /** The daemon's own overrides store calls. */
  store: string[];
  /** Main's reconnect listeners (onElectronDaemonLeaseActive). */
  leaseActive: Set<() => void>;
  dispatcher: {
    query(name: string, params: unknown, options: unknown): Promise<unknown>;
    instruction(
      name: string,
      params: unknown,
      options: unknown,
    ): Promise<unknown>;
  } | null;
  grants: readonly string[];
} = {
  wire: [],
  setup: 'answer',
  reportedRoot: 'main',
  refuseNext: 0,
  stalled: [],
  beforeChange: null,
  beforeReplace: null,
  store: [],
  leaseActive: new Set(),
  dispatcher: null,
  grants: [],
};

const mockFallbacks: { consumer: string; reason: string }[] = [];

/**
 * Main's daemon preferences session (CAN-10601), when a test serves one.
 * Otherwise a preferences store finds no session, as before.
 */
let mockPreferenceSessions: object | null = null;

/** Main's own assignment policy runs (CAN-5092): none while the daemon answers. */
const mockMainPolicy = { build: 0, apply: 0 };
jest.mock('@canopy/desktop-shared/types', () => {
  const actual = jest.requireActual<typeof DesktopTypesModule>(
    '@canopy/desktop-shared/types',
  );
  const counted: Partial<typeof actual> = {
    buildModelHarnessAssignmentSnapshot: (input) => {
      mockMainPolicy.build += 1;
      return actual.buildModelHarnessAssignmentSnapshot(input);
    },
    applyModelHarnessOverrideMutation: (input) => {
      mockMainPolicy.apply += 1;
      return actual.applyModelHarnessOverrideMutation(input);
    },
  };
  // A proxy, so the catalog's live bindings stay live.
  return new Proxy(actual, {
    get: (target, key): unknown =>
      typeof key === 'string' && key in counted
        ? counted[key as keyof typeof counted]
        : Reflect.get(target, key),
  });
});

const mockListCursorModels = jest.fn(
  (): Promise<never[]> => Promise.resolve([]),
);
jest.mock('../cursor/models', () => ({
  listCursorModels: (): Promise<never[]> => mockListCursorModels(),
}));

/** Holds main's OpenCode probe open while set; records each probe. */
const mockOpenCode: { gate: Promise<void> | null; probes: number } = {
  gate: null,
  probes: 0,
};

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
    setConsumerEnabled: (): void => undefined,
    noteFallback: (consumer: string, reason: string): void => {
      mockFallbacks.push({ consumer, reason });
    },
  }),
}));

/** Main's bounded owner-credential adoption (CAN-9905 Run 4 (a)). */
const mockAdoptOwner = jest.fn<Promise<unknown>, [options?: unknown]>(() =>
  Promise.reject(new Error('not the owner')),
);
jest.mock('../canopy-runtime/electron-daemon-owner', () => ({
  getDaemonOwnerSession: (options?: unknown): Promise<unknown> =>
    mockAdoptOwner(options),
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
  async function send(
    kind: 'query' | 'instruction',
    caller: unknown,
    name: string,
    params: unknown,
  ): Promise<unknown> {
    const wired: unknown = JSON.parse(JSON.stringify(params));
    mockDaemon.wire.push({ name, params: wired });
    if (
      (name === 'core.model.harnessAssignments.set' ||
        name === 'core.model.harnessAssignments.reset') &&
      mockDaemon.beforeChange
    )
      await mockDaemon.beforeChange();
    const daemon = mockDaemon.dispatcher;
    if (!daemon) throw new Error('no daemon');
    const options = { caller };
    try {
      const result =
        kind === 'query'
          ? await daemon.query(name, wired, options)
          : await daemon.instruction(name, wired, options);
      return JSON.parse(JSON.stringify(result)) as unknown;
    } catch (error) {
      if (error instanceof CanopyOperationError)
        throw new CanopyClientError(error.payload);
      throw error;
    }
  }
  return {
    getElectronDaemonPreferenceSessions: (): object => {
      if (!mockPreferenceSessions) throw new Error('No preferences session');
      return mockPreferenceSessions;
    },
    // Each reconnect's lease: main publishes its catalog again.
    onElectronDaemonLeaseActive: (listener: () => void): (() => void) => {
      mockDaemon.leaseActive.add(listener);
      return () => mockDaemon.leaseActive.delete(listener);
    },
    getElectronDaemonFilesContext: async (): Promise<object> => ({
      authorityId: 'daemon-authority',
      canonicalDataRoot:
        mockDaemon.reportedRoot === 'canonical'
          ? await jest
              .requireActual<typeof FsPromises>('node:fs/promises')
              .realpath(getDataDir())
          : getDataDir(),
    }),
    onElectronDaemonConnectionsDisposed: (): (() => void) => (): void =>
      undefined,
    getElectronDaemonConnections: (): object =>
      mockCatalogConnections ?? {
        get: (caller: { grants: readonly string[] }): Promise<object> => {
          if (mockDaemon.setup === 'refused' || mockDaemon.refuseNext > 0) {
            mockDaemon.refuseNext = Math.max(0, mockDaemon.refuseNext - 1);
            const refused = new Error('connect refused');
            markUnreachable(refused, 'start_failed');
            return Promise.reject(refused);
          }
          mockDaemon.grants = caller.grants;
          const daemonCaller = { ...caller, authorityId: 'daemon-authority' };
          const connection = new AbortController();
          return Promise.resolve({
            client: {
              manifest: { has: (): boolean => true },
              signal: connection.signal,
              query: (
                name: string,
                params: unknown,
                options?: { signal?: AbortSignal },
              ): Promise<unknown> => {
                if (mockDaemon.setup === 'dropped') {
                  // The connection goes away after the read was sent.
                  mockDaemon.wire.push({ name, params });
                  connection.abort();
                  return Promise.reject(new Error('connection closed'));
                }
                if (mockDaemon.setup !== 'stall')
                  return send('query', daemonCaller, name, params);
                // The lease stays up but the read never answers.
                const signal = options?.signal ?? new AbortController().signal;
                mockDaemon.stalled.push(signal);
                return new Promise((_resolve, reject) => {
                  signal.addEventListener('abort', () =>
                    reject(new Error('read dropped')),
                  );
                });
              },
              instruction: async (
                name: string,
                params: unknown,
                options?: { signal?: AbortSignal },
              ): Promise<unknown> => {
                if (mockDaemon.setup === 'stall') {
                  // The lease stays up but the publish never answers.
                  const signal =
                    options?.signal ?? new AbortController().signal;
                  mockDaemon.stalled.push(signal);
                  return new Promise((_resolve, reject) => {
                    signal.addEventListener('abort', () =>
                      reject(new Error('call dropped')),
                    );
                  });
                }
                const result = await send(
                  'instruction',
                  daemonCaller,
                  name,
                  params,
                );
                if (mockDaemon.setup === 'dropped') {
                  connection.abort();
                  throw new Error('connection closed');
                }
                return result;
              },
            },
          });
        },
      },
  };
});

// The test reads and writes the file itself without the fault seam.
const { mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } =
  jest.requireActual<typeof FsPromises>('node:fs/promises');

const mockHandlers = new Map<
  string,
  (event: unknown, request: unknown) => Promise<unknown>
>();
jest.mock('../ipc/register', () => ({
  registerIpcHandler: (
    channel: string,
    handler: (event: unknown, request: unknown) => Promise<unknown>,
  ): void => {
    mockHandlers.set(channel, handler);
  },
}));

import {
  registerModelHarnessAssignmentHandlers,
  setModelHarnessAssignmentController,
} from '../ipc/model-harness-assignments';
import {
  buildModelRegistrySnapshot,
  initializeModelHarnessRegistry,
  modelHarnessAssignmentController,
  resetModelHarnessRegistryForTests,
  setModelHarnessReadRequestIntervalForTests,
  setModelHarnessReadRetryDelayForTests,
} from '../models/model-registry';
import {
  MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
  MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR,
  ModelHarnessAssignmentsRefusedBeforeSaveError,
  resolveFreshPinHarness,
} from '../models/fresh-pin-harness';
import { hasReadModelHarnessAssignments } from '../models/model-harness-read-state';
import { electronDaemonRefusal } from '../canopy-runtime/electron-daemon-connection';
import {
  DAEMON_MODEL_HARNESS_ASSIGNMENTS_PLATFORMS,
  setModelHarnessOverridesDeadlinesForTests,
} from '../models/daemon-model-harness-assignments-route';
import {
  buildModelHarnessAssignmentSnapshot,
  getModelHarnessAssignmentSnapshot,
} from '@canopy/execution-engine/model-harnesses';
import { getCurrentModelHarnessCatalog } from '@canopy/execution-engine/model-catalog';
import { createCanopyDispatcher } from '@canopy/core-runtime';
import { createCoreModelHarnessAssignmentsModule } from '@canopy/core-runtime/node/model-harnesses/assignments';
import { createModelHarnessOverrideFileStore } from '@canopy/core-runtime/node/model-harnesses/overrides';
import {
  CORE_MODEL_HARNESS_ASSIGNMENTS_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_QUERY_DEFINITIONS,
  CORE_MODEL_HARNESS_ASSIGNMENTS_STREAM_DEFINITIONS,
  CORE_MODEL_HARNESS_OVERRIDES_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_GRANT,
  WORKER_AGENT_COPILOT_CONNECTION_INSTRUCTION_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import { createWorkerAgentCopilotConnectionModule } from '../../../../../packages/core-runtime/src/node/agent/providers/copilot-connection-admission';
import { daemonModelHarnessPolicy } from '../../../../core-daemon/src/model-harness-assignments';
import {
  AI_GATEWAY_MODEL_CATALOG_CACHE_VERSION,
  AI_GATEWAY_MODEL_CATALOG_TTL_MS,
} from '@canopy/desktop-shared/node/ai-gateway-model-catalog';
import {
  AI_GATEWAY_MODEL_CATALOG_VERSION,
  type AiGatewayModelCatalogResponse,
} from '@canopy/protocol/ai-gateway-models';
import {
  CORE_MODEL_GATEWAY_CATALOG_GRANT,
  CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
  CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
  type CoreModelGatewayCatalogRetryResult,
  type CoreModelGatewayCatalogState,
} from '@canopy/protocol/canopy-core';
import type { AiGatewayCatalogStatus } from '@canopy/desktop-shared/types';
import {
  createDaemonModelGatewayCatalog,
  daemonGatewayCatalogCacheFilePath,
} from '../../../../core-daemon/src/model-gateway-catalog';
import { gatewayCatalogDaemonRoute } from '../models/daemon-model-gateway-catalog-route';
import {
  createAiGatewayModelCatalogFollower,
  type AiGatewayCatalogDaemonRoute,
} from '../ai-gateway-models/follower';

// Ollama models run on Codex by default and may be moved to Claude, so both
// are configurable with no account, gateway or runtime.
const SAVED = 'ollama-saved-model';
const EDITED = 'ollama-edited-model';
const NATIVE = 'claude-sonnet-4-6';
const SAVED_FILE = `${JSON.stringify(
  { version: 1, overrides: { [SAVED]: 'claude' } },
  null,
  2,
)}\n`;
const CORRUPT_FILE = '{"version": 1, "overrides": {';

let root = '';
let originalDataDir: string | undefined;
let originalSecureDataDir: string | undefined;

function overridesPath(): string {
  return join(root, 'model-harness-overrides.json');
}

function invoke(channel: string, request?: unknown): Promise<unknown> {
  const handler = mockHandlers.get(channel);
  if (!handler) throw new Error(`Missing ${channel} handler`);
  return handler({ sender: {} }, request);
}

function setHarness(modelId: string, harness: string): Promise<unknown> {
  return invoke(IPC_CHANNELS.harnessAssignmentsSet, { modelId, harness });
}

function resetHarness(modelId: string): Promise<unknown> {
  return invoke(IPC_CHANNELS.harnessAssignmentsReset, { modelId });
}

async function savedOverrides(): Promise<unknown> {
  const parsed: unknown = JSON.parse(await readFile(overridesPath(), 'utf8'));
  return typeof parsed === 'object' && parsed !== null && 'overrides' in parsed
    ? parsed.overrides
    : undefined;
}

type Wire = typeof mockDaemon.wire;

const PUBLISH = 'core.model.catalog.hostFacts.publish';
const SET = 'core.model.harnessAssignments.set';
const RESET = 'core.model.harnessAssignments.reset';

/** Calls the daemon as main's own session would. */
const AS_MAIN = {
  caller: {
    principalId: 'local-desktop-user',
    clientInstanceId: 'test',
    authorityId: 'daemon-authority',
    interfaceKind: 'desktop',
    grants: [CORE_MODEL_HARNESS_OVERRIDES_GRANT],
  },
};

function daemonCall(
  kind: 'query' | 'instruction',
  name: string,
  params: object = {},
): Promise<unknown> {
  const daemon = mockDaemon.dispatcher;
  if (!daemon) throw new Error('no daemon');
  return daemon[kind](name, params, AS_MAIN);
}

async function until(condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition() && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
}

/** The operation names main sent. */
function sent(wire: Wire = mockDaemon.wire): string[] {
  return wire.map(({ name }) => name);
}

/**
 * Starts a daemon over the data root: the overrides and assignments modules
 * over one store, as the daemon composes them, with the store's calls logged
 * and `beforeReplace` run right before its compare-and-swap.
 */
function bootDaemon(): void {
  const store = createModelHarnessOverrideFileStore({
    filePath: overridesPath(),
    platform: { flushDirectory: () => Promise.resolve() },
  });
  const logged: typeof store = {
    get: () => {
      mockDaemon.store.push('get');
      return store.get();
    },
    replace: async (expectedHash, overrides) => {
      mockDaemon.store.push('replace');
      // Queued at once unless a test holds it, as the daemon's store is.
      const hold = mockDaemon.beforeReplace;
      if (hold) await hold();
      return store.replace(expectedHash, overrides);
    },
  };
  const assignments = createCoreModelHarnessAssignmentsModule({
    store: logged,
    policy: daemonModelHarnessPolicy,
  });
  // CAN-9909: the daemon also admits every Copilot connection attempt
  // (`worker.agent.copilotConnection.*`), as its bundled graph composes it.
  const copilotConnection = createWorkerAgentCopilotConnectionModule();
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
        ...copilotConnection.handlers.instructions,
      },
      streams: assignments.handlers.streams,
    },
  });
}

/** Main's Copilot connection caller, as its route session presents it. */
const COPILOT_CONNECTION_CALLER = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-main:copilot-connection',
  authorityId: 'daemon-authority',
  interfaceKind: 'desktop' as const,
  grants: [WORKER_AGENT_COPILOT_CONNECTION_GRANT],
};

/** Each installed route's reset, run after the test (CAN-9909). */
const copilotConnectionRouteResets: (() => void)[] = [];

/**
 * CAN-9909 (Option A): installs main's Copilot connection route in the
 * current isolated module registry, as daemon-copilot-connection-golden-suite
 * does. Every attempt is admitted, settled or cancelled by the golden's
 * daemon dispatcher over main's daemon session, so the handlers run only
 * under a ticket the daemon issued. Call it inside `isolateModulesAsync`,
 * before the IPC module loads.
 */
async function installCopilotConnectionRoute(): Promise<void> {
  const routeModule: typeof CopilotConnectionRouteModule =
    await import('../copilot/daemon-copilot-connection-route');
  const access: typeof CopilotConnectionAccessModule =
    await import('../copilot/daemon-copilot-connection-access');
  const daemonAccess: typeof DaemonAccessModule =
    await import('../canopy-runtime/electron-daemon-access');
  const connections = daemonAccess.getElectronDaemonConnections();
  access.setCopilotConnectionDaemonRouteForTests(
    routeModule.createCopilotConnectionDaemonRoute({
      sessions: {
        run: async (_operation, call) => {
          const signal = AbortSignal.timeout(10_000);
          const session = await connections.get(
            COPILOT_CONNECTION_CALLER,
            signal,
          );
          return call(session.client, {
            metadata: {
              deadlineAt: new Date(Date.now() + 10_000).toISOString(),
            },
            signal,
          });
        },
      },
    }),
  );
  copilotConnectionRouteResets.push(() =>
    access.setCopilotConnectionDaemonRouteForTests(undefined),
  );
}

function resetCopilotConnectionRoutes(): void {
  for (const reset of copilotConnectionRouteResets.splice(0)) reset();
}

/** The Copilot connection actions main asked the daemon to admit, in order. */
function admittedActions(): string[] {
  return mockDaemon.wire.flatMap(({ name, params }): string[] => {
    if (
      name !== 'worker.agent.copilotConnection.admit' ||
      typeof params !== 'object' ||
      params === null
    )
      return [];
    const action: unknown = Reflect.get(params, 'action');
    return typeof action === 'string' ? [action] : [];
  });
}

function loadAssignments(): Promise<unknown> {
  return invoke(IPC_CHANNELS.harnessAssignmentsLoad);
}

/** The harness each listed model is assigned, as a load answered it. */
function harnessesOf(snapshot: unknown, ...modelIds: string[]): string[][] {
  const { assignments } = snapshot as {
    assignments: { modelId: string; harness: string }[];
  };
  return assignments
    .filter(({ modelId }) => modelIds.includes(modelId))
    .map(({ modelId, harness }) => [modelId, harness])
    .sort();
}

/**
 * Starts the desktop the way main does (index.ts: the registry's startup
 * read, then the controller), then a window's first load. Returns what the
 * startup and that load sent, and what the load answered or refused with;
 * the wire log starts empty for the test's own steps.
 */
async function startDesktop(): Promise<{
  wire: Wire;
  loaded: unknown;
  store: string[];
}> {
  resetModelHarnessRegistryForTests();
  await initializeModelHarnessRegistry();
  setModelHarnessAssignmentController(modelHarnessAssignmentController);
  const loaded = await loadAssignments().catch((error: unknown) => error);
  const { wire, store } = mockDaemon;
  mockDaemon.wire = [];
  mockDaemon.store = [];
  return { wire, loaded, store };
}

beforeAll(() => {
  registerModelHarnessAssignmentHandlers();
  initOllamaModels(
    [SAVED, EDITED].map((id) => ({
      id,
      rawModelId: id.replace(/^ollama-/, ''),
      label: id,
      show: { capabilities: ['completion', 'tools'] },
    })),
  );
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'harness-overrides-golden-'));
  originalDataDir = process.env.CANOPY_DATA_DIR;
  process.env.CANOPY_DATA_DIR = root;
  // An inherited secure root would win over the data root: Copilot credential
  // calls below must never reach a developer's real profile.
  originalSecureDataDir = process.env.CANOPY_SECURE_DATA_DIR;
  process.env.CANOPY_SECURE_DATA_DIR = join(root, 'secure-storage');
  resetResolvedCanopyDataDirCache();
  delete mockFaults.read;
  delete mockFaults.rename;
  // The daemon serves this data root through its own module.
  mockDaemon.wire = [];
  mockDaemon.setup = 'answer';
  mockDaemon.reportedRoot = 'main';
  mockDaemon.refuseNext = 0;
  mockDaemon.stalled = [];
  mockOpenCode.gate = null;
  mockOpenCode.probes = 0;
  mockDaemon.beforeChange = null;
  mockDaemon.beforeReplace = null;
  mockDaemon.store = [];
  mockDaemon.grants = [];
  mockFallbacks.length = 0;
  bootDaemon();
});

afterEach(async () => {
  if (originalDataDir === undefined) delete process.env.CANOPY_DATA_DIR;
  else process.env.CANOPY_DATA_DIR = originalDataDir;
  if (originalSecureDataDir === undefined)
    delete process.env.CANOPY_SECURE_DATA_DIR;
  else process.env.CANOPY_SECURE_DATA_DIR = originalSecureDataDir;
  resetResolvedCanopyDataDirCache();
  resetModelHarnessRegistryForTests();
  setModelHarnessReadRetryDelayForTests(undefined);
  setModelHarnessReadRequestIntervalForTests(undefined);
  setModelHarnessOverridesDeadlinesForTests(undefined);
  setModelHarnessAssignmentController(undefined);
  await rm(root, { recursive: true, force: true });
});

it('refuses a change while the saved overrides cannot be read, then builds on them', async () => {
  await writeFile(overridesPath(), SAVED_FILE);
  mockFaults.read = 'EIO';
  const { loaded } = await startDesktop();
  // CAN-9909: the load refuses instead of answering the defaults.
  expect(loaded).toBeInstanceOf(Error);
  expect((loaded as Error).message).toMatch(
    /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*could not be read \(EIO\)/,
  );

  await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
    /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*could not be read \(EIO\)/,
  );
  await expect(resetHarness(SAVED)).rejects.toThrow(
    /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE/,
  );
  await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(SAVED_FILE);

  // The read recovers: the next change keeps what was saved.
  delete mockFaults.read;
  await setHarness(EDITED, 'claude');
  await expect(savedOverrides()).resolves.toEqual({
    [SAVED]: 'claude',
    [EDITED]: 'claude',
  });
});

it('leaves a corrupt overrides file in place while it cannot be set aside', async () => {
  await writeFile(overridesPath(), CORRUPT_FILE);
  mockFaults.rename = 'EACCES';
  await startDesktop();

  await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
    /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*could not be set aside \(EACCES\)/,
  );
  await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(CORRUPT_FILE);

  // Once it can be set aside, a copy is kept and the change is saved.
  delete mockFaults.rename;
  await setHarness(EDITED, 'claude');
  await expect(savedOverrides()).resolves.toEqual({ [EDITED]: 'claude' });
  const copies = (await readdir(root)).filter((name) =>
    name.startsWith('model-harness-overrides.json.corrupt-'),
  );
  expect(copies).toHaveLength(1);
  await expect(readFile(join(root, copies[0] ?? ''), 'utf8')).resolves.toBe(
    CORRUPT_FILE,
  );
});

// CAN-9905: the daemon is the overrides file's one writer. Main reads the
// file at startup without writing, and every change reads the file through
// the daemon, applies main's assignment policy and has the daemon write the
// whole document only while the file still has the hash main read. The
// desktop CLI keeps its own direct writer; its write between main's read and
// the daemon's write is never lost.
describe('model harness overrides on the daemon (CAN-9905)', () => {
  const CLI_MODEL = 'ollama-cli-model';
  const cliFile = (overrides: Record<string, string>): string =>
    `${JSON.stringify({ version: 1, overrides }, null, 2)}\n`;

  beforeAll(() => {
    initOllamaModels(
      [SAVED, EDITED, CLI_MODEL].map((id) => ({
        id,
        rawModelId: id.replace(/^ollama-/, ''),
        label: id,
        show: { capabilities: ['completion', 'tools'] },
      })),
    );
  });

  it('writes through the daemon, which runs the policy, in the file format main always wrote', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    const { wire, loaded, store } = await startDesktop();
    // CAN-9909: startup reads through the daemon once and writes nothing;
    // the window's load answers from that read. CAN-5092: the read is the
    // catalog publish, answered with the daemon's snapshot.
    expect(sent(wire)).toEqual([PUBLISH]);
    expect(store).toEqual(['get']);
    expect(harnessesOf(loaded, SAVED)).toEqual([[SAVED, 'claude']]);
    await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(SAVED_FILE);

    await setHarness(EDITED, 'claude');
    expect(mockDaemon.grants).toEqual([CORE_MODEL_HARNESS_OVERRIDES_GRANT]);
    expect(mockDaemon.wire).toEqual([
      { name: SET, params: { modelId: EDITED, harness: 'claude' } },
    ]);
    // The daemon read and compare-and-swapped the file.
    expect(mockDaemon.store).toEqual(['get', 'replace']);
    await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(
      `${JSON.stringify(
        { version: 1, overrides: { [EDITED]: 'claude', [SAVED]: 'claude' } },
        null,
        2,
      )}\n`,
    );

    // A reset back to the default removes the entry; a no-op writes nothing.
    mockDaemon.wire = [];
    mockDaemon.store = [];
    await resetHarness(SAVED);
    await resetHarness(SAVED);
    expect(sent()).toEqual([RESET, RESET]);
    expect(mockDaemon.store).toEqual(['get', 'replace', 'get']);
    await expect(savedOverrides()).resolves.toEqual({ [EDITED]: 'claude' });
  });

  it("runs each of main's changes in turn, so a later change never puts back older overrides", async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    await startDesktop();

    await Promise.all([setHarness(EDITED, 'claude'), resetHarness(SAVED)]);
    // Serialized: each change reads what the one before it wrote.
    expect(sent()).toEqual([SET, RESET]);
    expect(mockDaemon.store).toEqual(['get', 'replace', 'get', 'replace']);
    await expect(savedOverrides()).resolves.toEqual({ [EDITED]: 'claude' });
    expect(harnessesOf(await loadAssignments(), SAVED, EDITED)).toEqual([
      [EDITED, 'claude'],
      [SAVED, 'codex'],
    ]);
  });

  // CAN-4706: while the daemon cannot answer, main reads nothing itself
  // (q-69): the load refuses rather than answer the defaults or the file,
  // and changes still go to the daemon only.
  it.each(['refused', 'latched'] as const)(
    'starts with the daemon %s refusing the load, reads no file, and reads through the daemon once it answers',
    async (setup) => {
      await writeFile(overridesPath(), SAVED_FILE);
      mockDaemon.setup = setup;
      const { wire, loaded } = await startDesktop();
      expect(wire).toEqual([]);
      expect(loaded).toBeInstanceOf(Error);
      expect((loaded as Error).message).toMatch(
        /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*Couldn't load your model harness settings/,
      );
      // A latched daemon was recorded when it latched.
      if (setup === 'refused') {
        expect(mockFallbacks.length).toBeGreaterThan(0);
        // A failed read sends no update that reads again: no read loop.
        const attempts = mockFallbacks.length;
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(mockFallbacks).toHaveLength(attempts);
      }
      expect(
        mockFallbacks.every(
          ({ consumer }) => consumer === 'model_harness_overrides',
        ),
      ).toBe(true);
      expect(buildModelRegistrySnapshot().harnessAssignments).toBeUndefined();
      await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
        /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE/,
      );
      expect(mockDaemon.wire).toEqual([]);

      // The daemon is back: the next load reads again.
      mockDaemon.setup = 'answer';
      expect(harnessesOf(await loadAssignments(), SAVED)).toEqual([
        [SAVED, 'claude'],
      ]);
      expect(sent()).toEqual([PUBLISH]);
      await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(SAVED_FILE);
    },
  );

  it('never lets a retried startup read land over a change', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    mockDaemon.setup = 'refused';
    await startDesktop();
    mockDaemon.setup = 'answer';

    // A load and a change both wait on one read; the change builds on it.
    await Promise.all([loadAssignments(), setHarness(EDITED, 'claude')]);
    expect(sent()).toEqual([PUBLISH, SET]);
    mockDaemon.wire = [];
    expect(harnessesOf(await loadAssignments(), SAVED, EDITED)).toEqual([
      [EDITED, 'claude'],
      [SAVED, 'claude'],
    ]);
    // The read succeeded once; later loads answer from main's copy.
    expect(mockDaemon.wire).toEqual([]);
  });

  // CAN-9909 review: a daemon that keeps its lease but never answers the
  // read must not hold the window or later changes.
  it('opens the window when the daemon never answers the startup read', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    setModelHarnessOverridesDeadlinesForTests({ readMs: 50, replaceMs: 50 });
    mockDaemon.setup = 'stall';
    const { loaded } = await startDesktop();
    // Startup and the window's load each gave up on their read and asked
    // the daemon to drop it; the load refused, reading no file (CAN-4706).
    expect(mockDaemon.stalled).toHaveLength(2);
    expect(mockDaemon.stalled.every(({ aborted }) => aborted)).toBe(true);
    expect(loaded).toBeInstanceOf(Error);
    await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
      /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE/,
    );

    // The daemon answers again: the next load reads and builds on the file.
    mockDaemon.setup = 'answer';
    expect(harnessesOf(await loadAssignments(), SAVED)).toEqual([
      [SAVED, 'claude'],
    ]);
    await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(SAVED_FILE);
  });

  it('gives up on a write the daemon never confirms without holding the next change', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    setModelHarnessOverridesDeadlinesForTests({ readMs: 1_000, replaceMs: 50 });
    await startDesktop();
    mockDaemon.beforeChange = (): Promise<void> => new Promise(() => {});
    await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
      /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*stopped before it confirmed/,
    );

    // Main's copy may be stale now: the next load reads the file again.
    mockDaemon.wire = [];
    mockDaemon.beforeChange = null;
    await loadAssignments();
    expect(sent()).toEqual([PUBLISH]);
    await setHarness(EDITED, 'claude');
    await expect(savedOverrides()).resolves.toEqual({
      [SAVED]: 'claude',
      [EDITED]: 'claude',
    });
  });

  // CAN-4706: every fresh pin in main goes through resolveFreshPinHarness
  // (CAN-10360). With the daemon down at startup main has no saved
  // assignments, so an Ollama model's fresh pin is refused at once and asks
  // for a read, never pinned to its default; a native model pins native
  // (D1 = b); a turn already saved keeps develop's per-turn routing. Once a
  // read lands, the same pin is the saved harness. A daemon that won't
  // change on a retry (latched) adds the repair step.
  it.each([
    ['refused', false],
    ['latched', true],
    ['stall', false],
    ['dropped', false],
  ] as const)(
    'refuses a fresh Ollama pin while the daemon is %s at startup, then pins the saved harness',
    async (setup, persistent) => {
      await writeFile(overridesPath(), SAVED_FILE);
      setModelHarnessOverridesDeadlinesForTests({ readMs: 50, replaceMs: 50 });
      // Main's own retry waits; only the refusal's request reads.
      setModelHarnessReadRetryDelayForTests(60_000);
      setModelHarnessReadRequestIntervalForTests(0);
      // Before any read: a catalog changed during one is published again.
      initClaudeModels([{ id: NATIVE, label: NATIVE }]);
      mockDaemon.setup = setup;
      resetModelHarnessRegistryForTests();
      await initializeModelHarnessRegistry();
      mockDaemon.wire = [];
      mockDaemon.setup = 'answer';
      // No window has loaded: the send paths ask the helper directly.
      expect(() => resolveFreshPinHarness(SAVED, { intent: 'send' })).toThrow(
        persistent
          ? MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_REPAIR
          : MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
      );
      expect(() =>
        resolveFreshPinHarness(SAVED, {
          intent: 'send',
          resolved: 'claude',
        }),
      ).toThrow(ModelHarnessAssignmentsRefusedBeforeSaveError);
      // Leave-unpinned intents and a saved turn's routing never refuse.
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
      // Read-only: the file is as it was and nothing was sent to write it.
      await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(SAVED_FILE);
      expect(sent().filter((name) => name === SET || name === RESET)).toEqual(
        [],
      );
      expect(mockDaemon.store).not.toContain('replace');
      // The daemon answers the read and the same pin is the saved harness.
      await until(hasReadModelHarnessAssignments);
      expect(resolveFreshPinHarness(SAVED, { intent: 'send' })).toBe('claude');
      expect(resolveFreshPinHarness(EDITED, { intent: 'send' })).toBe('codex');
      // The refusals asked for one read, not one each.
      expect(sent()).toEqual([PUBLISH]);
    },
  );

  // CAN-4706: a burst of refused sends reads at most once per first backoff
  // step after any read started, so refusals never flood the daemon.
  it('asks for at most one read per backoff step however many fresh pins it refuses', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    setModelHarnessReadRetryDelayForTests(60_000);
    mockDaemon.setup = 'refused';
    resetModelHarnessRegistryForTests();
    await initializeModelHarnessRegistry();
    mockDaemon.wire = [];
    mockDaemon.setup = 'answer';
    for (let send = 0; send < 20; send += 1)
      expect(() => resolveFreshPinHarness(SAVED, { intent: 'send' })).toThrow(
        MODEL_HARNESS_ASSIGNMENTS_UNAVAILABLE_FOR_SEND,
      );
    await new Promise((resolve) => setTimeout(resolve, 50));
    // Startup's read started moments ago: no refusal read yet.
    expect(sent()).toEqual([]);
    setModelHarnessReadRequestIntervalForTests(0);
    expect(() => resolveFreshPinHarness(SAVED, { intent: 'send' })).toThrow(
      ModelHarnessAssignmentsRefusedBeforeSaveError,
    );
    await until(() => sent().includes(PUBLISH));
    expect(sent()).toEqual([PUBLISH]);
  });

  // CAN-9909 review: a write the daemon did not confirm may still land. A
  // load whose re-read cannot reach the daemon refuses rather than answer
  // main's older copy (CAN-4706: main reads no file around it); the next read
  // that reaches the daemon pins the committed harness.
  it('refuses the load after a write the daemon committed unconfirmed until a re-read reaches it', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    setModelHarnessOverridesDeadlinesForTests({ readMs: 1_000, replaceMs: 50 });
    await startDesktop();
    let commit: () => void = () => undefined;
    mockDaemon.beforeChange = (): Promise<void> =>
      new Promise((resolve) => {
        commit = resolve;
      });
    await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
      /stopped before it confirmed/,
    );
    // The daemon commits the write it never confirmed, then goes away.
    mockDaemon.beforeChange = null;
    commit();
    const deadline = Date.now() + 5_000;
    while (
      !(await readFile(overridesPath(), 'utf8')).includes(EDITED) &&
      Date.now() < deadline
    )
      await new Promise((resolve) => setTimeout(resolve, 10));
    mockDaemon.setup = 'refused';
    await expect(loadAssignments()).rejects.toThrow(
      /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE/,
    );

    mockDaemon.setup = 'answer';
    expect(harnessesOf(await loadAssignments(), EDITED)).toEqual([
      [EDITED, 'claude'],
    ]);
    expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    expect(getExecutionHarnessForModel(SAVED)).toBe('claude');
  });

  // CAN-9909 review: the renderer bootstraps from model-registry:get, which
  // builds this snapshot; it is the path that must read again. CAN-4706:
  // until then windows get no assignments, never the defaults or the file.
  it('keeps the assignments out of the registry snapshot while the daemon is down, and reads through the daemon again from the snapshot', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    setModelHarnessReadRetryDelayForTests(60_000);
    mockDaemon.setup = 'refused';
    await startDesktop();
    expect(buildModelRegistrySnapshot().harnessAssignments).toBeUndefined();
    expect(hasReadModelHarnessAssignments()).toBe(false);

    mockDaemon.setup = 'answer';
    // model-registry:get reads again on its own, with no load asking.
    buildModelRegistrySnapshot();
    // Flips only once the read's snapshot is installed; polling the registry
    // snapshot instead would start reads of its own.
    await until(hasReadModelHarnessAssignments);
    expect(sent()).toEqual([PUBLISH]);
    expect(
      harnessesOf(buildModelRegistrySnapshot().harnessAssignments, SAVED),
    ).toEqual([[SAVED, 'claude']]);
  });

  // A daemon that answered with a failure is not an outage: main does not
  // read the file around it, and the defaults are not sent as the saved
  // assignments.
  it('keeps the defaults out of the registry snapshot while the daemon cannot read the file', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    mockFaults.read = 'EIO';
    await startDesktop();
    expect(buildModelRegistrySnapshot().harnessAssignments).toBeUndefined();
    expect(mockFallbacks).toEqual([]);
  });

  it('reads again on its own after a failed startup read, with no window asking', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    setModelHarnessReadRetryDelayForTests(20);
    mockDaemon.setup = 'refused';
    await startDesktop();
    mockDaemon.setup = 'answer';

    const deadline = Date.now() + 5_000;
    while (mockDaemon.wire.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 10));
    expect(sent()).toEqual([PUBLISH]);
    mockDaemon.wire = [];
    expect(harnessesOf(await loadAssignments(), SAVED)).toEqual([
      [SAVED, 'claude'],
    ]);
    expect(mockDaemon.wire).toEqual([]);
  });

  it.each(['timer', 'snapshot'])(
    'keeps the %s retry after an unconfirmed write while the read before it still discovers Cursor models',
    async (retry) => {
      await writeFile(
        overridesPath(),
        cliFile({ [SAVED]: 'claude', 'ollama-other': 'cursor' }),
      );
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate'] });
      try {
        mockDaemon.setup = 'refused';
        await startDesktop();
        mockDaemon.setup = 'answer';
        // The edit's own read takes the pre-edit copy through the daemon; its
        // Cursor discovery outlives the read's grace and the edit.
        const discovering = Promise.withResolvers<void>();
        mockListCursorModels.mockImplementationOnce(() => {
          discovering.resolve();
          return new Promise(() => {});
        });
        mockDaemon.beforeChange = (): Promise<void> => {
          // The daemon commits the write and loses the acknowledgement.
          mockDaemon.setup = 'dropped';
          return Promise.resolve();
        };
        const change = setHarness(EDITED, 'claude');
        // The read crosses real I/O before its grace timer starts.
        await discovering.promise;
        await jest.advanceTimersByTimeAsync(2_000);
        await expect(change).rejects.toThrow(/stopped before it confirmed/);
        await expect(savedOverrides()).resolves.toMatchObject({
          [EDITED]: 'claude',
        });
        mockDaemon.beforeChange = null;
        mockDaemon.setup = 'answer';
        mockDaemon.wire = [];
        await jest.advanceTimersByTimeAsync(2_000);

        if (retry === 'snapshot') buildModelRegistrySnapshot();
        await jest.advanceTimersByTimeAsync(retry === 'timer' ? 3_000 : 0);
        expect(sent()).toEqual([PUBLISH]);
        // Join the retry only after it has sent its own read.
        await initializeModelHarnessRegistry();
        expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
      } finally {
        jest.useRealTimers();
      }
    },
  );

  // CAN-9909 review: a read that waits on the OpenCode probe after taking
  // the daemon's copy must not put that copy back over a change the daemon
  // confirmed meanwhile. CAN-4706: with no file read, such a read starts
  // during a change only after a failed catalog sync made main read again.
  it('never lets a read waiting on the OpenCode probe land over a confirmed change', async () => {
    const OPENCODE = 'ollama-opencode-model';
    await writeFile(
      overridesPath(),
      cliFile({ [SAVED]: 'claude', [OPENCODE]: 'opencode' }),
    );
    setModelHarnessReadRetryDelayForTests(60_000);
    await startDesktop();

    // The change is past its read; its send to the daemon is held.
    let confirm: () => void = () => undefined;
    let replaceSent: () => void = () => undefined;
    const replacing = new Promise<void>((resolve) => {
      replaceSent = resolve;
    });
    mockDaemon.beforeChange = (): Promise<void> => {
      mockDaemon.beforeChange = null;
      replaceSent();
      return new Promise((resolve) => {
        confirm = resolve;
      });
    };
    const change = setHarness(EDITED, 'claude');
    await replacing;

    // A reconnect's catalog publish fails, so main reads again.
    mockDaemon.refuseNext = 1;
    const fallbacksBefore = mockFallbacks.length;
    for (const listener of mockDaemon.leaseActive) listener();
    await until(() => mockFallbacks.length > fallbacksBefore);

    // A window's bootstrap reads the pre-change copy through the daemon and
    // holds on the probe.
    let openProbe: () => void = () => undefined;
    mockOpenCode.gate = new Promise((resolve) => {
      openProbe = resolve;
    });
    const probesBefore = mockOpenCode.probes;
    buildModelRegistrySnapshot();
    await until(() => mockOpenCode.probes > probesBefore);
    expect(mockOpenCode.probes).toBeGreaterThan(probesBefore);

    // The daemon confirms the change, then the read finishes.
    confirm();
    await change;
    expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    openProbe();
    mockOpenCode.gate = null;
    for (let tick = 0; tick < 20; tick += 1)
      await new Promise((resolve) => setTimeout(resolve, 5));

    expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    expect(getExecutionHarnessForModel(SAVED)).toBe('claude');
    await expect(savedOverrides()).resolves.toMatchObject({
      [SAVED]: 'claude',
      [EDITED]: 'claude',
    });
  });

  it('reads and saves a file larger than any cap a read could have had', async () => {
    const many = Object.fromEntries(
      Array.from({ length: 3_000 }, (_, index) => [
        `ollama-stale-${String(index)}`,
        'claude',
      ]),
    );
    await writeFile(overridesPath(), cliFile({ ...many, [SAVED]: 'claude' }));
    await startDesktop();

    await setHarness(EDITED, 'claude');
    const saved = (await savedOverrides()) as Record<string, string>;
    expect(Object.keys(saved)).toHaveLength(3_002);
    expect(saved[EDITED]).toBe('claude');
    expect(saved['ollama-stale-2999']).toBe('claude');
  });

  it('reads again and keeps a CLI write that lands between the read and the write', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    await startDesktop();
    mockDaemon.beforeReplace = async (): Promise<void> => {
      mockDaemon.beforeReplace = null;
      await writeFile(
        overridesPath(),
        cliFile({ [CLI_MODEL]: 'claude', [SAVED]: 'claude' }),
      );
    };

    await setHarness(EDITED, 'claude');
    // The daemon read again under its queue; main sent one change.
    expect(sent()).toEqual([SET]);
    expect(mockDaemon.store).toEqual(['get', 'replace', 'get', 'replace']);
    await expect(savedOverrides()).resolves.toEqual({
      [CLI_MODEL]: 'claude',
      [EDITED]: 'claude',
      [SAVED]: 'claude',
    });
  });

  it("gives up after three lost races and leaves the other writer's file", async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    await startDesktop();
    let races = 0;
    mockDaemon.beforeReplace = async (): Promise<void> => {
      races += 1;
      await writeFile(
        overridesPath(),
        cliFile({ [CLI_MODEL]: races % 2 === 0 ? 'codex' : 'claude' }),
      );
    };

    await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
      /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*changed since they were read/,
    );
    expect(races).toBe(3);
    await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(
      cliFile({ [CLI_MODEL]: 'claude' }),
    );
  });

  it.each(['refused', 'latched'] as const)(
    'writes nothing in process when the daemon is %s',
    async (setup) => {
      await writeFile(overridesPath(), SAVED_FILE);
      await startDesktop();
      mockDaemon.setup = setup;

      await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
        /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*background service is unavailable/,
      );
      expect(mockDaemon.wire).toEqual([]);
      await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(SAVED_FILE);
    },
  );

  it('never writes over a file from a newer version', async () => {
    const newer = `${JSON.stringify({ version: 2, overrides: {} })}\n`;
    await writeFile(overridesPath(), newer);
    // A newer file loads as no overrides, as before; only a change refuses.
    const { wire, loaded } = await startDesktop();
    expect(sent(wire)).toEqual([PUBLISH]);
    expect(harnessesOf(loaded, SAVED)).toEqual([[SAVED, 'codex']]);

    await expect(setHarness(EDITED, 'claude')).rejects.toThrow(
      /MODEL_HARNESS_ASSIGNMENT_UNAVAILABLE.*version 2 is newer/,
    );
    expect(sent()).toEqual([SET]);
    expect(mockDaemon.store).not.toContain('replace');
    await expect(readFile(overridesPath(), 'utf8')).resolves.toBe(newer);
  });

  it('drops malformed entries on the next save and refuses a malformed document', async () => {
    await writeFile(
      overridesPath(),
      cliFile({ [SAVED]: 'claude', 'bad id': 'claude', [EDITED]: 'nope' }),
    );
    await startDesktop();

    await resetHarness(CLI_MODEL);
    await expect(savedOverrides()).resolves.toEqual({ [SAVED]: 'claude' });
  });

  // CAN-5092: the daemon runs the assignment policy over the catalog main
  // publishes. Its snapshot is the one main's own policy computes over that
  // catalog, and main runs none of the policy while the daemon answers.
  it("answers main's own snapshot and runs no policy in main while the daemon answers", async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    const before = { ...mockMainPolicy };
    const { wire, loaded } = await startDesktop();
    expect(sent(wire)).toEqual([PUBLISH]);
    const expected = buildModelHarnessAssignmentSnapshot({
      catalog: {
        ...getCurrentModelHarnessCatalog(),
        openCodeGatewayModels: [],
      },
      overrides: { [SAVED]: 'claude' },
    });
    expect(expected.assignments.length).toBeGreaterThan(2);
    expect((loaded as typeof expected).assignments).toEqual(
      expected.assignments,
    );

    // A fresh chat pins the new harness as soon as the change answers.
    expect(getExecutionHarnessForModel(EDITED)).toBe('codex');
    await setHarness(EDITED, 'claude');
    expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    await resetHarness(SAVED);
    expect(getExecutionHarnessForModel(SAVED)).toBe('codex');
    buildModelRegistrySnapshot();
    await loadAssignments();
    expect(mockMainPolicy).toEqual(before);
  });

  // CAN-10359: main keeps a data root reached through a symlink as given,
  // while the daemon reports its real path. The same folder reads and writes
  // through the daemon, never through main's file fallback.
  it('reads through the daemon when the data root is reached through a symlink', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    const link = `${root}-link`;
    await symlink(root, link);
    try {
      process.env.CANOPY_DATA_DIR = link;
      resetResolvedCanopyDataDirCache();
      mockDaemon.reportedRoot = 'canonical';
      const before = { ...mockMainPolicy };
      const { wire, loaded, store } = await startDesktop();
      expect(sent(wire)).toEqual([PUBLISH]);
      expect(store).toEqual(['get']);
      expect(mockFallbacks).toEqual([]);
      expect(mockMainPolicy).toEqual(before);
      expect(harnessesOf(loaded, SAVED)).toEqual([[SAVED, 'claude']]);
      expect(getExecutionHarnessForModel(SAVED)).toBe('claude');

      await setHarness(EDITED, 'claude');
      expect(sent()).toEqual([SET]);
      expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
      await expect(savedOverrides()).resolves.toEqual({
        [SAVED]: 'claude',
        [EDITED]: 'claude',
      });
    } finally {
      await rm(link, { force: true });
    }
  });

  it('refuses unknown and locked models with the codes main always answered', async () => {
    await startDesktop();
    await expect(setHarness('ollama-not-listed', 'claude')).rejects.toThrow(
      /MODEL_HARNESS_ASSIGNMENT_UNKNOWN_MODEL.*Unknown model "ollama-not-listed"/,
    );
    // An account-billed model runs only on its own harness.
    await expect(setHarness('copilot:gpt-5', 'codex')).rejects.toThrow(
      /MODEL_HARNESS_ASSIGNMENT_NOT_CONFIGURABLE.*locked to its managed harness/,
    );
    // A harness the model cannot use is the policy's own refusal.
    await expect(
      daemonCall('instruction', SET, { modelId: EDITED, harness: 'copilot' }),
    ).rejects.toMatchObject({
      payload: { code: 'core.model.harnessAssignments.invalidHarness' },
    });
    expect(mockDaemon.store).not.toContain('replace');
  });

  it('answers catalogPending until main publishes, and gets the catalog again after a daemon restart', async () => {
    await writeFile(overridesPath(), SAVED_FILE);
    // A daemon no host has published to has no catalog yet.
    await expect(
      daemonCall('instruction', SET, { modelId: EDITED, harness: 'claude' }),
    ).rejects.toMatchObject({
      payload: { code: 'core.model.harnessAssignments.catalogPending' },
    });
    const { loaded } = await startDesktop();
    const { revision } = loaded as { revision: number };

    // The daemon restarts: main's lease is active again on the new daemon,
    // and main publishes its catalog again; revisions keep rising.
    bootDaemon();
    for (const listener of mockDaemon.leaseActive) listener();
    await until(() => sent().includes(PUBLISH));
    expect(sent()).toEqual([PUBLISH]);
    // Main follows the snapshot the daemon answered the publish with.
    await until(() => getModelHarnessAssignmentSnapshot().revision > revision);
    const state = {
      snapshot: { revision: getModelHarnessAssignmentSnapshot().revision },
    };
    expect(state.snapshot.revision).toBeGreaterThan(revision);

    // A restart main has not noticed yet: the change publishes first.
    bootDaemon();
    mockDaemon.wire = [];
    await setHarness(EDITED, 'claude');
    expect(sent()).toEqual([SET, PUBLISH, SET]);
    expect(getExecutionHarnessForModel(EDITED)).toBe('claude');
    expect(getModelHarnessAssignmentSnapshot().revision).toBeGreaterThan(
      state.snapshot.revision,
    );

    // The same host's older publish never replaces a newer catalog.
    const { params } = mockDaemon.wire[1] as {
      params: { epoch: number; catalog: object };
    };
    const newer = (await daemonCall('instruction', PUBLISH, {
      ...params,
      epoch: params.epoch + 5,
      catalog: { ...params.catalog, ollamaModels: [] },
    })) as { epoch: number };
    const older = (await daemonCall('instruction', PUBLISH, params)) as {
      epoch: number;
      snapshot: { assignments: { modelId: string }[] };
    };
    expect(older.epoch).toBe(newer.epoch);
    expect(
      older.snapshot.assignments.map(({ modelId }) => modelId),
    ).not.toContain(EDITED);
  });

  it('routes every assignment operation on macOS, Linux and Windows', () => {
    expect(DAEMON_MODEL_HARNESS_ASSIGNMENTS_PLATFORMS).toEqual({
      darwin: true,
      linux: true,
      win32: true,
    });
  });
});

// CAN-9459: Copilot's connection reads no longer assert the retired Copilot
// harness flag. The registered `copilot-connection:account` and `:models`
// handlers run as production code, in an isolated registry with only
// the Copilot connection service, the owning window lookup and the model
// broadcasts replaced: each reaches its service read for the owning window,
// and a sender with no window is still refused. CAN-9909: each read runs
// under a ticket the golden's daemon admitted for that window and action.
describe('Copilot connection reads (CAN-9459)', () => {
  const ACCOUNT = { host: 'github.com', login: 'person' };
  const MODELS = [{ id: 'copilot-gpt', label: 'GPT' }];

  afterEach(resetCopilotConnectionRoutes);

  /** A renderer sender whose window exists unless `windowless`. */
  function sender(windowless = false): {
    readonly sender: EventEmitter & {
      id: number;
      mainFrame: object;
      isDestroyed: () => boolean;
      windowless: boolean;
    };
    readonly senderFrame: object;
  } {
    const mainFrame = {};
    const contents = Object.assign(new EventEmitter(), {
      id: 1,
      mainFrame,
      isDestroyed: (): boolean => false,
      windowless,
    });
    return { sender: contents, senderFrame: mainFrame };
  }

  it('reads the account and models with no harness flag gate', async () => {
    const reads: string[] = [];
    let published = 0;
    async function exercise({
      account,
      models,
    }: {
      account: string;
      models: string;
    }): Promise<void> {
      expect([account, models]).toEqual([
        IPC_CHANNELS.copilotConnectionAccount,
        IPC_CHANNELS.copilotConnectionModels,
      ]);
      const call = (channel: string, event: unknown): Promise<unknown> => {
        // The file's IPC registration capture records these handlers too.
        const handler = mockHandlers.get(channel);
        if (!handler) throw new Error(`Missing ${channel} handler`);
        return handler(event, undefined);
      };

      await expect(call(account, sender())).resolves.toEqual(ACCOUNT);
      await expect(call(models, sender())).resolves.toEqual(MODELS);
      expect(reads).toEqual(['account', 'models']);
      // A model list refreshes the model registry for every window.
      expect(published).toBe(1);
      // CAN-9909: the daemon admitted each read before it ran.
      expect(admittedActions()).toEqual(['account', 'models']);

      // The owning-window check stays: a sender with no window reads nothing,
      // and asks the daemon for nothing.
      await expect(call(account, sender(true))).rejects.toThrow(
        'Copilot setup window is unavailable.',
      );
      expect(reads).toEqual(['account', 'models']);
      expect(admittedActions()).toEqual(['account', 'models']);
    }

    try {
      await jest.isolateModulesAsync(async () => {
        jest.doMock('electron', () => ({
          BrowserWindow: {
            fromWebContents: (contents: {
              windowless?: boolean;
            }): object | null => (contents.windowless === true ? null : {}),
          },
        }));
        jest.doMock('../lib/web-contents-send', () => ({
          sendToWebContents: (): boolean => true,
        }));
        jest.doMock('../models/model-registry', () => ({
          broadcastModelRegistryUpdated: (): void => {
            published += 1;
          },
        }));
        jest.doMock('../remote-projection/agent-catalog-compatibility', () => ({
          notifyModelCatalogChanged: (): Promise<void> => Promise.resolve(),
        }));
        jest.doMock('../copilot/connection', () => ({
          COPILOT_SETUP_TIMEOUT_MS: 60_000,
          readCopilotAccount: (): Promise<unknown> => {
            reads.push('account');
            return Promise.resolve(ACCOUNT);
          },
          listCopilotModels: (): Promise<unknown> => {
            reads.push('models');
            return Promise.resolve(MODELS);
          },
        }));
        await installCopilotConnectionRoute();
        const shared = await import('@canopy/desktop-shared/types');
        const { registerCopilotConnectionHandlers } =
          await import('../ipc/copilot-connection');
        registerCopilotConnectionHandlers();
        // The handlers load the service on each call, so they run while the
        // replacements are in place.
        await exercise({
          account: shared.IPC_CHANNELS.copilotConnectionAccount,
          models: shared.IPC_CHANNELS.copilotConnectionModels,
        });
      });
    } finally {
      for (const name of [
        'electron',
        '../lib/web-contents-send',
        '../models/model-registry',
        '../remote-projection/agent-catalog-compatibility',
        '../copilot/connection',
      ])
        jest.dontMock(name);
    }
  });

  // CAN-7884: a connect that GitHub declined crosses IPC as its own code and
  // copy, not the generic defect, and a cancelled one as a cancellation.
  it('rejects a declined or cancelled connect with its own outcome', async () => {
    try {
      await jest.isolateModulesAsync(async () => {
        const { copilotSignInDeclinedError } =
          await import('@canopy/desktop-shared/node/copilot/setup-flow');
        const { CopilotSetupCancelledError } =
          await import('../copilot/service-errors');
        const outcomes: Error[] = [
          copilotSignInDeclinedError(),
          new CopilotSetupCancelledError(),
        ];
        jest.doMock('electron', () => ({
          BrowserWindow: { fromWebContents: (): object => ({}) },
        }));
        jest.doMock('../lib/web-contents-send', () => ({
          sendToWebContents: (): boolean => true,
        }));
        jest.doMock('../models/model-registry', () => ({
          broadcastModelRegistryUpdated: (): void => undefined,
        }));
        jest.doMock('../remote-projection/agent-catalog-compatibility', () => ({
          notifyModelCatalogChanged: (): Promise<void> => Promise.resolve(),
        }));
        // Stable builds, which show catalog copy instead of the message.
        jest.doMock('../ipc/app-error-policy', () => ({
          ipcShowsRawErrorDetail: (): boolean => false,
        }));
        jest.doMock('../copilot/connection', () => ({
          COPILOT_SETUP_TIMEOUT_MS: 60_000,
          connectCopilot: (): Promise<never> =>
            Promise.reject(outcomes.shift() ?? new Error('unexpected call')),
          listCopilotModels: (): Promise<unknown[]> => Promise.resolve([]),
        }));
        await installCopilotConnectionRoute();
        const shared = await import('@canopy/desktop-shared/types');
        const { toIpcRejection } = await import('../ipc/app-error-rejection');
        const { registerCopilotConnectionHandlers } =
          await import('../ipc/copilot-connection');
        registerCopilotConnectionHandlers();
        const connect = mockHandlers.get(
          shared.IPC_CHANNELS.copilotConnectionConnect,
        );
        if (!connect) throw new Error('Missing copilot-connection:connect');
        const crossing = async (): Promise<unknown> => {
          const thrown = await connect(sender(), undefined).then(
            () => new Error('connected'),
            (error: unknown) => error,
          );
          return JSON.parse(
            toIpcRejection(IPC_CHANNELS.copilotConnectionConnect, thrown)
              .message,
          );
        };

        await expect(crossing()).resolves.toMatchObject({
          appError: {
            code: 'external.sign_in_declined',
            kind: 'external',
            copy: { title: 'Sign-in was declined.' },
          },
          legacy:
            'Error: Sign-in was declined. Connect again and approve access to continue.',
        });
        const cancelled = await crossing();
        expect(cancelled).toMatchObject({
          legacy: 'AbortError: Copilot setup was cancelled.',
        });
        expect(cancelled).not.toHaveProperty('appError');
      });
    } finally {
      for (const name of [
        'electron',
        '../lib/web-contents-send',
        '../models/model-registry',
        '../remote-projection/agent-catalog-compatibility',
        '../ipc/app-error-policy',
        '../copilot/connection',
      ])
        jest.dontMock(name);
    }
  });
});

// CAN-9909: core-daemon owns the AI Gateway model catalog refresh and is the
// desktop's one writer of the cache. Main's catalog follower runs here
// against the daemon's own module (`core.model.gatewayCatalog.*`) behind a
// JSON wire, over a real cache file in a temporary data root; only the
// network fetch is faked. Main reads the cache once, never fetches, never
// writes, and keeps no timer of its own.
describe('the AI Gateway model catalog on core-daemon (CAN-9909)', () => {
  const ORIGIN = 'https://cloud.example.test';
  const NAMESPACE = 'canopy';

  function catalog(label: string): AiGatewayModelCatalogResponse {
    return {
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
    };
  }

  function cacheFile(
    body: AiGatewayModelCatalogResponse,
    fetchedAt: string,
  ): string {
    return `${JSON.stringify({
      cacheVersion: AI_GATEWAY_MODEL_CATALOG_CACHE_VERSION,
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      fetchedAt,
      catalog: body,
    })}\n`;
  }

  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

  /** Yields to queued callbacks and file I/O until `check` holds. */
  async function until(check: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 20_000; i += 1) {
      if (check()) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  /** A few turns of the loop, for asserting that nothing more happens. */
  async function settle(): Promise<void> {
    for (let i = 0; i < 50; i += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
  }

  interface Daemon {
    route: AiGatewayCatalogDaemonRoute;
    fetches: string[];
    /** Each fetch's abort signal, in order. */
    signals: AbortSignal[];
    gets: number;
    answered: number;
    retries: number;
    respond: (() => Response | Promise<Response>) | null;
    reachable: boolean;
    dispose(): void;
  }

  /** The daemon's real module behind a JSON wire, as main's route sends. */
  function startDaemon(
    catalogRoot: string,
    cloud = true,
    baseUrl = ORIGIN,
  ): Daemon {
    const daemon: Daemon = {
      fetches: [],
      signals: [],
      gets: 0,
      answered: 0,
      retries: 0,
      respond: null,
      reachable: true,
      route: undefined as unknown as AiGatewayCatalogDaemonRoute,
      dispose: () => undefined,
    };
    const composed = createDaemonModelGatewayCatalog({
      dataRoot: catalogRoot,
      cloud: cloud
        ? {
            baseUrl,
            wellKnownNamespace: NAMESPACE,
            apiNamespace: NAMESPACE,
          }
        : null,
      fetch: (
        input: string | URL | Request,
        init?: RequestInit,
      ): Promise<Response> => {
        daemon.fetches.push(
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        );
        // The daemon never follows a redirect off the configured server.
        expect(init?.redirect).toBe('error');
        if (init?.signal) daemon.signals.push(init.signal);
        if (!daemon.respond) return Promise.reject(new Error('offline'));
        return Promise.resolve(daemon.respond());
      },
    });
    const dispatcher = createCanopyDispatcher({
      profile: 'core',
      definitions: {
        queries: CORE_MODEL_GATEWAY_CATALOG_QUERY_DEFINITIONS,
        instructions: CORE_MODEL_GATEWAY_CATALOG_INSTRUCTION_DEFINITIONS,
        streams: CORE_MODEL_GATEWAY_CATALOG_STREAM_DEFINITIONS,
      },
      handlers: composed.module.handlers,
    });
    const caller = {
      principalId: 'local-desktop-user',
      clientInstanceId: 'electron-main:model-gateway-catalog',
      authorityId: 'daemon-authority',
      interfaceKind: 'desktop' as const,
      grants: [CORE_MODEL_GATEWAY_CATALOG_GRANT],
    };
    const unreachable = (): Error => new Error('daemon unreachable');
    const streams = composed.module.handlers.streams;
    const events = streams?.['core.model.gatewayCatalog.events'];
    daemon.route = {
      get: async (expectedSource): Promise<CoreModelGatewayCatalogState> => {
        if (!daemon.reachable) throw unreachable();
        daemon.gets += 1;
        const answer = wire(
          await dispatcher.query(
            'core.model.gatewayCatalog.get',
            { expectedSource },
            { caller },
          ),
        );
        daemon.answered += 1;
        return answer;
      },
      retry: async (
        expectedSource,
      ): Promise<CoreModelGatewayCatalogRetryResult> => {
        if (!daemon.reachable) throw unreachable();
        daemon.retries += 1;
        const answer = wire(
          await dispatcher.instruction(
            'core.model.gatewayCatalog.retry',
            { expectedSource },
            { caller },
          ),
        );
        // A Retry's answer never carries the catalog back.
        expect(answer).not.toHaveProperty('catalog');
        return answer;
      },
      follow: (handlers, expectedSource) => {
        if (!daemon.reachable || !events) {
          handlers.onUnavailable();
          return (): void => undefined;
        }
        let open = true;
        let close: (() => void) | void;
        void (
          events as (
            params: unknown,
            context: unknown,
            sink: { emit(item: unknown): number | null },
          ) => Promise<(() => void) | void>
        )(
          { cursor: null, expectedSource },
          {},
          {
            emit: (item) => {
              if (!open) return null;
              handlers.onItem(wire(item as CoreModelGatewayCatalogState));
              return 1;
            },
          },
        ).then((stop) => {
          close = stop;
          handlers.onAttached();
        });
        return (): void => {
          open = false;
          if (close) close();
        };
      },
    };
    daemon.dispose = (): void => {
      composed.peekService()?.dispose();
    };
    return daemon;
  }

  /** A route the test drives by hand: stream items, drops and snapshots. */
  function manualRoute(snapshot: () => CoreModelGatewayCatalogState): {
    route: AiGatewayCatalogDaemonRoute;
    handlers: () => Parameters<AiGatewayCatalogDaemonRoute['follow']>[0];
  } {
    let followed: Parameters<AiGatewayCatalogDaemonRoute['follow']>[0] | null =
      null;
    return {
      route: {
        follow: (handlers) => {
          followed = handlers;
          return (): void => undefined;
        },
        get: () => Promise.resolve(snapshot()),
        retry: () => Promise.reject(new Error('unused')),
      },
      handlers: () => {
        if (!followed) throw new Error('not following');
        return followed;
      },
    };
  }

  function state(
    instance: string,
    revision: number,
    status: CoreModelGatewayCatalogState['status'],
    label: string | null,
  ): CoreModelGatewayCatalogState {
    return {
      instance,
      source:
        status === 'unconfigured'
          ? null
          : { serverOrigin: ORIGIN, brandApiNamespace: NAMESPACE },
      revision,
      status,
      catalogRevision: label === null ? 0 : revision,
      catalog: label === null ? null : catalog(label),
    };
  }

  const labels = (applied: AiGatewayModelCatalogResponse[]): unknown[] =>
    applied.map((entry) => entry.models[0]?.label);

  let catalogRoot = '';
  let daemons: Daemon[] = [];

  beforeEach(async () => {
    catalogRoot = await mkdtemp(join(tmpdir(), 'aigw-catalog-follower-'));
    daemons = [];
  });

  afterEach(async () => {
    for (const daemon of daemons) daemon.dispose();
    jest.useRealTimers();
    await rm(catalogRoot, { recursive: true, force: true });
  });

  function follower(
    daemon: Daemon,
    applied: AiGatewayModelCatalogResponse[],
    statuses: (AiGatewayCatalogStatus | undefined)[],
    onCatalog?: (next: AiGatewayModelCatalogResponse) => void,
  ): ReturnType<typeof createAiGatewayModelCatalogFollower> {
    daemons.push(daemon);
    return createAiGatewayModelCatalogFollower({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      cacheFilePath: daemonGatewayCatalogCacheFilePath(catalogRoot),
      route: daemon.route,
      onCatalog: (next) => {
        onCatalog?.(next);
        applied.push(next);
      },
      onStatus: (status) => statuses.push(status),
    });
  }

  it('main applies the catalog the daemon fetched and wrote, and fetches nothing itself', async () => {
    const daemon = startDaemon(catalogRoot);
    const body = catalog('From the daemon');
    daemon.respond = (): Response =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { etag: '"v1"' },
      });
    const applied: AiGatewayModelCatalogResponse[] = [];
    const statuses: (AiGatewayCatalogStatus | undefined)[] = [];
    const main = follower(daemon, applied, statuses);

    await main.hydrate();
    expect(applied).toEqual([]);
    expect(main.getStatus()).toBe('loading');

    main.start();
    await until(() => main.getStatus() === 'ready', 'the catalog');

    expect(daemon.fetches).toEqual([
      `${ORIGIN}/api/v1/${NAMESPACE}/ai-gateway/models?catalogVersion=${AI_GATEWAY_MODEL_CATALOG_VERSION}`,
    ]);
    expect(applied).toEqual([body]);
    expect(statuses).toEqual(['ready']);
    // The daemon wrote the shared cache main and the CLI read.
    const written: unknown = JSON.parse(
      await readFile(daemonGatewayCatalogCacheFilePath(catalogRoot), 'utf8'),
    );
    expect(written).toMatchObject({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      etag: '"v1"',
      catalog: body,
    });
    main.dispose();
  });

  it('main hydrates from the cache once without a write, and neither re-applies it nor fetches while it is fresh', async () => {
    const body = catalog('Cached');
    const file = daemonGatewayCatalogCacheFilePath(catalogRoot);
    await mkdir(join(catalogRoot, '.cache', 'model-catalog'), {
      recursive: true,
    });
    const bytes = cacheFile(body, new Date().toISOString());
    await writeFile(file, bytes);
    const daemon = startDaemon(catalogRoot);
    const applied: AiGatewayModelCatalogResponse[] = [];
    const statuses: (AiGatewayCatalogStatus | undefined)[] = [];
    const main = follower(daemon, applied, statuses);

    await main.hydrate();
    expect(applied).toEqual([body]);
    expect(main.getStatus()).toBe('ready');

    main.start();
    // The daemon answered with the catalog it read from the same file; the
    // follower applies a snapshot in microtasks, which settle() outlasts.
    await until(() => daemon.answered === 1, "the daemon's snapshot");
    await settle();
    // The daemon served the same fresh file: no fetch, no rewrite, and main
    // does not apply (or broadcast) the same catalog a second time.
    expect(daemon.fetches).toEqual([]);
    await expect(readFile(file, 'utf8')).resolves.toBe(bytes);
    expect(applied).toEqual([body]);
    expect(statuses).toEqual(['ready']);
    main.dispose();
  });

  it('a failed daemon fetch reads as failed, and Retry asks the daemon to fetch again, once for a burst', async () => {
    const daemon = startDaemon(catalogRoot);
    const applied: AiGatewayModelCatalogResponse[] = [];
    const statuses: (AiGatewayCatalogStatus | undefined)[] = [];
    const main = follower(daemon, applied, statuses);
    await main.hydrate();
    main.start();
    await until(() => main.getStatus() === 'failed', 'the failure');
    expect(daemon.fetches).toHaveLength(1);

    const body = catalog('After retry');
    daemon.respond = (): Response =>
      new Response(JSON.stringify(body), { status: 200 });
    await Promise.all([main.retry(), main.retry(), main.retry()]);
    expect(daemon.retries).toBe(1);
    expect(daemon.fetches).toHaveLength(2);
    expect(applied).toEqual([body]);
    expect(main.getStatus()).toBe('ready');
    expect(statuses).toEqual(['failed', 'loading', 'ready']);

    // A loaded catalog keeps its TTL: Retry sends nothing more.
    await main.retry();
    expect(daemon.retries).toBe(1);
    expect(daemon.fetches).toHaveLength(2);
    main.dispose();
  });

  it('a catalog main failed to apply is applied again by Retry, with no new fetch', async () => {
    const daemon = startDaemon(catalogRoot);
    const body = catalog('Applied late');
    daemon.respond = (): Response =>
      new Response(JSON.stringify(body), { status: 200 });
    const applied: AiGatewayModelCatalogResponse[] = [];
    const statuses: (AiGatewayCatalogStatus | undefined)[] = [];
    let failing = true;
    const main = follower(daemon, applied, statuses, () => {
      if (failing) throw new Error('registry busy');
    });
    await main.hydrate();
    main.start();
    await until(() => main.getStatus() === 'failed', 'the failed apply');
    await settle();
    expect(applied).toEqual([]);
    failing = false;

    await main.retry();
    expect(applied).toEqual([body]);
    expect(main.getStatus()).toBe('ready');
    expect(daemon.fetches).toHaveLength(1);
    expect(daemon.retries).toBe(0);
    main.dispose();
  });

  it('with the daemon unreachable main shows failed and never refreshes in process', async () => {
    const daemon = startDaemon(catalogRoot);
    daemon.reachable = false;
    const applied: AiGatewayModelCatalogResponse[] = [];
    const statuses: (AiGatewayCatalogStatus | undefined)[] = [];
    const main = follower(daemon, applied, statuses);

    await main.hydrate();
    main.start();
    await main.retry();
    await settle();

    expect(main.getStatus()).toBe('failed');
    expect(daemon.fetches).toEqual([]);
    await expect(
      readFile(daemonGatewayCatalogCacheFilePath(catalogRoot), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    main.dispose();
  });

  it('a reattach resyncs a failure main showed while the stream was down', async () => {
    const current = state('a', 3, 'loading', null);
    const manual = manualRoute(() => current);
    const main = createAiGatewayModelCatalogFollower({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      cacheFilePath: daemonGatewayCatalogCacheFilePath(catalogRoot),
      route: manual.route,
      onCatalog: () => undefined,
    });
    main.start();
    manual.handlers().onItem(current);
    await settle();
    expect(main.getStatus()).toBe('loading');

    manual.handlers().onUnavailable();
    expect(main.getStatus()).toBe('failed');
    // The daemon is still loading at the same revision; the reattach's
    // snapshot puts that back instead of leaving a stale failure.
    manual.handlers().onAttached();
    await until(() => main.getStatus() === 'loading', 'the resync');
    main.dispose();
  });

  it('a build with no Cloud endpoint shows no status, fetches nothing, and a dropped stream never turns it into a failure', async () => {
    const daemon = startDaemon(catalogRoot, false);
    const applied: AiGatewayModelCatalogResponse[] = [];
    const statuses: (AiGatewayCatalogStatus | undefined)[] = [];
    const main = follower(daemon, applied, statuses);
    await main.hydrate();
    main.start();
    await until(() => main.getStatus() === undefined, 'no status');
    expect(daemon.fetches).toEqual([]);

    const manual = manualRoute(() => state('b', 1, 'unconfigured', null));
    const unconfigured = createAiGatewayModelCatalogFollower({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      cacheFilePath: daemonGatewayCatalogCacheFilePath(catalogRoot),
      route: manual.route,
      onCatalog: () => undefined,
    });
    unconfigured.start();
    manual.handlers().onItem(state('b', 1, 'unconfigured', null));
    await settle();
    manual.handlers().onUnavailable();
    expect(unconfigured.getStatus()).toBeUndefined();
    main.dispose();
    unconfigured.dispose();
  });

  // CAN-9905 Run 4 (b): the refresh lives only while main follows. Desktop
  // quitting (or stopping) closes its stream, which must cancel the daemon's
  // in-flight fetch and its timers, so a daemon another client keeps alive
  // never contacts a previous origin or rewrites the shared cache.
  it('closing the last catalog stream aborts the daemon fetch and stops its timers, and a new follower resumes', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const daemon = startDaemon(catalogRoot);
    const late = Promise.withResolvers<Response>();
    daemon.respond = (): Promise<Response> => late.promise;
    const main = follower(daemon, [], []);
    main.start();
    await until(() => daemon.fetches.length === 1, 'the first fetch');

    main.dispose();
    await settle();
    expect(daemon.signals[0]?.aborted).toBe(true);
    late.resolve(new Response(JSON.stringify(catalog('Late'))));
    await settle();
    await jest.advanceTimersByTimeAsync(2 * AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await settle();
    expect(daemon.fetches).toHaveLength(1);
    await expect(
      readFile(daemonGatewayCatalogCacheFilePath(catalogRoot), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });

    // A Retry with no stream open fetches once and leaves no timer behind.
    daemon.respond = (): Response =>
      new Response(JSON.stringify(catalog('Retried')));
    await daemon.route.retry({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
    });
    expect(daemon.fetches).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(2 * AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await settle();
    expect(daemon.fetches).toHaveLength(2);

    // The next Desktop follows again, and the daemon refreshes for it.
    const applied: AiGatewayModelCatalogResponse[] = [];
    const next = follower(daemon, applied, []);
    next.start();
    await until(() => applied.length === 1, 'the next catalog');
    await jest.advanceTimersByTimeAsync(AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await until(() => daemon.fetches.length === 3, 'the TTL refresh');
    next.dispose();
  });

  it('the daemon re-fetches on its own TTL timer and main applies the refresh', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const daemon = startDaemon(catalogRoot);
    let label = 'First';
    daemon.respond = (): Response =>
      new Response(JSON.stringify(catalog(label)), { status: 200 });
    const applied: AiGatewayModelCatalogResponse[] = [];
    const main = follower(daemon, applied, []);
    await main.hydrate();
    main.start();
    await until(() => applied.length === 1, 'the first catalog');
    expect(labels(applied)).toEqual(['First']);

    label = 'Second';
    jest.advanceTimersByTime(AI_GATEWAY_MODEL_CATALOG_TTL_MS);
    await until(() => applied.length === 2, 'the refresh');
    expect(daemon.fetches).toHaveLength(2);
    expect(labels(applied)).toEqual(['First', 'Second']);
    main.dispose();
  });

  it('a catalog main failed to apply is applied again on its own after a minute, with no fetch', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const daemon = startDaemon(catalogRoot);
    const body = catalog('Re-applied');
    daemon.respond = (): Response =>
      new Response(JSON.stringify(body), { status: 200 });
    const applied: AiGatewayModelCatalogResponse[] = [];
    let failing = true;
    const main = follower(daemon, applied, [], () => {
      if (failing) throw new Error('registry busy');
    });
    await main.hydrate();
    main.start();
    await until(() => main.getStatus() === 'failed', 'the failed apply');
    await settle();
    failing = false;
    expect(applied).toEqual([]);

    jest.advanceTimersByTime(60_000);
    await until(() => main.getStatus() === 'ready', 'the re-apply');
    expect(applied).toEqual([body]);
    expect(daemon.fetches).toHaveLength(1);
    expect(daemon.retries).toBe(0);
    main.dispose();
  });

  it('reinstalls A after B changed the registry but failed to finish applying', async () => {
    const manual = manualRoute(() => state('a', 0, 'loading', null));
    const applied: AiGatewayModelCatalogResponse[] = [];
    const main = createAiGatewayModelCatalogFollower({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      route: manual.route,
      onCatalog: (next) => {
        applied.push(next);
        if (next.models[0]?.label === 'B')
          return Promise.reject(new Error('refresh failed'));
        return Promise.resolve();
      },
    });
    main.start();
    for (const [index, label] of ['A', 'B', 'A', 'A'].entries()) {
      manual.handlers().onItem(state('a', index + 1, 'ready', label));
    }
    await settle();
    main.dispose();
    expect(labels(applied)).toEqual(['A', 'B', 'A']);
  });

  it('a stale daemon origin cannot start a fetch or replace the shared cache through events, get or Retry', async () => {
    const daemon = startDaemon(catalogRoot, true, 'https://old.example.test');
    daemon.respond = (): Response =>
      new Response(JSON.stringify(catalog('Foreign')));
    const file = daemonGatewayCatalogCacheFilePath(catalogRoot);
    const original = cacheFile(catalog('Local'), new Date().toISOString());
    await mkdir(join(catalogRoot, '.cache', 'model-catalog'), {
      recursive: true,
    });
    await writeFile(file, original);
    const applied: AiGatewayModelCatalogResponse[] = [];
    const main = follower(daemon, applied, []);
    main.start();
    await until(() => daemon.gets > 0, 'the first snapshot');
    await main.retry();
    await settle();
    main.dispose();
    expect(daemon.fetches).toEqual([]);
    expect(daemon.answered).toBeGreaterThan(0);
    expect(daemon.retries).toBe(1);
    expect(applied).toEqual([]);
    expect(await readFile(file, 'utf8')).toBe(original);
  });

  it('a change of source cancels a previous refresh even if its response arrives late', async () => {
    const daemon = startDaemon(catalogRoot);
    daemons.push(daemon);
    const response = Promise.withResolvers<Response>();
    daemon.respond = (): Promise<Response> => response.promise;
    const previous = daemon.route.retry({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
    });
    await until(() => daemon.fetches.length > 0, 'the previous refresh');
    await daemon.route.get({
      serverOrigin: 'https://new.example.test',
      brandApiNamespace: NAMESPACE,
    });
    response.resolve(new Response(JSON.stringify(catalog('Late'))));
    await previous;
    await expect(
      readFile(daemonGatewayCatalogCacheFilePath(catalogRoot), 'utf8'),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });

  // CAN-9905 Run 4 (a): a daemon this app did not spawn (a CLI-started one
  // the workspace-records lease keeps alive) offers the catalog only to the
  // launching desktop's proven peer. Main adopts its owner credential once,
  // bounded, and a fresh handshake then proves the peer. Until then nothing
  // is leased, so the CLI daemon's idle grace is never reset by a probe.
  function surviving(): {
    adopted: boolean;
    gets: { reprobe: boolean }[];
    leased: number;
    release: () => void;
  } {
    const daemon = {
      adopted: false,
      gets: [] as { reprobe: boolean }[],
      leased: 0,
      release: (): void => {
        mockCatalogConnections = undefined;
      },
    };
    mockCatalogConnections = {
      get: (
        _caller: unknown,
        _owner: AbortSignal,
        options?: {
          reprobe?: boolean;
          acceptClient?: (client: object) => boolean;
        },
      ): Promise<object> => {
        daemon.gets.push({ reprobe: options?.reprobe === true });
        const client = {
          manifest: { has: (): boolean => daemon.adopted },
          signal: new AbortController().signal,
          query: (): Promise<CoreModelGatewayCatalogState> =>
            Promise.resolve(state('cli-daemon', 1, 'ready', 'Adopted')),
          instruction: (): Promise<unknown> =>
            Promise.reject(new Error('unused')),
          openStream: (): Promise<object> =>
            Promise.resolve({
              onFrame: (): (() => void) => (): void => undefined,
              close: (): void => undefined,
            }),
        };
        if (options?.acceptClient && !options.acceptClient(client))
          return Promise.reject(electronDaemonRefusal());
        daemon.leased += 1;
        return Promise.resolve({ client });
      },
    };
    return daemon;
  }

  function routeFollower(
    applied: AiGatewayModelCatalogResponse[],
  ): ReturnType<typeof createAiGatewayModelCatalogFollower> {
    return createAiGatewayModelCatalogFollower({
      route: gatewayCatalogDaemonRoute,
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      onCatalog: (next) => void applied.push(next),
    });
  }

  it('adopts a surviving daemon that does not offer the catalog, then serves it after one reprobe', async () => {
    const daemon = surviving();
    mockAdoptOwner.mockImplementation(() => {
      daemon.adopted = true;
      return Promise.resolve({});
    });
    const applied: AiGatewayModelCatalogResponse[] = [];
    const main = routeFollower(applied);
    try {
      main.start();
      await until(() => main.getStatus() === 'ready', 'the adopted catalog');
      expect(mockAdoptOwner).toHaveBeenCalledTimes(1);
      expect(mockAdoptOwner).toHaveBeenCalledWith({ reprobe: true });
      expect(daemon.gets.slice(0, 2)).toEqual([
        { reprobe: false },
        { reprobe: true },
      ]);
      expect(labels(applied)).toEqual(['Adopted']);
    } finally {
      main.dispose();
      daemon.release();
      mockAdoptOwner.mockReset();
    }
  });

  it('never leases a daemon that still lacks the catalog after a refused adoption, and backs off through Retry for the full idle grace', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const daemon = surviving();
    mockAdoptOwner.mockImplementation(() =>
      Promise.reject(new Error('another app still owns it')),
    );
    const main = routeFollower([]);
    try {
      main.start();
      await until(() => main.getStatus() === 'failed', 'unsupported daemon');
      expect(mockAdoptOwner).toHaveBeenCalledTimes(1);
      expect(daemon.gets).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(29_999);
      await main.retry();
      await settle();
      expect(daemon.gets).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(30_001);
      await until(() => daemon.gets.length > 1, 'lease-free probe');
      expect(daemon.leased).toBe(0);
    } finally {
      main.dispose();
      daemon.release();
      mockAdoptOwner.mockReset();
    }
  });

  it('an adoption that completes after its bound reattaches at once instead of waiting out the back-off', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const daemon = surviving();
    const adoption = Promise.withResolvers<unknown>();
    mockAdoptOwner.mockImplementation(() => adoption.promise);
    const applied: AiGatewayModelCatalogResponse[] = [];
    const main = routeFollower(applied);
    // Past the route's back-off an earlier case left on the fake clock.
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    try {
      main.start();
      await until(() => mockAdoptOwner.mock.calls.length === 1, 'adoption');
      await jest.advanceTimersByTimeAsync(5_000);
      await until(() => main.getStatus() === 'failed', 'the bounded wait');
      expect(daemon.leased).toBe(0);
      daemon.adopted = true;
      adoption.resolve({});
      await until(() => main.getStatus() === 'ready', 'the late adoption');
      expect(labels(applied)).toEqual(['Adopted']);
    } finally {
      main.dispose();
      daemon.release();
      mockAdoptOwner.mockReset();
    }
  });

  it("a daemon serving another server's catalog is not applied and shows no failure", async () => {
    const applied: AiGatewayModelCatalogResponse[] = [];
    const manual = manualRoute(() => state('a', 1, 'ready', 'Elsewhere'));
    const main = createAiGatewayModelCatalogFollower({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      cacheFilePath: daemonGatewayCatalogCacheFilePath(catalogRoot),
      route: manual.route,
      onCatalog: (next) => {
        applied.push(next);
      },
    });
    main.start();
    manual.handlers().onItem({
      ...state('a', 1, 'ready', 'Elsewhere'),
      source: {
        serverOrigin: 'https://staging.example.test',
        brandApiNamespace: NAMESPACE,
      },
    });
    await settle();
    manual.handlers().onUnavailable();
    expect(applied).toEqual([]);
    expect(main.getStatus()).toBeUndefined();
    main.dispose();
  });

  it('a state from a new daemon instance applies, an older revision of the same one does not', async () => {
    const applied: AiGatewayModelCatalogResponse[] = [];
    const manual = manualRoute(() => state('a', 0, 'loading', null));
    const main = createAiGatewayModelCatalogFollower({
      serverOrigin: ORIGIN,
      brandApiNamespace: NAMESPACE,
      cacheFilePath: daemonGatewayCatalogCacheFilePath(catalogRoot),
      route: manual.route,
      onCatalog: (next) => {
        applied.push(next);
      },
    });
    main.start();
    // Each carries a different catalog, so only the revision order can
    // keep the late one out.
    manual.handlers().onItem(state('a', 2, 'ready', 'A2'));
    manual.handlers().onItem(state('a', 1, 'ready', 'A1 late'));
    manual.handlers().onItem(state('b', 1, 'ready', 'B1'));
    await until(() => applied.length >= 2, 'both catalogs');
    await settle();
    expect(labels(applied)).toEqual(['A2', 'B1']);
    main.dispose();
  });
});

// CAN-10601: the Copilot connection proxy behind the registered
// `copilot-connection:*` handlers routes by the durable vault selection only:
// an unselected or unreadable selection never reaches the vault, a failed read
// never falls back to legacy custody, and selecting the vault revokes legacy
// runtimes and advances the generation open handles are admitted against.
describe('Copilot connection routing by durable selection (CAN-10601)', () => {
  afterEach(resetCopilotConnectionRoutes);

  type Backend = CopilotConnectionBackend;
  function backend(name: string, calls: string[]): Backend {
    const status: CopilotConnectionStatus = {
      supported: true,
      installed: true,
      enabled: true,
      version: '1.0.0',
      phase: 'connected',
      account: null,
    };
    return {
      copilotConnectionStatus: () => {
        calls.push(`${name}:status`);
        return Promise.resolve(status);
      },
      openManagedCopilotRuntime: () =>
        Promise.reject(new Error(`${name} open is not exercised`)),
      connectCopilot: () => {
        calls.push(`${name}:connect`);
        return Promise.resolve(status);
      },
      disconnectCopilot: () => {
        calls.push(`${name}:disconnect`);
        return Promise.resolve();
      },
      listCopilotModels: () => Promise.resolve([]),
      readCopilotAccountUsage: () =>
        Promise.reject(new Error(`${name} usage is not exercised`)),
      revokeCopilotRuntimes: () => {
        calls.push(`${name}:revoke`);
        return Promise.resolve();
      },
      shutdownCopilotRuntimes: () => Promise.resolve(),
      recoverCopilotAtStartup: () => Promise.resolve(),
    };
  }

  // 30 s: each of its five main processes imports the IPC handler's module
  // graph afresh, 0.7–1.5 s apiece: 3.9–6.4 s on a loaded host.
  it('reaches the vault only once selection is durable, and refuses rather than falling back', async () => {
    // Main's real composition: the registered status handler, connection.ts's
    // proxy and its durable preferences reader over a daemon preferences
    // session. Only the trusted vault binding is a recording backend, and the
    // daemon's document is the persisted preferences.
    let stored: Record<string, unknown> = {};
    // `unreachable`: the daemon doesn't answer. `corrupt`: it answers, but
    // the preferences file it loaded is unreadable and it serves defaults.
    let readable: true | 'unreachable' | 'corrupt' = true;
    const document = (): object =>
      readable === 'corrupt'
        ? {
            revision: `sha256:${'2'.repeat(64)}`,
            value: {},
            stored: {},
            enforcedPaths: [],
            loadError: {
              timestamp: '2026-12-19T00:00:00.000Z',
              reason: 'parse',
              backedUp: true,
              restored: false,
            },
            legacyClientLocal: { kind: 'pending', served: {} },
          }
        : {
            revision: `sha256:${'1'.repeat(64)}`,
            value: stored,
            stored,
            enforcedPaths: [],
            loadError: null,
            // A saved document reads as persisted; none reads as absent.
            legacyClientLocal:
              Object.keys(stored).length > 0
                ? { kind: 'read', values: {} }
                : { kind: 'missing' },
          };
    const daemon = {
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
      stream: (): never => {
        throw new Error('No stream.');
      },
    };
    mockPreferenceSessions = {
      client: (): typeof daemon => daemon,
      ownerClient: (): Promise<never> =>
        Promise.reject(new Error('Not the owner.')),
      isAnotherBuild: (): boolean => false,
      attempted: Promise.resolve(),
      onReached: (): (() => void) => () => undefined,
    };
    const selected = {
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
    };
    /** One main process: a fresh module world, driven only through its handler. */
    async function mainProcess(
      run: (main: {
        status: () => Promise<unknown>;
        invoke: (channel: string) => Promise<unknown>;
        calls: string[];
        connection: typeof CopilotConnectionModule;
        refreshPreferences: () => Promise<void>;
      }) => Promise<void>,
      bind = true,
    ): Promise<void> {
      await jest.isolateModulesAsync(async () => {
        const { BrowserWindow } = await import('electron');
        Reflect.set(BrowserWindow, 'fromWebContents', () => ({}));
        try {
          // CAN-9909: each handler runs under the daemon's admission ticket.
          await installCopilotConnectionRoute();
          const { registerCopilotConnectionHandlers } =
            await import('../ipc/copilot-connection');
          const connection = await import('../copilot/connection');
          const { syncPreferencesFromAuthority } =
            await import('../lib/preferences-store');
          const calls: string[] = [];
          if (bind)
            connection.bindCopilotVaultConnection(backend('vault', calls));
          registerCopilotConnectionHandlers();
          const frame = {};
          const event = {
            sender: Object.assign(new EventEmitter(), {
              isDestroyed: () => false,
              mainFrame: frame,
              id: 1,
            }),
            senderFrame: frame,
          };
          const invoke = async (channel: string): Promise<unknown> => {
            const handler = mockHandlers.get(channel);
            if (!handler) throw new Error(`Missing ${channel} handler`);
            return handler(event, undefined);
          };
          await run({
            status: () => invoke(IPC_CHANNELS.copilotConnectionStatus),
            invoke,
            calls,
            connection,
            refreshPreferences: () =>
              syncPreferencesFromAuthority().catch(() => undefined),
          });
        } finally {
          Reflect.deleteProperty(BrowserWindow, 'fromWebContents');
        }
      });
    }
    try {
      // No saved selection: legacy custody answers; the vault is untouched.
      await mainProcess(async ({ status, calls }) => {
        await expect(status()).resolves.toMatchObject({ enabled: false });
        expect(calls).toEqual([]);
      });

      // Unreadable preferences refuse: never legacy custody, never the vault.
      // That holds whether the daemon is unreachable or serves defaults in
      // place of a preferences file it couldn't read.
      for (const unreadable of ['unreachable', 'corrupt'] as const) {
        readable = unreadable;
        await mainProcess(async ({ status, calls, connection }) => {
          const generation = connection.getCopilotAccountGeneration();
          await expect(status()).rejects.toThrow(
            'Copilot runtime is unavailable.',
          );
          expect(calls).toEqual([]);
          expect(connection.getCopilotAccountGeneration()).toBe(generation);
        });
      }

      // A saved vault selection routes to the vault and revokes legacy
      // runtimes, advancing the generation open handles are admitted on.
      readable = true;
      stored = { copilotVaultSelection: selected };
      await mainProcess(
        async ({ status, invoke, calls, connection, refreshPreferences }) => {
          const generation = connection.getCopilotAccountGeneration();
          await expect(status()).resolves.toMatchObject({
            phase: 'connected',
          });
          expect(calls).toEqual(['vault:status']);
          expect(connection.getCopilotAccountGeneration()).toBe(generation + 1);
          expect(() =>
            connection.assertCopilotConnectionGeneration(generation),
          ).toThrow('Copilot connection was revoked.');

          // Disconnect and Connect revoke every runtime before the vault acts.
          await invoke(IPC_CHANNELS.copilotConnectionDisconnect);
          await invoke(IPC_CHANNELS.copilotConnectionConnect);
          expect(calls).toEqual([
            'vault:status',
            'vault:revoke',
            'vault:disconnect',
            'vault:revoke',
            'vault:connect',
          ]);
          // CAN-9909: each setup ran under its own daemon admission.
          expect(admittedActions().slice(-2)).toEqual([
            'disconnect',
            'connect',
          ]);
          calls.length = 0;

          // Selection never reverts: a later unselected read still reaches
          // the vault, and a later unreadable one refuses.
          stored = {};
          await refreshPreferences();
          await expect(status()).resolves.toMatchObject({
            phase: 'connected',
          });
          readable = 'unreachable';
          await refreshPreferences();
          await expect(status()).rejects.toThrow(
            'Copilot runtime is unavailable.',
          );
          expect(calls).toEqual(['vault:status']);
        },
      );

      // Selected custody with no bound vault refuses instead of falling back.
      readable = true;
      stored = { copilotVaultSelection: selected };
      await mainProcess(async ({ status }) => {
        await expect(status()).rejects.toThrow(
          'Copilot runtime is unavailable.',
        );
      }, false);
    } finally {
      mockPreferenceSessions = null;
    }
  }, 30_000);
});

// CAN-10601: a legacy Copilot credential imported into the vault, used, and
// its source removed. Core's production importer takes the serialized grant
// and publishes on the host's matching receipt; actual use is a model
// discovery through the core-daemon pilot's real authority and local
// recipient, with only the provider stubbed; and main's cleanup adapter
// detaches and removes the real source file under the vault's phases.
describe('Copilot import, actual use and source cleanup (CAN-10601)', () => {
  const PILOT_ACCESS = 'pilot-access-sentinel';
  const grant: CopilotVaultGrant = {
    version: 1,
    clientId: 'client',
    host: 'github.com',
    login: 'pilot',
    id: '123',
    accessToken: PILOT_ACCESS,
    refreshToken: 'pilot-refresh-sentinel',
    accessTokenExpiresAt: '2099-01-01T00:00:00.000Z',
    refreshTokenExpiresAt: '2099-02-01T00:00:00.000Z',
  };
  const account = { host: 'github.com', login: 'pilot', id: '123' };
  const source = { flavorId: 'canopy-internal', secureMode: 'development' };
  let folder: StoreFolder;
  let store: VaultStore;
  let vault: VaultReadRepository;

  beforeEach(async () => {
    const { storeFolder, storeFixtureClock } =
      await import('../../../../../packages/core-runtime/src/node/vault/repository/__tests__/store-fixtures');
    const { openVaultReadRepository } =
      await import('../../../../../packages/core-runtime/src/node/vault/repository/read-repository');
    const { createFakeSecretProtection } =
      await import('@canopy/core-runtime/platform/testing/fake-secret-protection');
    folder = storeFolder();
    store = await folder.opened();
    const opened = await openVaultReadRepository({
      store,
      slots: createFakeSecretProtection({ backend: 'macos_keychain' }).port,
      signal: new AbortController().signal,
      clock: storeFixtureClock,
    });
    if (opened.kind !== 'opened') throw new Error('Vault unavailable');
    vault = opened.vault;
  });
  afterEach(() => {
    vault.dispose();
    store.close();
    folder.remove();
  });

  /** The legacy source as main stores it, and its ciphertext generation. */
  async function legacySource(): Promise<{ path: string; generation: string }> {
    const { getCopilotCredentialFilePath } = await import('../lib/paths');
    const { createHash } = await import('node:crypto');
    const path = getCopilotCredentialFilePath();
    expect(path.startsWith(root)).toBe(true);
    const bytes = Buffer.from(`legacy-ciphertext:${JSON.stringify(grant)}`);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, bytes);
    return {
      path,
      generation: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  /** Import, use through the real recipient, and authorize source cleanup. */
  async function importedAndUsed(generation: string): Promise<{
    state: CopilotPilotState;
    context: {
      attemptId: string;
      epoch: number;
      source: typeof source;
      generation: string;
      pin: { ref: { vaultId: string; entryId: string }; revision: number };
      successorKeys: readonly string[];
      operationId: string;
    };
    delivered: string[];
  }> {
    const { createCopilotImportControls, createCopilotMigrationUse } =
      await import('@canopy/core-runtime/node/vault');
    const { createCopilotVaultPilot } =
      await import('../../../../core-daemon/src/copilot-pilot');
    const { CopilotLocalFrameSchema } =
      await import('@canopy/protocol/copilot-recipient');
    const { randomUUID } = await import('node:crypto');
    const state = vault.openCopilotPilotState({
      kind: 'initialize-unused',
      hostFence: 'absent',
    });
    const attempt = state.migration.prepare(
      {
        brand: 'canopy',
        build: 'internal',
        sourceFlavor: source.flavorId,
        sourceMode: source.secureMode,
        slot: 'copilot-account',
        generation,
      },
      1,
    );
    const key = state.migration.importKey(attempt.id);
    const attemptContext = {
      attemptId: attempt.id,
      epoch: 1,
      source,
      generation,
    };
    const controls = createCopilotImportControls({
      state,
      admitted: () => true,
      epoch: () => 1,
      selection: {
        prepare: () => Promise.resolve(true),
        confirm: (request) =>
          Promise.resolve({
            kind: 'confirmed',
            receipt: { ...structuredClone(request), pinGeneration: 'import' },
          }),
        disable: () => Promise.resolve({ kind: 'disabled' }),
      },
      closeAdmission: () => undefined,
      published: () => undefined,
    });
    await controls.begin({
      ...attemptContext,
      idempotencyKey: key,
      account,
      predecessorGeneration: null,
    });
    await controls.import({
      ...attemptContext,
      idempotencyKey: key,
      value: new TextEncoder().encode(JSON.stringify(grant)),
    });
    state.migration.reconcile(attempt.id, 1);
    state.migration.select(attempt.id, 1);
    await controls.finalize(attemptContext);
    const resolved = state.migration.resolve(attempt.id);
    if (resolved.kind !== 'committed') throw new Error('Import unresolved');
    const lineage = {
      ...attemptContext,
      pin: resolved.pin,
      successorKeys: resolved.successorKeys,
    };

    // The pilot composes the real P4 authority and local recipient over the
    // pilot state; the provider is the only stub.
    const delivered: string[] = [];
    let report: ((evidence: CopilotUseCompletion) => void) | undefined;
    const pilot = createCopilotVaultPilot({
      journal: state.journal,
      repository: () => Promise.resolve(vault.repository),
      writer: () => Promise.resolve(state.writer),
      probeKeyIfDue: () => vault.probeKeyIfDue(),
      refresh: () => Promise.reject(new Error('No refresh is due')),
      selection: {
        confirm: () => Promise.reject(new Error('Already published')),
        disable: () => Promise.resolve({ kind: 'disabled' }),
        prepare: () => Promise.resolve(false),
        abandon: () => Promise.resolve(),
      },
      platform: 'darwin',
      capable: () => true,
      classifyProbeFailure: () => 'network',
      completed: (evidence) => report?.(evidence),
      start: () =>
        Promise.resolve({
          identity: { runtimeId: 'provider', pid: 123, started: 1 },
          isClosed: () => false,
          exited: new Promise<void>(() => undefined),
          close: () => Promise.resolve(),
          async execute(purpose, context) {
            context.admit();
            delivered.push(await context.token());
            context.admit();
            if (purpose !== 'models') throw new Error('Models only');
            return { kind: 'models', models: [] };
          },
        }),
    });
    const use = createCopilotMigrationUse({
      state,
      current: () => controls.current(),
      async discoverModels(operationId, completed): Promise<void> {
        report = completed;
        try {
          const frames: unknown[] = [];
          const audience = { kind: 'create' as const, operationId };
          const channel = await pilot.open(
            'models',
            audience,
            undefined,
            (encoded) => {
              frames.push(JSON.parse(encoded));
              return Promise.resolve();
            },
          );
          if (channel.opened.kind !== 'opened')
            throw new Error('Models open refused');
          await channel.receive(
            JSON.stringify({
              requestId: 1,
              command: {
                version: 1,
                kind: 'run',
                handle: channel.opened.handle,
                generation: channel.opened.generation,
                purpose: 'models',
                audience,
              },
            }),
          );
          channel.disconnect();
          expect(
            frames
              .map((frame) => CopilotLocalFrameSchema.parse(frame))
              .some(
                (frame) =>
                  frame.kind === 'response' &&
                  frame.outcome.kind === 'completed',
              ),
          ).toBe(true);
        } finally {
          report = undefined;
        }
      },
    });
    const used = await use.use(lineage);
    if (used.kind !== 'used') throw new Error('Use was not recorded');
    // The imported credential itself reached the provider.
    expect(delivered).toEqual([PILOT_ACCESS]);
    expect(used.receipt.pin).toEqual(lineage.pin);
    pilot.close();
    const operationId = randomUUID();
    state.migration.recordUse(attempt.id, 1, used.receipt);
    state.migration.authorizeDeletion(attempt.id, 1, operationId);
    state.migration.deletionReceipt(
      attempt.id,
      1,
      operationId,
      generation,
      null,
    );
    return { state, context: { ...lineage, operationId }, delivered };
  }

  /** Core's cleanup phases over main's real source queue and cleanup adapter. */
  async function cleanup(
    state: CopilotPilotState,
    afterStep?: (step: string) => Promise<void>,
  ): Promise<{
    port: ReturnType<typeof CopilotCleanupModule.createCopilotMigrationCleanup>;
    steps: string[];
  }> {
    const { createCopilotMigrationCleanup } =
      await import('../../../../../packages/core-runtime/src/node/vault/copilot-cleanup');
    const { observeCopilotLegacyCiphertext } =
      await import('@canopy/core-runtime/node/vault');
    const { CopilotHandoffActionSchema } =
      await import('@canopy/protocol/copilot-handoff');
    const { withCopilotMigrationSource } =
      await import('../copilot/credential-store');
    const steps: string[] = [];
    const port = createCopilotMigrationCleanup({
      state,
      admitted: () => true,
      action: async (value) => {
        const action = CopilotHandoffActionSchema.parse(value);
        if (action.kind !== 'cleanup') throw new Error(action.kind);
        steps.push(action.step);
        const result = await withCopilotMigrationSource((legacy) =>
          legacy.cleanup(
            root,
            action.operationId,
            action.generation,
            action.step,
          ),
        );
        await afterStep?.(action.step);
        return JSON.stringify(result);
      },
      observeClaim: (operationId) =>
        observeCopilotLegacyCiphertext({
          read: async () => {
            try {
              return {
                kind: 'present',
                bytes: await readFile(
                  join(
                    root,
                    'copilot-qualification',
                    'claims',
                    `${operationId}.enc`,
                  ),
                ),
              };
            } catch {
              return { kind: 'outcome_unknown' };
            }
          },
        }),
      withQueue: (run) => run(),
    });
    return { port, steps };
  }

  it('removes the legacy source and its claim after actual use of the imported grant, keeping the vault credential', async () => {
    const { path, generation } = await legacySource();
    const { state, context } = await importedAndUsed(generation);
    const host = await cleanup(state);
    const removed = await host.port.remove(context);
    expect(removed).toMatchObject({
      kind: 'completed',
      operationId: context.operationId,
      generation,
    });
    expect(host.steps).toEqual(['claim', 'detach', 'remove']);
    await expect(readFile(path)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      readdir(join(root, 'copilot-qualification', 'claims')),
    ).resolves.toEqual([]);
    expect(state.read().controls).toEqual([
      expect.objectContaining({
        kind: 'deletion',
        operationId: context.operationId,
        phase: 'completed',
      }),
    ]);
    // Only the legacy source went: the imported credential still resolves.
    expect(state.migration.resolve(context.attemptId)).toMatchObject({
      kind: 'committed',
      pin: context.pin,
    });
    expect(store.listEntries()).toHaveLength(1);
  });

  it('leaves a source replaced after the claim, and refuses another attempt generation before any effect', async () => {
    const { path, generation } = await legacySource();
    const { state, context } = await importedAndUsed(generation);
    const replacement = Buffer.from('replacement-ciphertext');
    const mismatched = await cleanup(state);
    expect(
      await mismatched.port.remove({
        ...context,
        generation: 'f'.repeat(64),
      }),
    ).toEqual({ kind: 'outcome_unknown' });
    expect(mismatched.steps).toEqual([]);
    expect(state.read().controls).toEqual([]);

    const host = await cleanup(state, async (step) => {
      if (step !== 'claim') return;
      // A writer replaces the source between the claim and the detach.
      await writeFile(`${path}.next`, replacement);
      await rename(`${path}.next`, path);
    });
    expect(await host.port.remove(context)).toEqual({ kind: 'changed' });
    expect(host.steps).toEqual(['claim', 'detach']);
    await expect(readFile(path)).resolves.toEqual(replacement);
    expect(state.read().controls[0]).toMatchObject({ phase: 'claim_ready' });
  });

  // CAN-7141: a restarted host reconstructs a setup lineage only through the
  // qualification connection's Connect: the handoff reads the saved receipt,
  // revalidates the retired binding and P4's journal, then admits or refuses.
  type Stored = Awaited<ReturnType<CopilotSelectionRepository['read']>>;
  type HostReceipt = ReturnType<typeof createCopilotSelectionReceipt>;
  const retiredImport = { operationId: 'import', epoch: 'import-epoch' };
  /** What the user's Connect did: the channel, the vault, and how it ended. */
  const reachedVault = ['vault connect', 'connected'];
  const refused = ['channel retired', 'Copilot runtime is unavailable.'];

  /** The host's preferences, in memory; the receipt writer is the real one. */
  function hostPreferences(initial: Stored): {
    repository: CopilotSelectionRepository;
    stored(): Stored;
    receipt(): CopilotHostSelection;
    save(next: Stored): void;
  } {
    let preferences = structuredClone(initial);
    return {
      repository: {
        read: () => Promise.resolve(structuredClone(preferences)),
        update(updater) {
          const change = updater(structuredClone(preferences));
          if (change) preferences = { ...preferences, ...change };
          return Promise.resolve(structuredClone(preferences));
        },
      },
      stored: () => structuredClone(preferences),
      receipt() {
        const current = preferences.copilotVaultSelection;
        if (!current) throw new Error('No host receipt');
        return structuredClone(current);
      },
      save(next) {
        preferences = structuredClone(next);
      },
    };
  }

  /**
   * One host process after a restart: a fresh lineage, receipt, handoff and
   * qualification connection over the durable preferences, the retired
   * import's handoff fence and the core's authority record, driven by the
   * user's Connect. Call it inside jest.isolateModulesAsync: each handoff
   * fences the legacy migration gate, which no other test may inherit.
   */
  async function connectAfterRestart(options: {
    repository: CopilotSelectionRepository;
    /** The core's P4 authority record as this host reads it. */
    authority(): Promise<CopilotAuthorityRecord>;
    /** The vault's setup once Connect reaches it, on this host's receipt. */
    setup?(host: HostReceipt): Promise<void>;
  }): Promise<string[]> {
    const { createCopilotHandoffFile, createCopilotQualificationHandoff } =
      await import('../copilot/qualification-handoff');
    const { createCopilotQualificationConnection } =
      await import('../copilot/qualification-connection');
    const { createCopilotSelectionReceipt: receiptFor } =
      await import('../copilot/selection-receipt');
    const { createCopilotSetupLineage } =
      await import('../copilot/setup-lineage');
    const { DEFAULT_PREFERENCES } =
      await import('@canopy/core-runtime/node/preferences/domain');
    const binding = {
      attemptId: 'import-attempt',
      migrationEpoch: 1,
      operationId: retiredImport.operationId,
      accountEpoch: retiredImport.epoch,
    };
    // The durable fence the retired import left; the core reports its binding.
    const fence = createCopilotHandoffFile(root);
    if (!(await fence.read()))
      await fence.write({
        version: 1,
        generation: 0,
        source,
        slot: 'copilot-account',
        handoffId: 'retired-handoff',
        ciphertextGeneration: null,
        binding,
        predecessorGeneration: null,
        disposition: 'retired',
      });
    const outcome: string[] = [];
    const lineage = createCopilotSetupLineage();
    const host = receiptFor(options.repository, lineage);
    const handoff = createCopilotQualificationHandoff({
      dataRoot: root,
      source,
      setupLineage: lineage,
      selection: host,
      readSelection: async () => ({
        ...DEFAULT_PREFERENCES,
        ...(await options.repository.read()),
      }),
      retiredBinding: () => Promise.resolve(binding),
      ordinaryAuthority: () => options.authority(),
      retireChannel: () => {
        outcome.push('channel retired');
      },
      cancelAdmission: () => undefined,
      exchange: () => Promise.reject(new Error('No import is exchanged')),
    });
    const status: CopilotConnectionStatus = {
      supported: true,
      installed: true,
      enabled: true,
      version: '1.0.0',
      phase: 'connected',
      account: null,
    };
    const backend = (
      name: string,
      connect: () => Promise<void>,
    ): CopilotConnectionBackend => ({
      copilotConnectionStatus: () => Promise.resolve(status),
      openManagedCopilotRuntime: () =>
        Promise.reject(new Error(`${name} open is not exercised`)),
      async connectCopilot() {
        outcome.push(`${name} connect`);
        await connect();
        return status;
      },
      disconnectCopilot: () => Promise.resolve(),
      listCopilotModels: () => Promise.resolve([]),
      readCopilotAccountUsage: () =>
        Promise.reject(new Error(`${name} usage is not exercised`)),
      revokeCopilotRuntimes: () => Promise.resolve(),
      shutdownCopilotRuntimes: () => Promise.resolve(),
      recoverCopilotAtStartup: () => Promise.resolve(),
    });
    const connection = createCopilotQualificationConnection({
      handoff,
      legacy: backend('legacy', () => Promise.resolve()),
      vault: backend('vault', () => options.setup?.(host) ?? Promise.resolve()),
      agreed: () => true,
      closeAdmission: () => undefined,
    });
    try {
      await connection.connectCopilot(
        new AbortController().signal,
        () => undefined,
      );
      outcome.push('connected');
    } catch (error) {
      outcome.push(error instanceof Error ? error.message : 'failed');
    }
    const seen = [...outcome];
    await handoff.close();
    return seen;
  }

  // The setup successor's nonce is minted with its durable intent and written
  // by the real host receipt. A restart at each durable point of a cancelled
  // setup reaches the vault with that receipt, and refuses the same receipt
  // with another nonce.
  // 30 s: its ten restarts reread the handoff fence, and each macOS read runs
  // an osascript ACL probe: 87 probes, about 4 s; 5.5–8 s on a loaded host.
  it('reconstructs a lineage setup on Connect after a restart only with the nonce its durable intent minted', async () => {
    await jest.isolateModulesAsync(async () => {
      const { createCopilotVaultPilot } =
        await import('../../../../core-daemon/src/copilot-pilot');
      const state = vault.openCopilotPilotState({
        kind: 'initialize-unused',
        hostFence: 'absent',
      });
      const vaultId = store.header?.vaultId;
      if (!vaultId) throw new Error('Vault has no header');
      const retired = { operationId: 'retire', epoch: 'retired-epoch' };
      const predecessor: CopilotHostSelection = {
        version: 1,
        identity: {
          ...retired,
          operationId: 'retired-setup',
          account,
          origin: 'setup',
        },
        pinGeneration: 'predecessor-nonce',
        pin: { ref: { vaultId, entryId: 'retired-entry' }, revision: 1 },
        state: 'disabled',
      };
      // The exact receipt a lineage composition retires with its disconnect.
      expect(
        await state.journal.compareExchange(0, {
          version: 2,
          sequence: 1,
          head: null,
          mutation: null,
          removal: null,
          completed: { ...retired, kind: 'delete' },
          setupLineage: {
            version: 1,
            predecessor,
            successor: retired,
            phase: 'retired',
            successorGeneration: null,
          },
        }),
      ).toBe(true);
      const preferences = hostPreferences({
        copilotVaultSelection: predecessor,
        copilotEnabled: false,
      });
      let host: HostReceipt | undefined;
      const current = (): HostReceipt => {
        if (!host) throw new Error('No host has reconstructed the lineage');
        return host;
      };
      type Snapshot = {
        authority: CopilotAuthorityRecord;
        receipt: CopilotHostSelection;
      };
      const snapshots: Snapshot[] = [];
      const nonces: (string | undefined)[] = [];
      async function snapshot(): Promise<void> {
        snapshots.push({
          authority: await state.journal.read(),
          receipt: preferences.receipt(),
        });
      }
      const pilot = createCopilotVaultPilot({
        journal: state.journal,
        repository: () => Promise.resolve(vault.repository),
        writer: () => Promise.resolve(state.writer),
        probeKeyIfDue: () => vault.probeKeyIfDue(),
        refresh: () => Promise.reject(new Error('No refresh is due')),
        selection: {
          setupPredecessor: () =>
            current().setupPredecessor?.() ?? Promise.resolve(undefined),
          cancelledReceipt: (identity) =>
            current().cancelledReceipt?.(identity) ??
            Promise.resolve(undefined),
          confirm: (request) => current().confirm(request),
          disable: (input) => current().disable(input),
          async prepare(identity, expected, nonce) {
            nonces.push(nonce);
            const prepared = await current().prepare(identity, expected, nonce);
            await snapshot();
            return prepared;
          },
          async abandon(identity) {
            await snapshot();
            await current().abandon(identity);
            await snapshot();
          },
        },
        platform: 'darwin',
        // An incapable runtime fails the probe after the host prepared.
        capable: () => false,
        classifyProbeFailure: () => 'network',
        start: () => Promise.reject(new Error('No runtime starts')),
      });
      // The vault side of Connect: P4 setup on the restarted host's receipt.
      const setups: string[] = [];
      async function setup(next: HostReceipt): Promise<void> {
        host = next;
        const result = await pilot.setup(
          grant,
          preferences.receipt().pinGeneration,
        );
        setups.push(result.kind);
      }
      try {
        // The user's Connect reconstructs the retired predecessor and sets up.
        expect(
          await connectAfterRestart({
            repository: preferences.repository,
            authority: () => state.journal.read(),
            setup,
          }),
        ).toEqual(reachedVault);
        expect(setups).toEqual(['blocked']);
        const [minted] = nonces;
        if (!minted) throw new Error('The setup intent minted no nonce');
        // Prepared while creating, then prepared and disabled while cancelling.
        expect(
          snapshots.map(({ authority, receipt: r }) => [
            authority.setupLineage?.phase,
            authority.setupLineage?.successorGeneration,
            r.state,
            r.pinGeneration,
          ]),
        ).toEqual([
          ['creating', minted, 'prepared', minted],
          ['cancelling', minted, 'prepared', minted],
          ['cancelling', minted, 'disabled', minted],
        ]);
        // The cancellation recorded the host's own survivor with that nonce.
        const cancelled = await state.journal.read();
        expect(cancelled.setupLineage).toMatchObject({
          phase: 'cancelled',
          predecessor: preferences.receipt(),
          successorGeneration: minted,
        });
        snapshots.push({
          authority: cancelled,
          receipt: preferences.receipt(),
        });

        // A restart at each point: the saved receipt as the setup left it,
        // then the same receipt with only its nonce changed.
        const settled = preferences.stored();
        const outcomes: string[][] = [];
        for (const { authority, receipt: saved } of snapshots)
          for (const pinGeneration of [saved.pinGeneration, 'forged-nonce']) {
            preferences.save({
              copilotVaultSelection: { ...saved, pinGeneration },
              copilotEnabled: false,
            });
            outcomes.push(
              await connectAfterRestart({
                repository: preferences.repository,
                authority: () => Promise.resolve(authority),
              }),
            );
          }
        expect(outcomes).toEqual(
          snapshots.flatMap(() => [reachedVault, refused]),
        );

        // After a restart the user's next Connect sets up with a fresh nonce.
        preferences.save(settled);
        snapshots.length = 0;
        expect(
          await connectAfterRestart({
            repository: preferences.repository,
            authority: () => state.journal.read(),
            setup,
          }),
        ).toEqual(reachedVault);
        expect(setups).toEqual(['blocked', 'blocked']);
        const [, next] = nonces;
        expect(next).toEqual(expect.any(String));
        expect(next).not.toBe(minted);
        expect(snapshots[0]).toMatchObject({
          authority: {
            setupLineage: { phase: 'creating', successorGeneration: next },
          },
          receipt: { state: 'prepared', pinGeneration: next },
        });
      } finally {
        pilot.close();
      }
    });
  }, 30_000);

  // A setup composed without the lineage witness leaves a retired import's
  // receipt beside a setup intent no witness names. A restart refuses that
  // receipt rather than reconstructing it as the setup's predecessor; the
  // same setup's own prepared receipt still reconstructs.
  it('refuses on Connect after a restart a retired import receipt that no setup witness names', async () => {
    await jest.isolateModulesAsync(async () => {
      const { createCopilotVaultPilot } =
        await import('../../../../core-daemon/src/copilot-pilot');
      const { createCopilotSelectionReceipt: receiptFor } =
        await import('../copilot/selection-receipt');
      const state = vault.openCopilotPilotState({
        kind: 'initialize-unused',
        hostFence: 'absent',
      });
      const vaultId = store.header?.vaultId;
      if (!vaultId) throw new Error('Vault has no header');
      const importReceipt: CopilotHostSelection = {
        version: 1,
        identity: { ...retiredImport, account, origin: 'import' },
        pinGeneration: 'import-nonce',
        pin: { ref: { vaultId, entryId: 'import-entry' }, revision: 1 },
        state: 'disabled',
      };
      // The import was removed; no witness names its receipt.
      expect(
        await state.journal.compareExchange(0, {
          version: 2,
          sequence: 1,
          head: null,
          mutation: null,
          removal: null,
          completed: {
            operationId: 'import-removal',
            epoch: retiredImport.epoch,
            kind: 'delete',
          },
          setupLineage: null,
        }),
      ).toBe(true);
      const preferences = hostPreferences({
        copilotVaultSelection: importReceipt,
        copilotEnabled: false,
      });
      // No lineage: the host reports no predecessor, so P4 writes no witness.
      const host = receiptFor(preferences.repository);
      const restarts: [string, CopilotHostSelection, string[]][] = [];
      async function restart(point: string): Promise<void> {
        restarts.push([
          point,
          preferences.receipt(),
          await connectAfterRestart({
            repository: preferences.repository,
            authority: () => state.journal.read(),
          }),
        ]);
      }
      const pilot = createCopilotVaultPilot({
        journal: state.journal,
        repository: () => Promise.resolve(vault.repository),
        writer: () => Promise.resolve(state.writer),
        probeKeyIfDue: () => vault.probeKeyIfDue(),
        refresh: () => Promise.reject(new Error('No refresh is due')),
        selection: {
          setupPredecessor: () =>
            host.setupPredecessor?.() ?? Promise.resolve(undefined),
          cancelledReceipt: (identity) =>
            host.cancelledReceipt?.(identity) ?? Promise.resolve(undefined),
          confirm: (request) => host.confirm(request),
          disable: (input) => host.disable(input),
          async prepare(identity, expected, nonce) {
            await restart('creating');
            return host.prepare(identity, expected, nonce);
          },
          async abandon(identity) {
            await restart('cancelling');
            await host.abandon(identity);
          },
        },
        platform: 'darwin',
        capable: () => false,
        classifyProbeFailure: () => 'network',
        start: () => Promise.reject(new Error('No runtime starts')),
      });
      try {
        expect(
          await pilot.setup(grant, importReceipt.pinGeneration),
        ).toMatchObject({ kind: 'blocked' });
        expect(
          restarts.map(([point, saved, outcome]) => [
            point,
            saved.identity.origin,
            saved.state,
            outcome,
          ]),
        ).toEqual([
          ['creating', 'import', 'disabled', refused],
          ['cancelling', 'setup', 'prepared', reachedVault],
        ]);
        expect(restarts[0]?.[1]).toEqual(importReceipt);
      } finally {
        pilot.close();
      }
    });
  });
});

// CAN-10601: the two Copilot vault pilot timers on main's side of the local
// channel. A qualification freeze holds the legacy credential queue for at
// most thirty seconds from its start, and a vault consumer renews its lease
// right after open and every sixty seconds from its own send while a run is
// outstanding, cancelling the run when a renewal goes unacknowledged.
describe('Copilot vault pilot timers (CAN-10601)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('interrupts a qualification freeze at its absolute bound, releasing the legacy credential queue and keeping the durable fence', async () => {
    // The approved handoff design's absolute bound, independent of the
    // production constant so a longer bound fails here.
    const APPROVED_BOUND_MS = 30_000;
    const {
      COPILOT_HANDOFF_PROTOCOL,
      encodeCopilotHandoffFrame,
      encodeMigrationFrame,
      parseCopilotHandoffFrame,
    } = await import('@canopy/core-runtime/node/vault');
    const { CopilotCleanupFreezeSchema } =
      await import('@canopy/protocol/copilot-handoff');
    const { DEFAULT_PREFERENCES } =
      await import('@canopy/core-runtime/node/preferences/domain');
    // Fresh modules: the freeze leaves the legacy migration gate fenced, as
    // it does in production, and no other test here may inherit that.
    await jest.isolateModulesAsync(async () => {
      const { createCopilotQualificationHandoff } =
        await import('../copilot/qualification-handoff');
      const { clearCopilotCredential } =
        await import('../copilot/credential-store');
      const { createCopilotSetupLineage } =
        await import('../copilot/setup-lineage');
      const { getCopilotCredentialFilePath } = await import('../lib/paths');
      expect(getCopilotCredentialFilePath().startsWith(root)).toBe(true);
      // Real I/O and a real clock for waits; the freeze bound reads Date.
      jest.useFakeTimers({
        doNotFake: [
          'nextTick',
          'setImmediate',
          'queueMicrotask',
          'performance',
        ],
      });
      const settleRealIo = async (): Promise<void> => {
        const until = performance.now() + 250;
        while (performance.now() < until)
          await new Promise((resolve) => setImmediate(resolve));
      };
      const startedAt = Date.now();
      const source = { flavorId: 'canopy-internal', secureMode: 'development' };
      let retired = 0;
      const replyDeadlines: number[] = [];
      let entered = (): void => undefined;
      const frozen = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let continueCore = (): void => undefined;
      const coreContinues = new Promise<void>((resolve) => {
        continueCore = resolve;
      });
      const handoff = createCopilotQualificationHandoff({
        dataRoot: root,
        source,
        setupLineage: createCopilotSetupLineage(),
        // Synthetic fixtures inject the selection read; nothing is saved to
        // preferences, so no queued save can interrupt the freeze early.
        readSelection: () => Promise.resolve(DEFAULT_PREFERENCES),
        retireChannel: () => {
          retired += 1;
        },
        cancelAdmission: () => undefined,
        exchange: async (frame, metadata) => {
          if (frame.protocol !== COPILOT_HANDOFF_PROTOCOL)
            return {
              frames: [
                encodeMigrationFrame({
                  type: 'offer',
                  sessionId: 'a'.repeat(32),
                  slot: 'copilot-account',
                  challenge: 'c'.repeat(43),
                  operation: 'import',
                  purpose: 'migration',
                  expiresAt: new Date(startedAt + 60_000).toISOString(),
                }),
              ],
            };
          const sent = parseCopilotHandoffFrame(frame);
          const action = (
            requestId: number,
            payload: object,
            freezeId: string | null = null,
          ): { frames: MigrationWireFrame[] } => ({
            frames: [
              encodeCopilotHandoffFrame({
                protocol: COPILOT_HANDOFF_PROTOCOL,
                version: 1,
                type: 'action',
                correlation: {
                  ...sent.correlation,
                  incarnation: 'core',
                  runId: 'run',
                  requestId,
                  freezeId,
                },
                payload: JSON.stringify(payload),
              }),
            ],
          });
          if (sent.type === 'command')
            return action(1, { kind: 'freeze-cleanup' });
          replyDeadlines.push(metadata.deadlineMs);
          if (replyDeadlines.length === 1) {
            // The freeze is entered and replied to; core asks once more later.
            entered();
            await coreContinues;
            return action(
              2,
              { kind: 'read' },
              CopilotCleanupFreezeSchema.parse(JSON.parse(sent.payload))
                .freezeId,
            );
          }
          // Core never answers the second reply.
          return new Promise((_resolve, reject) => {
            metadata.signal.addEventListener('abort', () =>
              reject(new Error('channel retired')),
            );
          });
        },
      });
      const connecting = handoff.connect().then(
        () => 'resolved',
        (error: unknown) => (error instanceof Error ? error.message : 'failed'),
      );
      await frozen;

      // The freeze holds the legacy writer queue: a clear waits behind it.
      let cleared = false;
      const clearing = clearCopilotCredential().then(() => {
        cleared = true;
      });
      await settleRealIo();
      expect(cleared).toBe(false);

      // A later exchange carries the same absolute deadline, never a new one.
      await jest.advanceTimersByTimeAsync(10_000);
      continueCore();
      await jest.advanceTimersByTimeAsync(0);
      await settleRealIo();
      expect(replyDeadlines).toEqual([
        startedAt + APPROVED_BOUND_MS,
        startedAt + APPROVED_BOUND_MS,
      ]);

      // One millisecond before the bound: the queue and channel are held.
      await jest.advanceTimersByTimeAsync(
        startedAt + APPROVED_BOUND_MS - 1 - Date.now(),
      );
      expect(Date.now()).toBe(startedAt + APPROVED_BOUND_MS - 1);
      await settleRealIo();
      expect(retired).toBe(0);
      expect(cleared).toBe(false);

      // Exactly at the bound the channel retires.
      await jest.advanceTimersByTimeAsync(1);
      expect(Date.now()).toBe(startedAt + APPROVED_BOUND_MS);
      expect(retired).toBe(1);
      expect(await connecting).toBe('channel retired');
      jest.useRealTimers();
      await clearing;
      expect(cleared).toBe(true);
      // The redacted durable fence survives the volatile interruption.
      const fence: unknown = JSON.parse(
        await readFile(
          join(root, 'copilot-qualification', 'handoff-control.v1.json'),
          'utf8',
        ),
      );
      expect(fence).toMatchObject({
        version: 1,
        source,
        slot: 'copilot-account',
        disposition: 'preparing',
        binding: null,
      });
      await expect(handoff.connect()).rejects.toThrow('Handoff busy.');
      await handoff.close();
      expect(retired).toBe(1);
    });
  });

  describe('a vault consumer renews its lease while a run is outstanding', () => {
    type Port = CopilotConsumerPort;
    const models: CopilotRecipientResult = {
      kind: 'models',
      models: [
        {
          id: 'gpt-5',
          name: 'GPT-5',
          supportsVision: false,
          reasoningEfforts: ['low'],
        },
      ],
    };
    /** A recipient that answers renewals until told to hang, and holds the run. */
    function recipient(): {
      port: Port;
      commands: string[];
      /** When each command arrived, on the fake clock. */
      sentAt: number[];
      hangRenewals(): void;
      /** Holds the next renewal's acknowledgement until the returned release. */
      holdNextRenewal(): () => Promise<void>;
      completeRun(): Promise<void>;
      disconnected(): boolean;
    } {
      const commands: string[] = [];
      const sentAt: number[] = [];
      let hang = false;
      let held: Promise<void> | undefined;
      let disconnected = false;
      let completeRun: () => Promise<void> = () =>
        Promise.reject(new Error('no run'));
      const port: Port = {
        projectPolicy: () => Promise.resolve('policy'),
        releasePolicy: () => undefined,
        open: (_purpose, _audience, _policy, write) =>
          Promise.resolve({
            opened: { kind: 'opened', handle: 'handle-1', generation: 1 },
            disconnect: () => {
              disconnected = true;
            },
            receive: async (encoded) => {
              const parsed = CopilotLocalRequestSchema.parse(
                JSON.parse(encoded),
              );
              commands.push(parsed.command.kind);
              sentAt.push(performance.now());
              const respond = (outcome: object): Promise<void> =>
                write(
                  JSON.stringify({
                    kind: 'response',
                    requestId: parsed.requestId,
                    outcome,
                  }),
                );
              if (parsed.command.kind === 'renew') {
                if (hang) return new Promise<void>(() => undefined);
                const gate = held;
                held = undefined;
                await gate;
                await respond({ kind: 'accepted' });
                return;
              }
              await new Promise<void>((delivered) => {
                completeRun = async (): Promise<void> => {
                  await respond({ kind: 'completed', result: models });
                  delivered();
                };
              });
            },
          }),
      };
      return {
        port,
        commands,
        sentAt,
        hangRenewals: () => {
          hang = true;
        },
        holdNextRenewal: () => {
          let release = (): void => undefined;
          held = new Promise<void>((resolve) => {
            release = resolve;
          });
          return async (): Promise<void> => {
            release();
            await jest.advanceTimersByTimeAsync(0);
          };
        },
        completeRun: () => completeRun(),
        disconnected: () => disconnected,
      };
    }
    async function listing(port: Port): Promise<{
      settled: () => 'pending' | 'listed' | 'unavailable';
    }> {
      const { createCopilotConsumerHandle } =
        await import('@canopy/desktop-shared/node/copilot/consumer-transport');
      const handle = createCopilotConsumerHandle({
        port,
        account: null,
        generation: 1,
        signal: new AbortController().signal,
        purpose: 'models',
        current: () => true,
      });
      let state: 'pending' | 'listed' | 'unavailable' = 'pending';
      void handle.listModels(new AbortController().signal).then(
        (listed) => {
          state = listed.some((model) => model.rawModelId === 'gpt-5')
            ? 'listed'
            : 'unavailable';
        },
        () => {
          state = 'unavailable';
        },
      );
      await jest.advanceTimersByTimeAsync(0);
      return { settled: () => state };
    }

    it('renews right after open, then every sixty seconds from its own send, and stops once the run answers', async () => {
      jest.useFakeTimers();
      const peer = recipient();
      const release = peer.holdNextRenewal();
      const run = await listing(peer.port);
      const opened = performance.now();
      expect(peer.commands).toEqual(['renew']);
      // The run waits for the first renewal's acknowledgement, however late.
      await jest.advanceTimersByTimeAsync(7_000);
      expect(peer.commands).toEqual(['renew']);
      await release();
      expect(peer.commands).toEqual(['renew', 'run']);
      expect(peer.sentAt).toEqual([opened, opened + 7_000]);

      // The next renewal is sixty seconds after the first one's send, not
      // after its acknowledgement.
      await jest.advanceTimersByTimeAsync(60_000 - 7_000 - 1);
      expect(peer.commands).toEqual(['renew', 'run']);
      await jest.advanceTimersByTimeAsync(1);
      expect(peer.commands).toEqual(['renew', 'run', 'renew']);
      expect(peer.sentAt[2]).toBe(opened + 60_000);
      await jest.advanceTimersByTimeAsync(60_000);
      expect(peer.commands).toEqual(['renew', 'run', 'renew', 'renew']);
      expect(peer.sentAt[3]).toBe(opened + 120_000);

      await peer.completeRun();
      await jest.advanceTimersByTimeAsync(0);
      expect(run.settled()).toBe('listed');
      await jest.advanceTimersByTimeAsync(180_000);
      expect(peer.commands).toEqual(['renew', 'run', 'renew', 'renew']);
    });

    it('cancels the run when a renewal goes unacknowledged for the callback bound', async () => {
      jest.useFakeTimers();
      const peer = recipient();
      const run = await listing(peer.port);
      peer.hangRenewals();
      await jest.advanceTimersByTimeAsync(60_000);
      expect(peer.commands).toEqual(['renew', 'run', 'renew']);

      await jest.advanceTimersByTimeAsync(29_000);
      expect(run.settled()).toBe('pending');
      expect(peer.disconnected()).toBe(false);
      await jest.advanceTimersByTimeAsync(1_000);
      expect(run.settled()).toBe('unavailable');
      expect(peer.disconnected()).toBe(true);
    });
  });
});
