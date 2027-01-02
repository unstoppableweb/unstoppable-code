import type * as CanopyPaths from '@canopy/execution-engine/canopy-paths';
import type * as NodePath from 'node:path';
import { randomUUID } from 'node:crypto';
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
import { dirname, join } from 'node:path';
import log from 'electron-log/main.js';
import { CanopyClientError, runAgentHostWrite } from '@canopy/core-client';
import { executionSecretFingerprints } from '@canopy/core-runtime/node/execution-secrets';
import {
  SCRIPT_OUTPUT_WITHHELD,
  type ScriptExecutionWorker,
} from '@canopy/core-runtime/node/script/execution';
import { forwardedDefinitionKey } from '../../lib/daemon-script-definition-route';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type * as CorePlatform from '@canopy/core-platform';
import {
  createPlatformEndpointServices,
  hostPlatformOperatingSystem,
  hostPlatformServices,
} from '@canopy/core-platform';
import {
  createCanopyDispatcher,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import type * as CoreRuntimeNode from '@canopy/core-runtime/node';
import type { FilesystemScopeResolver } from '@canopy/core-runtime/node';
import {
  createMcpOAuthTokenLegacyGeneration,
  mcpOAuthTokenLegacyPaths,
  mergeMcpOAuthTokenSeed,
  parseMcpOAuthTokenSeed,
  type McpOAuthTokenRecord,
} from '@canopy/core-runtime/node/mcp-oauth';
import {
  createLegacyPatGenerationReader,
  createUserEnvironmentVault,
  decodeAccountProxyKeys,
  legacyPatCiphertextGeneration,
  observeRemoteControlDeviceKeySource,
  type UserEnvironmentInjectorPort,
} from '@canopy/core-runtime/node/vault';
import { standIn } from '@canopy/core-runtime/platform/testing';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { defaultEnvironmentNames } from '@canopy/core-runtime/user-environment';
import { getDesktopInstrumentationConfig } from '@canopy/desktop-instrumentation';
import { setClientAppErrorResolver } from '@canopy/desktop-instrumentation/client';
import { readIpcOperationFailure } from '@canopy/desktop-shared/ipc/operation-failure';
import { createDefaultEnvironmentConfig } from '@canopy/desktop-shared/lib/user-environment';
import {
  IPC_CHANNELS,
  type ScriptDescriptor,
  type UserEnvironmentEntry,
} from '@canopy/desktop-shared/types';
import { getResolvedCanopyDataDir } from '@canopy/execution-engine/canopy-paths';
import { brandEnvName } from '@canopy/execution-engine/brand/env';
import {
  getEnhancedEnv,
  registerSecretsEnvInjector,
  registerUserEnvironmentInjector,
  setClaudeModAdmissionEnabled,
} from '@canopy/execution-engine/pipelines/config-paths';
import { operationFailurePresentation } from '@canopy/protocol/app-errors/operation-codes';
import { PIPELINE_EDITOR_PROJECT_ID } from '@canopy/protocol/chat-targets';
import {
  composeCanopyOperationEnvelopes,
  CORE_WORKTREE_SETUP_INSTRUCTIONS,
  type CanopyCallerDescriptor,
  type ExecutionSecretBinding,
  type WorkerScriptExecuteParams,
  type WorkerScriptExecution,
} from '@canopy/protocol/canopy-core';
import type * as DaemonAccess from '../electron-daemon-access';
import type * as DaemonCredentialRouteModule from '../daemon-credential-route';
import {
  daemonChatLifecycleWrites,
  daemonRoutedLifecycle,
} from '../daemon-chat-lifecycle-route';
import type { ElectronDaemonClient } from '../electron-daemon-host';
import type * as SpawnSeedServerProofModule from '../spawn-seed-server-proof';
import type * as DaemonOwner from '../electron-daemon-owner';
import type * as SecureStoragePolicyModule from '../../lib/secure-storage-policy';
import type * as RoutedWorkerTerminalModule from '../../terminal/routed-worker-terminal';
import type * as WorkerTerminalModule from '../../terminal/worker-terminal';
import { buildWorktreeDataEnv } from '../../lib/worktree-data-env';

let mockRoot: string;
jest.mock('@canopy/execution-engine/canopy-paths', () => {
  const path = jest.requireActual<typeof NodePath>('node:path');
  return {
    ...jest.requireActual<typeof CanopyPaths>(
      '@canopy/execution-engine/canopy-paths',
    ),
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
jest.mock('../../terminal/worker-terminal', () => {
  const actual = jest.requireActual<typeof WorkerTerminalModule>(
    '../../terminal/worker-terminal',
  );
  const { RoutedWorkerTerminal } = jest.requireActual<
    typeof RoutedWorkerTerminalModule
  >('../../terminal/routed-worker-terminal');
  return {
    ...actual,
    workerTerminal: new RoutedWorkerTerminal(
      actual.createDesktopTerminalEngine({
        host: {
          resources: {
            register: () => ({ unregister: (): void => undefined }),
          },
          persistence: {
            registerLiveSession: (): void => undefined,
            appendTerminalOutput: (): void => undefined,
            markTerminalExited: (): void => undefined,
            getPersistedTerminalEntry: () => null,
          },
        },
      }),
    ),
  };
});
const mockPlatform: { value?: PlatformOperatingSystem | 'unknown' } = {};
jest.mock('@canopy/core-platform', () => {
  const actual = jest.requireActual<typeof CorePlatform>(
    '@canopy/core-platform',
  );
  return {
    ...actual,
    hostPlatformOperatingSystem: (): PlatformOperatingSystem => {
      if (mockPlatform.value === 'unknown') throw new Error('Unsupported.');
      return mockPlatform.value ?? actual.hostPlatformOperatingSystem();
    },
  };
});

interface DaemonCall {
  operation: string;
  params: Record<string, unknown>;
  options?: { metadata?: Record<string, unknown> };
}
const mockDaemon: {
  active: boolean;
  identity?: object;
  prepare: () => void;
  connect: () => void | Promise<void>;
  claim: () => Promise<void>;
  reuse: (
    caller: string,
    replacing: readonly object[],
    open: () => Promise<object>,
  ) => Promise<object>;
  idle: (refusal: unknown) => Promise<boolean>;
  proven: () => boolean;
  openOutput: (params: { executionId: string }) => Promise<unknown>;
  answer: (call: DaemonCall, session: AbortController) => Promise<unknown>;
  calls: DaemonCall[];
  outputs: Map<unknown, (frame: object) => void>;
} = {
  active: false,
  prepare: () => undefined,
  connect: () => undefined,
  claim: () => Promise.reject(new Error('The claim was refused.')),
  reuse: (_caller, _replacing, open) => open(),
  idle: () => Promise.resolve(false),
  proven: () => true,
  openOutput: () => Promise.resolve(),
  answer: () => Promise.resolve({}),
  calls: [],
  outputs: new Map(),
};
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
      mockDaemon.active
        ? Promise.resolve({
            byId: new Map([
              [
                'workspace',
                { kind: 'repo', absolutePath: `${mockRoot}/checkout` },
              ],
            ]),
          })
        : actual.readFilesystemScope(...args),
  };
});
jest.mock('../electron-daemon-owner', () => {
  const actual = jest.requireActual<typeof DaemonOwner>(
    '../electron-daemon-owner',
  );
  return {
    ...actual,
    getDaemonOwnerSession: (): unknown =>
      mockDaemon.active ? mockDaemon.claim() : actual.getDaemonOwnerSession(),
  };
});
jest.mock('../electron-daemon-access', () => {
  const actual = jest.requireActual<typeof DaemonAccess>(
    '../electron-daemon-access',
  );
  const connect = async (): Promise<object> => {
    await mockDaemon.connect();
    const session = new AbortController();
    const proven = mockDaemon.proven();
    const send = (
      operation: string,
      params: Record<string, unknown>,
      options?: DaemonCall['options'],
    ): Promise<unknown> => {
      const call = { operation, params, options };
      mockDaemon.calls.push(call);
      return mockDaemon.answer(call, session);
    };
    return {
      client: {
        signal: session.signal,
        identity: mockDaemon.identity,
        manifest: { has: () => proven },
        query: send,
        instruction: send,
        openStream: async (
          _name: string,
          params: { executionId: string },
        ): Promise<unknown> => {
          const output = await mockDaemon.openOutput(params);
          if (output !== undefined) return output;
          return {
            onFrame: (listener: (frame: object) => void): (() => void) => {
              mockDaemon.outputs.set(params.executionId, listener);
              return (): void => undefined;
            },
            close: (): void => undefined,
          };
        },
      },
    };
  };
  return {
    ...actual,
    getElectronDaemonFilesContext: async (): Promise<unknown> => {
      if (!mockDaemon.active) return actual.getElectronDaemonFilesContext();
      mockDaemon.prepare();
      return { authorityId: 'authority', canonicalDataRoot: 'data-root' };
    },
    getElectronDaemonConnections: (): unknown =>
      mockDaemon.active
        ? {
            get: async (
              caller: CanopyCallerDescriptor,
              _owner: AbortSignal,
              options?: { replacing?: readonly object[] },
            ): Promise<object> =>
              mockDaemon.reuse(
                caller.clientInstanceId,
                options?.replacing ?? [],
                connect,
              ),
            idle: (refusal: unknown): Promise<boolean> =>
              mockDaemon.idle(refusal),
          }
        : actual.getElectronDaemonConnections(),
  };
});

import { createCoreOperationAdapter } from '../../../__tests__/local-core-operation-adapter';
import {
  ChatSecretStore,
  setChatSecretStoreForTests,
} from '../../agent-secrets/chat-secret-store';
import {
  buildPipelineSecretBindings,
  buildScriptSecretBindings,
} from '../../execution-secrets/bindings';
import { toIpcRejection } from '../../ipc/app-error-rejection';
import { registerScriptHandlers } from '../../ipc/scripts';
import { daemonScriptRuns } from '../../lib/daemon-script-route';
import { readGitHubPatForExecution } from '../../lib/github-pat-env';
import * as paths from '../../lib/paths';
import {
  saveProjectScripts,
  saveWorkspaceRepoScripts,
} from '../../lib/script-definition-saves';
import {
  cancelScriptRuns,
  runDesktopScript,
  type DesktopScriptRun,
  type DesktopScriptRunOutcome,
} from '../../lib/script-execution';
import {
  desktopScriptWorker,
  setExternalScriptRuns,
  stopAllRunningShellScripts,
} from '../../lib/script-runner';
import { readWorkspaceScriptCommands } from '../../lib/script-source-info';
import type { SecretStoragePolicy } from '../../lib/secure-storage-policy';
import * as storagePolicy from '../../lib/secure-storage-policy';
import { readUserEnvironmentSeed } from '../../lib/user-environment-persisted';
import {
  initializeUserEnvironmentRuntime,
  invalidateUserEnvironmentInjectionCache,
} from '../../lib/user-environment-runtime';
import { readEnvironmentConfig } from '../../lib/user-environment-store';
import { createWorkflowVaultKeySeedSource } from '../../lib/workflow-vault-key-seed';
import { readMcpOAuthTokenSeed } from '../../mcp/oauth-token-seed';
import { createWorkflowSealedStorage } from '../../pipeline-editor/workflow-sealed-storage';
import { exportDeviceKeyPair } from '../../remote-control/crypto/device-key';
import {
  createDeviceKeySeedSource,
  RemoteAccessStore,
} from '../../remote-control/remote-access-store';
import { ChatStateV2Repository } from '../../services/chat-state-v2-repository';
import { cancelWorktreeSetup } from '../../services/scripts-service';
import {
  createChatScopeSplitRoute,
  setChatScopeSplitRouteForTests,
} from '../daemon-chat-scope-split-route';
import {
  createDaemonCredentialRoute,
  type DaemonCredentialSession,
  type DesktopVaultFamilySeeds,
  type UnsealedFamilySeed,
} from '../daemon-credential-route';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { admitElectronDaemonOfAnotherBuild } from '../electron-daemon-access';
import { markUnreachable } from '../electron-daemon-connection';
import { getElectronDaemonHealth } from '../electron-daemon-health';
import { createWorkerScriptAdapter } from '../worker-script-adapter';
import { registerWorkspaceWscoreDesktopRouteSuite } from './daemon-workspace-wscore-route-suite';

const NOW = '2026-11-05T00:00:00.000Z';
const SECRETS = {
  env: 'secret-canary-env-7f3a',
  pat: 'secret-canary-pat-91c2',
  assigned: 'secret-canary-run-55d0',
};
const originalEnv = process.env;
let runtime: DesktopCanopyDispatcher;
let operations: ReturnType<typeof createCoreOperationAdapter>;
let dispatched: WorkerScriptExecuteParams[];
let beforeWorker: () => void;
let logs: unknown[][];
let config = createDefaultEnvironmentConfig(NOW);

const environmentsFile = (): string =>
  join(mockRoot, 'fixtures', 'environments.json');
const persist = (data: object = config): void =>
  writeFileSync(environmentsFile(), JSON.stringify({ version: 2, data }));
const environment = (
  id: string,
  variables: UserEnvironmentEntry[],
  parentId: string | null = null,
): (typeof config)['environments'][number] => ({
  id,
  name: id,
  parentId,
  isDefault: false,
  uiMode: 'key-value',
  createdAt: NOW,
  updatedAt: NOW,
  variables,
});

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
  dispatched = [];
  beforeWorker = (): void => undefined;
  mockPlatform.value = undefined;
  for (const name of ['debug', 'info', 'warn', 'error', 'log'] as const) {
    jest.spyOn(console, name).mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
    jest.spyOn(log, name).mockImplementation((...args: unknown[]) => {
      logs.push(args);
    });
  }
  config = createDefaultEnvironmentConfig(NOW);
  config.environments.push(
    environment('secrets', [
      { key: 'SECRET_KEY', value: SECRETS.env, secret: true },
      { key: 'EMPTY', value: '', secret: true },
      { key: 'PUBLIC_KEY', value: 'public' },
    ]),
  );
  config.globalRuntimes.canopy = 'secrets';
  persist();
  jest
    .mocked(readEnvironmentConfig)
    .mockImplementation(() =>
      Promise.resolve({ data: config, encryptionAvailable: true }),
    );
  jest.mocked(readGitHubPatForExecution).mockImplementation(() => SECRETS.pat);
  for (const name of ['getWorktreeDir', 'getWorktreeDataDir'] as const)
    jest.spyOn(paths, name).mockReturnValue(join(mockRoot, 'checkout'));
  jest
    .spyOn(paths, 'resolveScriptRunDir')
    .mockReturnValue(join(mockRoot, 'logs'));
  invalidateUserEnvironmentInjectionCache();
  initializeUserEnvironmentRuntime();
  registerSecretsEnvInjector(() => ({ GH_TOKEN: SECRETS.pat }));
  const adapter = createWorkerScriptAdapter();
  const execute = adapter.instructions['worker.script.execute'];
  adapter.instructions['worker.script.execute'] = (
    params,
    context,
  ): ReturnType<typeof execute> => {
    dispatched.push(params);
    beforeWorker();
    return execute(params, context);
  };
  operations = createCoreOperationAdapter({
    ledgerPath: (): string => join(mockRoot, 'ledger', 'operations.sqlite'),
  });
  runtime = createDesktopRuntime({
    operationAdapter: operations,
    workerScriptAdapter: adapter,
    shutdownTimeoutMs: 25,
  });
});
afterEach(async () => {
  try {
    await runtime.shutdown();
    const kept = [
      inspect([logs, dispatched], {
        depth: null,
        maxArrayLength: null,
        maxStringLength: null,
      }),
      ...['ledger', 'logs', 'data'].flatMap((name) => {
        const directory = join(mockRoot, name);
        if (!existsSync(directory)) return [];
        return readdirSync(directory, { recursive: true, encoding: 'utf8' })
          .filter((file) => name === 'ledger' || /\.(?:json|log)$/.test(file))
          .map((file) => readFileSync(join(directory, file), 'latin1'));
      }),
    ].join('\n');
    for (const secret of Object.values(SECRETS))
      expect(kept.includes(secret)).toBe(false);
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

describe('a script', () => {
  const target = { projectId: 'workspace', worktreeId: 'worktree' };
  const scope = { workspaceId: 'workspace', worktreeId: 'worktree' };
  const PRINT_ENV = `'${process.execPath}' -e 'const env = JSON.stringify(process.env); require("node:fs").writeFileSync("received.json", env); process.stdout.write(env)'`;
  const descriptor = (
    scriptKey: string,
    lifecycle: ScriptDescriptor['lifecycle'] = 'custom',
  ): ScriptDescriptor => ({
    scriptKey,
    scriptName: scriptKey,
    label: scriptKey,
    command: PRINT_ENV,
    lifecycle,
    target: 'project',
  });
  const start = (
    key: string,
    fields: Partial<DesktopScriptRun> = {},
    options?: Parameters<typeof runDesktopScript>[1],
  ): Promise<DesktopScriptRunOutcome> =>
    runDesktopScript(
      {
        ...target,
        context: { kind: 'project' },
        script: descriptor(key),
        invocation: 'manual-run',
        command: PRINT_ENV,
        timeoutSeconds: 10,
        interactive: false,
        runId: `${key}-run`,
        ...fields,
      },
      options,
    );
  const setup = (
    fields: Partial<DesktopScriptRun> = {},
    signal?: AbortSignal,
  ): Promise<DesktopScriptRunOutcome> =>
    start(
      'setup',
      { invocation: 'automatic-setup', backgroundPriority: true, ...fields },
      signal && { signal },
    );
  const unavailable = (kind: string): object => ({
    payload: { kind: 'unavailable', retry: { kind } },
  });
  const clientError = (
    kind:
      | 'not_found'
      | 'conflict'
      | 'failed_precondition'
      | 'capability_unavailable'
      | 'permission_denied'
      | 'deadline_exceeded',
    message: string,
    code?: `core.${string}.${string}`,
  ): CanopyClientError =>
    new CanopyClientError({
      kind,
      message,
      ...(code && { code }),
      retry: { kind: 'never' },
    });
  const lose = (): never => {
    throw markUnreachable(
      new Error('The connection was lost.'),
      'connection_lost',
    );
  };
  const sent = (operation: string): Record<string, unknown>[] =>
    mockDaemon.calls
      .filter((call) => call.operation === operation)
      .map(({ params }) => params);
  const executed = (): unknown[] =>
    sent('worker.script.execute').map(({ executionId }) => executionId);
  async function until(done: () => boolean): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!done()) {
      if (Date.now() > deadline) throw new Error('It never happened.');
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }
  const runInDaemon = ({ operation, params }: DaemonCall): Promise<unknown> => {
    if (operation !== 'worker.script.execute') return Promise.resolve({});
    const { executionId } = params;
    const frame = mockDaemon.outputs.get(executionId);
    frame?.({ kind: 'item', item: { kind: 'started' } });
    frame?.({ kind: 'item', item: { kind: 'lines', lines: ['from-daemon'] } });
    frame?.({ kind: 'end', outcome: 'completed' });
    return Promise.resolve({
      executionId,
      status: 'success',
      exitCode: 0,
      timedOut: false,
      durationMs: 1,
      outputBytes: 11,
      outputTruncated: false,
      recorded: true,
    });
  };
  const logged = (
    key: string,
    invocation: WorkerScriptExecution['invocation'],
    fields: Partial<WorkerScriptExecution> = {},
  ): WorkerScriptExecution => ({
    executionId: `earlier-${key}`,
    script: descriptor(key),
    invocation,
    status: 'running',
    startedAt: NOW,
    completedAt: null,
    exitCode: null,
    timedOut: false,
    durationMs: 0,
    ...fields,
  });
  const runLog = (...executions: WorkerScriptExecution[]): void => {
    jest.spyOn(desktopScriptWorker, 'list').mockResolvedValue({
      runs: executions.map((execution) => ({ execution, lines: [] })),
    });
  };

  beforeEach(() => {
    process.env.CANOPY_DATA_DIR = join(mockRoot, 'data');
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
    Object.assign(mockDaemon, {
      active: true,
      identity: undefined,
      prepare: () => undefined,
      connect: () => undefined,
      claim: () => Promise.reject(new Error('The claim was refused.')),
      reuse: (
        _caller: string,
        _replacing: readonly object[],
        open: () => Promise<object>,
      ) => open(),
      proven: () => true,
      openOutput: () => Promise.resolve(),
      answer: runInDaemon,
      calls: [],
      outputs: new Map(),
    });
    mockPlatform.value = 'darwin';
    setExternalScriptRuns(daemonScriptRuns);
  });
  afterEach(() => {
    mockDaemon.active = false;
    setExternalScriptRuns(null);
  });

  it('gets its secrets, which are never written to its records or logs', async () => {
    mockPlatform.value = undefined;
    beforeWorker = (): void => {
      jest.mocked(readEnvironmentConfig).mockClear();
      jest.mocked(readGitHubPatForExecution).mockClear();
    };
    const { response } = await start('print', {
      shell: { mac: 'bash', linux: 'bash' },
    });
    expect(response.success).toBe(true);
    const { output } = response;
    expect(output).toContain('[secret:SECRET_KEY]');
    for (const secret of Object.values(SECRETS))
      expect(output).not.toContain(secret);
    expect(
      JSON.parse(
        readFileSync(join(mockRoot, 'checkout', 'received.json'), 'utf8'),
      ),
    ).toMatchObject({
      SECRET_KEY: SECRETS.env,
      GH_TOKEN: SECRETS.pat,
      EMPTY: '',
      PUBLIC_KEY: 'public',
    });
    expect(dispatched[0]?.secrets?.map(({ name }) => name).sort()).toEqual([
      'EMPTY',
      'GH_TOKEN',
      'SECRET_KEY',
    ]);
    const [params] = dispatched;
    if (!params) throw new Error('Missing dispatch');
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

  describe.each(['the app', 'the background service', 'a setup terminal'])(
    'secrets a script run by %s prints',
    (host) => {
      const inService = host === 'the background service';
      const inTerminal = host === 'a setup terminal';
      const long = `secret-canary-long-${'5e'.repeat(3_000)}`;
      const values = {
        given: SECRETS.env,
        token: SECRETS.pat,
        lines:
          '-----BEGIN KEY-----\nsecret-canary-line-a\nsecret-canary-line-b\n-----END KEY-----\n',
        elsewhere: 'secret-canary-elsewhere-3b1e',
        chat: 'secret-canary-chat-77ab',
        long,
      };
      let folder: string;
      let service: ScriptExecutionWorker | undefined;

      async function startService(): Promise<void> {
        const { createDaemonScriptModule, createDaemonScriptWorker } =
          await import('../../../../../core-daemon/src/scripts');
        const { createDaemonScriptProcessServices } =
          await import('../../../../../core-daemon/src/script-processes');
        const os = hostPlatformOperatingSystem();
        const options = {
          os,
          authorityId: 'authority',
          canonicalDataRoot: getResolvedCanopyDataDir().path,
          environment: {},
          resolveScope: (): ReturnType<FilesystemScopeResolver> =>
            Promise.resolve(Object.create(null)),
          processes: createDaemonScriptProcessServices(os),
          supervision: hostPlatformServices(createPlatformEndpointServices(os))
            .supervision,
        };
        service = createDaemonScriptWorker(options);
        const { definitions, handlers } = createDaemonScriptModule(
          options,
          service,
        );
        const dispatcher = createCanopyDispatcher({
          profile: 'core+worker',
          definitions,
          handlers,
        });
        const caller: CanopyCallerDescriptor = {
          principalId: 'local-desktop-user',
          clientInstanceId: 'electron-main:scripts',
          authorityId: 'authority',
          interfaceKind: 'desktop',
          grants: ['worker.script.execute', 'worker.script.read'],
        };
        mockDaemon.identity = {
          runtimeId: 'current',
          daemonEpoch: 'current',
          buildVersion: getDesktopInstrumentationConfig().appVersion,
        };
        mockDaemon.answer = (call: {
          operation: string;
          params: unknown;
          options?: unknown;
        }): Promise<unknown> =>
          call.operation === 'worker.script.execute'
            ? dispatcher.instruction(
                'worker.script.execute',
                Object.assign({}, call.params),
                Object.assign({ caller }, call.options),
              )
            : Promise.resolve({});
        mockDaemon.openOutput = (params): Promise<unknown> =>
          dispatcher.openStream(
            'worker.script.execution.output',
            Object.assign({}, params),
            { caller },
          );
      }

      beforeEach(async () => {
        mockPlatform.value = undefined;
        mkdirSync(join(mockRoot, 'data'), { mode: 0o700 });
        folder = paths.resolveScriptRunDir('workspace', 'worktree');
        config.environments
          .find(({ id }) => id === 'secrets')
          ?.variables.push(
            { key: 'KEY_FILE', value: values.lines, secret: true },
            { key: 'long_value', value: long, secret: true },
          );
        config.environments.push(
          environment('other', [
            { key: 'ELSEWHERE', value: values.elsewhere, secret: true },
          ]),
        );
        persist();
        invalidateUserEnvironmentInjectionCache();
        const store = new ChatSecretStore({
          dataRoot: (): string => join(mockRoot, 'data'),
          filePath: (): string => join(mockRoot, 'data', 'chat-secrets.json'),
          auditFilePath: (): string => join(mockRoot, 'data', 'audit.jsonl'),
          encryption: {
            available: (): boolean => true,
            encrypt: (text): Buffer =>
              Buffer.from(Buffer.from(text).map((byte) => byte ^ 0x5a)),
            decrypt: (bytes): string =>
              Buffer.from(bytes.map((byte) => byte ^ 0x5a)).toString('utf8'),
          },
        });
        setChatSecretStoreForTests(store);
        await store.put(
          { projectId: 'another', worktreeId: 'tree', chatId: 'chat' },
          { CHAT_KEY: values.chat },
        );
        writeFileSync(
          join(mockRoot, 'checkout', 'values.json'),
          JSON.stringify(values),
        );
        if (!inService) return;
        await startService();
        mockPlatform.value = 'darwin';
        beforeWorker = (): void => {
          mockPlatform.value = undefined;
        };
      });
      afterEach(async () => {
        await service?.stop();
        service = undefined;
        setChatSecretStoreForTests(null);
      });

      async function print(
        body: string,
        options: {
          readonly command?: string;
          readonly timeoutSeconds?: number;
          readonly stopAfter?: string;
          readonly keptInApp?: boolean;
          readonly onLines?: (lines: string[]) => void;
        } = {},
      ): Promise<{
        readonly success: boolean;
        readonly shown: Readonly<
          Record<'log' | 'record' | 'live' | 'result', string>
        >;
      }> {
        writeFileSync(
          join(mockRoot, 'checkout', 'print.js'),
          `const fs = require('node:fs');
const v = JSON.parse(fs.readFileSync('values.json', 'utf8'));
const out = (text) => fs.writeSync(1, text);
const err = (text) => fs.writeSync(2, text);
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
(async () => { ${body} })();`,
        );
        const run = options.command ?? `'${process.execPath}' print.js`;
        const live: string[] = [];
        const stop = new AbortController();
        const { stopAfter } = options;
        mockDaemon.calls = [];
        const { response } = await start(
          'print',
          {
            script: { ...descriptor('print'), command: run },
            invocation:
              inService || inTerminal ? 'automatic-setup' : 'manual-run',
            interactive: inTerminal,
            command: run,
            timeoutSeconds: options.timeoutSeconds ?? 20,
            runId: `print-${randomUUID()}`,
          },
          {
            ...(stopAfter !== undefined && { signal: stop.signal }),
            observer: {
              onLines: (lines): void => {
                live.push(...lines);
                options.onLines?.(lines);
                if (stopAfter !== undefined && lines.includes(stopAfter))
                  setTimeout(() => stop.abort(), 300);
              },
            },
          },
        );
        expect(executed()).toHaveLength(
          inService && options.keptInApp !== true ? 1 : 0,
        );
        const stored = (kind: string): string =>
          readdirSync(folder)
            .filter((name) => name.endsWith(kind))
            .map((name) => readFileSync(join(folder, name), 'utf8'))
            .join('');
        await until(() => !/"status":\s*"running"/.test(stored('.json')));
        return {
          success: response.success,
          shown: {
            log: stored('.log'),
            record: stored('.json'),
            live: live.join('\n'),
            result: response.output,
          },
        };
      }

      it.each([
        {
          how: 'in two writes',
          body: "out(v.given.slice(0, 9)); await wait(150); out(v.given.slice(9) + '\\n');",
          hidden: [values.given, values.given.slice(9)],
          placeholder: 'SECRET_KEY',
        },
        {
          how: 'whole, as the GitHub token',
          body: "out(v.token + '\\n');",
          hidden: [values.token.slice(0, 9), values.token.slice(9)],
          placeholder: 'GH_TOKEN',
        },
        {
          how: 'in two writes, as the GitHub token',
          body: "out(v.token.slice(0, 9)); await wait(150); out(v.token.slice(9) + '\\n');",
          hidden: [values.token.slice(0, 9), values.token.slice(9)],
          placeholder: 'GH_TOKEN',
        },
        {
          how: 'over several lines and writes',
          body: "out('first\\n' + v.lines.slice(0, 41)); await wait(150); out(v.lines.slice(41) + 'last\\n');",
          hidden: ['BEGIN KEY', 'canary-line-a', 'canary-line-b'],
          placeholder: 'KEY_FILE',
        },
        {
          how: 'as base64',
          body: "out(Buffer.from(v.given).toString('base64') + '\\n');",
          hidden: [Buffer.from(values.given).toString('base64')],
          placeholder: 'SECRET_KEY',
        },
        {
          how: 'saved for another environment',
          body: "out(v.elsewhere + '\\n');",
          hidden: [values.elsewhere],
          placeholder: 'ELSEWHERE',
        },
        {
          how: 'saved in a chat of another project',
          body: "out(v.chat + '\\n');",
          hidden: [values.chat],
          placeholder: 'CHAT_KEY',
        },
        {
          how: 'saved under a name in small letters, at the end of the output',
          body: 'out(v.long);',
          hidden: [long.slice(0, 40)],
          placeholder: 'LONG_VALUE',
        },
      ])('stay hidden $how', async ({ body, hidden, placeholder }) => {
        const { success, shown } = await print(body);
        expect(success).toBe(true);
        for (const [place, text] of Object.entries(shown)) {
          for (const part of hidden) expect(text).not.toContain(part);
          if (place !== 'record')
            expect(text).toContain(`[secret:${placeholder}]`);
        }
      });

      if (!inTerminal)
        it('stay hidden when normal output comes between two parts of one on the error output', async () => {
          const { success, shown } = await print(
            "err(v.token.slice(0, 9)); out('between\\n'); await wait(150); err(v.token.slice(9));",
          );
          expect(success).toBe(true);
          for (const [place, text] of Object.entries(shown)) {
            for (const part of [
              values.token.slice(0, 9),
              values.token.slice(9),
            ])
              expect(text).not.toContain(part);
            if (place !== 'record') expect(text).toContain('[secret:GH_TOKEN]');
          }
        });

      it('stay hidden when the run is ended halfway through one', async () => {
        const { success, shown } = await print(
          "out('start\\n' + v.given.slice(0, 17)); await wait(60_000);",
          inTerminal ? { stopAfter: 'start' } : { timeoutSeconds: 1 },
        );
        expect(success).toBe(false);
        for (const text of Object.values(shown))
          expect(text).not.toContain(values.given.slice(0, 8));
        expect(shown.log).toContain('start\n[secret:SECRET_KEY]\n');
      });

      it('stay hidden in the stored command', async () => {
        const { shown } = await print('', {
          command: `echo ${values.elsewhere}`,
        });
        expect(shown.record).toContain('echo [secret:ELSEWHERE]');
        for (const text of Object.values(shown))
          expect(text).not.toContain(values.elsewhere);
      });

      it('do not hold back the last line of a script that keeps running', async () => {
        const { success, shown } = await print(
          "out('listening\\n'); while (!fs.existsSync('seen')) await wait(20);",
          {
            timeoutSeconds: 5,
            onLines: (lines): void => {
              if (lines.includes('listening'))
                writeFileSync(join(mockRoot, 'checkout', 'seen'), '');
            },
          },
        );
        expect(success).toBe(true);
        expect(shown.log).toContain('listening\n');
      });

      it('hide the whole output when they cannot be read, and the script still runs', async () => {
        jest.mocked(readGitHubPatForExecution).mockImplementation(() => {
          throw new Error('locked');
        });
        const { success, shown } = await print(
          "out(v.elsewhere + '\\n'); err('more\\n'); fs.writeFileSync('ran', '');",
        );
        expect(success).toBe(true);
        expect(existsSync(join(mockRoot, 'checkout', 'ran'))).toBe(true);
        for (const text of [shown.log, shown.live, shown.result])
          expect(text.trim()).toBe(SCRIPT_OUTPUT_WITHHELD);
      });

      if (inService)
        it('stay hidden while an older background service is still running', async () => {
          mockDaemon.identity = {
            runtimeId: 'older',
            daemonEpoch: 'older',
            buildVersion: 'older',
          };
          admitElectronDaemonOfAnotherBuild('older\0older');
          const { shown } = await print("out(v.elsewhere + '\\n');", {
            keptInApp: true,
          });
          expect(shown.log).toContain('[secret:ELSEWHERE]\n');
          expect(shown.log).not.toContain(values.elsewhere);
        });
    },
  );

  it('does not start when its secrets cannot be read, or are removed first', async () => {
    const refused = {
      payload: { code: 'worker.executionSecret.unavailable' },
    };
    const onProcessStarted = jest.fn();
    jest
      .mocked(readEnvironmentConfig)
      .mockRejectedValueOnce(new Error(SECRETS.env));
    await expect(start('unreadable')).rejects.toMatchObject(refused);
    expect(dispatched).toEqual([]);
    beforeWorker = (): void => {
      config.environments = config.environments.filter(
        ({ id }) => id !== 'secrets',
      );
    };
    await expect(
      start('removed', {}, { observer: { onProcessStarted } }),
    ).rejects.toMatchObject(refused);
    expect(onProcessStarted).not.toHaveBeenCalled();
    const logDir = paths.resolveScriptRunDir(
      target.projectId,
      target.worktreeId,
    );
    expect(existsSync(logDir) ? readdirSync(logDir) : []).toEqual([]);
    const [child] = (
      await operations.service.list({
        kinds: ['worker.script.execute'],
        limit: 10,
      })
    ).items;
    expect(child?.error?.code).toBe('worker.executionSecret.unavailable');
  });

  it('does not start when it is stopped while its secrets are looked up', async () => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    jest.mocked(readEnvironmentConfig).mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
      return { data: config, encryptionAvailable: true };
    });
    const launch = start('stopped');
    await entered.promise;
    const stop = (runId: string): ReturnType<typeof cancelScriptRuns> =>
      cancelScriptRuns({ ...target, scriptKey: 'stopped', runId });
    expect(await stop('another-run')).toEqual({ stopped: [] });
    const { stopped } = await stop('stopped-run');
    release.resolve();
    expect(await launch).toMatchObject({
      logRef: null,
      response: { success: false },
    });
    expect(dispatched).toEqual([]);
    expect(stopped.map(({ executionId }) => executionId)).toEqual([
      'stopped-run',
    ]);
  });

  const addShell = (value: string, secret = false): void => {
    config.environments.at(-1)?.variables.push({ key: 'SHELL', value, secret });
    persist();
    invalidateUserEnvironmentInjectionCache();
  };
  it.each<[string, () => void, Partial<DesktopScriptRun>]>([
    [
      'names a shell',
      (): void => undefined,
      { script: { ...descriptor('setup'), shell: { mac: 'bash' } } },
    ],
    ['is run by hand', (): void => undefined, { invocation: 'manual-run' }],
    ['is on Linux', (): string => (mockPlatform.value = 'linux'), {}],
    ['is on Windows', (): string => (mockPlatform.value = 'win32'), {}],
    ['has no SHELL', (): boolean => delete process.env.SHELL, {}],
    ['has a relative SHELL', (): string => (process.env.SHELL = 'zsh'), {}],
    ['is given a relative SHELL', (): void => addShell('zsh'), {}],
    ['is given a secret SHELL', (): void => addShell('/bin/bash', true), {}],
  ])('runs in the app when it %s', async (_case, arrange, fields) => {
    beforeWorker = (): void => {
      mockPlatform.value = undefined;
    };
    arrange();
    const { response } = await setup(fields);
    expect(response.success).toBe(true);
    expect(mockDaemon.calls).toEqual([]);
  });

  it('runs in the app when it needs a terminal', async () => {
    const here = jest.spyOn(desktopScriptWorker, 'execute').mockRejectedValue(
      new CanopyOperationError({
        kind: 'failed_precondition',
        message: 'No terminal.',
        retry: { kind: 'never' },
      }),
    );
    await expect(setup({ interactive: true })).rejects.toMatchObject({
      payload: { kind: 'failed_precondition', message: 'No terminal.' },
    });
    expect(here).toHaveBeenCalledTimes(1);
    expect(mockDaemon.calls).toEqual([]);
  });

  it('that sets up a worktree or project on macOS runs in the background service', async () => {
    const running: number[] = [];
    const unsubscribe = daemonScriptRuns.subscribe(() => {
      running.push(daemonScriptRuns.list().length);
    });
    const startedAt = Date.now();
    const { response } = await setup();
    expect(Date.now() - startedAt).toBeLessThan(1_900);
    unsubscribe();
    expect(running).toEqual([1, 0]);
    expect(response).toMatchObject({ success: true, output: 'from-daemon' });
    await setup({ invocation: 'workspace-lifecycle', runId: 'workspace-run' });
    expect(executed()).toEqual(['setup-run', 'workspace-run']);
    const [params] = sent('worker.script.execute');
    expect(params).toMatchObject({
      priority: 'background',
      record: { invocation: 'automatic-setup' },
    });
    expect(params).not.toHaveProperty('secrets');
    const [call] = mockDaemon.calls;
    expect(call?.options).toMatchObject({
      execution: { childEnvironment: { SECRET_KEY: SECRETS.env } },
    });
  });

  it('is not run again here when the service stops answering after it was sent', async () => {
    mockDaemon.answer = ({ params }, session): Promise<never> => {
      mockDaemon.outputs.get(params.executionId)?.({
        kind: 'item',
        item: { kind: 'started' },
      });
      session.abort();
      return Promise.reject(new Error('The connection was lost.'));
    };
    jest.spyOn(desktopScriptWorker, 'get').mockResolvedValue({
      run: { execution: logged('setup', 'automatic-setup'), lines: [] },
    });
    const here = jest.spyOn(desktopScriptWorker, 'execute');
    await expect(setup()).rejects.toMatchObject({
      payload: { code: 'worker.script.placementUnreachable' },
    });
    expect(here).not.toHaveBeenCalled();
  });

  it('runs here when the service is lost before it was sent, unless it was cancelled', async () => {
    const here = jest.spyOn(desktopScriptWorker, 'execute');
    let opened = false;
    mockDaemon.openOutput = (): Promise<void> => {
      opened = true;
      return Promise.resolve();
    };
    const caller = new AbortController();
    mockDaemon.connect = async (): Promise<void> => {
      if (!opened) return;
      caller.abort();
      await new Promise((resolve) => setTimeout(resolve, 20));
      lose();
    };
    expect((await setup({}, caller.signal)).response.success).toBe(false);
    expect(here).not.toHaveBeenCalled();
    opened = false;
    const outage = jest.spyOn(getElectronDaemonHealth(), 'noteFallback');
    expect((await setup({ runId: 'again' })).response.success).toBe(true);
    expect(outage).toHaveBeenCalledWith('scripts', 'connection_lost');
    expect(here).toHaveBeenCalledTimes(1);
    expect(executed()).toEqual([]);
  });

  it('is stopped when the app quits, wherever it runs', async () => {
    mockPlatform.value = undefined;
    const started = Promise.withResolvers<void>();
    const here = start(
      'here',
      { command: `'${process.execPath}' -e 'setTimeout(() => {}, 30000)'` },
      { observer: { onProcessStarted: () => started.resolve() } },
    );
    await started.promise;
    stopAllRunningShellScripts();
    expect((await here).response).toMatchObject({
      success: false,
      exitCode: null,
      timedOut: false,
    });

    mockPlatform.value = 'darwin';
    const held = Promise.withResolvers<unknown>();
    mockDaemon.answer = (call): Promise<unknown> => {
      if (call.operation === 'worker.script.execute') return held.promise;
      void runInDaemon({ ...call, operation: 'worker.script.execute' }).then(
        held.resolve,
      );
      return Promise.resolve({ stopped: [{}] });
    };
    const there = setup();
    await until(() => executed().length > 0);
    stopAllRunningShellScripts();
    await there;
    expect(sent('worker.script.execution.cancel')).toMatchObject([
      { scriptKey: 'setup', executionId: 'setup-run' },
    ]);
  }, 15_000);

  it.each<[string, PlatformOperatingSystem, 'taken' | 'refused' | 'unsent']>([
    ['on macOS', 'darwin', 'taken'],
    ['on Linux', 'linux', 'taken'],
    ['on Windows', 'win32', 'taken'],
    ['when the service refuses the whole setup', 'linux', 'refused'],
    ['while an outage is recorded', 'win32', 'unsent'],
  ])(
    'that sets up a worktree is drained by a setup cancel, and others are left alone: %s',
    async (_case, platform, whole) => {
      jest
        .spyOn(getElectronDaemonHealth(), 'isLatched')
        .mockReturnValue(whole === 'unsent');
      runLog(
        logged('setup', 'automatic-setup'),
        logged('before-setup', 'workspace-lifecycle'),
        logged('prepare', 'manual-run', {
          status: 'success',
          script: descriptor('prepare', 'setup'),
        }),
        logged('lint', 'manual-run'),
      );
      const drained = Promise.withResolvers<unknown>();
      mockDaemon.answer = ({ operation, params }): Promise<unknown> => {
        if (operation === 'core.worktree.setup.cancel')
          return whole === 'taken'
            ? Promise.resolve({})
            : Promise.reject(new Error('refused'));
        return params.scriptKey === 'setup'
          ? Promise.reject(new Error('refused'))
          : drained.promise;
      };
      mockPlatform.value = platform;
      const sentAfter = Date.now();
      let cancelled = false;
      const cancel = cancelWorktreeSetup(target).then(() => {
        cancelled = true;
      });
      await until(() => sent('worker.script.execution.cancel').length === 3);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(cancelled).toBe(false);
      drained.resolve({});
      await cancel;
      expect(sent('worker.script.execution.cancel')).toEqual(
        ['setup', 'before-setup', 'prepare'].map((scriptKey) => ({
          scope,
          scriptKey,
          drain: true,
        })),
      );
      expect(sent('core.worktree.setup.cancel')).toEqual(
        whole === 'unsent' ? [] : [scope],
      );
      const [first] = mockDaemon.calls;
      if (whole !== 'unsent') {
        expect(first?.operation).toBe('core.worktree.setup.cancel');
        if (first?.operation !== 'core.worktree.setup.cancel')
          throw new Error('Expected setup cancellation');
        const deadline = first.options?.metadata?.deadlineAt;
        const deadlineAt =
          typeof deadline === 'string' ? Date.parse(deadline) : Number.NaN;
        expect(deadlineAt).toBeGreaterThan(sentAfter);
        expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 10_000);
        expect(
          composeCanopyOperationEnvelopes(
            first.operation,
            CORE_WORKTREE_SETUP_INSTRUCTIONS[first.operation],
          ).request.safeParse({
            jsonrpc: '2.0',
            id: 0,
            method: first.operation,
            params: { ...first.params, _meta: first.options?.metadata },
          }).success,
        ).toBe(true);
      }
    },
  );

  it.each([true, false])(
    'that sets up a worktree cannot be given names the app keeps for itself, with Claude mods checked: %s',
    (checked) => {
      const secrets = brandEnvName('AGENT_SECRET_VALUES');
      const route = brandEnvName('PIPELINE_LEDGER_TOOLS');
      setClaudeModAdmissionEnabled(checked);
      try {
        const env = buildWorktreeDataEnv(
          'workspace',
          'worktree',
          {
            [secrets]: 'x',
            CHROME_CRASHPAD_PIPE_NAME: 'x',
            CLAUDE_CODE_PLUGIN_DIRS: 'mods',
            VISIBLE: 'visible',
          },
          { secretEnv: { [route]: 'x' } },
        );
        for (const name of [secrets, route, 'CHROME_CRASHPAD_PIPE_NAME'])
          expect(env[name]).toBeUndefined();
        expect(env.CLAUDE_CODE_PLUGIN_DIRS).toBe(checked ? undefined : 'mods');
        expect(env.VISIBLE).toBe('visible');
      } finally {
        setClaudeModAdmissionEnabled(false);
      }
    },
  );

  it('that sets up a worktree is cancelled without an error when no service can be asked', async () => {
    runLog(logged('setup', 'automatic-setup'));
    const connect = jest.fn(lose);
    mockDaemon.connect = connect;
    await expect(cancelWorktreeSetup(target)).resolves.toBeUndefined();
    expect(connect).toHaveBeenCalled();
    connect.mockClear();
    mockPlatform.value = 'unknown';
    await expect(cancelWorktreeSetup(target)).resolves.toBeUndefined();
    expect(connect).not.toHaveBeenCalled();
    expect(mockDaemon.calls).toEqual([]);
  });

  it('that sets up a worktree is not sent while a cancel runs, but another worktree is', async () => {
    runLog(logged('setup', 'automatic-setup'));
    const opened = Promise.withResolvers<void>();
    const drained = Promise.withResolvers<unknown>();
    let opening = false;
    mockDaemon.openOutput = (): Promise<void> => {
      if (opening) return Promise.resolve();
      opening = true;
      return opened.promise;
    };
    mockDaemon.answer = (call): Promise<unknown> =>
      call.operation === 'worker.script.execution.cancel'
        ? drained.promise
        : runInDaemon(call);
    const late = setup({ runId: 'late' });
    await until(() => opening);
    const cancel = cancelWorktreeSetup(target);
    await until(() => sent('worker.script.execution.cancel').length > 0);
    opened.resolve();
    expect((await late).response.success).toBe(false);
    await setup({ worktreeId: 'other', runId: 'other' });
    expect(executed()).toEqual(['other']);
    drained.resolve({});
    await cancel;
    await setup({ runId: 'after' });
    expect(executed()).toEqual(['other', 'after']);
  });

  const windowCaller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-web-contents:7',
    authorityId: 'local-desktop',
    interfaceKind: 'desktop',
    grants: [
      'worker.script.execute',
      'worker.script.read',
      'core.script.read',
      'core.script.write',
    ],
  };
  const relayCaller = {
    ...windowCaller,
    principalId: 'local-desktop-renderer:main',
    clientInstanceId: 'renderer-relay:main',
  };
  const agentCaller = {
    ...windowCaller,
    principalId: 'core',
    clientInstanceId: 'desktop-core',
  };
  const bridgeCaller = {
    ...windowCaller,
    principalId: 'remote-device:controller',
    clientInstanceId: 'remote-bridge:3',
  };
  const run = { scope, scriptKey: 'dev' };
  const projectScript = {
    target: { kind: 'project' as const, workspaceId: 'workspace' },
    name: 'dev',
  };
  const listRuns = (caller: CanopyCallerDescriptor): Promise<unknown> =>
    runtime.query('worker.script.execution.list', { scope }, { caller });
  const reads = (
    caller: CanopyCallerDescriptor,
  ): (() => Promise<unknown>)[] => [
    () => listRuns(caller),
    () => runtime.query('worker.script.execution.get', run, { caller }),
    () =>
      runtime.query(
        'worker.script.execution.groupMembers',
        { ...run, executionId: 'run' },
        { caller },
      ),
    () =>
      runtime.query('core.script.definition.get', projectScript, { caller }),
    () =>
      runtime.query(
        'core.script.definition.list',
        {
          target: { kind: 'workspace-root', workspaceId: 'workspace' },
          layer: 'local',
        },
        { caller },
      ),
  ];
  const clear = (
    caller: CanopyCallerDescriptor,
    where: object = {},
  ): Promise<unknown> =>
    runtime.instruction(
      'worker.script.execution.clear',
      { ...run, scope: { ...scope, ...where }, executionId: 'run' },
      { caller, metadata: { idempotencyKey: 'clear' } },
    );
  const failure = (call: Promise<unknown>): Promise<unknown> =>
    call.then(
      () => null,
      (error: unknown) => error,
    );

  it.each<[string, () => void]>([
    ['cannot be reached', (): (() => never) => (mockDaemon.connect = lose)],
    [
      'is known to be down',
      (): void => {
        jest
          .spyOn(getElectronDaemonHealth(), 'isLatched')
          .mockReturnValue(true);
      },
    ],
    [
      'has no data folder',
      (): (() => never) =>
        (mockDaemon.prepare = (): never => {
          throw new Error('The data root could not be prepared.');
        }),
    ],
    [
      'hangs up',
      (): ((_call: DaemonCall, session: AbortController) => Promise<never>) =>
        (mockDaemon.answer = (_call, session): Promise<never> => {
          session.abort();
          return Promise.reject(new Error('The session closed.'));
        }),
    ],
    [
      'dropped the lease',
      (): (() => Promise<never>) =>
        (mockDaemon.answer = (): Promise<never> =>
          Promise.reject(
            clientError(
              'not_found',
              'This operation requires a live client lease on this connection.',
            ),
          )),
    ],
  ])(
    'is not read by a window from here while the service %s',
    async (_case, arrange) => {
      arrange();
      const here = jest.spyOn(desktopScriptWorker, 'list');
      for (const caller of [windowCaller, relayCaller])
        for (const read of reads(caller)) {
          const error = await failure(read());
          expect(error).toMatchObject(unavailable('same_request'));
          const presented = readIpcOperationFailure(error);
          expect(
            presented && operationFailurePresentation(presented)?.appErrorCode,
          ).toBe('external.background_service_unavailable');
        }
      expect(here).not.toHaveBeenCalled();
    },
  );

  it('is not changed by a window from here while the service is down', async () => {
    mockDaemon.connect = lose;
    const options = {
      caller: windowCaller,
      metadata: { idempotencyKey: 'change' },
    };
    for (const change of [
      runtime.instruction(
        'core.script.definition.upsert',
        { ...projectScript, value: 'pnpm dev' },
        options,
      ),
      runtime.instruction(
        'core.script.definition.delete',
        projectScript,
        options,
      ),
      clear(windowCaller),
    ])
      expect(await failure(change)).toMatchObject(
        unavailable('same_idempotency_key'),
      );
  });

  describe('changed before the service knows this app', () => {
    const claim = jest.fn<Promise<void>, []>();
    const replaced: string[] = [];
    let claimed: boolean;
    let open: Map<string, object>;
    const change = (
      operation: 'upsert' | 'delete',
      idempotencyKey: string,
    ): Promise<unknown> => {
      const options = { caller: windowCaller, metadata: { idempotencyKey } };
      return operation === 'upsert'
        ? runtime.instruction(
            'core.script.definition.upsert',
            { ...projectScript, value: 'pnpm dev' },
            options,
          )
        : runtime.instruction(
            'core.script.definition.delete',
            projectScript,
            options,
          );
    };
    const keys = (): unknown[] =>
      mockDaemon.calls.map(({ options }) => options?.metadata?.idempotencyKey);
    const message: unknown = expect.stringContaining('Restart the app');
    const restart = { message };
    beforeEach(() => {
      claimed = false;
      open = new Map();
      replaced.length = 0;
      claim.mockReset().mockImplementation(() => {
        claimed = true;
        return Promise.resolve();
      });
      mockDaemon.claim = claim;
      mockDaemon.proven = (): boolean => claimed;
      mockDaemon.reuse = async (
        caller,
        replacing,
        connect,
      ): Promise<object> => {
        const current = open.get(caller);
        if (current && !replacing.includes(current)) return current;
        if (current) replaced.push(caller);
        const session = await connect();
        open.set(caller, session);
        return session;
      };
      mockDaemon.answer = (): Promise<unknown> =>
        claimed
          ? Promise.resolve({ name: 'dev' })
          : Promise.reject(
              clientError('capability_unavailable', 'Not on this connection.'),
            );
    });

    it.each(['darwin', 'linux', 'win32'] as const)(
      'is sent once more, the same, after one claim on %s',
      async (platform) => {
        mockPlatform.value = platform;
        await expect(listRuns(windowCaller)).rejects.toMatchObject({
          payload: {
            kind: 'capability_unavailable',
            message: 'Not on this connection.',
          },
        });
        const running = open.get('electron-main:scripts');
        expect(running).toBeDefined();
        mockDaemon.calls = [];
        const inUse = clientError('conflict', 'The session is in use.');
        const reuse = mockDaemon.reuse;
        let busy = true;
        mockDaemon.reuse = (caller, replacing, connect): Promise<object> => {
          if (!busy || replacing.length === 0)
            return reuse(caller, replacing, connect);
          busy = false;
          return Promise.reject(inUse);
        };
        const idle = jest.fn(() => Promise.resolve(true));
        mockDaemon.idle = idle;
        await expect(
          Promise.all([change('upsert', 'one'), change('delete', 'two')]),
        ).resolves.toEqual([{ name: 'dev' }, { name: 'dev' }]);
        expect(keys().sort()).toEqual(['one', 'one', 'two', 'two']);
        await change('delete', 'later');
        expect(keys()).toHaveLength(5);
        expect(claim).toHaveBeenCalledTimes(1);
        expect(idle).toHaveBeenCalledWith(inUse);
        expect(replaced).toEqual(['electron-main:script-actions']);
        expect(open.get('electron-main:scripts')).toBe(running);
      },
    );

    it.each<[string, () => void, number]>([
      [
        'the claim fails',
        (): void =>
          void claim.mockRejectedValue(new Error('The claim was refused.')),
        1,
      ],
      [
        'the claim takes too long',
        (): void => void claim.mockReturnValue(new Promise(() => undefined)),
        1,
      ],
      [
        'the service refuses again',
        (): void => {
          mockDaemon.answer = (): Promise<never> =>
            Promise.reject(clientError('permission_denied', 'Not this app.'));
        },
        2,
      ],
    ])(
      'asks for a restart, and is saved nowhere, when %s',
      async (_case, arrange, sends) => {
        arrange();
        jest.useFakeTimers({
          doNotFake: ['queueMicrotask', 'nextTick', 'setImmediate'],
        });
        try {
          for (const operation of ['upsert', 'delete'] as const) {
            mockDaemon.calls = [];
            claim.mockClear();
            open.clear();
            claimed = false;
            const refused = failure(change(operation, 'key'));
            while (claim.mock.calls.length === 0)
              await new Promise((resolve) => setImmediate(resolve));
            await jest.advanceTimersByTimeAsync(10_000);
            const error = await refused;
            expect(error).toMatchObject(restart);
            const presented = readIpcOperationFailure(error);
            expect(
              presented &&
                operationFailurePresentation(presented)?.appErrorCode,
            ).toBe('external.background_service_unavailable');
            expect(keys()).toEqual(Array.from({ length: sends }, () => 'key'));
          }
        } finally {
          jest.useRealTimers();
        }
      },
    );

    it('is never sent again after any other failure', async () => {
      for (const error of [
        clientError('conflict', 'Changed.', 'core.script.revisionConflict'),
        clientError('permission_denied', 'Read only.', 'core.script.readOnly'),
        clientError('deadline_exceeded', 'Timed out.'),
        markUnreachable(new Error('Lost.'), 'connection_lost'),
      ]) {
        mockDaemon.calls = [];
        mockDaemon.answer = (): Promise<never> => Promise.reject(error);
        const refused = await failure(change('upsert', 'key'));
        expect(refused).not.toBeNull();
        expect(refused).not.toMatchObject(restart);
        expect(keys()).toEqual(['key']);
      }
      expect(claim).not.toHaveBeenCalled();
    });
  });

  it('is read here for an agent or a paired computer, without the service', async () => {
    for (const caller of [agentCaller, bridgeCaller])
      for (const read of [
        ...reads(caller),
        (): Promise<unknown> => clear(caller),
      ])
        expect({ error: await failure(read()) }).not.toMatchObject({
          error: { payload: { kind: 'unavailable' } },
        });
    expect(await listRuns(bridgeCaller)).toMatchObject({ runs: [] });
    expect(mockDaemon.calls).toEqual([]);
  });

  it('that no longer exists is reported as missing, not as an outage', async () => {
    mockDaemon.answer = (): Promise<never> =>
      Promise.reject(clientError('not_found', 'Run not found.'));
    expect(await failure(listRuns(windowCaller))).toMatchObject({
      payload: { kind: 'not_found', message: 'Run not found.' },
    });
  });

  it('is cleared once, however often a window retries', async () => {
    const retry = (): Promise<unknown> =>
      clear(windowCaller, {
        authorityId: 'local-desktop',
        targetId: 'in_process_worker',
      });
    mockDaemon.connect = lose;
    await expect(retry()).rejects.toMatchObject(
      unavailable('same_idempotency_key'),
    );
    mockDaemon.connect = (): void => undefined;
    let replies = 0;
    mockDaemon.answer = (): Promise<unknown> => {
      replies += 1;
      return replies === 1
        ? Promise.reject(new Error('The reply was lost.'))
        : Promise.resolve({ cleared: true });
    };
    await expect(retry()).rejects.toThrow();
    await expect(retry()).resolves.toEqual({ cleared: true });
    const [first, second] = mockDaemon.calls;
    expect(second).toEqual(first);
    expect(typeof first?.options?.metadata?.idempotencyKey).toBe('string');
    expect(first?.params.scope).toEqual({
      ...scope,
      targetId: 'in_process_worker',
    });
  });

  it('forwards revisions and scopes script write keys to the caller', async () => {
    mockDaemon.answer = (): Promise<object> => Promise.resolve({ name: 'dev' });
    const root = { kind: 'workspace-root', workspaceId: 'workspace' } as const;
    const repo = {
      kind: 'workspace-repo',
      workspaceId: 'workspace',
      repoId: 'repo-a',
    } as const;
    for (const [operation, target, expectedRevision, key] of [
      [
        'core.script.definition.upsert',
        projectScript.target,
        2,
        'project-upsert-key',
      ],
      [
        'core.script.definition.delete',
        projectScript.target,
        3,
        'project-delete-key',
      ],
      ['core.script.definition.upsert', root, 4, 'ws-upsert-key'],
      ['core.script.definition.delete', repo, 5, 'repo-delete-key'],
    ] as const) {
      const params = { target, name: 'dev', expectedRevision };
      const options = {
        caller: windowCaller,
        metadata: { idempotencyKey: key },
      };
      const upsert = { ...params, value: 'pnpm dev' };
      const writing = operation === 'core.script.definition.upsert';
      await expect(
        writing
          ? runtime.instruction(operation, upsert, options)
          : runtime.instruction(operation, params, options),
      ).resolves.toEqual({ name: 'dev' });
      const call = mockDaemon.calls.at(-1);
      expect(call?.operation).toBe(operation);
      expect(call?.params).toEqual(writing ? upsert : params);
      expect(call?.options?.metadata?.idempotencyKey).toBe(
        target.kind === 'project'
          ? key
          : forwardedDefinitionKey(
              operation,
              target,
              windowCaller.principalId,
              key,
            ),
      );
    }
    expect(mockDaemon.calls).toHaveLength(4);
  });

  it('keeps what another window changed while this one was saving', async () => {
    const stored: Record<string, string> = {
      dev: 'echo dev',
      untouched: 'echo v0',
      deletedThere: 'echo gone',
      obsolete: 'echo old',
    };
    let revision = 0;
    mockDaemon.answer = ({ operation, params }): Promise<unknown> => {
      if (operation === 'core.script.definition.list') {
        const read = { definitions: [], settings: { ...stored }, revision };
        if (revision === 0) {
          stored.addedThere = 'echo b';
          stored.untouched = 'echo changed there';
          delete stored.deletedThere;
          revision = 1;
        }
        return Promise.resolve(read);
      }
      if (params.expectedRevision !== revision)
        return Promise.reject(
          clientError(
            'conflict',
            'Revision conflict.',
            'core.script.revisionConflict',
          ),
        );
      const name = String(params.name);
      if (typeof params.value === 'string') stored[name] = params.value;
      else delete stored[name];
      revision += 1;
      return Promise.resolve({ name });
    };
    await saveProjectScripts(runtime, windowCaller, {
      projectId: 'workspace',
      scripts: {
        dev: 'echo dev here',
        untouched: 'echo v0',
        deletedThere: 'echo gone',
        addedHere: 'echo a',
      },
    });
    expect(stored).toEqual({
      dev: 'echo dev here',
      untouched: 'echo changed there',
      addedHere: 'echo a',
      addedThere: 'echo b',
    });
  });

  it('of a repository or project that is gone does not block the others', async () => {
    const refuse = (error: Error): void => {
      mockDaemon.answer = (): Promise<never> => Promise.reject(error);
    };
    refuse(clientError('not_found', 'Repo not found', 'core.script.notFound'));
    await expect(
      saveWorkspaceRepoScripts(runtime, windowCaller, {
        workspaceId: 'workspace',
        repos: [{ repoId: 'missing', scripts: { dev: 'pnpm dev' } }],
      }),
    ).resolves.toBeUndefined();
    refuse(
      clientError(
        'failed_precondition',
        'Unavailable.',
        'core.script.configurationUnavailable',
      ),
    );
    await expect(
      readWorkspaceScriptCommands(runtime, windowCaller, 'workspace'),
    ).resolves.toEqual({});
  });

  async function openWindow(): Promise<{
    invoke: (
      channel: string,
      request: object,
      caller?: CanopyCallerDescriptor,
    ) => Promise<unknown>;
    close: () => void;
  }> {
    const { ipcMain } = await import('electron');
    const preload = await import('../../../preload/ipc-app-errors');
    const { resolveIpcAppError } =
      await import('../../../renderer/src/lib/ipc-app-error');
    const handlers = new Map<string, Parameters<typeof ipcMain.handle>[1]>();
    jest.spyOn(ipcMain, 'handle').mockImplementation((channel, handler) => {
      handlers.set(channel, handler);
    });
    let asking: CanopyCallerDescriptor | undefined;
    registerScriptHandlers({
      dispatcher: runtime,
      resolveCaller: () => {
        if (!asking) throw new Error('Untrusted IPC sender');
        return asking;
      },
    });
    const sender = {
      id: 7,
      isDestroyed: (): boolean => false,
      send: jest.fn(),
    };
    const invoke = async (
      channel: string,
      request: object,
      caller?: CanopyCallerDescriptor,
    ): Promise<unknown> => {
      const handler = handlers.get(channel);
      if (!handler) throw new Error(`Missing handler for ${channel}`);
      asking = caller;
      try {
        const reply: unknown = Reflect.apply(handler, undefined, [
          { sender },
          request,
        ]);
        return await reply;
      } catch (error) {
        return preload.restoreIpcAppError(
          new Error(
            `Error invoking remote method '${channel}': ${String(toIpcRejection(channel, error))}`,
          ),
        );
      }
    };
    const unresolve = setClientAppErrorResolver(resolveIpcAppError);
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        appErrors: {
          resolve: preload.resolveIpcAppError,
          resolveOperationFailure: preload.resolveIpcOperationFailure,
        },
        api: {
          loadWorktreeScriptRuns: (request: object) =>
            invoke(IPC_CHANNELS.scriptLoadWorktreeRuns, request, windowCaller),
          stopScript: (request: object) =>
            invoke(IPC_CHANNELS.scriptStop, request, windowCaller),
        },
      },
    });
    return {
      invoke,
      close: () => {
        unresolve();
        Reflect.deleteProperty(globalThis, 'window');
      },
    };
  }

  it('running here is stopped by Stop all during an outage, but only from its own window', async () => {
    mockDaemon.connect = lose;
    const { stopWorktreeScripts } =
      await import('../../../renderer/src/components/worktree/worktree-launch');
    const { invoke, close } = await openWindow();
    const stopped: string[] = [];
    const running = ['worktree', 'other'].map((worktreeId) => {
      const exited = {
        success: false,
        exitCode: null,
        output: '',
        timedOut: false,
        durationMs: 1,
      };
      const exit = Promise.withResolvers<typeof exited>();
      const stop = (): void => {
        stopped.push(worktreeId);
        exit.resolve(exited);
      };
      return {
        tracking: {
          projectId: 'workspace',
          worktreeId,
          scriptKey: 'dev',
          runId: `run-${worktreeId}`,
          script: descriptor('dev'),
        },
        stop,
        drain: (): Promise<void> => Promise.resolve(stop()),
        waitForExit: exit.promise,
      };
    });
    for (const entry of running) desktopScriptWorker.registry.add(entry);
    try {
      const all = { ...target, scriptKey: '' };
      for (const caller of [undefined, bridgeCaller])
        await expect(
          invoke(IPC_CHANNELS.scriptStop, all, caller),
        ).rejects.toThrow();
      expect(stopped).toEqual([]);
      await stopWorktreeScripts('workspace', 'worktree');
      expect(new Set(stopped)).toEqual(new Set(['worktree']));
    } finally {
      for (const entry of running) desktopScriptWorker.registry.delete(entry);
      close();
    }
  }, 30_000);

  it('stays listed while the service is down, and the list catches up when it returns', async () => {
    const { useScriptsStore } =
      await import('../../../renderer/src/stores/scriptsStore');
    const { startScriptRunsHydration } =
      await import('../../../renderer/src/components/activity/script-runs-hydration');
    const { close } = await openWindow();
    const store = useScriptsStore.getState;
    const listed = (): string[] =>
      Object.keys(store().runs['workspace/worktree'] ?? {});
    const failed = (): unknown =>
      store().historyErrors['workspace/worktree']?.error;
    useScriptsStore.setState({
      runs: {},
      historyErrors: {},
      loadingHistory: {},
    });
    store().startRun('workspace', 'worktree', descriptor('cached'));
    const query = jest.spyOn(runtime, 'query');
    mockDaemon.connect = lose;
    let recovered = (): void => undefined;
    const stop = startScriptRunsHydration({
      ...target,
      loadWorktreeRuns: (...ids) => store().loadWorktreeRuns(...ids),
      retryDelaysMs: [],
      subscribeToRecovery: (listener) => {
        recovered = (): undefined => void listener();
        return (): void => undefined;
      },
    });
    try {
      await until(() => failed() !== undefined);
      expect(failed()).toMatchObject({
        code: 'external.background_service_unavailable',
      });
      expect(listed()).toEqual(['cached']);
      expect(query.mock.lastCall?.[2]).toMatchObject({
        caller: { ...windowCaller, grants: ['worker.script.read'] },
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      mockDaemon.connect = (): void => undefined;
      mockDaemon.answer = (): Promise<unknown> =>
        Promise.resolve({
          runs: [
            {
              execution: logged('recovered', 'manual-run', {
                status: 'success',
                completedAt: NOW,
                exitCode: 0,
              }),
              lines: ['output'],
            },
          ],
        });
      recovered();
      await until(() => listed().includes('recovered'));
      expect(failed()).toBeUndefined();
    } finally {
      stop();
      close();
    }
  }, 15_000);
});

describe('saved environment variables handed to the background service', () => {
  const encrypted = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64');
  const save = (): void => {
    persist({
      ...config,
      environments: config.environments.map(({ variables, ...rest }) => ({
        ...rest,
        ...(rest.id === 'assigned'
          ? { encryptedVariables: encrypted(variables) }
          : { plaintextVariables: variables }),
      })),
    });
    invalidateUserEnvironmentInjectionCache();
  };
  beforeEach(() => {
    config = createDefaultEnvironmentConfig(NOW);
    for (const { id, variables } of config.environments) {
      if (id === 'default-overall')
        variables.push(
          { key: 'OVERALL_PUBLIC', value: 'overall' },
          { key: 'OVERALL_SECRET', value: SECRETS.env, secret: true },
        );
      if (id === 'default-pipeline')
        variables.push(
          { key: 'PIPE_PUBLIC', value: 'pipe' },
          { key: 'EMPTY', value: '', secret: true },
        );
    }
    config.environments.push(
      environment(
        'assigned',
        [
          { key: 'OVERALL_PUBLIC', value: 'overridden' },
          { key: 'ASSIGNED_SECRET', value: SECRETS.assigned, secret: true },
        ],
        'default-canopy',
      ),
    );
    config.workspaceAssignments.push({
      workspaceId: 'workspace',
      runtimes: { canopy: 'assigned', pipeline: 'assigned' },
      updatedAt: NOW,
    });
    save();
  });

  async function serviceCopy(): Promise<UserEnvironmentInjectorPort> {
    const seed = await readUserEnvironmentSeed();
    if (seed.kind !== 'seed') throw new Error('No seed');
    const refused = (): Promise<{ kind: 'blocked'; reason: 'denied' }> =>
      Promise.resolve({ kind: 'blocked', reason: 'denied' });
    const { injector } = createUserEnvironmentVault({
      authority: {
        resolve: () =>
          Promise.resolve({
            kind: 'available',
            material: Buffer.from(seed.material),
            legacyGeneration: seed.generation,
            admit: (use) => Promise.resolve({ kind: 'admitted', value: use() }),
          }),
        set: refused,
        clear: refused,
        importIfAbsent: refused,
      },
      identity: { brandId: 'canopy', build: 'development' },
      legacyGeneration: () =>
        Promise.resolve(
          legacyPatCiphertextGeneration(readFileSync(environmentsFile())),
        ),
      names: defaultEnvironmentNames('Canopy'),
    });
    await injector.prime();
    return injector;
  }

  it('give a run the same variables and secrets as the app does', async () => {
    const injector = await serviceCopy();
    const keys = new Set(
      config.environments.flatMap(({ variables }) =>
        variables.map(({ key }) => key),
      ),
    );
    for (const request of [
      { runtime: 'canopy' as const },
      { runtime: 'pipeline' as const },
      { runtime: 'agent' as const },
      { runtime: 'pipeline' as const, workspaceId: 'workspace' },
      {
        runtime: 'canopy' as const,
        workspaceId: 'workspace',
        values: 'public' as const,
      },
    ])
      expect(injector.inject(request)).toEqual(
        Object.fromEntries(
          Object.entries(
            getEnhancedEnv({
              environment: request,
              includeCanopySecrets: false,
            }),
          ).filter(([key]) => keys.has(key)),
        ),
      );
    const assigned = { runtime: 'canopy' as const, workspaceId: 'workspace' };
    expect(injector.inject(assigned)).toEqual({
      OVERALL_PUBLIC: 'overridden',
      OVERALL_SECRET: SECRETS.env,
      ASSIGNED_SECRET: SECRETS.assigned,
    });
    const stored = (
      bindings: ExecutionSecretBinding[],
    ): ExecutionSecretBinding[] =>
      bindings.filter(({ source }) => source.kind === 'stored-secret');
    expect(injector.secretBindings(assigned)).toEqual(
      stored(
        await buildScriptSecretBindings({
          context: { kind: 'project' },
          workspaceId: 'workspace',
          worktreeId: 'worktree',
        }),
      ),
    );
    const pipeline = injector.secretBindings({ runtime: 'pipeline' });
    expect(pipeline.map(({ name }) => name)).toEqual([
      'OVERALL_SECRET',
      'EMPTY',
    ]);
    expect(pipeline).toEqual(
      stored(await buildPipelineSecretBindings({ workspaceId: undefined })),
    );
  });

  it('are not handed over from a file that is missing, damaged or too large', async () => {
    const file = environmentsFile();
    const refused = (reason: string): object => ({ kind: 'refused', reason });
    config.environments.push(
      environment('large', [{ key: 'LARGE', value: 'x'.repeat(900_000) }]),
    );
    save();
    expect(await readUserEnvironmentSeed()).toEqual(refused('tooLarge'));
    for (const text of [
      '{"version":2,',
      JSON.stringify({ version: 1 }),
      JSON.stringify({
        version: 2,
        data: {
          environments: [{ id: 'broken', encryptedVariables: encrypted({}) }],
        },
      }),
    ]) {
      writeFileSync(file, text);
      expect(await readUserEnvironmentSeed()).toEqual(refused('unreadable'));
    }
    rmSync(file);
    expect(await readUserEnvironmentSeed()).toEqual({ kind: 'absent' });
    mkdirSync(file);
    expect(await readUserEnvironmentSeed()).toEqual(refused('unreadable'));
  });
});

const GENERATION = 'c'.repeat(64);
const DEVICE_KEY = 'remote-control-device-key.mirror';
const WORKFLOW_KEYS = 'workflow-vault-keys';
const secretStorage: SecretStoragePolicy = {
  getStatus: () => ({ state: 'secure', backend: 'test' }),
  isWriteAvailable: () => true,
  nativeEncryptionAvailable: () => true,
  assertCanRead: () => undefined,
  assertCanWrite: () => undefined,
  encrypt: (text) => Buffer.from(text, 'utf8').reverse(),
  decrypt: (ciphertext) => Buffer.from(ciphertext).reverse().toString('utf8'),
};
interface Vault {
  session: DaemonCredentialSession & { lease: { state: string } };
  prove: (proven: boolean) => void;
  seeds: Record<string, unknown>[];
  keys: Uint8Array[];
  reply: jest.Mock<Promise<unknown>, []>;
}
function openVault(proven = true): Vault {
  const seeds: Vault['seeds'] = [];
  const keys: Uint8Array[] = [];
  const reply = jest.fn<Promise<unknown>, []>().mockResolvedValue({});
  const instruction = jest.fn();
  instruction.mockImplementation(
    (name: string, params: Record<string, unknown>) => {
      if (name === 'core.vault.family.seed') seeds.push(params);
      return reply();
    },
  );
  let serverProven = proven;
  return {
    session: {
      signal: new AbortController().signal,
      lease: { state: 'active' },
      client: {
        signal: new AbortController().signal,
        manifest: { has: () => true },
        get serverProven(): boolean {
          return serverProven;
        },
        sealForProvenServer: (family, generation, key) => {
          keys.push(key);
          return Promise.resolve(`cvs1.sealed-${family}-${generation}`);
        },
        instruction,
      },
    },
    prove: (value) => {
      serverProven = value;
    },
    seeds,
    keys,
    reply,
  };
}
const vaultRefusal = (code: `core.vault.family.${string}`): CanopyClientError =>
  new CanopyClientError({
    kind: 'failed_precondition',
    code,
    message: 'The vault refused this seed.',
    retry: { kind: 'never' },
  });

describe("this computer's own keys", () => {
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
  async function hand(
    vaults: Vault[],
    beforeKey: () => void = (): void => undefined,
    family = DEVICE_KEY,
  ): Promise<Buffer[]> {
    const keys: Buffer[] = [];
    const seeds: DesktopVaultFamilySeeds = [
      {
        family,
        sealed: true,
        read: () => {
          beforeKey();
          const key = Buffer.from(
            family === WORKFLOW_KEYS ? keyDocument : SECRETS.env,
          );
          keys.push(key);
          return Promise.resolve({ kind: 'seed', generation: GENERATION, key });
        },
      },
    ];
    const route = createDaemonCredentialRoute({ familySeeds: seeds });
    for (const { session } of vaults) route.observe(session);
    await route.seed();
    return keys;
  }

  it('reach only a proven background service, sealed, and are wiped after', async () => {
    const unproven = openVault(false);
    expect(await hand([unproven])).toEqual([]);

    const vault = openVault();
    const read = [await hand([unproven, vault])];
    expect(unproven.seeds).toEqual([]);
    expect(vault.seeds.length).toBeGreaterThan(0);
    for (const seed of vault.seeds)
      expect(seed).toEqual({
        family: DEVICE_KEY,
        generation: GENERATION,
        material: `cvs1.sealed-${DEVICE_KEY}-${GENERATION}`,
        ifAbsent: true,
      });

    const replaced = openVault();
    read.push(await hand([replaced], () => replaced.prove(false)));
    expect([...replaced.seeds, ...replaced.keys]).toEqual([]);

    const unsealed = openVault();
    Object.assign(unsealed.session.client, {
      sealForProvenServer: () => Promise.reject(new Error('Not sealed.')),
    });
    read.push(await hand([unsealed]));
    expect(unsealed.seeds).toEqual([]);

    const refusing = openVault();
    const handWorkflow = (): Promise<Buffer[]> =>
      hand([refusing], undefined, WORKFLOW_KEYS);
    refusing.reply.mockRejectedValue(
      vaultRefusal('core.vault.family.conflict'),
    );
    const logging = await import('../../lib/main-process-logging');
    const warned = jest.spyOn(logging, 'logMainProcessWarn');
    read.push(await handWorkflow());
    expect(warned.mock.calls.length).toBeGreaterThan(0);
    for (const call of warned.mock.calls)
      expect(call).toEqual([
        '[daemon-credential-route] family seed conflict',
        { family: WORKFLOW_KEYS, code: 'core.vault.family.conflict' },
      ]);
    warned.mockClear();
    for (const error of [
      vaultRefusal('core.vault.family.seedRefused'),
      vaultRefusal('core.vault.family.staleGeneration'),
      new Error('core.vault.family.conflict'),
    ]) {
      refusing.reply.mockRejectedValue(error);
      read.push(await handWorkflow());
    }
    expect(warned).not.toHaveBeenCalled();
    const visible = inspect([refusing.seeds, logs], {
      depth: null,
      maxArrayLength: null,
      maxStringLength: null,
    });
    for (const form of secretForms) expect(visible).not.toContain(form);
    for (const keys of read) {
      expect(keys.length).toBeGreaterThan(0);
      for (const key of keys)
        expect(key.every((byte) => byte === 0)).toBe(true);
    }
  });

  it('for remote control are read exactly as saved, with their public record', async () => {
    const directory = join(mockRoot, 'fixtures');
    const identityPath = join(directory, 'remote-control-identity.key');
    const recordPath = join(directory, 'remote-control-identity.pub');
    const read = (
      enabled = true,
    ): ReturnType<ReturnType<typeof createDeviceKeySeedSource>['read']> =>
      createDeviceKeySeedSource({
        identityPath,
        secretStorage,
        deviceIdRecord: { enabled, path: recordPath },
      }).read();
    expect(await read()).toEqual({ kind: 'none' });
    const written = jest.fn();
    const open = (recorded = false): RemoteAccessStore =>
      new RemoteAccessStore({
        settingsPath: join(directory, 'remote-control.json'),
        identityPath,
        secretStorage,
        ...(recorded && {
          deviceIdRecord: { enabled: true, path: recordPath },
        }),
        onIdentityWritten: written,
      });
    const identity = await open().identity();
    expect((await open().identity()).deviceId).toBe(identity.deviceId);
    expect(written).toHaveBeenCalledTimes(1);
    await open(true).identity();
    expect(written).toHaveBeenCalledTimes(2);
    rmSync(recordPath);

    const generation = legacyPatCiphertextGeneration(
      readFileSync(identityPath),
    );
    expect(await read()).toEqual({
      kind: 'seed',
      generation,
      key: exportDeviceKeyPair(identity),
    });
    expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toEqual({
      version: 1,
      deviceId: identity.deviceId,
      publicKey: identity.publicKey,
    });
    await expect(
      observeRemoteControlDeviceKeySource({ dataRoot: directory }),
    ).resolves.toEqual({ kind: 'present', generation: identity.deviceId });
    const service = { brandId: 'canopy', build: 'development' };
    await expect(
      createLegacyPatGenerationReader({
        identity: service,
        paths: [identityPath],
      })(service),
    ).resolves.toBe(generation);
    rmSync(recordPath);
    expect(await read(false)).toEqual({ kind: 'none' });
  });

  it('for workflows are created once, and read without ever creating or changing them', async () => {
    const keysFilePath = join(mockRoot, 'fixtures', 'workflow-vault-keys.bin');
    const read = (
      encryption = secretStorage,
    ): ReturnType<
      ReturnType<typeof createWorkflowVaultKeySeedSource>['read']
    > => createWorkflowVaultKeySeedSource({ keysFilePath, encryption }).read();
    expect(await read()).toEqual({ kind: 'none' });
    expect(existsSync(keysFilePath)).toBe(false);

    const installed = jest.fn(() => {
      throw new Error('The handover failed.');
    });
    const open = (): ReturnType<typeof createWorkflowSealedStorage> =>
      createWorkflowSealedStorage({
        keysFilePath,
        encryption: secretStorage,
        onKeysInstalled: installed,
      });
    const aad = { purpose: 'metadata', scopeId: 'workflow' };
    const [first, second] = [open(), open()];
    const [record] = await Promise.all([
      first.seal('metadata', aad, 'one'),
      second.seal('metadata', aad, 'two'),
    ]);
    expect(String(await second.open('metadata', aad, record))).toBe('one');
    expect(String(await open().open('metadata', aad, record))).toBe('one');
    expect(installed).toHaveBeenCalledTimes(1);

    const bytes = readFileSync(keysFilePath);
    const seed = await read();
    if (seed.kind !== 'seed') throw new Error('No seed');
    expect(seed.generation).toBe(legacyPatCiphertextGeneration(bytes));
    expect(JSON.parse(Buffer.from(seed.key).toString())).toEqual(
      JSON.parse(secretStorage.decrypt(bytes)),
    );
    const locked = (): never => {
      throw new Error('locked');
    };
    for (const encryption of [
      { ...secretStorage, assertCanRead: locked },
      { ...secretStorage, decrypt: (): string => 'not a key document' },
    ])
      expect(await read(encryption)).toEqual({ kind: 'none' });
    expect(readFileSync(keysFilePath).equals(bytes)).toBe(true);
  });

  it.each<[string, NodeJS.Architecture, PlatformOperatingSystem, string[]]>([
    ['internal', 'x64', 'win32', [DEVICE_KEY, WORKFLOW_KEYS]],
    ['internal', 'arm64', 'win32', []],
    ['rc', 'x64', 'win32', [WORKFLOW_KEYS]],
    ['stable', 'x64', 'win32', [WORKFLOW_KEYS]],
    ['stable', 'arm64', 'darwin', [WORKFLOW_KEYS]],
    ['internal', 'x64', 'linux', [WORKFLOW_KEYS]],
    ['dev', 'x64', 'win32', []],
    ['dev', 'arm64', 'darwin', [WORKFLOW_KEYS]],
    ['unreadable', 'x64', 'win32', []],
  ])(
    'are handed over by a %s %s build on %s: %j',
    async (build, arch, os, families) => {
      const directory = join(mockRoot, 'fixtures');
      await new RemoteAccessStore({
        settingsPath: join(directory, 'remote-control.json'),
        identityPath: join(directory, 'remote-control-identity.key'),
        secretStorage,
      }).identity();
      const mocks: Record<string, () => object> = {
        '@canopy/core-runtime/node/build-identity': () => ({
          compiledBuildIdentity: (brandId: string): object => {
            if (build === 'unreadable') throw new Error('No build identity.');
            return { brandId, build };
          },
        }),
        '@canopy/core-platform/host-platform': () => ({
          ...jest.requireActual<object>('@canopy/core-platform/host-platform'),
          hostOperatingSystem: (): string => os,
        }),
        '../../lib/paths': () => ({
          ...jest.requireActual<typeof paths>('../../lib/paths'),
          getDataDir: (): string => directory,
        }),
        '../../lib/secure-storage-policy': () => ({
          ...jest.requireActual<typeof SecureStoragePolicyModule>(
            '../../lib/secure-storage-policy',
          ),
          getSecretStoragePolicy: (): SecretStoragePolicy => secretStorage,
        }),
        '../../lib/workflow-vault-key-seed': () => ({
          readWorkflowVaultKeySeed: (): Promise<object> =>
            Promise.resolve({
              kind: 'seed',
              generation: GENERATION,
              key: Buffer.from(keyDocument),
            }),
        }),
      };
      const realArch = process.arch;
      Object.defineProperty(process, 'arch', { value: arch });
      for (const [path, factory] of Object.entries(mocks))
        jest.doMock(path, factory);
      const vault = openVault();
      const { lease } = vault.session;
      try {
        await jest.isolateModulesAsync(async () => {
          const { daemonCredentialRoute } = jest.requireActual<
            typeof DaemonCredentialRouteModule
          >('../daemon-credential-route');
          lease.state = 'pending';
          daemonCredentialRoute.observe(vault.session);
          await daemonCredentialRoute.seed();
          expect(vault.seeds).toEqual([]);
          lease.state = 'active';
          for (const family of [DEVICE_KEY, WORKFLOW_KEYS])
            await daemonCredentialRoute.seedFamily(family);
          lease.state = 'released';
          await daemonCredentialRoute.seed();
        });
        expect(vault.seeds.map(({ family }) => family)).toEqual(families);
        expect(vault.keys.map((key) => key.length > 0)).toEqual(
          families.map(() => true),
        );
        if (families.includes(WORKFLOW_KEYS)) {
          const index = families.indexOf(WORKFLOW_KEYS);
          expect(vault.keys[index]).toHaveLength(
            Buffer.byteLength(keyDocument),
          );
          expect(vault.seeds[index]).toEqual({
            family: WORKFLOW_KEYS,
            generation: GENERATION,
            material: `cvs1.sealed-${WORKFLOW_KEYS}-${GENERATION}`,
            ifAbsent: true,
          });
        }
        const visible = inspect([vault.seeds, logs], {
          depth: null,
          maxArrayLength: null,
          maxStringLength: null,
        });
        for (const form of secretForms) expect(visible).not.toContain(form);
      } finally {
        Object.defineProperty(process, 'arch', { value: realArch });
        for (const path of Object.keys(mocks)) jest.dontMock(path);
      }
    },
  );
});

it.each([
  ['dev', false],
  ['internal', true],
  ['rc', true],
  ['stable', true],
])('keeps the Copilot vault to release builds: %s build, %s', (build, on) => {
  const identity = '@canopy/core-runtime/node/build-identity';
  try {
    jest.isolateModules(() => {
      jest.doMock(identity, () => ({
        compiledBuildIdentity: (brandId: string): object => ({
          brandId,
          build,
        }),
      }));
      const proof = jest.requireActual<typeof SpawnSeedServerProofModule>(
        '../spawn-seed-server-proof',
      );
      for (const os of ['darwin', 'linux'])
        expect([
          proof.asksSpawnServerProof(os),
          proof.sealsCopilotGrants(os),
        ]).toEqual([true, on]);
    });
  } finally {
    jest.dontMock(identity);
  }
});

describe('the first workflow assistant chat', () => {
  const createChat = (
    instruction: () => Promise<unknown>,
    handOver: () => Promise<void>,
  ): Promise<unknown> => {
    const commandId = 'first-workflow-chat';
    const created = daemonRoutedLifecycle('core.chat.create', {
      projectId: PIPELINE_EDITOR_PROJECT_ID,
      worktreeId: 'wf-01234567-89ab-4def-8123-456789abcdef',
      commandId,
      action: { type: 'chat.create_tab', tabId: 'chat-1', title: 'New chat' },
      _meta: { idempotencyKey: commandId },
    });
    if (!created) throw new Error('Expected a daemon-served create');
    const writes = daemonChatLifecycleWrites(
      () =>
        Promise.resolve(
          standIn<ElectronDaemonClient>({
            signal: new AbortController().signal,
            instruction,
          }),
        ),
      handOver,
    );
    return runAgentHostWrite({
      operation: 'core.chat.create',
      daemon: (attempt) => writes.write(created, attempt),
    });
  };

  it('is created only once the background service holds its keys', async () => {
    const vault = openVault();
    let held = false;
    vault.reply.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      held = true;
      return { family: WORKFLOW_KEYS, outcome: 'committed' };
    });
    const familySeeds: DesktopVaultFamilySeeds = [
      {
        family: WORKFLOW_KEYS,
        sealed: true,
        read: () =>
          Promise.resolve({
            kind: 'seed',
            generation: GENERATION,
            key: Buffer.from('keys'),
          }),
      },
    ];
    const route = createDaemonCredentialRoute({ familySeeds });
    route.observe(vault.session);
    expect(
      await createChat(
        () => Promise.resolve({ heldAtCreate: held }),
        () => route.seedFamily(WORKFLOW_KEYS),
      ),
    ).toEqual({ heldAtCreate: true });
  });

  it.each([
    ['fails', (): Promise<void> => Promise.resolve()],
    ['never ends', (): Promise<void> => new Promise(() => undefined)],
  ])(
    'is refused with the reason when the key hand-over %s',
    async (_how, handOver) => {
      const payload = {
        kind: 'unavailable',
        message:
          "The keys for this workflow assistant's chats are not available yet.",
      } as const;
      const refusal = new CanopyClientError({
        ...payload,
        details: { reason: 'secure_storage_unavailable' },
        retry: { kind: 'same_idempotency_key', delayMs: 1_000 },
      });
      await expect(
        createChat(() => Promise.reject(refusal), handOver),
      ).rejects.toMatchObject({ name: 'CanopyClientError', payload });
    },
    15_000,
  );
});

it('hands over the keys of an account proxy with every change to them, but not while secure storage is locked', async () => {
  process.env.CANOPY_DATA_DIR = join(mockRoot, 'data');
  process.env.CANOPY_SECURE_DATA_DIR = join(mockRoot, 'secure');
  const FAMILY = 'account-proxy-keys';
  const { daemonCredentialRoute } = await import('../daemon-credential-route');
  const store = await import('../../lib/account-proxy-credential-store');
  let locked = false;
  jest.spyOn(storagePolicy, 'getSecretStoragePolicy').mockReturnValue({
    ...secretStorage,
    decrypt: (ciphertext) => {
      if (!locked) return secretStorage.decrypt(ciphertext);
      throw Object.assign(new Error('Secure storage is locked.'), {
        secureStorageFailure: {
          version: 1,
          code: 'SECURE_STORAGE_READ_UNAVAILABLE',
          operation: 'read',
          state: 'locked',
          backend: 'keychain',
          retryable: true,
        },
      });
    },
  });
  const vault = openVault();
  const attached = new AbortController();
  const sent = (): Record<string, unknown>[] =>
    vault.seeds.filter(({ family }) => family === FAMILY);
  const latest = async (): Promise<object> => {
    await daemonCredentialRoute.seedFamily(FAMILY);
    const seed = sent().at(-1);
    expect(seed?.generation).toBe(
      legacyPatCiphertextGeneration(
        readFileSync(paths.getAccountProxyCredentialStorePath()),
      ),
    );
    return Object.fromEntries(
      decodeAccountProxyKeys(Buffer.from(String(seed?.material))),
    );
  };
  const keys = { managementKey: SECRETS.env, clientKey: SECRETS.pat };
  try {
    daemonCredentialRoute.observe({
      ...vault.session,
      signal: attached.signal,
    });
    await daemonCredentialRoute.seed();
    expect(sent()).toEqual([]);
    await store.saveAccountProxyCredentials('proxy', keys);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(sent()).toHaveLength(1);
    expect(await latest()).toEqual({ proxy: { ...keys, keyRejection: null } });
    const keyRejection = { code: 'unauthorized', at: 7 } as const;
    await store.markAccountProxyKeyRejected(
      'proxy',
      keyRejection,
      keys.managementKey,
    );
    expect(await latest()).toEqual({ proxy: { ...keys, keyRejection } });
    locked = true;
    const before = sent().length;
    await daemonCredentialRoute.seedFamily(FAMILY);
    expect(sent()).toHaveLength(before);
    locked = false;
    await store.deleteAccountProxyCredentials('proxy');
    expect(await latest()).toEqual({});
  } finally {
    attached.abort();
  }
});

describe('MCP sign-ins handed to the background service', () => {
  const FAMILY = 'mcp-oauth-tokens';
  type Read = Awaited<ReturnType<UnsealedFamilySeed['read']>>;
  const SEED: Read = { kind: 'seed', material: '{}', generation: GENERATION };
  const LOCKED: Read = { kind: 'refused', reason: 'retryable' };
  const backoff = { firstMs: 1000, maxMs: 3000, attempts: 3 };
  const advance = (ms: number): Promise<void> =>
    jest.advanceTimersByTimeAsync(ms);
  const reads = (answer: Read): jest.Mock<Promise<Read>, []> =>
    jest.fn<Promise<Read>, []>().mockResolvedValue(answer);
  const fakeTimers = (): void =>
    void jest.useFakeTimers({ doNotFake: ['queueMicrotask', 'nextTick'] });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('are offered again while secure storage is locked, a limited number of times', async () => {
    fakeTimers();
    const onFamilyAttempted = jest.fn();
    const read = reads(SEED).mockResolvedValueOnce(LOCKED);
    const vault = openVault();
    vault.reply.mockRejectedValueOnce(
      vaultRefusal('core.vault.family.storageUnavailable'),
    );
    const route = createDaemonCredentialRoute({
      familySeeds: [{ family: FAMILY, read, backoff }],
      onFamilyAttempted,
    });
    await route.seedFamily(FAMILY);
    expect(onFamilyAttempted).not.toHaveBeenCalled();
    route.observe(vault.session);
    for (const [wait, sent] of [
      [0, 0],
      [1000, 1],
      [1999, 1],
      [1, 2],
      [600_000, 2],
    ] as const) {
      await advance(wait);
      expect(vault.seeds).toHaveLength(sent);
    }
    expect(vault.seeds[0]).toEqual({
      family: FAMILY,
      generation: GENERATION,
      material: '{}',
      ifAbsent: true,
    });
    expect(onFamilyAttempted).toHaveBeenCalledTimes(3);

    const locked = reads(LOCKED);
    const waiting = createDaemonCredentialRoute({
      familySeeds: [{ family: FAMILY, read: locked, backoff }],
    });
    waiting.observe(openVault().session);
    for (const [wait, count] of [
      [0, 1],
      [1000, 2],
      [2000, 3],
      [3000, 4],
      [600_000, 4],
    ] as const) {
      await advance(wait);
      expect(locked).toHaveBeenCalledTimes(count);
    }
    waiting.observe(openVault().session);
    await advance(500);
    await waiting.seedFamily(FAMILY);
    for (const [wait, count] of [
      [999, 6],
      [1, 7],
    ] as const) {
      await advance(wait);
      expect(locked).toHaveBeenCalledTimes(count);
    }
  });

  it.each<[string, Read, Error | undefined, boolean]>([
    [
      'is unreadable',
      { kind: 'refused', reason: 'unreadable' },
      undefined,
      true,
    ],
    ['is newer', { kind: 'refused', reason: 'newerVersion' }, undefined, true],
    ['is missing', { kind: 'absent' }, undefined, true],
    ['never retries', LOCKED, undefined, false],
    [
      'is out of date',
      SEED,
      vaultRefusal('core.vault.family.staleGeneration'),
      true,
    ],
    [
      'was cut off',
      SEED,
      new Error('core.vault.family.storageUnavailable'),
      true,
    ],
  ])(
    'are offered once when the seed %s',
    async (_case, answer, error, retries) => {
      fakeTimers();
      const read = reads(answer);
      const vault = openVault();
      if (error) vault.reply.mockRejectedValue(error);
      createDaemonCredentialRoute({
        familySeeds: [{ family: FAMILY, read, ...(retries && { backoff }) }],
      }).observe(vault.session);
      await advance(600_000);
      expect(read).toHaveBeenCalledTimes(1);
    },
  );

  const SERVER = '55555555-6666-4777-8888-999999999999';
  const UPSTREAM = 'https://mcp.example.test/mcp';
  const signIn = (
    configId: string,
    fields: Partial<McpOAuthTokenRecord> = {},
  ): McpOAuthTokenRecord => ({
    serverId: SERVER,
    configId,
    accessToken: `access-${configId}`,
    upstreamUrl: UPSTREAM,
    tokenType: 'Bearer',
    updatedAt: NOW,
    ...fields,
  });
  const full = signIn('full', {
    refreshToken: 'refresh-full',
    clientId: 'client-full',
    authorizationUrl: 'https://auth.example.test/authorize',
    tokenUrl: 'https://auth.example.test/token',
    tokenUrlRequiresPublicAddress: true,
    tokenEndpointAuthMethod: 'client_secret_post',
    resource: UPSTREAM,
    scope: 'read write',
    expiresAt: NOW,
    lastError: 'The token expired.',
  });
  const plain = signIn('plain');
  const base64 = (text: string): string => Buffer.from(text).toString('base64');
  function store(path: string): Buffer {
    const records = Object.fromEntries(
      [full, plain].map(({ accessToken, refreshToken, ...fields }) => [
        `${SERVER}:${fields.configId}`,
        {
          ...fields,
          encryptedAccessTokenBase64: base64(accessToken),
          ...(refreshToken && {
            encryptedRefreshTokenBase64: base64(refreshToken),
          }),
        },
      ]),
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify({ version: 1, records }));
    return readFileSync(path);
  }
  type TokenRead = Awaited<ReturnType<typeof readMcpOAuthTokenSeed>>;
  const adopted = (read: TokenRead): object => {
    if (read.kind !== 'seed') throw new Error(`Expected a seed: ${read.kind}`);
    return mergeMcpOAuthTokenSeed(
      null,
      parseMcpOAuthTokenSeed(JSON.parse(read.material)),
      () => 'seeded',
    ).document.records;
  };
  const kept = (...records: McpOAuthTokenRecord[]): object =>
    Object.fromEntries(
      records.map((record) => [
        `${SERVER}:${record.configId}`,
        { ...record, revision: 'seeded' },
      ]),
    );
  function locate(): readonly string[] {
    process.env.CANOPY_DATA_DIR = join(mockRoot, 'mcp', 'data');
    process.env.CANOPY_SECURE_DATA_DIR = join(mockRoot, 'mcp', 'secure');
    return mcpOAuthTokenLegacyPaths({
      dataRoot: join(mockRoot, 'unused'),
      environment: process.env,
    });
  }

  it('keep every field, from the current or the older file, which stays as it was', async () => {
    const files = locate();
    const service = { brandId: 'canopy', build: 'development' };
    const hashed = createMcpOAuthTokenLegacyGeneration({
      identity: service,
      paths: files,
    });
    const read = (): Promise<TokenRead> =>
      readMcpOAuthTokenSeed({ decrypt: (ciphertext) => ciphertext.toString() });
    expect(await read()).toEqual({ kind: 'absent' });
    expect(files).toHaveLength(2);
    for (const file of files) {
      const bytes = store(file);
      const seed = await read();
      const generation = legacyPatCiphertextGeneration(bytes);
      expect(seed).toMatchObject({ generation });
      expect(await hashed(service)).toBe(generation);
      expect(adopted(seed)).toEqual(kept(full, plain));
      expect(readFileSync(file).equals(bytes)).toBe(true);
      rmSync(file);
    }
  });

  it('leave out only one that can never be decrypted, and wait for a locked keychain', async () => {
    const [current = '', older = ''] = locate();
    store(current);
    const failing = (text: string, retryable?: boolean): Promise<TokenRead> =>
      readMcpOAuthTokenSeed({
        decrypt: (ciphertext) => {
          if (ciphertext.toString() !== text) return ciphertext.toString();
          throw Object.assign(
            new Error('Secure storage decryption failed'),
            retryable !== undefined && {
              secureStorageFailure: {
                version: 1,
                code: 'SECURE_STORAGE_DECRYPT_FAILED',
                operation: 'read',
                state: retryable ? 'locked' : 'secure',
                backend: 'keychain',
                retryable,
              },
            },
          );
        },
      });
    expect(adopted(await failing('refresh-full', false))).toEqual(kept(plain));
    for (const retryable of [true, undefined])
      expect(await failing('access-plain', retryable)).toEqual(LOCKED);
    writeFileSync(current, JSON.stringify({ version: 2, records: {} }));
    expect(await failing('')).toEqual({
      kind: 'refused',
      reason: 'newerVersion',
    });
    rmSync(current);
    mkdirSync(current);
    store(older);
    expect(await failing('')).toEqual({
      kind: 'refused',
      reason: 'unreadable',
    });
  });
});

describe('workspace routes with daemon-owned chats', () => {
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
