import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { open, rm, stat } from 'node:fs/promises';
import { constants as osConstants } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { flushDirectory } from '@canopy/core-platform/directory-flush';
import { renameWithRetry } from '@canopy/core-platform/rename-with-retry';
import type {
  PlatformExecutionOutput,
  PlatformExecutionProcess,
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CopilotRecipientFailure,
  isCopilotNetworkFailure,
  isCopilotPolicyRefusal,
} from '@canopy/copilot-recipient/failure';
import {
  startCopilotLocalRuntime,
  type CopilotLocalPolicy,
} from '@canopy/copilot-recipient/local-driver';
import type {
  CopilotLocalRuntime,
  CopilotProcessOwner,
} from '@canopy/copilot-recipient/local-host';
import { reapCopilotProcessReceipts } from '@canopy/copilot-recipient/process-receipts';
import type { CopilotReceiptStorage } from '@canopy/copilot-recipient/receipt-storage';
import type {
  CopilotProcess,
  CopilotProcessSpawner,
} from '@canopy/copilot-recipient/runtime';
import {
  DeviceFlowRefreshRejectedError,
  refreshDeviceGrant,
  type DeviceFlowGrant,
} from '@canopy/desktop-shared/node/copilot/device-flow';
import {
  copilotExecutableName,
  getCopilotRuntimeArtifact,
  type CopilotRuntimeArtifact,
} from '@canopy/desktop-shared/node/copilot/runtime-metadata';
import { verifyManagedExecutable } from '@canopy/desktop-shared/node/managed-runtime/verification';
import type {
  CanopyJsonValue,
  CopilotPolicyProjection,
} from '@canopy/protocol/canopy-core';
import type {
  CopilotProbeFailure,
  CopilotVaultPilotOptions,
} from './copilot-pilot';
import type {
  DaemonCopilotPolicyProjection,
  DaemonCopilotPolicyStore,
} from './copilot-vault-connection';
import {
  daemonCopilotRuntimeReceiptsDir,
  daemonCopilotRuntimeStateDir,
} from './copilot-runtime-folders';
import {
  applyDaemonGuardedChildEnv,
  type DaemonEgressPolicy,
} from './egress-policy';

export interface DaemonCopilotLaunch {
  readonly policy: CopilotLocalPolicy;
  readonly owner: CopilotProcessOwner;
  readonly environment: Readonly<Record<string, string | undefined>>;
}

type JsonRecord = { readonly [key: string]: CanopyJsonValue };
type CopilotMcpServer = NonNullable<CopilotLocalPolicy['mcpServers']>[string];
type CopilotTool = NonNullable<CopilotLocalPolicy['tools']>[number];
type ProjectedTool = NonNullable<CopilotPolicyProjection['tools']>[number];

function unsupportedLaunch(): never {
  throw new Error('Copilot launch policy is unsupported.');
}

function jsonRecord(value: CanopyJsonValue | undefined): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return unsupportedLaunch();
  return value;
}

function member(record: JsonRecord, key: string): CanopyJsonValue | undefined {
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function onlyMembers(record: JsonRecord, allowed: ReadonlySet<string>): void {
  if (Object.keys(record).some((key) => !allowed.has(key))) unsupportedLaunch();
}

function absoluteDirectory(value: string): string {
  return isAbsolute(value) ? value : unsupportedLaunch();
}

function text(value: CanopyJsonValue | undefined): string {
  return typeof value === 'string' ? value : unsupportedLaunch();
}

function optionalText(value: CanopyJsonValue | undefined): string | undefined {
  return value === undefined ? undefined : text(value);
}

function optionalTexts(
  value: CanopyJsonValue | undefined,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return unsupportedLaunch();
  return value.map(text);
}

function optionalTextRecord(
  value: CanopyJsonValue | undefined,
): Record<string, string> | undefined {
  if (value === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(jsonRecord(value)).map(([key, entry]) => [key, text(entry)]),
  );
}

const MCP_STDIO_MEMBERS: ReadonlySet<string> = new Set([
  'type',
  'command',
  'args',
  'env',
  'workingDirectory',
  'tools',
  'timeout',
]);
const MCP_REMOTE_MEMBERS: ReadonlySet<string> = new Set([
  'type',
  'url',
  'headers',
  'tools',
  'timeout',
]);

function mcpServer(value: CanopyJsonValue): CopilotMcpServer {
  const server = jsonRecord(value);
  const type = optionalText(member(server, 'type'));
  const tools = optionalTexts(member(server, 'tools'));
  const timeout = member(server, 'timeout');
  if (timeout !== undefined && typeof timeout !== 'number')
    return unsupportedLaunch();
  const shared = {
    ...(tools && { tools }),
    ...(timeout !== undefined && { timeout }),
  };
  if (type === 'http' || type === 'sse') {
    onlyMembers(server, MCP_REMOTE_MEMBERS);
    const headers = optionalTextRecord(member(server, 'headers'));
    return {
      type,
      url: text(member(server, 'url')),
      ...(headers && { headers }),
      ...shared,
    };
  }
  const local =
    type === undefined
      ? undefined
      : type === 'local' || type === 'stdio'
        ? type
        : unsupportedLaunch();
  onlyMembers(server, MCP_STDIO_MEMBERS);
  const args = optionalTexts(member(server, 'args'));
  const env = optionalTextRecord(member(server, 'env'));
  const workingDirectory = optionalText(member(server, 'workingDirectory'));
  return {
    ...(local && { type: local }),
    command: text(member(server, 'command')),
    ...(args && { args }),
    ...(env && { env }),
    ...(workingDirectory !== undefined && { workingDirectory }),
    ...shared,
  };
}

function toolDefinition(tool: ProjectedTool): CopilotTool {
  return {
    name: tool.name,
    ...(tool.description !== undefined && { description: tool.description }),
    ...(tool.parameters !== undefined && {
      parameters: jsonRecord(tool.parameters),
    }),
    ...(tool.overridesBuiltInTool !== undefined && {
      overridesBuiltInTool: tool.overridesBuiltInTool,
    }),
    ...(tool.skipPermission !== undefined && {
      skipPermission: tool.skipPermission,
    }),
    ...(tool.defer !== undefined && { defer: tool.defer }),
  };
}

export function daemonCopilotLaunchFrom(
  projection: DaemonCopilotPolicyProjection,
  stateDirectory: string,
): DaemonCopilotLaunch {
  const { policy, launch } = projection;
  if (!launch.environment) return unsupportedLaunch();
  const owner = { kind: launch.owner.kind, id: launch.owner.id };
  const environment = { ...launch.environment };
  const cwd =
    launch.cwd === undefined ? undefined : absoluteDirectory(launch.cwd);
  if (!policy)
    return {
      policy: {
        workingDirectory: cwd ?? stateDirectory,
        configDirectory: stateDirectory,
      },
      owner,
      environment,
    };
  const workingDirectory = absoluteDirectory(policy.workingDirectory);
  if (cwd !== undefined && resolve(cwd) !== resolve(workingDirectory))
    return unsupportedLaunch();
  const { mcpServers, tools } = policy;
  return {
    policy: {
      workingDirectory,
      configDirectory: policy.configDirectory,
      ...(policy.systemPrompt !== undefined && {
        systemPrompt: policy.systemPrompt,
      }),
      ...(mcpServers && {
        mcpServers: Object.fromEntries(
          Object.entries(mcpServers).map(([name, server]) => [
            name,
            mcpServer(server),
          ]),
        ),
      }),
      ...(policy.skillDirectories && {
        skillDirectories: [...policy.skillDirectories],
      }),
      ...(policy.secretValues && { secretValues: [...policy.secretValues] }),
      ...(policy.timeoutMs !== undefined && { timeoutMs: policy.timeoutMs }),
      ...(tools && { tools: tools.map(toolDefinition) }),
    },
    owner,
    environment,
  };
}

export function daemonCopilotLaunchResolver(
  policies: Pick<DaemonCopilotPolicyStore, 'resolve'>,
  dataRoot: string,
): (policyKey: string) => DaemonCopilotLaunch | undefined {
  const stateDirectory = daemonCopilotRuntimeStateDir(dataRoot);
  return (policyKey) => {
    const projection = policies.resolve(policyKey);
    return projection && daemonCopilotLaunchFrom(projection, stateDirectory);
  };
}

export interface DaemonCopilotRuntimeOptions {
  readonly os: PlatformOperatingSystem;
  readonly arch: string;
  readonly dataRoot: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly executionProcesses: PlatformExecutionProcessServices;
  readonly egress: DaemonEgressPolicy;
  readonly resolveLaunch?: (
    policyKey: string,
  ) =>
    | DaemonCopilotLaunch
    | undefined
    | Promise<DaemonCopilotLaunch | undefined>;
  readonly artifact?: () =>
    | Pick<CopilotRuntimeArtifact, 'version' | 'executableSha256'>
    | undefined;
  readonly gitHubBaseUrl?: string;
}

export type DaemonCopilotRuntimeSource = Pick<
  CopilotVaultPilotOptions,
  'capable' | 'start' | 'classifyProbeFailure' | 'refresh'
> &
  Required<
    Pick<
      CopilotVaultPilotOptions,
      'recoverRuntimeReceipts' | 'runtimeReceiptOwner'
    >
  >;

const DEFAULT_OWNER: CopilotProcessOwner = Object.freeze({
  kind: 'discovery',
  id: 'copilot-use-probe',
});

const receiptOwners = new Map<string, object>();

export { daemonCopilotRuntimeReceiptsDir, daemonCopilotRuntimeStateDir };

export function createDaemonCopilotRuntimeSource(
  options: DaemonCopilotRuntimeOptions,
): DaemonCopilotRuntimeSource {
  const { os, dataRoot } = options;
  const refresh = daemonCopilotGrantRefresh(options.gitHubBaseUrl);
  const artifact =
    options.artifact ??
    ((): CopilotRuntimeArtifact | undefined =>
      getCopilotRuntimeArtifact(os, options.arch));
  const receiptsDir = daemonCopilotRuntimeReceiptsDir(dataRoot);
  const stateDir = daemonCopilotRuntimeStateDir(dataRoot);
  const receiptStorage = daemonCopilotReceiptStorage(os);
  const ownerKey = resolve(receiptsDir);
  let runtimeReceiptOwner = receiptOwners.get(ownerKey);
  if (!runtimeReceiptOwner) {
    runtimeReceiptOwner = Object.freeze({});
    receiptOwners.set(ownerKey, runtimeReceiptOwner);
  }
  const spawnProcess = copilotProcessSpawner(os, options.executionProcesses);

  async function launchFor(
    policyKey: string | undefined,
  ): Promise<DaemonCopilotLaunch> {
    if (policyKey === undefined)
      return {
        policy: { workingDirectory: stateDir, configDirectory: stateDir },
        owner: DEFAULT_OWNER,
        environment: options.environment,
      };
    const launch = await options.resolveLaunch?.(policyKey);
    if (!launch) throw new Error('Copilot runtime is unavailable.');
    return launch;
  }

  return Object.freeze({
    capable: (): boolean => artifact() !== undefined,
    runtimeReceiptOwner,
    recoverRuntimeReceipts: (): Promise<void> =>
      reapCopilotProcessReceipts(receiptsDir, receiptStorage),
    async start(
      policyKey: string | undefined,
      signal: AbortSignal,
      owner?: CopilotProcessOwner,
    ): Promise<CopilotLocalRuntime> {
      signal.throwIfAborted();
      const launch = await launchFor(policyKey);
      signal.throwIfAborted();
      const pinned = artifact();
      const executable = await verifiedExecutable(pinned, dataRoot, os, signal);
      const env: Record<string, string | undefined> = {
        ...launch.environment,
      };
      applyDaemonGuardedChildEnv(env, options.egress);
      return startCopilotLocalRuntime(
        {
          spawnProcess,
          executable: executable.path,
          expectedVersion: executable.version,
          workingDirectory: launch.policy.workingDirectory,
          stateDirectory: stateDir,
          receiptDirectory: receiptsDir,
          receiptStorage,
          env,
          owner: owner ?? launch.owner,
          signal,
        },
        launch.policy,
      );
    },
    classifyProbeFailure: classifyDaemonCopilotProbeFailure,
    refresh,
  });
}

type CopilotGrantRefresh = CopilotVaultPilotOptions['refresh'];
type CopilotHeldGrant = Parameters<CopilotGrantRefresh>[0];

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function gitHubOrigin(value: string): string {
  const url = new URL(value);
  const secure =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && LOOPBACK_HOSTS.has(url.hostname));
  if (
    !secure ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== ''
  )
    throw new Error('Copilot refresh origin is invalid.');
  return url.origin;
}

export function daemonCopilotGrantRefresh(
  gitHubBaseUrl?: string,
): CopilotGrantRefresh {
  const baseUrl =
    gitHubBaseUrl === undefined ? undefined : gitHubOrigin(gitHubBaseUrl);
  return async (grant: CopilotHeldGrant, signal: AbortSignal) => {
    if (!grant.clientId || !grant.refreshToken)
      throw new Error('Copilot grant cannot be refreshed.');
    let next: DeviceFlowGrant;
    try {
      next = await refreshDeviceGrant(
        { clientId: grant.clientId, ...(baseUrl && { baseUrl }) },
        grant.refreshToken,
        signal,
      );
    } catch (error) {
      return error instanceof DeviceFlowRefreshRejectedError
        ? { kind: 'rejected' }
        : { kind: 'lost' };
    }
    return {
      kind: 'success',
      grant: {
        version: grant.version,
        host: grant.host,
        login: grant.login,
        id: grant.id,
        clientId: grant.clientId,
        accessToken: next.accessToken,
        accessTokenExpiresAt: next.accessTokenExpiresAt,
        refreshToken: next.refreshToken,
        refreshTokenExpiresAt: next.refreshTokenExpiresAt,
      },
    };
  };
}

function classifyDaemonCopilotProbeFailure(
  error: unknown,
): CopilotProbeFailure {
  if (isCopilotNetworkFailure(error)) return 'network';
  return isCopilotPolicyRefusal(error) ? 'policy' : 'no-access';
}

const notInstalled = (): CopilotRecipientFailure =>
  new CopilotRecipientFailure(
    'Copilot could not start. Reconnect it in Settings.',
    'not_installed',
  );

export function daemonCopilotExecutable(
  dataRoot: string,
  version: string,
  os: PlatformOperatingSystem,
): string {
  return join(dataRoot, 'copilot-runtime', version, copilotExecutableName(os));
}

export async function daemonCopilotInstalled(
  dataRoot: string,
  os: PlatformOperatingSystem,
): Promise<boolean> {
  const version = getCopilotRuntimeArtifact(os, process.arch)?.version;
  if (version === undefined) return false;
  const file = await stat(daemonCopilotExecutable(dataRoot, version, os));
  return file.isFile();
}

async function verifiedExecutable(
  pinned:
    | Pick<CopilotRuntimeArtifact, 'version' | 'executableSha256'>
    | undefined,
  dataRoot: string,
  os: PlatformOperatingSystem,
  signal: AbortSignal,
): Promise<{ readonly path: string; readonly version: string }> {
  if (!pinned || !/^\d+\.\d+\.\d+$/.test(pinned.version)) throw notInstalled();
  const executable = daemonCopilotExecutable(dataRoot, pinned.version, os);
  try {
    await verifyManagedExecutable(
      executable,
      pinned.executableSha256,
      signal,
      'Copilot',
    );
  } catch (error) {
    signal.throwIfAborted();
    throw Object.assign(notInstalled(), { cause: error });
  }
  return { path: executable, version: pinned.version };
}

export function daemonCopilotReceiptStorage(
  os: PlatformOperatingSystem,
): CopilotReceiptStorage {
  const syncDirectory = async (directory: string): Promise<void> => {
    await flushDirectory(directory, { os });
  };
  return Object.freeze({
    async write(path: string, contents: string): Promise<void> {
      const temporary = `${path}.${randomUUID()}.tmp`;
      let installed = false;
      try {
        const handle = await open(temporary, 'wx', 0o600);
        try {
          await handle.writeFile(contents, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        await renameWithRetry(temporary, path);
        installed = true;
      } finally {
        if (!installed)
          await rm(temporary, { force: true }).catch(() => undefined);
      }
      await syncDirectory(dirname(path));
    },
    syncDirectory,
  });
}

function daemonCopilotChildEnvironment(
  os: PlatformOperatingSystem,
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const result: Record<string, string> = {};
  const taken = new Set<string>();
  const entries = Object.entries(env);
  if (os === 'win32') entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  for (const [key, value] of entries) {
    if (
      value === undefined ||
      key === '' ||
      key.includes('=') ||
      key.includes('\0') ||
      value.includes('\0')
    )
      continue;
    const folded = os === 'win32' ? key.toUpperCase() : key;
    if (taken.has(folded)) continue;
    taken.add(folded);
    result[key] = value;
  }
  return result;
}

const isSignal = (value: string): value is NodeJS.Signals =>
  Object.prototype.hasOwnProperty.call(osConstants.signals, value);

const nodeSignal = (signal: string | null): NodeJS.Signals | null =>
  signal !== null && isSignal(signal) ? signal : null;

const OUTPUT_DRAIN_MS = 500;

function settlesWithin(
  promise: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  return new Promise((resolveSettled) => {
    const timer = setTimeout(() => resolveSettled(false), ms);
    timer.unref();
    void promise.then(() => {
      clearTimeout(timer);
      resolveSettled(true);
    });
  });
}

function spawnErrno(error: unknown): string | undefined {
  const details: unknown =
    error && typeof error === 'object'
      ? Reflect.get(error, 'details')
      : undefined;
  const errno: unknown =
    details && typeof details === 'object'
      ? Reflect.get(details, 'errno')
      : undefined;
  return typeof errno === 'string' ? errno : undefined;
}

class ExecutionCopilotProcess extends EventEmitter implements CopilotProcess {
  readonly stdin = null;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough().end();
  readonly spawned: Promise<void>;
  private child: PlatformExecutionProcess | undefined;
  private readonly started: Promise<PlatformExecutionProcess | undefined>;
  private readonly closed: Promise<void>;
  private markClosed: () => void = () => undefined;
  private stopping: Promise<void> | undefined;

  constructor(start: () => Promise<PlatformExecutionProcess>) {
    super();
    this.closed = new Promise<void>((resolveClosed) => {
      this.markClosed = resolveClosed;
    });
    this.started = Promise.resolve()
      .then(start)
      .then(
        (child) => this.adopt(child),
        (error: unknown) => this.fail(error),
      );
    this.spawned = this.started.then(() => undefined);
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  stop(): Promise<void> {
    this.stopping ??= (async (): Promise<void> => {
      const child = await this.started;
      if (child) await child.terminate({ mode: 'graceful' });
      await this.closed;
    })().catch((error: unknown) => {
      this.stopping = undefined;
      throw error;
    });
    return this.stopping;
  }

  private adopt(child: PlatformExecutionProcess): PlatformExecutionProcess {
    this.child = child;
    const pumped = pump(child.stdout, this.stdout);
    void (child.exited ?? child.outcome).then(async (exit) => {
      this.emit('exit', exit.code, nodeSignal(exit.signal));
      const stopped = await child
        .terminate({ mode: 'force', keepOutput: true })
        .then(
          () => true,
          () => false,
        );
      if (!stopped || !(await settlesWithin(child.outcome, OUTPUT_DRAIN_MS)))
        await child.terminate({ mode: 'force' }).catch(() => undefined);
    });
    void child.outcome.then(async (outcome) => {
      await pumped;
      const failed = await child.terminate({ mode: 'force' }).then(
        () => undefined,
        (error: unknown) => ({ error }),
      );
      if (failed || outcome.kind === 'lost')
        this.emit(
          'error',
          Object.assign(new Error('Copilot process cleanup failed.'), {
            cause: failed ? failed.error : outcome,
          }),
        );
      this.emit('close', outcome.code, nodeSignal(outcome.signal));
      this.markClosed();
    });
    return child;
  }

  private fail(error: unknown): undefined {
    const errno = spawnErrno(error);
    this.stdout.end();
    this.emit(
      'error',
      Object.assign(
        new Error('Copilot could not start.'),
        { cause: error },
        errno ? { code: errno } : {},
      ),
    );
    this.emit('close', null, null);
    this.markClosed();
    return undefined;
  }
}

export function copilotProcessSpawner(
  os: PlatformOperatingSystem,
  processes: PlatformExecutionProcessServices,
): CopilotProcessSpawner {
  return (request): CopilotProcess =>
    new ExecutionCopilotProcess(() => {
      const { owner } = request;
      if (
        owner.id.length === 0 ||
        owner.id.length > 200 ||
        request.stdin === 'pipe'
      )
        return Promise.reject(new Error('Copilot process request is invalid.'));
      return processes.start({
        executable: request.command,
        args: request.args,
        cwd: request.cwd,
        environment: daemonCopilotChildEnvironment(os, request.env),
        stdin: 'ignore',
        stderr: 'discard',
      });
    });
}

async function pump(
  output: PlatformExecutionOutput,
  sink: PassThrough,
): Promise<void> {
  try {
    for (let bytes = await output.read(); bytes; bytes = await output.read()) {
      output.acknowledge(bytes.byteLength);
      sink.write(bytes);
    }
  } catch {
    output.discard();
  } finally {
    sink.end();
  }
}
