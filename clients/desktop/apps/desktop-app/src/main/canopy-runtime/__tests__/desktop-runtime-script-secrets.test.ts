import type * as CanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as NodePath from 'node:path';
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { inspect } from 'node:util';
import { join } from 'node:path';
import log from 'electron-log/main.js';
import { executionSecretFingerprints } from '@canopy/core-runtime/node/execution-secrets';
import type {
  CanopyCallerDescriptor,
  WorkerScriptExecuteParams,
  WorkerScriptExecution,
} from '@canopy/protocol/canopy-core';
import type * as ScriptExecution from '@canopy/core-runtime/node/script/execution';
import type * as DaemonAccess from '../electron-daemon-access';
import type * as DaemonScriptRoute from '../../lib/daemon-script-route';
import type * as CorePlatform from '@canopy/core-platform';
import type * as CoreRuntimeNode from '@canopy/core-runtime/node';
import type * as Protocol from '@canopy/protocol/canopy-core';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { getResolvedCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  createChatScopeSplitRoute,
  setChatScopeSplitRouteForTests,
} from '../daemon-chat-scope-split-route';
import { ChatStateV2Repository } from '../../services/chat-state-v2-repository';
import { registerWorkspaceWscoreDesktopRouteSuite } from './daemon-workspace-wscore-route-suite';
import type {
  ScriptDescriptor,
  UserEnvironmentEntry,
} from '@canopy/desktop-shared/types';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import {
  getEnhancedEnv,
  registerSecretsEnvInjector,
  registerUserEnvironmentInjector,
} from '@canopy/execution-engine/pipelines/config-paths';
import {
  createLegacyPatGenerationReader,
  createUserEnvironmentVault,
  deriveRemoteControlDeviceId,
  legacyPatCiphertextGeneration,
  observeRemoteControlDeviceKeySource,
  type UserEnvironmentInjectorPort,
  type VaultFamilyAuthority,
} from '@canopy/core-runtime/node/vault';
import type { GitHubCredentialUse } from '@canopy/core-runtime/node/git/github-credential-lease';
import { defaultEnvironmentNames } from '@canopy/core-runtime/user-environment';
import type { ExecutionSecretBinding } from '@canopy/protocol/canopy-core';
import type {
  CoreIntegrationCredentialClearParams,
  CoreIntegrationCredentialResult,
  CoreIntegrationCredentialSetParams,
  VaultFamilySeedParams,
  VaultFamilySeedResult,
} from '@canopy/protocol/canopy-core';
import {
  createDaemonCredentialRoute,
  type DaemonCredentialClient,
  type DaemonCredentialSession,
} from '../daemon-credential-route';
import {
  createDeviceKeySeedSource,
  RemoteAccessStore,
  type DeviceKeySeedRead,
} from '../../remote-control/remote-access-store';
import {
  exportDeviceKeyPair,
  generateDeviceKeyPair,
} from '../../remote-control/crypto/device-key';
import type { SecretStoragePolicy } from '../../lib/secure-storage-policy';
import type * as SecureStoragePolicyModule from '../../lib/secure-storage-policy';
import type * as SeedSender from '../../remote-control/windows-device-key-seed-sender';
import type * as RemoteAccessStoreModule from '../../remote-control/remote-access-store';
import type { BrandBuildIdentity } from '@canopy/protocol/brand';
import { CanopyClientError } from '@canopy/core-client';
import type * as DaemonCredentialRouteModule from '../daemon-credential-route';
import type * as SpawnSeedServerProofModule from '../spawn-seed-server-proof';
import type * as WorkflowKeySeedSender from '../../lib/workflow-vault-key-seed-sender';
import {
  createWorkflowVaultKeySeedSource,
  type WorkflowVaultKeySeedRead,
} from '../../lib/workflow-vault-key-seed';
import {
  createWorkflowSealedStorage,
  type WorkflowVaultEncryptionPort,
} from '../../pipeline-editor/workflow-sealed-storage';

let mockRoot: string;
jest.mock('@canopy/execution-engine/canopy-paths', () => {
  const actual = jest.requireActual<typeof CanopyPaths>(
    '@canopy/execution-engine/canopy-paths',
  );
  const path = jest.requireActual<typeof NodePath>('node:path');
  return {
    ...actual,
    getEnvironmentConfigFilePath: (): string =>
      path.join(mockRoot, 'fixtures', 'environments.json'),
  };
});
jest.mock('../../lib/user-environment-store', () => ({
  readEnvironmentConfig: jest.fn(),
}));
jest.mock('../../lib/github-pat-env', () => ({
  readGitHubPatForExecution: jest.fn(),
}));
jest.mock('../../resource-monitor', () => ({
  getResourceMonitorService: (): unknown => ({
    registerProcess: (): unknown => ({ unregister: (): void => undefined }),
  }),
}));
// CAN-4737: the host platform a lifecycle run's placement reads; unset reads
// the real host.
const mockPlatform: { value?: PlatformOperatingSystem } = {};
jest.mock('@canopy/core-platform', () => {
  const actual = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    hostPlatformOperatingSystem: (): PlatformOperatingSystem =>
      mockPlatform.value ?? actual.hostPlatformOperatingSystem(),
  };
});
// CAN-4737: the daemon's side of a routed run, as the real route reports it:
// the worker's relay hears the run, then the daemon's result comes back.
const mockDaemonRoute: {
  contexts: unknown[];
  sent: WorkerScriptExecuteParams[];
  reply: 'served' | 'unreachable';
  select: boolean;
} = { contexts: [], sent: [], reply: 'served', select: true };
// CAN-9913: the run, definition and clear routes reach main's script session
// through the real route, over the fake session below.
function mockRealScriptRoute(): typeof DaemonScriptRoute {
  return jest.requireActual<typeof DaemonScriptRoute>(
    '../../lib/daemon-script-route',
  );
}
jest.mock('../../lib/daemon-script-route', () => ({
  onDaemonScriptSession: (
    ...args: Parameters<typeof DaemonScriptRoute.onDaemonScriptSession>
  ): unknown => mockRealScriptRoute().onDaemonScriptSession(...args),
  daemonScriptSession: (): unknown =>
    mockRealScriptRoute().daemonScriptSession(),
  noteDaemonScriptFallback: (error: unknown): boolean =>
    mockRealScriptRoute().noteDaemonScriptFallback(error),
  isDaemonScriptRunLogPlace: (
    scope: Parameters<typeof DaemonScriptRoute.isDaemonScriptRunLogPlace>[0],
  ): boolean => mockRealScriptRoute().isDaemonScriptRunLogPlace(scope),
  selectDaemonScripts: (context: unknown): boolean => {
    mockDaemonRoute.contexts.push(context);
    return mockDaemonRoute.select;
  },
  executeScriptInDaemon: (args: {
    params: WorkerScriptExecuteParams;
    worker: ScriptExecution.ScriptExecutionWorker;
  }): Promise<unknown> => {
    mockDaemonRoute.sent.push(args.params);
    if (mockDaemonRoute.reply === 'unreachable')
      return Promise.reject(
        jest
          .requireActual<
            typeof ScriptExecution
          >('@canopy/core-runtime/node/script/execution')
          .scriptPlacementUnreachableError(),
      );
    const relay = args.worker.relay(args.params.executionId);
    relay.processStarted();
    relay.finished({
      success: true,
      exitCode: 0,
      output: 'from-daemon',
      timedOut: false,
      durationMs: 1,
      outputBytes: 11,
      outputTruncated: false,
      failure: null,
    });
    return Promise.resolve({
      result: {
        executionId: args.params.executionId,
        status: 'success',
        exitCode: 0,
        timedOut: false,
        durationMs: 1,
        outputBytes: 11,
        outputTruncated: false,
        recorded: true,
      },
      servedByDaemon: true,
    });
  },
}));
// CAN-4737: some rows load the real route; while they run, main's daemon
// session is this fake, which records the cancels the sweep sends and the
// runs sent, and serves each run's output stream.
const mockDaemonSession: {
  active: boolean;
  cancels: unknown[];
  answer: (params: unknown) => Promise<unknown>;
  /** The setup cancels main sent the daemon (CAN-4737), apart from the drains. */
  setupCancels: unknown[];
  /** Each setup cancel's call options, which carry its deadline. */
  setupCancelOptions: unknown[];
  setupAnswer: (params: unknown) => Promise<unknown>;
  /** While set, the daemon's filesystem roots put a project run here. */
  place?: string;
  sent: unknown[];
  ends: Map<unknown, () => void>;
  stream: () => Promise<void>;
  /** Runs as each send session is handed out. */
  connect: () => void;
  /** While set, preparing the daemon's host fails, before any session. */
  hostFails?: boolean;
  /** Answers each query the session takes. */
  query: (operation: string, params: unknown) => Promise<unknown>;
  /** Set on a query, to abort the session that took it. */
  dropOnQuery?: boolean;
  /** Each non-run instruction's call options, as sent. */
  instructionOptions: unknown[];
} = {
  active: false,
  cancels: [],
  answer: () => Promise.resolve({}),
  setupCancels: [],
  setupCancelOptions: [],
  setupAnswer: () => Promise.resolve({}),
  sent: [],
  ends: new Map(),
  stream: () => Promise.resolve(),
  connect: () => undefined,
  query: () => Promise.resolve({}),
  instructionOptions: [],
};
function mockExecutionIdOf(params: unknown): unknown {
  if (typeof params !== 'object' || params === null) return undefined;
  return 'executionId' in params ? params.executionId : undefined;
}
jest.mock('../daemon-scope-resolver', () => ({
  getDaemonScopeResolver: (): Promise<unknown> =>
    Promise.resolve(() => Promise.resolve({})),
}));
jest.mock('@canopy/core-runtime/node', () => {
  const actual = jest.requireActual<typeof CoreRuntimeNode>(
    '@canopy/core-runtime/node',
  );
  return {
    ...actual,
    readFilesystemScope: (
      ...args: Parameters<typeof actual.readFilesystemScope>
    ): unknown =>
      mockDaemonSession.place === undefined
        ? actual.readFilesystemScope(...args)
        : Promise.resolve({
            byId: new Map([
              [
                'workspace',
                { kind: 'repo', absolutePath: mockDaemonSession.place },
              ],
            ]),
          }),
  };
});
jest.mock('../electron-daemon-access', () => {
  const actual = jest.requireActual<typeof DaemonAccess>(
    '../electron-daemon-access',
  );
  return {
    ...actual,
    getElectronDaemonFilesContext: (
      ...args: Parameters<typeof actual.getElectronDaemonFilesContext>
    ): ReturnType<typeof actual.getElectronDaemonFilesContext> =>
      mockDaemonSession.active && mockDaemonSession.hostFails === true
        ? Promise.reject(new Error('The data root could not be prepared.'))
        : mockDaemonSession.active
          ? Promise.resolve({
              authorityId: 'authority',
              canonicalDataRoot: 'data-root',
            })
          : actual.getElectronDaemonFilesContext(...args),
    getElectronDaemonConnections: (
      ...args: Parameters<typeof actual.getElectronDaemonConnections>
    ): unknown =>
      mockDaemonSession.active
        ? {
            get: (): Promise<unknown> => {
              mockDaemonSession.connect();
              const session = new AbortController();
              return Promise.resolve({
                client: {
                  signal: session.signal,
                  query: (
                    operation: string,
                    params: unknown,
                  ): Promise<unknown> => {
                    if (mockDaemonSession.dropOnQuery === true) {
                      session.abort();
                      return Promise.reject(
                        new Error('The session closed under the read.'),
                      );
                    }
                    return mockDaemonSession.query(operation, params);
                  },
                  instruction: (
                    operation: string,
                    params: unknown,
                    options?: unknown,
                  ): Promise<unknown> => {
                    if (operation === 'core.worktree.setup.cancel') {
                      // As the real client does, check the wire request
                      // before transport; an invalid one never arrives.
                      const protocol = jest.requireActual<typeof Protocol>(
                        '@canopy/protocol/canopy-core',
                      );
                      const metadata =
                        typeof options === 'object' &&
                        options !== null &&
                        'metadata' in options
                          ? options.metadata
                          : undefined;
                      const valid = protocol
                        .composeCanopyOperationEnvelopes(
                          operation,
                          protocol.CORE_WORKTREE_SETUP_INSTRUCTIONS[operation],
                        )
                        .request.safeParse({
                          jsonrpc: '2.0',
                          id: 0,
                          method: operation,
                          params: Object.assign(
                            {},
                            params,
                            metadata === undefined ? {} : { _meta: metadata },
                          ),
                        }).success;
                      if (!valid)
                        return Promise.reject(
                          new Error('Invalid request metadata.'),
                        );
                      mockDaemonSession.setupCancels.push(params);
                      mockDaemonSession.setupCancelOptions.push(options);
                      return mockDaemonSession.setupAnswer(params);
                    }
                    if (operation !== 'worker.script.execute') {
                      mockDaemonSession.instructionOptions.push(options);
                      mockDaemonSession.cancels.push(params);
                      return mockDaemonSession.answer(params);
                    }
                    const executionId = mockExecutionIdOf(params);
                    mockDaemonSession.sent.push(executionId);
                    mockDaemonSession.ends.get(executionId)?.();
                    return Promise.resolve({
                      executionId,
                      status: 'success',
                      exitCode: 0,
                      timedOut: false,
                      durationMs: 1,
                      outputBytes: 0,
                      outputTruncated: false,
                      recorded: true,
                    });
                  },
                  openStream: async (
                    _operation: string,
                    params: unknown,
                  ): Promise<unknown> => {
                    await mockDaemonSession.stream();
                    return {
                      onFrame: (
                        listener: (frame: unknown) => void,
                      ): (() => void) => {
                        mockDaemonSession.ends.set(
                          mockExecutionIdOf(params),
                          () => listener({ kind: 'end', outcome: 'completed' }),
                        );
                        return (): void => undefined;
                      },
                      close: (): void => undefined,
                    };
                  },
                },
              });
            },
          }
        : actual.getElectronDaemonConnections(...args),
  };
});

import type { CoreOperationAdapter } from '../core-operation-adapter';
import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { createWorkerScriptAdapter } from '../worker-script-adapter';
import { createCoreScriptDefinitionsAdapter } from '../core-script-definitions-adapter';
import { snapshotWorkCounters } from '@canopy/desktop-shared/node/work-counters';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import { operationFailurePresentation } from '@canopy/protocol/app-errors/operation-codes';
import {
  cancelWorktreeSetup,
  loadWorktreeScriptRuns,
  readScriptRunTail,
} from '../../services/scripts-service';
import {
  runDesktopScript,
  cancelScriptRuns,
  type ScriptInvocation,
} from '../../lib/script-execution';
import {
  isDaemonScriptRunEligible,
  scriptRunHistoryCaller,
} from '../../lib/daemon-script-route-context';
import { forwardedClearKey } from '../../lib/daemon-script-write-route';
import { forwardedDefinitionKey } from '../../lib/daemon-script-definition-route';
import {
  readScriptSourceInfo,
  readWorkspaceScriptCommands,
} from '../../lib/script-source-info';
import {
  saveProjectScripts,
  saveWorkspaceRepoScripts,
} from '../../lib/script-definition-saves';
import { DaemonScriptRuns } from '../../lib/daemon-script-runs';
import {
  desktopScriptWorker,
  setExternalScriptRuns,
  stopAllRunningShellScripts,
} from '../../lib/script-runner';
import {
  initializeUserEnvironmentRuntime,
  invalidateUserEnvironmentInjectionCache,
} from '../../lib/user-environment-runtime';
import { getDesktopExecutionSecrets } from '../../execution-secrets/owner';
import { markUnreachable } from '../electron-daemon-connection';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import { readEnvironmentConfig } from '../../lib/user-environment-store';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import * as paths from '../../lib/paths';
import {
  readUserEnvironmentSeed,
  userEnvironmentSeedRefusalCounts,
} from '../../lib/user-environment-persisted';
import {
  buildPipelineSecretBindings,
  buildScriptSecretBindings,
} from '../../execution-secrets/bindings';

const canaries = [
  'secret-canary-env-7f3a',
  'secret-canary-pat-91c2',
  'secret-canary-run-55d0',
];
let runtime: DesktopCanopyDispatcher;
let operations: CoreOperationAdapter;
let captured: WorkerScriptExecuteParams[];
let beforeWorker: () => void;
let logs: unknown[][];
let inWorker: boolean;
let config = createDefaultEnvironmentConfig('2026-11-05T00:00:00.000Z');
const originalEnv = process.env;

function quote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}
function command(): string {
  return `${quote(process.execPath)} -e 'process.stdout.write(JSON.stringify(process.env))'`;
}
function descriptor(key: string): ScriptDescriptor {
  return {
    scriptKey: key,
    scriptName: key,
    label: 'Secrets fixture',
    command: command(),
    lifecycle: 'custom',
    target: 'project',
  };
}
function scan(): void {
  for (const dir of ['ledger', 'logs']) {
    for (const name of readdirSync(join(mockRoot, dir))) {
      if (dir === 'logs' && !name.endsWith('.json')) continue;
      const bytes = readFileSync(join(mockRoot, dir, name));
      for (const canary of canaries)
        expect(bytes.includes(Buffer.from(canary))).toBe(false);
    }
  }
  for (const canary of canaries)
    expect(inspect(logs, { depth: null })).not.toContain(canary);
}
function parsedEnv(output: string): Record<string, unknown> {
  const line = output.slice(output.indexOf('{'), output.lastIndexOf('}') + 1);
  const value: unknown = JSON.parse(line);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Missing environment output');
  return Object.fromEntries(Object.entries(value));
}
async function run(key: string): Promise<Record<string, unknown>> {
  inWorker = false;
  const result = await runDesktopScript({
    projectId: 'workspace',
    worktreeId: 'worktree',
    context: { kind: 'project' },
    script: descriptor(key),
    invocation: 'manual-run',
    command: command(),
    shell: { mac: 'bash', linux: 'bash' },
    timeoutSeconds: 10,
    interactive: false,
    runId: key,
  });
  expect(result.response.success).toBe(true);
  return parsedEnv(result.response.output);
}
beforeEach(() => {
  mockRoot = mkdtempSync(join(tmpdir(), 'desktop-script-secrets-'));
  for (const name of ['ledger', 'logs', 'checkout', 'fixtures', 'home'])
    mkdirSync(join(mockRoot, name));
  process.env = {
    NODE_ENV: 'test',
    HOME: join(mockRoot, 'home'),
    USER: 'fixture',
    PATH: originalEnv.PATH,
    SHELL: '/bin/bash',
    TMPDIR: originalEnv.TMPDIR,
  };
  logs = [];
  captured = [];
  inWorker = false;
  beforeWorker = (): void => undefined;
  mockPlatform.value = undefined;
  for (const name of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, name).mockImplementation((...args: unknown[]): void => {
      logs.push(args);
    });
    jest.spyOn(log, name).mockImplementation((...args: unknown[]): void => {
      logs.push(args);
    });
  }
  const now = '2026-11-05T00:00:00.000Z';
  config = createDefaultEnvironmentConfig(now);
  config.environments.push({
    id: 'secrets',
    name: 'Secrets',
    parentId: null,
    isDefault: false,
    uiMode: 'key-value',
    createdAt: now,
    updatedAt: now,
    variables: [
      { key: 'SECRET_KEY', value: canaries[0], secret: true },
      { key: 'EMPTY', value: '', secret: true },
      { key: 'PUBLIC_KEY', value: 'public' },
    ],
  });
  config.globalRuntimes.canopy = 'secrets';
  writeFileSync(
    join(mockRoot, 'fixtures', 'environments.json'),
    JSON.stringify({ version: 2, data: config }),
  );
  jest.mocked(readEnvironmentConfig).mockImplementation(() => {
    if (inWorker)
      expect(new Error().stack).toContain('/execution-secrets/reader');
    return Promise.resolve({ data: config, encryptionAvailable: true });
  });
  jest.mocked(readGitHubPatForExecution).mockImplementation(() => {
    if (inWorker)
      expect(new Error().stack).toContain('/execution-secrets/reader');
    return canaries[1];
  });
  jest
    .spyOn(paths, 'getWorktreeDir')
    .mockReturnValue(join(mockRoot, 'checkout'));
  jest
    .spyOn(paths, 'getWorktreeDataDir')
    .mockReturnValue(join(mockRoot, 'checkout'));
  jest
    .spyOn(paths, 'resolveScriptRunDir')
    .mockReturnValue(join(mockRoot, 'logs'));
  invalidateUserEnvironmentInjectionCache();
  initializeUserEnvironmentRuntime();
  registerSecretsEnvInjector(() => ({ GH_TOKEN: canaries[1] }));
  operations = createCoreOperationAdapter({
    ledgerPath: (): string => join(mockRoot, 'ledger', 'operations.sqlite'),
  });
  const adapter = createWorkerScriptAdapter();
  const execute = adapter.instructions['worker.script.execute'];
  adapter.instructions['worker.script.execute'] = (
    params,
    context,
  ): ReturnType<typeof execute> => {
    captured.push(params);
    beforeWorker();
    inWorker = true;
    jest.mocked(readEnvironmentConfig).mockClear();
    jest.mocked(readGitHubPatForExecution).mockClear();
    return execute(params, context);
  };
  runtime = createDesktopRuntime({
    operationAdapter: operations,
    workerScriptAdapter: adapter,
    shutdownTimeoutMs: 25,
  });
});
afterEach(async () => {
  try {
    await runtime.shutdown();
    scan();
  } finally {
    invalidateUserEnvironmentInjectionCache();
    process.env = originalEnv;
    jest.restoreAllMocks();
    rmSync(mockRoot, { recursive: true, force: true });
  }
});

afterAll(() => {
  registerSecretsEnvInjector(null);
  registerUserEnvironmentInjector(null);
});

it('a script run receives its secrets only by redeeming its bindings', async () => {
  const env = await run('project');
  expect(env.SECRET_KEY).toBe(canaries[0]);
  expect(env.GH_TOKEN).toBe(canaries[1]);
  expect(env.EMPTY).toBe('');
  expect(env.PUBLIC_KEY).toBe('public');
  const params = captured[0];
  if (!params) throw new Error('Missing dispatch');
  expect(params.secrets?.length).toBeGreaterThan(0);
  const [parent] = (
    await operations.service.list({ kinds: ['core.script.run'], limit: 10 })
  ).items;
  if (!parent) throw new Error('Missing operation');
  const [delegation] = await runtime.localWorker.listDelegations(
    parent.operationId,
  );
  expect(delegation?.secrets).toEqual(
    executionSecretFingerprints(params.secrets),
  );
  expect(readEnvironmentConfig).toHaveBeenCalledTimes(1);
  expect(readGitHubPatForExecution).toHaveBeenCalledTimes(1);
});
it('a removed value refuses the run before it is logged', async () => {
  beforeWorker = (): void => {
    config.environments = config.environments.filter(
      (environment) => environment.id !== 'secrets',
    );
  };
  const started = jest.fn();
  await expect(
    runDesktopScript(
      {
        projectId: 'workspace',
        worktreeId: 'worktree',
        context: { kind: 'project' },
        script: descriptor('removed'),
        invocation: 'manual-run',
        command: command(),
        timeoutSeconds: 10,
        interactive: false,
        runId: 'removed',
      },
      { observer: { onProcessStarted: started } },
    ),
  ).rejects.toMatchObject({
    payload: { code: 'worker.executionSecret.unavailable' },
  });
  expect(started).not.toHaveBeenCalled();
  expect(readdirSync(join(mockRoot, 'logs'))).toEqual([]);
  const [child] = (
    await operations.service.list({
      kinds: ['worker.script.execute'],
      limit: 10,
    })
  ).items;
  expect(child?.error?.code).toBe('worker.executionSecret.unavailable');
});
it('no secret value reaches the ledger, run records or logs', async () => {
  await run('scan-project');
  scan();
});

it('refuses an unreadable environment before dispatch', async () => {
  jest
    .mocked(readEnvironmentConfig)
    .mockRejectedValueOnce(new Error(canaries[0]));
  await expect(run('unreadable-environment')).rejects.toMatchObject({
    payload: { code: 'worker.executionSecret.unavailable' },
  });
  expect(captured).toEqual([]);
});

it('stops a launch while binding discovery is pending', async () => {
  const stage = jest.spyOn(getDesktopExecutionSecrets(), 'stage');
  let release: (() => void) | undefined;
  let entered: (() => void) | undefined;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  jest.mocked(readEnvironmentConfig).mockImplementationOnce(() => {
    entered?.();
    return new Promise((resolve) => {
      release = (): void =>
        resolve({ data: config, encryptionAvailable: true });
    });
  });
  const started = jest.fn();
  const launch = runDesktopScript(
    {
      projectId: 'workspace',
      worktreeId: 'worktree',
      context: { kind: 'project' },
      script: descriptor('pending-discovery'),
      invocation: 'manual-run',
      command: command(),
      timeoutSeconds: 10,
      interactive: false,
      runId: 'pending-discovery',
    },
    { observer: { onProcessStarted: started } },
  );
  await waiting;
  const stopped = await cancelScriptRuns({
    projectId: 'workspace',
    worktreeId: 'worktree',
    scriptKey: 'pending-discovery',
    runId: 'pending-discovery',
  });
  release?.();
  const result = await launch;
  expect(started).not.toHaveBeenCalled();
  expect(captured).toEqual([]);
  expect(result.response.success).toBe(false);
  expect(stage).not.toHaveBeenCalled();
  expect(result.logRef).toBeNull();
  expect(readdirSync(join(mockRoot, 'logs'))).toEqual([]);
  expect(stopped.stopped.map((run) => run.executionId)).toContain(
    'pending-discovery',
  );
});

// CAN-4737: worktree setup and workspace lifecycle runs execute on the
// daemon, as main's own lifecycle work; Electron main still redeems their
// secrets. A quit stops them, as on develop; a setup cancel after a relaunch
// finds, from the run log, a setup run that outlived Electron (a crash).
describe('lifecycle script runs on the daemon (CAN-4737)', () => {
  beforeEach(() => {
    mockDaemonRoute.contexts = [];
    mockDaemonRoute.sent = [];
    mockDaemonRoute.reply = 'served';
    mockDaemonRoute.select = true;
    // Placement decides as macOS; a run kept here executes on the real host.
    mockPlatform.value = 'darwin';
    beforeWorker = (): void => {
      mockPlatform.value = undefined;
    };
  });
  function lifecycleRun(
    key: string,
    invocation: ScriptInvocation,
  ): ReturnType<typeof runDesktopScript> {
    inWorker = false;
    return runDesktopScript({
      projectId: 'workspace',
      worktreeId: 'worktree',
      context: { kind: 'project' },
      script: descriptor(key),
      invocation,
      command: command(),
      timeoutSeconds: 10,
      interactive: false,
      backgroundPriority: true,
      runId: key,
    });
  }

  it('sends a worktree setup run to the daemon at background priority, secrets bound', async () => {
    const result = await lifecycleRun('setup', 'automatic-setup');
    expect(mockDaemonRoute.contexts).toEqual([
      { localWindow: false, lifecycle: true },
    ]);
    expect(mockDaemonRoute.sent).toHaveLength(1);
    const [sent] = mockDaemonRoute.sent;
    expect(sent?.priority).toBe('background');
    expect(sent?.record?.invocation).toBe('automatic-setup');
    expect(sent?.secrets?.length).toBeGreaterThan(0);
    expect(result.response).toMatchObject({
      success: true,
      exitCode: 0,
      output: 'from-daemon',
    });
    // Nothing ran in this process, so this process wrote no run log.
    expect(readdirSync(join(mockRoot, 'logs'))).toEqual([]);
  });

  it('sends a workspace lifecycle run to the daemon', async () => {
    await lifecycleRun('workspace-setup', 'workspace-lifecycle');
    expect(
      mockDaemonRoute.sent.map((params) => params.record?.invocation),
    ).toEqual(['workspace-lifecycle']);
  });

  it('keeps a lifecycle run that names a shell in process; an empty shell setting still goes to the daemon', async () => {
    // The daemon resolves a named shell on its own PATH, not Electron's.
    const run = (
      key: string,
      shell: ScriptDescriptor['shell'],
    ): ReturnType<typeof runDesktopScript> => {
      inWorker = false;
      return runDesktopScript({
        projectId: 'workspace',
        worktreeId: 'worktree',
        context: { kind: 'project' },
        script: { ...descriptor(key), shell },
        invocation: 'automatic-setup',
        command: command(),
        timeoutSeconds: 10,
        interactive: false,
        backgroundPriority: true,
        runId: key,
      });
    };
    const named = await run('named-shell', { mac: 'bash', linux: 'bash' });
    expect(mockDaemonRoute.contexts).toEqual([]);
    expect(mockDaemonRoute.sent).toEqual([]);
    expect(named.response.success).toBe(true);
    // The in-process run reset placement to the real host; decide as macOS.
    mockPlatform.value = 'darwin';
    await run('empty-shell', {});
    expect(
      mockDaemonRoute.sent.map((params) => params.record?.script.scriptKey),
    ).toEqual(['empty-shell']);
  });

  it('keeps a Windows or Linux lifecycle run with no shell in process; macOS sends it to the daemon', async () => {
    // Only macOS's default shell comes from the run's own SHELL.
    for (const platform of ['win32', 'linux'] as const) {
      mockPlatform.value = platform;
      const result = await lifecycleRun(platform, 'automatic-setup');
      expect(result.response.success).toBe(true);
    }
    expect(mockDaemonRoute.contexts).toEqual([]);
    expect(mockDaemonRoute.sent).toEqual([]);
    expect(captured.map((params) => params.executionId)).toEqual([
      'win32',
      'linux',
    ]);
    mockPlatform.value = 'darwin';
    await lifecycleRun('darwin', 'automatic-setup');
    expect(
      mockDaemonRoute.sent.map((params) => params.record?.script.scriptKey),
    ).toEqual(['darwin']);
  });

  it('keeps a macOS lifecycle run in process when its environment has no absolute SHELL', async () => {
    // Without one, Electron falls back to bash and the daemon to the account's login shell.
    const userShell = (entry: UserEnvironmentEntry): void => {
      config.environments
        .find((environment) => environment.id === 'secrets')
        ?.variables.push(entry);
      writeFileSync(
        join(mockRoot, 'fixtures', 'environments.json'),
        JSON.stringify({ version: 2, data: config }),
      );
      invalidateUserEnvironmentInjectionCache();
    };
    const cases: [string, () => void][] = [
      [
        'unset',
        (): void => {
          delete process.env.SHELL;
        },
      ],
      [
        'relative',
        (): void => {
          process.env.SHELL = 'zsh';
        },
      ],
      // Electron's SHELL is absolute; the user's value for the run is not.
      [
        'override',
        (): void => {
          process.env.SHELL = '/bin/bash';
          userShell({ key: 'SHELL', value: 'zsh' });
        },
      ],
      // A secret's value is not known before the run.
      [
        'secret',
        (): void => {
          config.environments
            .find((environment) => environment.id === 'secrets')
            ?.variables.pop();
          userShell({ key: 'SHELL', value: '/bin/bash', secret: true });
        },
      ],
    ];
    for (const [key, arrange] of cases) {
      arrange();
      const result = await lifecycleRun(key, 'automatic-setup');
      expect(result.response.success).toBe(true);
    }
    expect(mockDaemonRoute.contexts).toEqual([]);
    expect(mockDaemonRoute.sent).toEqual([]);
    expect(captured.map((params) => params.executionId)).toEqual([
      'unset',
      'relative',
      'override',
      'secret',
    ]);
  });

  it('keeps a manual run outside the lifecycle route in process', async () => {
    const env = await run('manual');
    expect(env.PUBLIC_KEY).toBe('public');
    expect(mockDaemonRoute.contexts).toEqual([]);
    expect(mockDaemonRoute.sent).toEqual([]);
  });

  it('fails a setup run whose daemon stopped answering after the send, with no rerun here', async () => {
    mockDaemonRoute.reply = 'unreachable';
    await expect(lifecycleRun('lost', 'automatic-setup')).rejects.toMatchObject(
      {
        payload: { code: 'worker.script.placementUnreachable' },
      },
    );
    expect(mockDaemonRoute.sent).toHaveLength(1);
    expect(readdirSync(join(mockRoot, 'logs'))).toEqual([]);
  });

  it('admits a background run on the route and still refuses a terminal-backed one', () => {
    const params: WorkerScriptExecuteParams = {
      scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
      executionId: 'eligibility',
      context: { kind: 'project' },
      command: 'true',
      shellStartup: 'interactive',
      timeoutMs: 1_000,
      priority: 'background',
      record: {
        script: descriptor('eligibility'),
        invocation: 'automatic-setup',
      },
    };
    expect(isDaemonScriptRunEligible(params)).toBe(true);
    expect(isDaemonScriptRunEligible({ ...params, terminal: {} })).toBe(false);
  });

  it('a quit stops every daemon run, setup and workspace lifecycle included', () => {
    const runs = new DaemonScriptRuns({
      sweep: (): Promise<void> => Promise.resolve(),
    });
    const begin = (
      runId: string,
      invocation: ScriptInvocation,
    ): ReturnType<DaemonScriptRuns['begin']> =>
      runs.begin({
        projectId: 'workspace',
        worktreeId: 'worktree',
        scriptKey: runId,
        runId,
        invocation,
      });
    const setup = begin('setup', 'automatic-setup');
    const workspace = begin('workspace', 'workspace-lifecycle');
    const manual = begin('manual', 'manual-run');
    runs.stopAll();
    // Survival across a quit waits for create on the daemon (C1/C2): the
    // runtime's shutdown would cancel a routed run anyway.
    expect(setup.signal.aborted).toBe(true);
    expect(workspace.signal.aborted).toBe(true);
    expect(manual.signal.aborted).toBe(true);
  });

  it('a quit still stops a setup run Electron main runs itself', async () => {
    mockDaemonRoute.select = false;
    const pidFile = join(mockRoot, 'fixtures', 'in-process-setup.pid');
    const alive = (pid: number): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        // ESRCH: the script's own child can't refuse the probe with EPERM.
        return false;
      }
    };
    const settle = async (done: () => boolean): Promise<void> => {
      const deadline = Date.now() + 5_000;
      while (!done()) {
        if (Date.now() > deadline)
          throw new Error('The awaited state never came.');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    const launch = runDesktopScript({
      projectId: 'workspace',
      worktreeId: 'worktree',
      context: { kind: 'project' },
      script: descriptor('in-process-setup'),
      invocation: 'automatic-setup',
      command: `${quote(process.execPath)} -e 'require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => undefined, 30000)'`,
      timeoutSeconds: 60,
      interactive: false,
      backgroundPriority: true,
      runId: 'in-process-setup',
    });
    // The stop must reach the script itself, not only its starting shell.
    await settle(() =>
      readdirSync(join(mockRoot, 'fixtures')).includes('in-process-setup.pid'),
    );
    await settle(() => readFileSync(pidFile, 'utf8') !== '');
    const pid = Number(readFileSync(pidFile, 'utf8'));
    stopAllRunningShellScripts();
    const result = await launch;
    expect(mockDaemonRoute.sent).toEqual([]);
    // Cancelled, as the worker records a run: no exit code and no timeout.
    expect(result.response).toMatchObject({
      success: false,
      exitCode: null,
      timedOut: false,
    });
    await settle(() => !alive(pid));
    // On Linux, `bash -li` can ignore SIGTERM while it sources the profile, so the stop ends at FORCE_KILL_DELAY_MS (5 s).
  }, 15_000);

  it('a setup cancel still drains a daemon setup run', async () => {
    const runs = new DaemonScriptRuns({
      sweep: (): Promise<void> => Promise.resolve(),
    });
    const setup = runs.begin({
      projectId: 'workspace',
      worktreeId: 'worktree',
      scriptKey: 'setup',
      runId: 'setup',
      invocation: 'automatic-setup',
    });
    setup.markStarted();
    setup.signal.addEventListener('abort', () => setup.end());
    const stopped = await runs.drainMatching(
      { projectId: 'workspace', worktreeId: 'worktree' },
      (tracking) => tracking.invocation === 'automatic-setup',
    );
    expect(setup.signal.aborted).toBe(true);
    expect(stopped.map((run) => run.tracking?.runId)).toEqual(['setup']);
  });

  it('a setup cancel drains the daemon before it stops a mirrored setup run', async () => {
    // A plain stop could settle the run's logged row before the sweep reads
    // it, and the sweep would then skip the key.
    const abortedAtSweep: boolean[] = [];
    const mirror: { signal?: AbortSignal } = {};
    const runs = new DaemonScriptRuns({
      sweep: (): Promise<void> => {
        abortedAtSweep.push(mirror.signal?.aborted ?? true);
        return Promise.resolve();
      },
    });
    const setup = runs.begin({
      projectId: 'workspace',
      worktreeId: 'worktree',
      scriptKey: 'setup',
      runId: 'setup',
      invocation: 'automatic-setup',
    });
    mirror.signal = setup.signal;
    setup.markStarted();
    setup.signal.addEventListener('abort', () => setup.end());
    const stopped = await runs.drainMatching(
      { projectId: 'workspace', worktreeId: 'worktree' },
      (tracking) => tracking.invocation === 'automatic-setup',
    );
    expect(abortedAtSweep).toEqual([false]);
    expect(stopped.map((run) => run.tracking?.runId)).toEqual(['setup']);
  });

  // The daemon's run log after a relaunch: the latest row of each key, from
  // runs an earlier Electron main sent, none of them in this process. Like
  // the real sweep, the fake drains the keys of the rows `include` admits,
  // running ones by default.
  interface LoggedRow {
    status?: WorkerScriptExecution['status'];
    lifecycle?: WorkerScriptExecution['script']['lifecycle'];
    executionId?: string;
  }
  function loggedRun(
    key: string,
    invocation: ScriptInvocation,
    row: LoggedRow = {},
  ): WorkerScriptExecution {
    return {
      executionId: row.executionId ?? `earlier-${key}`,
      script: {
        ...descriptor(key),
        ...(row.lifecycle ? { lifecycle: row.lifecycle } : {}),
      },
      invocation,
      status: row.status ?? 'running',
      startedAt: new Date(0).toISOString(),
      completedAt: null,
      exitCode: null,
      timedOut: false,
      durationMs: 0,
    };
  }
  async function cancelAgainstRunLog(
    logged: Array<[string, ScriptInvocation, LoggedRow?]>,
  ): Promise<string[]> {
    const log = logged.map(([key, invocation, row]) =>
      loggedRun(key, invocation, row),
    );
    const drained: string[] = [];
    setExternalScriptRuns(
      new DaemonScriptRuns({
        sweep: (
          _projectId,
          _worktreeId,
          include = (execution): boolean => execution.status === 'running',
        ): Promise<void> => {
          drained.push(
            ...log
              .filter(include)
              .map((execution) => execution.script.scriptKey),
          );
          return Promise.resolve();
        },
      }),
    );
    try {
      await cancelWorktreeSetup({
        projectId: 'workspace',
        worktreeId: 'worktree',
      });
    } finally {
      setExternalScriptRuns(null);
    }
    return drained;
  }

  it('a setup cancel drains a setup run an earlier process sent, from the run log', async () => {
    expect(
      await cancelAgainstRunLog([
        ['setup', 'automatic-setup'],
        ['before-setup', 'workspace-lifecycle'],
      ]),
    ).toEqual(['setup', 'before-setup']);
  });

  it('a setup cancel leaves a running manual run of another script', async () => {
    expect(await cancelAgainstRunLog([['lint', 'manual-run']])).toEqual([]);
  });

  it('a setup cancel drains a setup key whose logged row is a later, settled manual run', async () => {
    // The surviving setup run is live in the daemon but hidden behind the row.
    expect(
      await cancelAgainstRunLog([
        ['setup', 'manual-run', { status: 'success', lifecycle: 'setup' }],
      ]),
    ).toEqual(['setup']);
  });

  it('a setup cancel aborts a matching run still being sent, without reporting it', async () => {
    const runs = new DaemonScriptRuns({
      sweep: (): Promise<void> => Promise.resolve(),
    });
    const sending = runs.begin({
      projectId: 'workspace',
      worktreeId: 'worktree',
      scriptKey: 'setup',
      runId: 'sending',
      invocation: 'automatic-setup',
    });
    sending.signal.addEventListener('abort', () => sending.end());
    const stopped = await runs.drainMatching(
      { projectId: 'workspace', worktreeId: 'worktree' },
      (tracking) => tracking.invocation === 'automatic-setup',
    );
    // Aborted, its send is fenced; never started, it is not reported.
    expect(sending.signal.aborted).toBe(true);
    expect(stopped).toEqual([]);
  });

  it('a setup cancel drains a setup key whose logged row is a run of this process, through the real sweep', async () => {
    // The route is mocked above; this row loads it for real, with only main's
    // daemon session faked, so the sweep's own row filter runs.
    const route = jest.requireActual<typeof DaemonScriptRoute>(
      '../../lib/daemon-script-route',
    );
    const registryList = jest
      .spyOn(desktopScriptWorker.registry, 'list')
      .mockReturnValue([
        {
          projectId: 'workspace',
          worktreeId: 'worktree',
          scriptKey: 'setup',
          runId: 'local-setup',
        },
      ]);
    const workerList = jest
      .spyOn(desktopScriptWorker, 'list')
      .mockResolvedValue({
        runs: [
          {
            execution: loggedRun('setup', 'manual-run', {
              executionId: 'local-setup',
              lifecycle: 'setup',
            }),
            lines: [],
          },
        ],
      });
    mockDaemonSession.active = true;
    mockDaemonSession.cancels = [];
    setExternalScriptRuns(route.daemonScriptRuns);
    try {
      await cancelWorktreeSetup({
        projectId: 'workspace',
        worktreeId: 'worktree',
      });
    } finally {
      mockDaemonSession.active = false;
      setExternalScriptRuns(null);
      registryList.mockRestore();
      workerList.mockRestore();
    }
    expect(mockDaemonSession.cancels).toEqual([
      {
        scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
        scriptKey: 'setup',
        drain: true,
      },
    ]);
  });

  it('a setup cancel waits for every key drain through the real sweep, even after one key refuses', async () => {
    const route = jest.requireActual<typeof DaemonScriptRoute>(
      '../../lib/daemon-script-route',
    );
    const workerList = jest
      .spyOn(desktopScriptWorker, 'list')
      .mockResolvedValue({
        runs: [
          { execution: loggedRun('setup', 'automatic-setup'), lines: [] },
          {
            execution: loggedRun('before-setup', 'workspace-lifecycle'),
            lines: [],
          },
        ],
      });
    const release: { drain?: () => void } = {};
    // `setup` refuses at once; `before-setup` is still exiting.
    mockDaemonSession.answer = (params): Promise<unknown> =>
      typeof params === 'object' &&
      params !== null &&
      'scriptKey' in params &&
      params.scriptKey === 'setup'
        ? Promise.reject(new Error('refused'))
        : new Promise((resolve) => {
            release.drain = (): void => resolve({});
          });
    mockDaemonSession.active = true;
    mockDaemonSession.cancels = [];
    setExternalScriptRuns(route.daemonScriptRuns);
    try {
      let returned = false;
      const cancel = cancelWorktreeSetup({
        projectId: 'workspace',
        worktreeId: 'worktree',
      }).then(() => {
        returned = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(mockDaemonSession.cancels).toHaveLength(2);
      expect(returned).toBe(false);
      release.drain?.();
      await cancel;
      expect(returned).toBe(true);
    } finally {
      release.drain?.();
      mockDaemonSession.active = false;
      mockDaemonSession.answer = (): Promise<unknown> => Promise.resolve({});
      setExternalScriptRuns(null);
      workerList.mockRestore();
    }
  });

  describe('a setup cancel asks the daemon first on macOS, through the real route (CAN-4737)', () => {
    const target = { workspaceId: 'workspace', worktreeId: 'worktree' };
    const drained = [{ scope: target, scriptKey: 'setup', drain: true }];
    async function cancelOn(platform: PlatformOperatingSystem): Promise<void> {
      const route = jest.requireActual<typeof DaemonScriptRoute>(
        '../../lib/daemon-script-route',
      );
      const workerList = jest
        .spyOn(desktopScriptWorker, 'list')
        .mockResolvedValue({
          runs: [
            { execution: loggedRun('setup', 'automatic-setup'), lines: [] },
          ],
        });
      mockPlatform.value = platform;
      mockDaemonSession.active = true;
      mockDaemonSession.cancels = [];
      mockDaemonSession.setupCancels = [];
      mockDaemonSession.setupCancelOptions = [];
      setExternalScriptRuns(route.daemonScriptRuns);
      try {
        await cancelWorktreeSetup({
          projectId: 'workspace',
          worktreeId: 'worktree',
        });
      } finally {
        mockDaemonSession.active = false;
        setExternalScriptRuns(null);
        workerList.mockRestore();
      }
    }
    afterEach(() => {
      mockDaemonSession.setupAnswer = (): Promise<unknown> =>
        Promise.resolve({});
    });

    it('sends the worktree to the daemon before the per-key sweep', async () => {
      const drainsBefore: number[] = [];
      mockDaemonSession.setupAnswer = (): Promise<unknown> => {
        drainsBefore.push(mockDaemonSession.cancels.length);
        return Promise.resolve({});
      };
      const sentAfter = Date.now();
      await cancelOn('darwin');
      expect(mockDaemonSession.setupCancels).toEqual([target]);
      // The daemon gets main's deadline, so it never drains after the fence drops.
      const [options] = mockDaemonSession.setupCancelOptions;
      const deadlineAt =
        typeof options === 'object' &&
        options !== null &&
        'metadata' in options &&
        typeof options.metadata === 'object' &&
        options.metadata !== null &&
        'deadlineAt' in options.metadata &&
        typeof options.metadata.deadlineAt === 'string'
          ? Date.parse(options.metadata.deadlineAt)
          : Number.NaN;
      expect(deadlineAt).toBeGreaterThan(sentAfter);
      expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 10_000);
      expect(drainsBefore).toEqual([0]);
      expect(mockDaemonSession.cancels).toEqual(drained);
    });

    it('still drains the run by key when the daemon refuses the setup cancel', async () => {
      mockDaemonSession.setupAnswer = (): Promise<unknown> =>
        Promise.reject(new Error('refused'));
      await cancelOn('darwin');
      expect(mockDaemonSession.setupCancels).toEqual([target]);
      expect(mockDaemonSession.cancels).toEqual(drained);
    });

    it.each(['linux', 'win32'] as const)(
      'sends no setup cancel on %s, where lifecycle runs stay in process, and still drains by key',
      async (platform) => {
        await cancelOn(platform);
        expect(mockDaemonSession.setupCancels).toEqual([]);
        expect(mockDaemonSession.cancels).toEqual(drained);
      },
    );
  });

  describe('a setup cancel fences a send its sweep overlaps, through the real route', () => {
    const route = (): typeof DaemonScriptRoute =>
      jest.requireActual<typeof DaemonScriptRoute>(
        '../../lib/daemon-script-route',
      );
    let releaseDrain = (): void => undefined;
    // Bounded below Jest's timeout, so a failed row's wait cannot resume
    // against a later row's mocks.
    async function until(done: () => boolean): Promise<void> {
      const deadline = Date.now() + 2_000;
      while (!done()) {
        if (Date.now() > deadline)
          throw new Error('The awaited state never came.');
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    function sendRun(
      key: string,
      invocation: ScriptInvocation,
      worktreeId = 'worktree',
      signal = new AbortController().signal,
    ): ReturnType<typeof DaemonScriptRoute.executeScriptInDaemon> {
      return route().executeScriptInDaemon({
        params: {
          scope: { workspaceId: 'workspace', worktreeId },
          executionId: `${key}-${worktreeId}`,
          context: { kind: 'project' },
          command: 'true',
          shellStartup: 'interactive',
          timeoutMs: 10_000,
          priority: 'background',
          record: { script: descriptor(key), invocation },
        },
        signal,
        worker: desktopScriptWorker,
      });
    }
    function send(
      key: string,
      invocation: ScriptInvocation,
      worktreeId = 'worktree',
      signal = new AbortController().signal,
    ): Promise<string> {
      return sendRun(key, invocation, worktreeId, signal).then(
        ({ result }) => result.status,
      );
    }
    function cancelSetup(): Promise<void> {
      return cancelWorktreeSetup({
        projectId: 'workspace',
        worktreeId: 'worktree',
      });
    }
    beforeEach(() => {
      // Paths resolve under this test's root, not the host's data directory.
      process.env.CANOPY_DATA_DIR = join(mockRoot, 'data');
      // The run logs and starts where the daemon's would, so it is sent.
      jest
        .spyOn(paths, 'resolveScriptRunDir')
        .mockImplementation((workspaceId, worktreeId) =>
          join(
            getResolvedCanopyDataDir().path,
            'workspaces',
            workspaceId,
            'script-runs',
            worktreeStorageKey(workspaceId, worktreeId),
          ),
        );
      mockDaemonSession.place = join(mockRoot, 'checkout');
      // A running setup row, whose drain stays pending until released.
      jest.spyOn(desktopScriptWorker, 'list').mockResolvedValue({
        runs: [{ execution: loggedRun('setup', 'automatic-setup'), lines: [] }],
      });
      mockDaemonSession.answer = (): Promise<unknown> =>
        new Promise((resolve) => {
          releaseDrain = (): void => resolve({});
        });
      mockDaemonSession.active = true;
      mockDaemonSession.cancels = [];
      mockDaemonSession.sent = [];
      mockDaemonSession.ends = new Map();
      setExternalScriptRuns(route().daemonScriptRuns);
    });
    afterEach(() => {
      releaseDrain();
      mockDaemonSession.active = false;
      mockDaemonSession.place = undefined;
      mockDaemonSession.answer = (): Promise<unknown> => Promise.resolve({});
      mockDaemonSession.stream = (): Promise<void> => Promise.resolve();
      mockDaemonSession.connect = (): void => undefined;
      setExternalScriptRuns(null);
    });

    it('a setup run that reaches its send during the sweep is not sent and ends cancelled; the drain still answers', async () => {
      const gate: { open?: () => void } = {};
      mockDaemonSession.stream = (): Promise<void> =>
        new Promise((resolve) => {
          gate.open = resolve;
        });
      // Begun, its output stream opening, but not sent when the cancel starts.
      const status = send('setup', 'automatic-setup');
      await until(() => gate.open !== undefined);
      const cancel = cancelSetup();
      await until(() => mockDaemonSession.cancels.length > 0);
      gate.open?.();
      expect(await status).toBe('cancelled');
      expect(mockDaemonSession.sent).toEqual([]);
      releaseDrain();
      await cancel;
      expect(mockDaemonSession.cancels).toEqual([
        {
          scope: { workspaceId: 'workspace', worktreeId: 'worktree' },
          scriptKey: 'setup',
          drain: true,
        },
      ]);
    });

    it('a setup run whose caller aborts while the route gets its send session is not sent and ends cancelled', async () => {
      const caller = new AbortController();
      let streamOpened = false;
      mockDaemonSession.stream = (): Promise<void> => {
        streamOpened = true;
        return Promise.resolve();
      };
      // The first session handed out after the stream opened is the send's.
      mockDaemonSession.connect = (): void => {
        if (streamOpened) caller.abort();
      };
      // The abort also sends the run's cancel; it settles here, not in a
      // later row.
      mockDaemonSession.answer = (): Promise<unknown> =>
        Promise.resolve({ stopped: [] });
      expect(
        await send('setup', 'automatic-setup', 'worktree', caller.signal),
      ).toBe('cancelled');
      expect(mockDaemonSession.sent).toEqual([]);
    });

    it('a run of another key, or of another worktree, still sends during the sweep; a setup run sends after it', async () => {
      const cancel = cancelSetup();
      await until(() => mockDaemonSession.cancels.length > 0);
      expect(await send('lint', 'manual-run')).toBe('success');
      expect(await send('setup', 'automatic-setup', 'other')).toBe('success');
      releaseDrain();
      await cancel;
      // Released with the sweep, the fence leaves the next setup run alone.
      expect(await send('setup', 'automatic-setup')).toBe('success');
      expect(mockDaemonSession.sent).toEqual([
        'lint-worktree',
        'setup-other',
        'setup-worktree',
      ]);
    });

    it('a setup run whose send session is lost is not sent and runs in process at once, as unreachable', async () => {
      const fallback = jest
        .spyOn(getElectronDaemonHealth(), 'noteFallback')
        .mockImplementation(() => undefined);
      let streamOpened = false;
      mockDaemonSession.stream = (): Promise<void> => {
        streamOpened = true;
        return Promise.resolve();
      };
      // The first session asked for after the stream opened is the send's.
      mockDaemonSession.connect = (): void => {
        if (streamOpened)
          throw markUnreachable(
            new Error('The daemon connection was lost.'),
            'connection_lost',
          );
      };
      const started = Date.now();
      const { result, servedByDaemon } = await sendRun(
        'setup',
        'automatic-setup',
      );
      // The 30 s run-log poll that follows a sent run never ran.
      expect(Date.now() - started).toBeLessThan(10_000);
      expect(mockDaemonSession.sent).toEqual([]);
      expect(servedByDaemon).toBe(false);
      expect(result.status).toBe('success');
      expect(fallback).toHaveBeenCalledWith('scripts', 'connection_lost');
    });

    it('a setup run whose caller aborts while its send session is lost ends cancelled without running here', async () => {
      jest
        .spyOn(getElectronDaemonHealth(), 'noteFallback')
        .mockImplementation(() => undefined);
      const inProcess = jest.spyOn(desktopScriptWorker, 'execute');
      const caller = new AbortController();
      let streamOpened = false;
      mockDaemonSession.stream = (): Promise<void> => {
        streamOpened = true;
        return Promise.resolve();
      };
      mockDaemonSession.connect = (): void => {
        if (!streamOpened) return;
        caller.abort();
        throw markUnreachable(
          new Error('The daemon connection was lost.'),
          'connection_lost',
        );
      };
      const { result, servedByDaemon } = await sendRun(
        'setup',
        'automatic-setup',
        'worktree',
        caller.signal,
      );
      expect(result.status).toBe('cancelled');
      expect(servedByDaemon).toBe(false);
      expect(mockDaemonSession.sent).toEqual([]);
      // Not handed to this process's worker, so no run log replaces the last.
      expect(inProcess).not.toHaveBeenCalled();
    });
  });
});

// CAN-9913 (Ruling 17:00 UK Dec 11, option b): a window's or the renderer
// relay's script run read, clear or definition read on a selected host fails
// closed as `unavailable` when the daemon is latched or can't be reached, and
// nothing runs in process. Other callers keep Electron main's own path.
describe('window script reads and clears fail closed without the daemon (CAN-9913)', () => {
  const scope = { workspaceId: 'workspace', worktreeId: 'worktree' };
  const windowCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: ['worker.script.read', 'core.script.read', 'core.script.write'],
  };
  const relayCaller: CanopyCallerDescriptor = {
    ...windowCaller,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:main',
  };
  const agentCaller: CanopyCallerDescriptor = {
    ...windowCaller,
    principalId: 'core',
    clientInstanceId: 'desktop-core',
  };
  type Caller = CanopyCallerDescriptor;
  /** The route counters each operation of {@link reads} records. */
  const counterOf: Record<string, string> = {
    'worker.script.execution.list': 'scripts.list',
    'worker.script.execution.get': 'scripts.get',
    'worker.script.execution.groupMembers': 'scripts.groupMembers',
    'worker.script.execution.clear': 'scripts.clear',
    'core.script.definition.list': 'scriptDefinitions.list',
    'core.script.definition.get': 'scriptDefinitions.get',
  };
  function routeCount(key: string): number {
    return snapshotWorkCounters().route[key] ?? 0;
  }
  /** A handler may answer synchronously; this always settles as a promise. */
  const settle = (call: () => unknown): Promise<unknown> =>
    Promise.resolve().then(call);
  function context(
    caller: Caller,
    idempotencyKey?: string,
  ): Parameters<
    ReturnType<
      typeof createWorkerScriptAdapter
    >['queries']['worker.script.execution.list']
  >[1] {
    return {
      requestId: 'request',
      caller,
      metadata: idempotencyKey === undefined ? {} : { idempotencyKey },
      signal: new AbortController().signal,
    };
  }
  let inProcessLoads: number;
  let adapter: ReturnType<typeof createWorkerScriptAdapter>;
  let hostCalls: string[];
  let definitions: ReturnType<typeof createCoreScriptDefinitionsAdapter>;
  const sessionLost = (): void => {
    throw markUnreachable(
      new Error('The daemon connection was lost.'),
      'connection_lost',
    );
  };
  beforeEach(() => {
    process.env.CANOPY_DATA_DIR = join(mockRoot, 'data');
    // The run logs are where the daemon keeps them, so the reads select it.
    jest
      .spyOn(paths, 'resolveScriptRunDir')
      .mockImplementation((workspaceId, worktreeId) =>
        join(
          getResolvedCanopyDataDir().path,
          'workspaces',
          workspaceId,
          'script-runs',
          worktreeStorageKey(workspaceId, worktreeId),
        ),
      );
    jest
      .spyOn(getElectronDaemonHealth(), 'noteFallback')
      .mockImplementation(() => undefined);
    inProcessLoads = 0;
    adapter = createWorkerScriptAdapter(() => {
      inProcessLoads += 1;
      return Promise.reject(new Error('ran in process'));
    });
    hostCalls = [];
    const inProcess = (name: string) => (): Promise<never> => {
      hostCalls.push(name);
      return Promise.reject(new Error('ran in process'));
    };
    definitions = createCoreScriptDefinitionsAdapter({
      resolve: inProcess('resolve'),
      readLocal: inProcess('readLocal'),
      localRevision: inProcess('localRevision'),
      inspect: inProcess('inspect'),
      change: inProcess('change'),
      errorCode: () => undefined,
    });
    mockDaemonSession.active = true;
    mockDaemonSession.connect = sessionLost;
  });
  afterEach(() => {
    mockDaemonSession.active = false;
    mockDaemonSession.connect = (): void => undefined;
    mockDaemonSession.answer = (): Promise<unknown> => Promise.resolve({});
  });

  function reads(caller: Caller): Array<[string, () => unknown]> {
    return [
      [
        'worker.script.execution.list',
        () =>
          adapter.queries['worker.script.execution.list'](
            { scope },
            context(caller),
          ),
      ],
      [
        'worker.script.execution.get',
        () =>
          adapter.queries['worker.script.execution.get'](
            { scope, scriptKey: 'dev' },
            context(caller),
          ),
      ],
      [
        'worker.script.execution.groupMembers',
        () =>
          adapter.queries['worker.script.execution.groupMembers'](
            { scope, scriptKey: 'dev', executionId: 'run' },
            context(caller),
          ),
      ],
      [
        'worker.script.execution.clear',
        () =>
          adapter.instructions['worker.script.execution.clear'](
            { scope, scriptKey: 'dev', executionId: 'run' },
            context(caller, 'clear-key'),
          ),
      ],
      [
        'core.script.definition.list',
        () =>
          definitions.queries['core.script.definition.list'](
            { target: { kind: 'workspace-root', workspaceId: 'workspace' } },
            context(caller),
          ),
      ],
      [
        'core.script.definition.get',
        () =>
          definitions.queries['core.script.definition.get'](
            {
              target: { kind: 'workspace-root', workspaceId: 'workspace' },
              name: 'dev',
            },
            context(caller),
          ),
      ],
    ];
  }

  for (const platform of ['darwin', 'linux', 'win32'] as const)
    for (const [label, caller] of [
      ['window', windowCaller],
      ['renderer relay', relayCaller],
    ] as const)
      it(`a ${label} call on ${platform} refuses as unavailable when the daemon can't be reached, and runs nothing in process`, async () => {
        mockPlatform.value = platform;
        for (const [operation, call] of reads(caller)) {
          const before = routeCount(
            `${counterOf[operation]}.daemon.unavailable`,
          );
          await expect(settle(call)).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
          expect([
            operation,
            inProcessLoads,
            hostCalls,
            routeCount(`${counterOf[operation]}.daemon.unavailable`) - before,
          ]).toEqual([operation, 0, [], 1]);
        }
      });

  it.each(
    (['darwin', 'linux', 'win32'] as const).flatMap((platform) => [
      [platform, 'window'] as const,
      [platform, 'renderer relay'] as const,
    ]),
  )(
    'on %s a %s call refuses as unavailable while the daemon is latched, without asking it or running in process',
    async (platform, label) => {
      mockPlatform.value = platform;
      jest.spyOn(getElectronDaemonHealth(), 'isLatched').mockReturnValue(true);
      let asked = 0;
      mockDaemonSession.connect = (): void => {
        asked += 1;
      };
      const caller = label === 'window' ? windowCaller : relayCaller;
      for (const [operation, call] of reads(caller)) {
        await expect(settle(call)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect([operation, asked, inProcessLoads, hostCalls]).toEqual([
          operation,
          0,
          0,
          [],
        ]);
      }
    },
  );

  it('a non-window caller keeps Electron main path, never asking the daemon', async () => {
    mockPlatform.value = 'linux';
    let asked = 0;
    mockDaemonSession.connect = (): void => {
      asked += 1;
    };
    for (const [operation, call] of reads(agentCaller)) {
      const error: unknown = await settle(call).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).not.toMatchObject({ payload: { kind: 'unavailable' } });
      expect([operation, asked]).toEqual([operation, 0]);
    }
    expect(inProcessLoads).toBe(1);
    expect(hostCalls.length).toBeGreaterThan(0);
  });

  it('every non-window call is counted direct, each one taking Electron main path', async () => {
    mockPlatform.value = 'win32';
    for (const [operation, call] of reads(agentCaller)) {
      const before = routeCount(`${counterOf[operation]}.direct`);
      await settle(call).catch(() => undefined);
      expect([
        operation,
        routeCount(`${counterOf[operation]}.direct`) - before,
      ]).toEqual([operation, 1]);
    }
  });

  it('a window clear refused for the outage keeps its key retryable on the daemon', async () => {
    mockPlatform.value = 'linux';
    const clear = (): Promise<unknown> =>
      settle(() =>
        adapter.instructions['worker.script.execution.clear'](
          { scope, scriptKey: 'dev', executionId: 'run' },
          context(windowCaller, 'retry-key'),
        ),
      );
    await expect(clear()).rejects.toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_idempotency_key' } },
    });
    mockDaemonSession.connect = (): void => undefined;
    mockDaemonSession.cancels = [];
    mockDaemonSession.instructionOptions = [];
    // The first send's reply is lost: that loss is the answer, with nothing
    // cleared in process, and the retry sends the same derived key.
    let replies = 0;
    mockDaemonSession.answer = (): Promise<unknown> =>
      replies++ === 0
        ? Promise.reject(new Error('The reply was lost.'))
        : Promise.resolve({ cleared: true });
    await expect(clear()).rejects.toThrow('The reply was lost.');
    await expect(clear()).resolves.toEqual({ cleared: true });
    const key = forwardedClearKey(windowCaller.principalId, 'retry-key');
    expect(mockDaemonSession.instructionOptions).toEqual([
      { metadata: { idempotencyKey: key } },
      { metadata: { idempotencyKey: key } },
    ]);
    expect(mockDaemonSession.cancels).toEqual([
      { scope, scriptKey: 'dev', executionId: 'run' },
      { scope, scriptKey: 'dev', executionId: 'run' },
    ]);
    expect(inProcessLoads).toBe(0);
  });

  it.each([{}, { targetId: 'in_process_worker' }])(
    'the local authority with target %j fails closed and only the authority is stripped on retry',
    async (target) => {
      mockPlatform.value = 'linux';
      const local = { ...scope, ...target, authorityId: 'local-desktop' };
      const clear = (): Promise<unknown> =>
        settle(() =>
          adapter.instructions['worker.script.execution.clear'](
            { scope: local, scriptKey: 'dev', executionId: 'run' },
            context(windowCaller, 'local-key'),
          ),
        );
      await expect(
        settle(() =>
          adapter.queries['worker.script.execution.list'](
            { scope: local },
            context(windowCaller),
          ),
        ),
      ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
      await expect(clear()).rejects.toMatchObject({
        payload: { kind: 'unavailable' },
      });
      expect(inProcessLoads).toBe(0);
      mockDaemonSession.connect = (): void => undefined;
      mockDaemonSession.cancels = [];
      mockDaemonSession.answer = (): Promise<unknown> =>
        Promise.resolve({ cleared: true });
      await expect(clear()).resolves.toEqual({ cleared: true });
      expect(mockDaemonSession.cancels).toEqual([
        {
          scope: { ...scope, ...target },
          scriptKey: 'dev',
          executionId: 'run',
        },
      ]);
    },
  );

  it('a host that cannot be prepared fails the first window read and clear closed, as unreachable', async () => {
    mockPlatform.value = 'win32';
    mockDaemonSession.hostFails = true;
    try {
      for (const [operation, call] of reads(windowCaller)) {
        await expect(settle(call)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
        expect([operation, inProcessLoads, hostCalls]).toEqual([
          operation,
          0,
          [],
        ]);
      }
    } finally {
      mockDaemonSession.hostFails = false;
    }
  });

  it.each(
    (['darwin', 'linux', 'win32'] as const).flatMap((platform) => [
      [platform, 'window'] as const,
      [platform, 'renderer relay'] as const,
    ]),
  )(
    'on %s a session that closes under a %s read fails it closed, with nothing read in process',
    async (platform, label) => {
      mockPlatform.value = platform;
      mockDaemonSession.connect = (): void => undefined;
      mockDaemonSession.dropOnQuery = true;
      try {
        for (const [operation, call] of reads(
          label === 'window' ? windowCaller : relayCaller,
        )) {
          if (operation === 'worker.script.execution.clear') continue;
          await expect(settle(call)).rejects.toMatchObject({
            payload: { kind: 'unavailable' },
          });
          expect([operation, inProcessLoads, hostCalls]).toEqual([
            operation,
            0,
            [],
          ]);
        }
      } finally {
        mockDaemonSession.dropOnQuery = false;
      }
    },
  );

  it('a Remote Control bridge keeps the in-process path during an outage while project targets and the local layer fail closed for window callers (CAN-9907 R019)', async () => {
    for (const platform of ['darwin', 'linux', 'win32'] as const) {
      mockPlatform.value = platform;
      const routedCalls: Array<() => unknown> = [
        (): unknown =>
          definitions.queries['core.script.definition.list'](
            { target: { kind: 'project', workspaceId: 'workspace' } },
            context(windowCaller),
          ),
        (): unknown =>
          definitions.queries['core.script.definition.get'](
            {
              target: { kind: 'project', workspaceId: 'workspace' },
              name: 'dev',
            },
            context(windowCaller),
          ),
        (): unknown =>
          definitions.queries['core.script.definition.list'](
            {
              target: { kind: 'workspace-root', workspaceId: 'workspace' },
              layer: 'local',
            },
            context(windowCaller),
          ),
        (): unknown =>
          definitions.queries['core.script.definition.list'](
            {
              target: { kind: 'project', workspaceId: 'workspace' },
              layer: 'local',
            },
            context(relayCaller),
          ),
        (): unknown =>
          definitions.instructions['core.script.definition.upsert'](
            {
              target: { kind: 'project', workspaceId: 'workspace' },
              name: 'dev',
              value: 'pnpm dev',
            },
            context(windowCaller, `upsert-${platform}`),
          ),
        (): unknown =>
          definitions.instructions['core.script.definition.delete'](
            {
              target: { kind: 'project', workspaceId: 'workspace' },
              name: 'dev',
            },
            context(windowCaller, `delete-${platform}`),
          ),
      ];
      for (const call of routedCalls) {
        await expect(settle(call)).rejects.toMatchObject({
          payload: { kind: 'unavailable' },
        });
      }
      expect([platform, inProcessLoads, hostCalls]).toEqual([platform, 0, []]);
    }

    mockPlatform.value = 'darwin';
    let asked = 0;
    mockDaemonSession.connect = (): void => {
      asked += 1;
    };
    const bridgeCaller: CanopyCallerDescriptor = {
      ...windowCaller,
      principalId: 'remote-device:controller',
      clientInstanceId: 'remote-bridge:3',
    };
    for (const [, call] of reads(bridgeCaller)) {
      const error: unknown = await settle(call).then(
        () => null,
        (reason: unknown) => reason,
      );
      expect(error).not.toMatchObject({ payload: { kind: 'unavailable' } });
    }
    expect(asked).toBe(0);
    expect(inProcessLoads).toBe(1);
    expect(hostCalls.length).toBeGreaterThan(0);
  });

  it('daemon-routed local reads and project writes preserve error parity and forward to the daemon (CAN-9907 R019)', async () => {
    mockPlatform.value = 'win32';
    const { CanopyClientError } = await import('@canopy/core-client');
    mockDaemonSession.connect = (): void => undefined;
    mockDaemonSession.cancels = [];
    mockDaemonSession.instructionOptions = [];

    mockDaemonSession.query = (): Promise<unknown> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'failed_precondition',
          code: 'core.script.configurationUnavailable',
          message: 'Workspace configuration is unavailable.',
          retry: { kind: 'after_refresh', resource: 'core.workspace.get' },
        }),
      );
    await expect(
      readWorkspaceScriptCommands(runtime, windowCaller, 'workspace'),
    ).resolves.toEqual({});

    mockDaemonSession.query = (): Promise<unknown> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          code: 'core.script.notFound',
          message: 'Repo missing-repo not found in project workspace',
          retry: { kind: 'never' },
        }),
      );
    await expect(
      saveWorkspaceRepoScripts(runtime, windowCaller, {
        workspaceId: 'workspace',
        repos: [{ repoId: 'missing-repo', scripts: { dev: 'pnpm dev' } }],
      }),
    ).resolves.toBeUndefined();

    mockDaemonSession.answer = (): Promise<unknown> =>
      Promise.resolve({ name: 'dev' });
    await expect(
      definitions.instructions['core.script.definition.upsert'](
        {
          target: { kind: 'project', workspaceId: 'workspace' },
          name: 'dev',
          value: 'pnpm dev',
          expectedRevision: 2,
        },
        context(windowCaller, 'project-upsert-key'),
      ),
    ).resolves.toEqual({ name: 'dev' });
    await expect(
      definitions.instructions['core.script.definition.delete'](
        {
          target: { kind: 'project', workspaceId: 'workspace' },
          name: 'dev',
          expectedRevision: 3,
        },
        context(windowCaller, 'project-delete-key'),
      ),
    ).resolves.toEqual({ name: 'dev' });
    expect(mockDaemonSession.cancels).toEqual([
      {
        target: { kind: 'project', workspaceId: 'workspace' },
        name: 'dev',
        value: 'pnpm dev',
        expectedRevision: 2,
      },
      {
        target: { kind: 'project', workspaceId: 'workspace' },
        name: 'dev',
        expectedRevision: 3,
      },
    ]);
    // Project writes keep the raw caller key (matching core.workspace.scripts.update);
    // workspace-root and workspace-repo writes keep the principal-bound key.
    await expect(
      definitions.instructions['core.script.definition.upsert'](
        {
          target: { kind: 'workspace-root', workspaceId: 'workspace' },
          name: 'dev',
          value: 'pnpm dev',
          expectedRevision: 4,
        },
        context(windowCaller, 'ws-upsert-key'),
      ),
    ).resolves.toEqual({ name: 'dev' });
    await expect(
      definitions.instructions['core.script.definition.delete'](
        {
          target: {
            kind: 'workspace-repo',
            workspaceId: 'workspace',
            repoId: 'repo-a',
          },
          name: 'dev',
          expectedRevision: 5,
        },
        context(windowCaller, 'repo-delete-key'),
      ),
    ).resolves.toEqual({ name: 'dev' });
    expect(mockDaemonSession.instructionOptions).toEqual([
      expect.objectContaining({
        metadata: { idempotencyKey: 'project-upsert-key' },
      }),
      expect.objectContaining({
        metadata: { idempotencyKey: 'project-delete-key' },
      }),
      expect.objectContaining({
        metadata: {
          idempotencyKey: forwardedDefinitionKey(
            'core.script.definition.upsert',
            { kind: 'workspace-root', workspaceId: 'workspace' },
            windowCaller.principalId,
            'ws-upsert-key',
          ),
        },
      }),
      expect.objectContaining({
        metadata: {
          idempotencyKey: forwardedDefinitionKey(
            'core.script.definition.delete',
            {
              kind: 'workspace-repo',
              workspaceId: 'workspace',
              repoId: 'repo-a',
            },
            windowCaller.principalId,
            'repo-delete-key',
          ),
        },
      }),
    ]);
    expect(hostCalls).toEqual([]);
  });

  it('a stale save replanning after concurrent script additions, edits, and deletions preserves the other client changes (CAN-9907 R019)', async () => {
    mockPlatform.value = 'win32';
    const { CanopyClientError } = await import('@canopy/core-client');
    mockDaemonSession.connect = (): void => undefined;
    const stored: Record<string, string> = {
      dev: 'echo dev',
      untouched: 'echo v0',
      deletedByB: 'echo gone',
      obsolete: 'echo old',
    };
    let revision = 0;
    let clientBMutated = false;

    mockDaemonSession.query = (operation): Promise<unknown> => {
      if (operation !== 'core.script.definition.list') {
        return Promise.reject(new Error(`Unexpected query: ${operation}`));
      }
      const snapshot = {
        definitions: [],
        settings: { ...stored },
        revision,
      };
      // Client B concurrently adds `fromB`, edits `untouched`, and deletes
      // `deletedByB` right after Client A's initial base read.
      if (!clientBMutated) {
        clientBMutated = true;
        stored.fromB = 'echo b';
        stored.untouched = 'echo v-from-b';
        delete stored.deletedByB;
        revision += 1;
      }
      return Promise.resolve(snapshot);
    };

    mockDaemonSession.answer = (rawParams): Promise<unknown> => {
      if (typeof rawParams !== 'object' || rawParams === null) {
        return Promise.reject(new Error('Invalid params.'));
      }
      const name =
        'name' in rawParams && typeof rawParams.name === 'string'
          ? rawParams.name
          : '';
      const expectedRevision =
        'expectedRevision' in rawParams &&
        typeof rawParams.expectedRevision === 'number'
          ? rawParams.expectedRevision
          : undefined;
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        return Promise.reject(
          new CanopyClientError({
            kind: 'conflict',
            code: 'core.script.revisionConflict',
            message: 'Revision conflict.',
            retry: { kind: 'after_refresh', resource: 'core.workspace.get' },
          }),
        );
      }
      if ('value' in rawParams && typeof rawParams.value === 'string') {
        stored[name] = rawParams.value;
      } else {
        delete stored[name];
      }
      revision += 1;
      return Promise.resolve({ name });
    };

    await saveProjectScripts(runtime, windowCaller, {
      projectId: 'workspace',
      scripts: {
        dev: 'echo dev-a',
        untouched: 'echo v0',
        deletedByB: 'echo gone',
        fromA: 'echo a',
      },
    });

    expect(stored).toEqual({
      dev: 'echo dev-a',
      untouched: 'echo v-from-b',
      fromA: 'echo a',
      fromB: 'echo b',
    });
  });

  it('a window outage refusal reaches IPC as the background service being unavailable', async () => {
    mockPlatform.value = 'darwin';
    for (const [operation, call] of reads(windowCaller)) {
      if (operation === 'worker.script.execution.clear') continue;
      const error: unknown = await settle(call).then(
        () => null,
        (reason: unknown) => reason,
      );
      const failure = readIpcOperationFailure(error);
      expect([
        operation,
        failure && operationFailurePresentation(failure)?.appErrorCode,
      ]).toEqual([operation, 'external.background_service_unavailable']);
    }
  });

  it('the window run-history IPC reads route as that window and fail closed; main reads stay in process', async () => {
    mockPlatform.value = 'linux';
    const reader = { ...windowCaller, grants: ['worker.script.read' as const] };
    await expect(
      loadWorktreeScriptRuns(
        { projectId: 'workspace', worktreeId: 'worktree' },
        reader,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    await expect(
      readScriptRunTail(
        { projectId: 'workspace', worktreeId: 'worktree', scriptKey: 'dev' },
        reader,
      ),
    ).rejects.toMatchObject({ payload: { kind: 'unavailable' } });
    let asked = 0;
    mockDaemonSession.connect = (): void => {
      asked += 1;
    };
    await expect(
      loadWorktreeScriptRuns({
        projectId: 'workspace',
        worktreeId: 'worktree',
      }),
    ).resolves.toEqual([]);
    expect(asked).toBe(0);
  });

  it('a run-history read acts as the asking window with the read grant only; the bridge keeps main caller', () => {
    expect(scriptRunHistoryCaller(windowCaller)).toEqual({
      ...windowCaller,
      grants: ['worker.script.read'],
    });
    expect(
      scriptRunHistoryCaller({
        ...windowCaller,
        principalId: 'remote-device:controller',
        clientInstanceId: 'remote-bridge:3',
      }),
    ).toBeUndefined();
    expect(scriptRunHistoryCaller(relayCaller)).toBeUndefined();
  });

  // The window's run history IPC reads: script:load-worktree-runs
  // (IPC_CHANNELS.scriptLoadWorktreeRuns, worker.script.execution.list) and
  // script:read-run-log (IPC_CHANNELS.scriptReadRunLog,
  // worker.script.execution.get), and script:source-info.
  it('through the desktop dispatcher, a window history or source-info read during an outage presents as the background service unavailable', async () => {
    mockPlatform.value = 'win32';
    const reader = scriptRunHistoryCaller(windowCaller);
    const presented = async (work: Promise<unknown>): Promise<unknown> => {
      const error: unknown = await work.then(
        () => null,
        (reason: unknown) => reason,
      );
      const failure = readIpcOperationFailure(error);
      return failure && operationFailurePresentation(failure)?.appErrorCode;
    };
    expect(
      await presented(
        loadWorktreeScriptRuns(
          { projectId: 'workspace', worktreeId: 'worktree' },
          reader,
        ),
      ),
    ).toBe('external.background_service_unavailable');
    expect(
      await presented(
        readScriptRunTail(
          { projectId: 'workspace', worktreeId: 'worktree', scriptKey: 'dev' },
          reader,
        ),
      ),
    ).toBe('external.background_service_unavailable');
    expect(
      await presented(
        readScriptSourceInfo(runtime, windowCaller, {
          target: 'workspace-root',
          workspaceId: 'workspace',
          scriptName: 'dev',
        }),
      ),
    ).toBe('external.background_service_unavailable');
  });

  it('lease-specific read refusals on an open session fail closed as retryable unavailable, while domain not_found propagates', async () => {
    mockPlatform.value = 'linux';
    const { CanopyClientError } = await import('@canopy/core-client');
    const adapter = createWorkerScriptAdapter();
    mockDaemonSession.connect = (): void => undefined;
    mockDaemonSession.query = (): Promise<unknown> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          message:
            'This operation requires a live client lease on this connection.',
          retry: { kind: 'never' },
        }),
      );
    const leaseError: unknown = await settle(() =>
      adapter.queries['worker.script.execution.list'](
        { scope: { workspaceId: 'workspace', worktreeId: 'worktree' } },
        context(windowCaller),
      ),
    ).then(
      () => null,
      (reason: unknown) => reason,
    );
    expect(leaseError).toMatchObject({
      payload: { kind: 'unavailable', retry: { kind: 'same_request' } },
    });
    const failure = readIpcOperationFailure(leaseError);
    expect(failure && operationFailurePresentation(failure)?.appErrorCode).toBe(
      'external.background_service_unavailable',
    );

    mockDaemonSession.query = (): Promise<unknown> =>
      Promise.reject(
        new CanopyClientError({
          kind: 'not_found',
          message: 'Run not found.',
          retry: { kind: 'never' },
        }),
      );
    await expect(
      adapter.queries['worker.script.execution.list'](
        { scope: { workspaceId: 'workspace', worktreeId: 'worktree' } },
        context(windowCaller),
      ),
    ).rejects.toMatchObject({
      payload: { kind: 'not_found', message: 'Run not found.' },
    });
  });

  it('Bulk Stop stops live main-only keys during a daemon outage without depending on history, and rejects untrusted/bridge empty-key stops', async () => {
    mockPlatform.value = 'linux';
    const { ipcMain } = await import('electron');
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const { registerScriptHandlers } = await import('../../ipc/scripts');
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const preloadAppErrors = await import('../../../preload/ipc-app-errors');
    const { useScriptsStore } =
      await import('../../../renderer/src/stores/scriptsStore');
    const { stopWorktreeScripts } =
      await import('../../../renderer/src/components/worktree/worktree-launch');

    const handlers = new Map<
      string,
      (event: unknown, ...args: unknown[]) => unknown
    >();
    const handleSpy = jest
      .spyOn(ipcMain, 'handle')
      .mockImplementation((channel, listener) => {
        handlers.set(
          channel,
          listener as (event: unknown, ...args: unknown[]) => unknown,
        );
      });
    const sender = {
      id: 42,
      isDestroyed: (): boolean => false,
      send: jest.fn(),
    };
    const bridgeSender = {
      id: 99,
      isDestroyed: (): boolean => false,
      send: jest.fn(),
    };
    const untrustedSender = {
      id: 100,
      isDestroyed: (): boolean => false,
      send: jest.fn(),
    };
    registerScriptHandlers({
      dispatcher: runtime,
      resolveCaller: (event) => {
        if (event.sender === (sender as unknown)) return windowCaller;
        if (event.sender === (bridgeSender as unknown))
          return {
            ...windowCaller,
            principalId: 'remote-device:controller',
            clientInstanceId: 'remote-bridge:3',
          };
        throw new Error('Untrusted IPC sender');
      },
    });

    const invokeAs = async (
      channel: string,
      eventSender: unknown,
      request: unknown,
    ): Promise<unknown> => {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`Missing handler for ${channel}`);
      try {
        return await fn({ sender: eventSender }, request);
      } catch (error) {
        return preloadAppErrors.restoreIpcAppError(
          new Error(
            `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
          ),
        );
      }
    };

    const stoppedKeys: string[] = [];
    const otherStoppedKeys: string[] = [];
    const registerFakeRun = (
      worktreeId: string,
      scriptKey: string,
      bag: string[],
    ): (() => void) => {
      let finish!: () => void;
      const waitForExit = new Promise<{
        success: boolean;
        exitCode: number | null;
        output: string;
        timedOut: boolean;
        durationMs: number;
      }>((resolve) => {
        finish = (): void =>
          resolve({
            success: false,
            exitCode: null,
            output: '',
            timedOut: false,
            durationMs: 1,
          });
      });
      const activeRun = {
        tracking: {
          projectId: 'workspace',
          worktreeId,
          scriptKey,
          runId: `run-${worktreeId}-${scriptKey}`,
          script: descriptor(scriptKey),
        },
        stop: (): void => {
          bag.push(scriptKey);
          finish();
        },
        drain: (): Promise<void> => {
          bag.push(scriptKey);
          finish();
          return Promise.resolve();
        },
        waitForExit,
      };
      desktopScriptWorker.registry.add(activeRun);
      return (): void => {
        desktopScriptWorker.registry.delete(activeRun);
      };
    };

    const unregisterMainOnly = registerFakeRun(
      'worktree',
      'main-only',
      stoppedKeys,
    );
    const unregisterOther = registerFakeRun(
      'other-worktree',
      'other-wt',
      otherStoppedKeys,
    );

    const originalWindow = (globalThis as { window?: unknown }).window;
    useScriptsStore.setState({ runs: {} });
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        appErrors: {
          resolve: preloadAppErrors.resolveIpcAppError,
          resolveOperationFailure: preloadAppErrors.resolveIpcOperationFailure,
        },
        api: {
          loadWorktreeScriptRuns: (req: unknown) =>
            invokeAs(IPC_CHANNELS.scriptLoadWorktreeRuns, sender, req),
          stopScript: (req: unknown) =>
            invokeAs(IPC_CHANNELS.scriptStop, sender, req),
        },
      },
    });

    try {
      // Daemon is unreachable (default in this describe block), so history fails closed.
      await expect(
        invokeAs(IPC_CHANNELS.scriptLoadWorktreeRuns, sender, {
          projectId: 'workspace',
          worktreeId: 'worktree',
        }),
      ).rejects.toThrow();

      // Bulk Stop with empty window store must still cancel main-only live runs
      // in this worktree, while leaving other worktrees untouched.
      await stopWorktreeScripts('workspace', 'worktree');
      expect(stoppedKeys).toContain('main-only');
      expect(otherStoppedKeys).toEqual([]);

      // Untrusted senders and Remote Control bridges cannot invoke bulk stop via empty scriptKey.
      await expect(
        invokeAs(IPC_CHANNELS.scriptStop, untrustedSender, {
          projectId: 'workspace',
          worktreeId: 'worktree',
          scriptKey: '',
        }),
      ).rejects.toThrow();
      await expect(
        invokeAs(IPC_CHANNELS.scriptStop, bridgeSender, {
          projectId: 'workspace',
          worktreeId: 'worktree',
          scriptKey: '',
        }),
      ).rejects.toThrow();
    } finally {
      unregisterMainOnly();
      unregisterOther();
      handleSpy.mockRestore();
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: originalWindow,
        });
      }
    }
  }, 30_000);

  it('scripts hydration surfaces outage errors while preserving cached rows and recovers once the daemon answers', async () => {
    mockPlatform.value = 'linux';
    const { IPC_CHANNELS } = await import('@canopy/desktop-shared/types');
    const { toIpcRejection } = await import('../../ipc/app-error-rejection');
    const preloadAppErrors = await import('../../../preload/ipc-app-errors');
    const ipcAppError = await import('../../../renderer/src/lib/ipc-app-error');
    const instrumentation =
      await import('@canopy/desktop-instrumentation/client');
    const { useScriptsStore } =
      await import('../../../renderer/src/stores/scriptsStore');
    const disposeResolver = instrumentation.setClientAppErrorResolver(
      ipcAppError.resolveIpcAppError,
    );

    const reader = scriptRunHistoryCaller(windowCaller);
    const originalWindow = (globalThis as { window?: unknown }).window;
    useScriptsStore.setState({ runs: {} });
    useScriptsStore
      .getState()
      .startRun('workspace', 'worktree', descriptor('cached'));
    useScriptsStore.getState().completeRun('workspace', 'worktree', 'cached', {
      success: true,
      exitCode: 0,
      output: 'ok',
      timedOut: false,
      durationMs: 10,
    });

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        appErrors: {
          resolve: preloadAppErrors.resolveIpcAppError,
          resolveOperationFailure: preloadAppErrors.resolveIpcOperationFailure,
        },
        api: {
          loadWorktreeScriptRuns: async (req: {
            projectId: string;
            worktreeId: string;
            maxLines?: number;
          }) => {
            try {
              return await loadWorktreeScriptRuns(req, reader);
            } catch (error) {
              return preloadAppErrors.restoreIpcAppError(
                new Error(
                  `Error invoking remote method '${IPC_CHANNELS.scriptLoadWorktreeRuns}': ${String(toIpcRejection(IPC_CHANNELS.scriptLoadWorktreeRuns, error))}`,
                ),
              );
            }
          },
        },
      },
    });

    try {
      await expect(
        useScriptsStore.getState().loadWorktreeRuns('workspace', 'worktree'),
      ).rejects.toThrow();

      // Cached run is preserved and unavailable failure is surfaced.
      expect(
        useScriptsStore.getState().runs['workspace/worktree']?.['cached'],
      ).toBeDefined();
      const storeWithErrors = useScriptsStore.getState() as unknown as {
        historyErrors?: Record<
          string,
          { error: string | { code?: string } } | undefined
        >;
      };
      expect(
        storeWithErrors.historyErrors?.['workspace/worktree']?.error,
      ).toMatchObject({
        code: 'external.background_service_unavailable',
      });

      // Daemon recovers: re-hydrating loads history and clears the error.
      mockDaemonSession.connect = (): void => undefined;
      mockDaemonSession.query = (): Promise<unknown> =>
        Promise.resolve({
          runs: [
            {
              execution: {
                executionId: 'run-recovered',
                script: descriptor('recovered'),
                invocation: 'manual-run',
                status: 'success',
                startedAt: '2026-12-13T15:00:00.000Z',
                completedAt: '2026-12-13T15:00:01.000Z',
                exitCode: 0,
                timedOut: false,
                durationMs: 1000,
              },
              lines: ['recovered-output'],
            },
          ],
        });

      await useScriptsStore
        .getState()
        .loadWorktreeRuns('workspace', 'worktree');
      expect(
        useScriptsStore.getState().runs['workspace/worktree']?.['recovered'],
      ).toBeDefined();
      expect(
        (
          useScriptsStore.getState() as unknown as {
            historyErrors?: Record<string, unknown>;
          }
        ).historyErrors?.['workspace/worktree'],
      ).toBeUndefined();

      // Now exercise startScriptRunsHydration: timed retries + recovery listener
      // automatically re-hydrate once the daemon comes back, with no app-error
      // spam for the outage, and cleanup unsubscribes.
      const { startScriptRunsHydration } =
        await import('../../../renderer/src/components/activity/script-runs-hydration');
      const reportSpy = jest.spyOn(
        instrumentation.getClientAppErrorHandler(),
        'report',
      );
      useScriptsStore.setState({
        runs: {},
        historyErrors: {},
        loadingHistory: {},
      });
      useScriptsStore
        .getState()
        .startRun('workspace', 'worktree', descriptor('still-cached'));
      useScriptsStore
        .getState()
        .completeRun('workspace', 'worktree', 'still-cached', {
          success: true,
          exitCode: 0,
          output: 'cached',
          timedOut: false,
          durationMs: 10,
        });
      mockDaemonSession.connect = (): void => {
        throw markUnreachable(
          new Error('daemon unavailable'),
          'connection_lost',
        );
      };
      let onRecovered: (() => void) | undefined;
      let unsubscribed = false;
      const stopHydration = startScriptRunsHydration({
        projectId: 'workspace',
        worktreeId: 'worktree',
        loadWorktreeRuns: (pId, wtId) =>
          useScriptsStore.getState().loadWorktreeRuns(pId, wtId),
        retryDelaysMs: [],
        subscribeToRecovery: (listener) => {
          onRecovered = listener;
          return (): void => {
            unsubscribed = true;
          };
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        useScriptsStore.getState().runs['workspace/worktree']?.['still-cached'],
      ).toBeDefined();
      expect(
        useScriptsStore.getState().historyErrors['workspace/worktree']?.error,
      ).toMatchObject({ code: 'external.background_service_unavailable' });
      expect(reportSpy).not.toHaveBeenCalled();
      expect(onRecovered).toBeDefined();

      // Daemon recovers and signals background-service status ok.
      mockDaemonSession.connect = (): void => undefined;
      onRecovered?.();
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(
        useScriptsStore.getState().runs['workspace/worktree']?.['recovered'],
      ).toBeDefined();
      expect(
        useScriptsStore.getState().historyErrors['workspace/worktree'],
      ).toBeUndefined();
      expect(unsubscribed).toBe(true);
      stopHydration();
      reportSpy.mockRestore();
    } finally {
      disposeResolver();
      if (originalWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          writable: true,
          value: originalWindow,
        });
      }
    }
  }, 15_000);
});

// CAN-10295: the daemon's environments copy, seeded from main's file, serves
// what main serves (the success path; main serves its default on a failure).
describe('the daemon environments copy matches main (CAN-10295)', () => {
  const fixturePath = (): string =>
    join(mockRoot, 'fixtures', 'environments.json');
  // The suite's safeStorage is an identity cipher, so `encryptedVariables`
  // is the base64 of the JSON; one environment is stored encrypted.
  const persist = (data: typeof config): void => {
    writeFileSync(
      fixturePath(),
      JSON.stringify({
        version: 2,
        data: {
          environments: data.environments.map(({ variables, ...rest }) =>
            rest.id === 'assigned'
              ? {
                  ...rest,
                  encryptedVariables: Buffer.from(
                    JSON.stringify(variables),
                  ).toString('base64'),
                }
              : { ...rest, plaintextVariables: variables },
          ),
          globalRuntimes: data.globalRuntimes,
          workspaceAssignments: data.workspaceAssignments,
        },
      }),
    );
  };
  const fixture = (): typeof config => {
    const now = '2026-11-05T00:00:00.000Z';
    const data = createDefaultEnvironmentConfig(now);
    data.environments = data.environments.map((environment) =>
      environment.id === 'default-overall'
        ? {
            ...environment,
            variables: [
              { key: 'OVERALL_PUBLIC', value: 'overall' },
              { key: 'OVERALL_SECRET', value: canaries[0], secret: true },
            ],
          }
        : environment.id === 'default-pipeline'
          ? {
              ...environment,
              variables: [
                { key: 'PIPE_PUBLIC', value: 'pipe' },
                { key: 'EMPTY', value: '', secret: true },
              ],
            }
          : environment,
    );
    data.environments.push({
      id: 'assigned',
      name: 'Assigned',
      parentId: 'default-canopy',
      isDefault: false,
      uiMode: 'key-value',
      createdAt: now,
      updatedAt: now,
      variables: [
        { key: 'OVERALL_PUBLIC', value: 'overridden' },
        { key: 'ASSIGNED_SECRET', value: canaries[2], secret: true },
      ],
    });
    data.workspaceAssignments.push({
      workspaceId: 'workspace',
      runtimes: { canopy: 'assigned', pipeline: 'assigned' },
      updatedAt: now,
    });
    return data;
  };
  /** The daemon's injector over a copy holding exactly what main seeds. */
  const daemonCopy = async (): Promise<UserEnvironmentInjectorPort> => {
    const seed = await readUserEnvironmentSeed();
    if (seed.kind !== 'seed') throw new Error('No seed');
    const generation = (): Promise<string | null> =>
      Promise.resolve(
        legacyPatCiphertextGeneration(readFileSync(fixturePath())),
      );
    const refused = { kind: 'blocked', reason: 'denied' } as const;
    // The copy is bound to the generation the seed was read at.
    const bound = seed.generation;
    const authority: VaultFamilyAuthority = {
      resolve: () =>
        Promise.resolve({
          kind: 'available',
          material: Buffer.from(seed.material),
          legacyGeneration: bound,
          admit: <T>(use: () => T): Promise<GitHubCredentialUse<T>> =>
            Promise.resolve({ kind: 'admitted', value: use() }),
        }),
      set: () => Promise.resolve(refused),
      clear: () => Promise.resolve(refused),
      importIfAbsent: () => Promise.resolve(refused),
    };
    const vault = createUserEnvironmentVault({
      authority,
      identity: { brandId: 'canopy', build: 'development' },
      legacyGeneration: generation,
      names: defaultEnvironmentNames('Canopy'),
    });
    await vault.injector.prime();
    return vault.injector;
  };
  /** Main's injection, as every spawn takes it, limited to the fixture's keys. */
  const mainInjection = (
    request: Parameters<UserEnvironmentInjectorPort['inject']>[0],
  ): Record<string, unknown> => {
    invalidateUserEnvironmentInjectionCache();
    const env = getEnhancedEnv({
      environment: request ?? { runtime: 'canopy' },
      includeCanopySecrets: false,
    });
    const keys = new Set(
      config.environments.flatMap((environment) =>
        environment.variables.map((entry) => entry.key),
      ),
    );
    return Object.fromEntries(
      Object.entries(env).filter(([key]) => keys.has(key)),
    );
  };

  it('injects the same environment and binds the same references', async () => {
    config = fixture();
    persist(config);
    const injector = await daemonCopy();
    for (const request of [
      undefined,
      { runtime: 'canopy' as const },
      { runtime: 'pipeline' as const },
      { runtime: 'agent' as const },
      { runtime: 'canopy' as const, workspaceId: 'workspace' },
      { runtime: 'pipeline' as const, workspaceId: 'workspace' },
      { runtime: 'pipeline' as const, values: 'public' as const },
      {
        runtime: 'canopy' as const,
        workspaceId: 'workspace',
        values: 'public' as const,
      },
    ])
      expect(injector.inject(request)).toEqual(mainInjection(request));
    expect(
      injector.inject({ runtime: 'canopy', workspaceId: 'workspace' }),
    ).toEqual({
      OVERALL_PUBLIC: 'overridden',
      OVERALL_SECRET: canaries[0],
      ASSIGNED_SECRET: canaries[2],
    });
    const storedOnly = (
      bindings: readonly ExecutionSecretBinding[],
    ): ExecutionSecretBinding[] =>
      bindings.filter((binding) => binding.source.kind === 'stored-secret');
    expect(
      injector.secretBindings({ runtime: 'canopy', workspaceId: 'workspace' }),
    ).toEqual(
      storedOnly(
        await buildScriptSecretBindings({
          context: { kind: 'project' },
          workspaceId: 'workspace',
          worktreeId: 'worktree',
        }),
      ),
    );
    expect(injector.secretBindings({ runtime: 'pipeline' })).toEqual(
      storedOnly(await buildPipelineSecretBindings({ workspaceId: undefined })),
    );
    expect(
      injector.secretBindings({ runtime: 'pipeline' }).map(({ name }) => name),
    ).toEqual(['OVERALL_SECRET', 'EMPTY']);
  });

  it('refuses a seed that is too large or unreadable, and seeds nothing without a file', async () => {
    const before = userEnvironmentSeedRefusalCounts();
    const count = (key: string): number =>
      (userEnvironmentSeedRefusalCounts().get(key) ?? 0) -
      (before.get(key) ?? 0);
    rmSync(fixturePath());
    expect(await readUserEnvironmentSeed()).toEqual({ kind: 'absent' });
    for (const text of [
      '{"version":2,',
      JSON.stringify({ version: 1 }),
      // An encrypted entry that doesn't decode to a list.
      JSON.stringify({
        version: 2,
        data: {
          environments: [
            {
              id: 'broken',
              encryptedVariables: Buffer.from('{}').toString('base64'),
            },
          ],
        },
      }),
    ]) {
      writeFileSync(fixturePath(), text);
      expect(await readUserEnvironmentSeed()).toEqual({
        kind: 'refused',
        reason: 'unreadable',
      });
    }
    rmSync(fixturePath());
    mkdirSync(fixturePath());
    expect(await readUserEnvironmentSeed()).toEqual({
      kind: 'refused',
      reason: 'unreadable',
    });
    rmSync(fixturePath(), { recursive: true });
    const large = fixture();
    large.environments.push({
      id: 'large',
      name: 'Large',
      parentId: null,
      isDefault: false,
      uiMode: 'key-value',
      createdAt: '2026-11-05T00:00:00.000Z',
      updatedAt: '2026-11-05T00:00:00.000Z',
      variables: [{ key: 'LARGE', value: 'x'.repeat(900_000), secret: true }],
    });
    persist(large);
    expect(await readUserEnvironmentSeed()).toEqual({
      kind: 'refused',
      reason: 'tooLarge',
    });
    // Counted by reason and size bucket only.
    expect(count('unreadable:under-64k')).toBe(3);
    expect(count('unreadable:unknown')).toBe(1);
    expect(count('tooLarge:over-limit')).toBe(1);
    for (const key of userEnvironmentSeedRefusalCounts().keys())
      expect(key).toMatch(/^(tooLarge|unreadable):[a-z0-9-]+$/);
    // Plaintext as written: the seed is the whole document, values included.
    config = fixture();
    persist(config);
    const seed = await readUserEnvironmentSeed();
    expect(seed).toMatchObject({
      kind: 'seed',
      generation: legacyPatCiphertextGeneration(readFileSync(fixturePath())),
    });
    expect(seed.kind === 'seed' && seed.material).toContain(canaries[0]);
  });
});

// CAN-5865 q-11 route B (L10b): the route's sealed family entry and the
// Windows device-key seed source, and (L10c) the builds whose sender is on.
describe('the sealed device-key seed reaches only a proven daemon (CAN-5865)', () => {
  const MIRROR = 'remote-control-device-key.mirror';
  const GENERATION = 'c'.repeat(64);
  const sent: { name: string; params: unknown }[] = [];
  const sealedKeys: Uint8Array[] = [];

  class FakeClient implements DaemonCredentialClient {
    readonly signal = new AbortController().signal;
    readonly manifest = { has: (): boolean => true };
    constructor(
      readonly serverProven: boolean,
      private readonly sealing: 'seal' | 'throw' = 'seal',
    ) {}
    sealForProvenServer(
      family: string,
      generation: string,
      material: Uint8Array,
    ): Promise<string> {
      sealedKeys.push(material);
      if (this.sealing === 'throw' || !this.serverProven)
        return Promise.reject(new Error('Not proven.'));
      return Promise.resolve(`cvs1.sealed-${family}-${generation}`);
    }
    instruction(
      name: 'core.integration.credential.set',
      params: CoreIntegrationCredentialSetParams,
    ): Promise<CoreIntegrationCredentialResult>;
    instruction(
      name: 'core.integration.credential.clear',
      params: CoreIntegrationCredentialClearParams,
    ): Promise<CoreIntegrationCredentialResult>;
    instruction(
      name: 'core.vault.family.seed',
      params: VaultFamilySeedParams,
    ): Promise<VaultFamilySeedResult>;
    instruction(name: string, params: unknown): Promise<unknown> {
      sent.push({ name, params });
      return Promise.resolve({ family: MIRROR, outcome: 'committed' });
    }
  }
  const sessionOf = (
    current: () => DaemonCredentialClient,
  ): DaemonCredentialSession => ({
    signal: new AbortController().signal,
    get client(): DaemonCredentialClient {
      return current();
    },
    lease: { state: 'active' },
  });
  const deviceKey = generateDeviceKeyPair();
  const pkcs8 = exportDeviceKeyPair(deviceKey);
  const plaintextForms = [
    pkcs8.toString('base64'),
    pkcs8.toString('base64url'),
    pkcs8.toString('hex'),
  ];
  const keyRead = (): Promise<DeviceKeySeedRead> =>
    Promise.resolve({
      kind: 'seed',
      generation: GENERATION,
      key: Buffer.from(pkcs8),
    });
  async function seeded(
    sessions: readonly DaemonCredentialSession[],
    read: () => Promise<DeviceKeySeedRead> = keyRead,
  ): Promise<void> {
    const route = createDaemonCredentialRoute({
      familySeeds: [{ family: MIRROR, sealed: true, read }],
    });
    for (const session of sessions) route.observe(session);
    await route.seed();
    await route.seedFamily(MIRROR);
    await route.seed();
  }
  beforeEach(() => {
    sent.length = 0;
    sealedKeys.length = 0;
  });
  afterEach(() => {
    // Whatever was read, sealed or not, is zero-filled.
    for (const key of sealedKeys)
      expect(key.every((byte) => byte === 0)).toBe(true);
    for (const { params } of sent)
      for (const form of plaintextForms)
        expect(JSON.stringify(params)).not.toContain(form);
  });

  it('sends nothing without a proven client, nor when sealing throws', async () => {
    const read = jest.fn(keyRead);
    await seeded([sessionOf(() => new FakeClient(false))], read);
    expect(read).not.toHaveBeenCalled();
    await seeded([sessionOf(() => new FakeClient(true, 'throw'))]);
    expect(sealedKeys.length).toBeGreaterThan(0);
    expect(sent).toEqual([]);
    await seeded([sessionOf(() => new FakeClient(true))], () =>
      Promise.resolve({ kind: 'none' }),
    );
    expect(sent).toEqual([]);
  });

  it('sends only the seal, to the first proven session, never the plaintext key', async () => {
    const unproven = new FakeClient(false);
    const proven = new FakeClient(true);
    await seeded([sessionOf(() => unproven), sessionOf(() => proven)]);
    expect(sent.length).toBeGreaterThan(0);
    for (const call of sent)
      expect(call).toEqual({
        name: 'core.vault.family.seed',
        params: {
          family: MIRROR,
          generation: GENERATION,
          material: `cvs1.sealed-${MIRROR}-${GENERATION}`,
          ifAbsent: true,
        },
      });
    for (const key of sealedKeys) expect(key).toHaveLength(pkcs8.length);
  });

  it('re-reads the session client after the key read: a replaced, unproven client gets nothing', async () => {
    let current: DaemonCredentialClient = new FakeClient(true);
    const readKeys: Uint8Array[] = [];
    await seeded([sessionOf(() => current)], async () => {
      // A recovery replaced the lease's client while the key was read.
      current = new FakeClient(false);
      const read = await keyRead();
      if (read.kind === 'seed') readKeys.push(read.key);
      return read;
    });
    expect(sent).toEqual([]);
    expect(sealedKeys).toEqual([]);
    // The key read for nothing is zero-filled too.
    expect(readKeys.length).toBeGreaterThan(0);
    for (const key of readKeys)
      expect(key.every((byte) => byte === 0)).toBe(true);
  });

  // A reversible stand-in for safeStorage.
  const secretStorage: SecretStoragePolicy = {
    getStatus: () => ({ state: 'secure', backend: 'test' }),
    isWriteAvailable: () => true,
    nativeEncryptionAvailable: () => true,
    assertCanRead: () => undefined,
    assertCanWrite: () => undefined,
    encrypt: (text) => Buffer.from(text, 'utf8').reverse(),
    decrypt: (ciphertext) => Buffer.from(ciphertext).reverse().toString('utf8'),
  };

  it('hashes the key file as raw bytes, writes the public record, and stays home without it', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'device-key-seed-'));
    try {
      const identityPath = join(directory, 'remote-control-identity.key');
      const recordPath = join(directory, 'remote-control-identity.pub');
      const source = (
        enabled: boolean,
      ): ReturnType<typeof createDeviceKeySeedSource> =>
        createDeviceKeySeedSource({
          identityPath,
          secretStorage,
          deviceIdRecord: { enabled, path: recordPath },
        });
      expect(await source(true).read()).toEqual({ kind: 'none' });
      // Whether the record was there when the re-seed was asked for.
      const written = jest.fn((): boolean => existsSync(recordPath));
      const store = new RemoteAccessStore({
        settingsPath: join(directory, 'remote-control.json'),
        identityPath,
        secretStorage,
        onIdentityWritten: written,
      });
      const identity = await store.identity();
      // A new key re-seeds once. Loading a saved one re-seeds only after it
      // rewrote the record, which can refuse a seed in flight.
      expect(written).toHaveBeenCalledTimes(1);
      await new RemoteAccessStore({
        settingsPath: join(directory, 'remote-control.json'),
        identityPath,
        secretStorage,
        onIdentityWritten: written,
      }).identity();
      expect(written).toHaveBeenCalledTimes(1);
      await new RemoteAccessStore({
        settingsPath: join(directory, 'remote-control.json'),
        identityPath,
        secretStorage,
        deviceIdRecord: { enabled: true, path: recordPath },
        onIdentityWritten: written,
      }).identity();
      expect(written).toHaveBeenCalledTimes(2);
      expect(written).toHaveLastReturnedWith(true);
      const bytes = readFileSync(identityPath);
      // The file ends in a newline the text reader trims: only the raw bytes
      // match the daemon's generation.
      expect(bytes.at(-1)).toBe(0x0a);
      const read = await source(true).read();
      expect(read).toEqual({
        kind: 'seed',
        generation: legacyPatCiphertextGeneration(bytes),
        key: exportDeviceKeyPair(identity),
      });
      expect(read.kind === 'seed' && read.generation).not.toBe(
        legacyPatCiphertextGeneration(
          Buffer.from(bytes.toString('utf8').trim()),
        ),
      );
      expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toEqual({
        version: 1,
        deviceId: identity.deviceId,
        publicKey: identity.publicKey,
      });
      // What the daemon's mirror family checks it against: the generation
      // reader over the same file, and the device ID in the record.
      const daemonIdentity = { brandId: 'canopy', build: 'development' };
      await expect(
        createLegacyPatGenerationReader({
          identity: daemonIdentity,
          paths: [identityPath],
        })(daemonIdentity),
      ).resolves.toBe(read.kind === 'seed' && read.generation);
      await expect(
        observeRemoteControlDeviceKeySource({ dataRoot: directory }),
      ).resolves.toEqual({ kind: 'present', generation: identity.deviceId });
      expect(
        read.kind === 'seed' && deriveRemoteControlDeviceId(read.key),
      ).toBe(identity.deviceId);
      // Without the record, the key stays home.
      rmSync(recordPath);
      expect(await source(false).read()).toEqual({ kind: 'none' });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  // L10c: the bundled flavor and the binary's architecture turn the sender
  // on; only internal x64 passed the signed run on the Windows runner. The
  // production route proves it: only there does a saved key go out sealed.
  const off = { sender: false, sealed: false, record: false };
  it.each<
    [
      BrandBuildIdentity['build'] | 'unreadable',
      NodeJS.Architecture,
      'win32' | 'darwin',
      typeof off,
    ]
  >([
    ['internal', 'x64', 'win32', { sender: true, sealed: true, record: true }],
    ['internal', 'arm64', 'win32', off],
    ['rc', 'x64', 'win32', off],
    ['stable', 'x64', 'win32', off],
    ['dev', 'x64', 'win32', off],
    ['unreadable', 'x64', 'win32', off],
    // macOS keeps its B3 record and never seeds.
    [
      'internal',
      'x64',
      'darwin',
      { sender: true, sealed: false, record: true },
    ],
  ])(
    'seeds the device key only from internal x64 Windows builds: %s %s %s',
    async (build, arch, os, expected) => {
      const realArch = Object.getOwnPropertyDescriptor(process, 'arch');
      Object.defineProperty(process, 'arch', { value: arch });
      const directory = mkdtempSync(join(tmpdir(), 'device-key-sender-'));
      try {
        // A saved key, as Remote Control writes it.
        await new RemoteAccessStore({
          settingsPath: join(directory, 'remote-control.json'),
          identityPath: join(directory, 'remote-control-identity.key'),
          secretStorage,
        }).identity();
        await jest.isolateModulesAsync(async () => {
          jest.doMock('@canopy/core-runtime/node/build-identity', () => ({
            compiledBuildIdentity: (brandId: string): BrandBuildIdentity => {
              if (build === 'unreadable')
                throw new Error('Compiled build identity unavailable.');
              return { brandId, build };
            },
          }));
          jest.doMock('@canopy/core-platform/host-platform', () => ({
            hostOperatingSystem: (): 'win32' | 'darwin' => os,
          }));
          jest.doMock('../../lib/paths', () => ({
            ...jest.requireActual<typeof paths>('../../lib/paths'),
            getDataDir: (): string => directory,
          }));
          jest.doMock('../../lib/secure-storage-policy', () => ({
            ...jest.requireActual<typeof SecureStoragePolicyModule>(
              '../../lib/secure-storage-policy',
            ),
            getSecretStoragePolicy: (): SecretStoragePolicy => secretStorage,
          }));
          const sender = jest.requireActual<typeof SeedSender>(
            '../../remote-control/windows-device-key-seed-sender',
          );
          const store = jest.requireActual<typeof RemoteAccessStoreModule>(
            '../../remote-control/remote-access-store',
          );
          const { daemonCredentialRoute } = jest.requireActual<
            typeof DaemonCredentialRouteModule
          >('../daemon-credential-route');
          // Not active through the attach seed, so only the mirror's seed sends.
          const lease = { state: 'pending' };
          daemonCredentialRoute.observe({
            signal: new AbortController().signal,
            client: new FakeClient(true),
            lease,
          });
          await daemonCredentialRoute.seed();
          lease.state = 'active';
          await daemonCredentialRoute.seedFamily(MIRROR);
          expect({
            sender: sender.WINDOWS_DEVICE_KEY_SEED_SENDER,
            sealed: sent.some(
              ({ name, params }) =>
                name === 'core.vault.family.seed' &&
                JSON.stringify(params).includes(`cvs1.sealed-${MIRROR}-`),
            ),
            record: store.REMOTE_CONTROL_DEVICE_ID_RECORD.enabled,
          }).toEqual(expected);
          // Every send is the mirror's seal.
          expect(sent).toHaveLength(expected.sealed ? 1 : 0);
        });
      } finally {
        if (realArch) Object.defineProperty(process, 'arch', realArch);
        jest.dontMock('@canopy/core-runtime/node/build-identity');
        jest.dontMock('@canopy/core-platform/host-platform');
        jest.dontMock('../../lib/paths');
        jest.dontMock('../../lib/secure-storage-policy');
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});

// CAN-10549 (WF-1b): the workflow data keys' sealed seed. The route seals
// only to a proven daemon, logs a conflict by code only, and never blocks;
// main seeds once after it installs keys, and its reader never creates them.
describe('the sealed workflow data keys seed (CAN-10549)', () => {
  const WORKFLOW = 'workflow-vault-keys';
  const GENERATION = 'd'.repeat(64);
  const keyDocument = JSON.stringify({
    version: 1,
    transcriptDekBase64: Buffer.alloc(32, 0x41).toString('base64'),
    attachmentDekBase64: Buffer.alloc(32, 0x42).toString('base64'),
    metadataDekBase64: Buffer.alloc(32, 0x43).toString('base64'),
  });
  const secretForms = [
    keyDocument,
    Buffer.alloc(32, 0x41).toString('base64'),
    Buffer.from(keyDocument).toString('base64'),
  ];
  const sent: { name: string; params: unknown }[] = [];
  const sealedKeys: Uint8Array[] = [];
  let reply: () => Promise<unknown> = () =>
    Promise.resolve({ family: WORKFLOW, outcome: 'committed' });

  class FakeClient implements DaemonCredentialClient {
    readonly signal = new AbortController().signal;
    readonly manifest = { has: (): boolean => true };
    constructor(readonly serverProven: boolean) {}
    sealForProvenServer(
      family: string,
      generation: string,
      material: Uint8Array,
    ): Promise<string> {
      sealedKeys.push(material);
      if (!this.serverProven) return Promise.reject(new Error('Not proven.'));
      return Promise.resolve(`cvs1.sealed-${family}-${generation}`);
    }
    instruction(
      name: 'core.integration.credential.set',
      params: CoreIntegrationCredentialSetParams,
    ): Promise<CoreIntegrationCredentialResult>;
    instruction(
      name: 'core.integration.credential.clear',
      params: CoreIntegrationCredentialClearParams,
    ): Promise<CoreIntegrationCredentialResult>;
    instruction(
      name: 'core.vault.family.seed',
      params: VaultFamilySeedParams,
    ): Promise<VaultFamilySeedResult>;
    instruction(name: string, params: unknown): Promise<unknown> {
      sent.push({ name, params });
      return reply();
    }
  }
  const sessionOf = (
    client: DaemonCredentialClient,
  ): DaemonCredentialSession => ({
    signal: new AbortController().signal,
    client,
    lease: { state: 'active' },
  });
  const keyRead = (): Promise<WorkflowVaultKeySeedRead> =>
    Promise.resolve({
      kind: 'seed',
      generation: GENERATION,
      key: Buffer.from(keyDocument),
    });
  const refusal = (code: `core.${string}.${string}`): CanopyClientError =>
    new CanopyClientError({
      kind:
        code === 'core.vault.family.conflict'
          ? 'conflict'
          : 'failed_precondition',
      code,
      message: 'The vault refused this seed.',
      retry: { kind: 'never' },
    });
  let warned: unknown[][] = [];
  let warnSpy: jest.SpyInstance | undefined;
  beforeEach(() => {
    sent.length = 0;
    sealedKeys.length = 0;
    warned = [];
    reply = (): Promise<unknown> =>
      Promise.resolve({ family: WORKFLOW, outcome: 'committed' });
    warnSpy = jest
      .spyOn(log, 'warn')
      .mockImplementation((...args: unknown[]): void => {
        warned.push(args);
      });
  });
  afterEach(() => {
    warnSpy?.mockRestore();
    for (const key of sealedKeys)
      expect(key.every((byte) => byte === 0)).toBe(true);
    const visible = inspect([sent, warned], { depth: null });
    for (const form of secretForms) expect(visible).not.toContain(form);
  });

  it('seals the key document only to a proven daemon, and sends nothing without one', async () => {
    const read = jest.fn(keyRead);
    const route = createDaemonCredentialRoute({
      familySeeds: [{ family: WORKFLOW, sealed: true, read }],
    });
    route.observe(sessionOf(new FakeClient(false)));
    await route.seedFamily(WORKFLOW);
    expect(read).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    // Attaching seeds it, and so does a seed after main installs keys.
    route.observe(sessionOf(new FakeClient(true)));
    await route.seedFamily(WORKFLOW);
    expect(sent.length).toBeGreaterThan(0);
    for (const call of sent)
      expect(call).toEqual({
        name: 'core.vault.family.seed',
        params: {
          family: WORKFLOW,
          generation: GENERATION,
          material: `cvs1.sealed-${WORKFLOW}-${GENERATION}`,
          ifAbsent: true,
        },
      });
    expect(sealedKeys).toHaveLength(sent.length);
    for (const key of sealedKeys)
      expect(key).toHaveLength(Buffer.byteLength(keyDocument));
  });

  it('logs a conflict by code only, swallows every other refusal, and never throws', async () => {
    const route = createDaemonCredentialRoute({
      familySeeds: [{ family: WORKFLOW, sealed: true, read: keyRead }],
    });
    route.observe(sessionOf(new FakeClient(true)));
    reply = (): Promise<unknown> =>
      Promise.reject(refusal('core.vault.family.conflict'));
    await expect(route.seedFamily(WORKFLOW)).resolves.toBeUndefined();
    expect(warned.length).toBeGreaterThan(0);
    for (const call of warned)
      expect(call).toEqual([
        '[daemon-credential-route] family seed conflict',
        { family: WORKFLOW, code: 'core.vault.family.conflict' },
      ]);
    warned = [];
    for (const other of [
      (): Promise<unknown> =>
        Promise.reject(refusal('core.vault.family.seedRefused')),
      (): Promise<unknown> =>
        Promise.reject(refusal('core.vault.family.staleGeneration')),
      (): Promise<unknown> =>
        Promise.reject(new Error('core.vault.family.conflict')),
    ]) {
      reply = other;
      await expect(route.seedFamily(WORKFLOW)).resolves.toBeUndefined();
    }
    expect(warned).toEqual([]);
  });

  it.each([
    // [host, this leg's switch, the device key's switch, joins the route]
    ['darwin', false, false, false],
    ['darwin', false, true, false],
    ['darwin', true, false, true],
    ['linux', true, false, true],
    ['win32', false, true, true],
    ['win32', true, false, false],
  ] as const)(
    'joins the route only where main asks for a server proof: %s, switch %s, Windows sender %s',
    async (host, workflowSender, windowsSender, joins) => {
      const read = jest.fn(keyRead);
      await jest.isolateModulesAsync(async () => {
        jest.doMock('@canopy/core-platform/host-platform', () => ({
          ...jest.requireActual<object>('@canopy/core-platform/host-platform'),
          hostOperatingSystem: (): string => host,
        }));
        jest.doMock('../../lib/workflow-vault-key-seed-sender', () => ({
          WORKFLOW_VAULT_KEY_SEED_SENDER: workflowSender,
        }));
        jest.doMock(
          '../../remote-control/windows-device-key-seed-sender',
          () => ({
            WINDOWS_DEVICE_KEY_SEED_SENDER: windowsSender,
          }),
        );
        jest.doMock('../../lib/workflow-vault-key-seed', () => ({
          readWorkflowVaultKeySeed: read,
        }));
        const { daemonCredentialRoute } = jest.requireActual<
          typeof DaemonCredentialRouteModule
        >('../daemon-credential-route');
        // The daemon host asks for the server proof on this same condition.
        const { asksSpawnServerProof } = jest.requireActual<
          typeof SpawnSeedServerProofModule
        >('../spawn-seed-server-proof');
        expect(asksSpawnServerProof(host)).toBe(joins);
        const attach = new AbortController();
        const lease = { state: 'connecting' };
        daemonCredentialRoute.observe({
          signal: attach.signal,
          client: new FakeClient(true),
          lease,
        });
        try {
          // One send path per row: the attach seed runs out while the lease is
          // inactive, so only the awaited seedFamily below can send.
          await daemonCredentialRoute.seed();
          lease.state = 'active';
          await daemonCredentialRoute.seedFamily(WORKFLOW);
        } finally {
          attach.abort();
          // Joins any seed still running, so no send outlives the row.
          await daemonCredentialRoute.seed();
        }
      });
      jest.dontMock('@canopy/core-platform/host-platform');
      jest.dontMock('../../lib/workflow-vault-key-seed-sender');
      jest.dontMock('../../remote-control/windows-device-key-seed-sender');
      jest.dontMock('../../lib/workflow-vault-key-seed');
      expect(read).toHaveBeenCalledTimes(joins ? 1 : 0);
      expect(
        sent.filter(
          ({ params }) =>
            typeof params === 'object' &&
            params !== null &&
            'family' in params &&
            params.family === WORKFLOW,
        ),
      ).toHaveLength(joins ? 1 : 0);
    },
  );

  // CAN-10604: the macOS and Linux switch is on only in internal builds, on
  // every architecture; an unreadable build identity keeps it off.
  it.each<
    [BrandBuildIdentity['build'] | 'unreadable', NodeJS.Architecture, boolean]
  >([
    ['internal', 'arm64', true],
    ['internal', 'x64', true],
    ['rc', 'arm64', false],
    ['stable', 'x64', false],
    ['dev', 'arm64', false],
    ['unreadable', 'x64', false],
  ])(
    'turns the workflow data keys sender on in a %s %s build: %s',
    (build, arch, on) => {
      const realArch = Object.getOwnPropertyDescriptor(process, 'arch');
      Object.defineProperty(process, 'arch', { value: arch });
      try {
        jest.isolateModules(() => {
          jest.doMock('@canopy/core-runtime/node/build-identity', () => ({
            compiledBuildIdentity: (brandId: string): BrandBuildIdentity => {
              if (build === 'unreadable')
                throw new Error('Compiled build identity unavailable.');
              return { brandId, build };
            },
          }));
          const sender = jest.requireActual<typeof WorkflowKeySeedSender>(
            '../../lib/workflow-vault-key-seed-sender',
          );
          expect(sender.WORKFLOW_VAULT_KEY_SEED_SENDER).toBe(on);
        });
      } finally {
        if (realArch) Object.defineProperty(process, 'arch', realArch);
        jest.dontMock('@canopy/core-runtime/node/build-identity');
      }
    },
  );

  it('seeds exactly once after main installs keys, never for keys it loads or another writer installed', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-keys-seed-'));
    try {
      const keysFilePath = join(directory, 'workflow-vault-keys-v1.bin');
      const encryption: WorkflowVaultEncryptionPort = {
        assertCanRead: () => undefined,
        assertCanWrite: () => undefined,
        encrypt: (text) => Buffer.from(text, 'utf8').reverse(),
        decrypt: (wrapped) => Buffer.from(wrapped).reverse().toString('utf8'),
      };
      const installed = jest.fn();
      const storageOf = (): ReturnType<typeof createWorkflowSealedStorage> =>
        createWorkflowSealedStorage({
          keysFilePath,
          encryption,
          onKeysInstalled: installed,
        });
      const aad = { purpose: 'metadata', scopeId: 'wf-1' };
      // Two storages race to install: one writes, the other reads its keys.
      const [first, second] = [storageOf(), storageOf()];
      const sealed = await Promise.all([
        first.seal('metadata', aad, 'one'),
        second.seal('metadata', aad, 'two'),
      ]);
      expect(installed).toHaveBeenCalledTimes(1);
      expect((await second.open('metadata', aad, sealed[0])).toString()).toBe(
        'one',
      );
      await first.seal('metadata', aad, 'again');
      await storageOf().seal('metadata', aad, 'loaded');
      expect(installed).toHaveBeenCalledTimes(1);
      // A throwing callback never fails main's install.
      rmSync(keysFilePath);
      const throwing = createWorkflowSealedStorage({
        keysFilePath,
        encryption,
        onKeysInstalled: () => {
          throw new Error('seed failed');
        },
      });
      await expect(
        throwing.seal('metadata', aad, 'kept'),
      ).resolves.toBeInstanceOf(Buffer);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('reads the key file as raw bytes, sends its canonical document, and never creates keys', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'workflow-keys-read-'));
    try {
      const keysFilePath = join(directory, 'workflow-vault-keys-v1.bin');
      const encryption: WorkflowVaultEncryptionPort = {
        assertCanRead: () => undefined,
        assertCanWrite: () => undefined,
        encrypt: (text) => Buffer.from(text, 'utf8').reverse(),
        decrypt: (wrapped) => Buffer.from(wrapped).reverse().toString('utf8'),
      };
      const source = createWorkflowVaultKeySeedSource({
        keysFilePath,
        encryption,
      });
      expect(await source.read()).toEqual({ kind: 'none' });
      expect(readdirSync(directory)).toEqual([]);
      // Main's own formatting may differ; the seed is the canonical form.
      writeFileSync(
        keysFilePath,
        encryption.encrypt(JSON.stringify(JSON.parse(keyDocument), null, 2)),
      );
      const bytes = readFileSync(keysFilePath);
      const read = await source.read();
      expect(read).toEqual({
        kind: 'seed',
        generation: legacyPatCiphertextGeneration(bytes),
        key: Buffer.from(keyDocument),
      });
      // The daemon's generation reader over the same file agrees.
      const daemonIdentity = { brandId: 'canopy', build: 'development' };
      await expect(
        createLegacyPatGenerationReader({
          identity: daemonIdentity,
          paths: [keysFilePath],
        })(daemonIdentity),
      ).resolves.toBe(read.kind === 'seed' && read.generation);
      if (read.kind === 'seed') read.key.fill(0);
      // Unreadable or undecodable files stay home; nothing is rewritten.
      for (const unreadable of [
        {
          ...encryption,
          assertCanRead: (): void => {
            throw new Error('locked');
          },
        },
        { ...encryption, decrypt: (): string => 'not a key document' },
      ])
        expect(
          await createWorkflowVaultKeySeedSource({
            keysFilePath,
            encryption: unreadable,
          }).read(),
        ).toEqual({ kind: 'none' });
      expect(readFileSync(keysFilePath).equals(bytes)).toBe(true);
      expect(readdirSync(directory)).toEqual(['workflow-vault-keys-v1.bin']);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('workspace routes with daemon-owned chats', () => {
  // The split preview starts with legacy files. Let its flush migrate the
  // fixture through the daemon writer before either preview reads it.
  beforeEach(() => {
    setChatScopeSplitRouteForTests(
      createChatScopeSplitRoute({
        flush: async ({ scope }, attempt) => {
          attempt.markReached();
          attempt.markDispatched();
          const repository = new ChatStateV2Repository({
            writerPrincipal: 'daemon',
            enableFormat4: true,
          });
          try {
            await repository.flushScope(scope);
            return { flushed: true };
          } finally {
            await repository.drainAll();
          }
        },
      }),
    );
  });
  afterEach(() => {
    setChatScopeSplitRouteForTests();
  });

  registerWorkspaceWscoreDesktopRouteSuite();
});
