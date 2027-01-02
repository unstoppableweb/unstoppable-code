import { isSea } from 'node:sea';
import { userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type {
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  createOwnedProcessHostPort,
  ReportedExecutionHost,
  type OwnedExecutionHostPort,
  type ExecutionHostProcess,
  type ExecutionHostShellCommand,
} from '@canopy/core-platform/execution-host';
import type { CanopyAgentCustodyMode } from '@canopy/protocol/canopy-core';
import type { AgentHostProcesses } from '@canopy/core-runtime/node/agent/process-pid-files';
import type { InProcessExecutionHostLauncher } from '@canopy/core-platform/execution-host/in-process-channel';
import {
  launchInProcessDaemonAgentHost,
  readDaemonCodexAccountModels,
  type DaemonAgentHostTestComposition,
  type DaemonClaudePluginInputs,
  type DaemonClaudeTurnInputs,
  type DaemonCodexTurnInputs,
  type DaemonDelegatedChildInputs,
} from './agent-host-in-process';
import type { DaemonProviderTurnInputs } from './agent-provider-turn-harness';
import {
  hasDaemonChatCodexBackgroundWork,
  subscribeDaemonChatCodexBackgroundWork,
} from './chat-codex-background-work';
import { DAEMON_BUNDLED_PIPELINES_DIRECTORY } from '@canopy/core-platform/execution-host/daemon-payload';

export { daemonExecutionHostEntries } from './execution-host-entries';

export const DAEMON_AGENT_WORKER: Readonly<{
  readonly reapTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}> = Object.freeze({});

export function daemonExecutionHostShell(): ExecutionHostShellCommand {
  return isSea()
    ? { executable: process.execPath, args: [] }
    : {
        executable: process.execPath,
        args: [...process.execArgv, process.argv[1] ?? ''],
      };
}

export function daemonCodexMcpLauncher(shell?: ExecutionHostShellCommand): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const { executable, args } = shell ?? daemonExecutionHostShell();
  return { command: executable, args };
}

export interface DaemonExecutionHostPortOptions {
  readonly services: PlatformExecutionProcessServices;
  readonly cwd: string;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly diagnostics?: (
    stream: 'stdout' | 'stderr',
    bytes: Uint8Array,
  ) => void;
  readonly shell?: ExecutionHostShellCommand;
}

const AMBIENT_GITHUB_TOKEN_KEYS = new Set(['GITHUB_TOKEN', 'GH_TOKEN']);
const VALID_AMBIENT_GITHUB_TOKEN = /^[\x21-\x7e]{1,4096}$/;

export function stripAmbientGitHubTokens(
  environment: Readonly<Record<string, string | undefined>>,
): Readonly<Record<string, string | undefined>> {
  const sanitized: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(environment)) {
    if (AMBIENT_GITHUB_TOKEN_KEYS.has(key.toUpperCase())) continue;
    sanitized[key] = value;
  }
  return sanitized;
}

export function consumeAmbientGitHubTokens(
  env: Record<string, string | undefined>,
): Readonly<{ GITHUB_TOKEN?: string; GH_TOKEN?: string }> {
  const buckets = new Map<'GITHUB_TOKEN' | 'GH_TOKEN', Set<string>>();
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (upper !== 'GITHUB_TOKEN' && upper !== 'GH_TOKEN') continue;
    const raw = env[key];
    delete env[key];
    if (raw === undefined) continue;
    const set = buckets.get(upper) ?? new Set<string>();
    set.add(raw);
    buckets.set(upper, set);
  }
  const captured: { GITHUB_TOKEN?: string; GH_TOKEN?: string } = {};
  for (const key of ['GITHUB_TOKEN', 'GH_TOKEN'] as const) {
    const values = buckets.get(key);
    if (values?.size !== 1) continue;
    const trimmed = [...values][0]?.trim();
    if (trimmed && VALID_AMBIENT_GITHUB_TOKEN.test(trimmed)) {
      captured[key] = trimmed;
    }
  }
  return Object.freeze(captured);
}

export function createDaemonExecutionHostPort(
  options: DaemonExecutionHostPortOptions,
): OwnedExecutionHostPort {
  return createOwnedProcessHostPort({
    services: options.services,
    shell: options.shell ?? daemonExecutionHostShell(),
    cwd: options.cwd,
    environment: () => stripAmbientGitHubTokens(options.environment()),
    ...(options.diagnostics && { diagnostics: options.diagnostics }),
  });
}

export function daemonBundledPipelinesDir(): string {
  return isSea()
    ? join(dirname(process.execPath), ...DAEMON_BUNDLED_PIPELINES_DIRECTORY)
    : resolve(
        dirname(process.argv[1] ?? ''),
        '../../..',
        'dist/core-daemon',
        ...DAEMON_BUNDLED_PIPELINES_DIRECTORY,
      );
}

export function daemonBundledActionsDir(): string {
  return join(dirname(daemonBundledPipelinesDir()), 'actions');
}

const POSIX_AGENT_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
]);
const WINDOWS_AGENT_KEYS = new Set(
  [
    'PATH',
    'PATHEXT',
    'SystemRoot',
    'SystemDrive',
    'windir',
    'ComSpec',
    'TEMP',
    'TMP',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'LOCALAPPDATA',
    'USERNAME',
    'NUMBER_OF_PROCESSORS',
    'PROCESSOR_ARCHITECTURE',
  ].map((name) => name.toUpperCase()),
);

const agentEnvironment = Symbol('agent environment');
type AgentHostEnvironment = Readonly<Record<string, string>> & {
  readonly [agentEnvironment]: PlatformOperatingSystem;
};
const filtered = new WeakSet<AgentHostEnvironment>();

function accountName(): string | undefined {
  try {
    return userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

export function agentHostEnvironment(
  inherited: Readonly<Record<string, string | undefined>>,
  os: PlatformOperatingSystem,
):
  | { ok: true; env: AgentHostEnvironment }
  | { ok: false; reason: 'ambiguous_environment' } {
  const values: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(inherited)) {
    if (os === 'win32') {
      const key = name.toUpperCase();
      if (!WINDOWS_AGENT_KEYS.has(key)) continue;
      if (seen.has(key)) return { ok: false, reason: 'ambiguous_environment' };
      seen.add(key);
    } else if (!POSIX_AGENT_KEYS.has(name)) continue;
    if (value !== undefined) values[name] = value;
  }
  if (os === 'darwin' && (!values.USER || !values.LOGNAME)) {
    const account = accountName();
    if (account) {
      values.USER ||= account;
      values.LOGNAME ||= account;
    }
  }
  const env = Object.freeze({ ...values, [agentEnvironment]: os });
  filtered.add(env);
  return { ok: true, env };
}

export interface DaemonAgentHostLaunchRequest {
  readonly serviceName: string;
  readonly env: AgentHostEnvironment;
  readonly processes?: AgentHostProcesses;
}

export interface DaemonAgentHostPort {
  readonly resolveCwd?: Parameters<
    typeof launchInProcessDaemonAgentHost
  >[0]['resolveCwd'];
  launch(request: DaemonAgentHostLaunchRequest): ExecutionHostProcess;
  shutdown(): Promise<void>;
  readonly backgroundWork?: {
    held(): boolean;
    subscribe(listener: () => void): () => void;
  };
  readonly codexAccountModels?: (
    signal?: AbortSignal,
  ) => Promise<ReadonlySet<string> | null>;
}

export class UnfilteredAgentEnvironmentError extends Error {
  constructor() {
    super('The agent host requires a filtered environment.');
  }
}

export function assertAgentHostEnvironment(
  env: AgentHostEnvironment,
  os: PlatformOperatingSystem,
): void {
  if (!filtered.has(env) || env[agentEnvironment] !== os)
    throw new UnfilteredAgentEnvironmentError();
}

export type { DaemonAgentHostTestComposition } from './agent-host-in-process';

declare const __CANOPY_COMPILED_RUNTIME__: boolean | undefined;

let testComposition: DaemonAgentHostTestComposition | undefined;
const liveHosts = new Set<InProcessAgentHost>();

export function installDaemonAgentHostTestComposition(
  composition: DaemonAgentHostTestComposition,
): { live(): number; restore(): void } {
  if (
    typeof __CANOPY_COMPILED_RUNTIME__ !== 'undefined' &&
    __CANOPY_COMPILED_RUNTIME__
  )
    throw new Error('A compiled daemon takes no agent host test composition.');
  testComposition = composition;
  return {
    live: () => liveHosts.size,
    restore: () => {
      if (testComposition === composition) testComposition = undefined;
    },
  };
}

class InProcessAgentHost extends ReportedExecutionHost {
  private launcher: InProcessExecutionHostLauncher | null = null;
  private readonly queued: unknown[] = [];
  private killed = false;
  private launched = false;
  readonly gone: Promise<void>;

  constructor(
    start: (host: InProcessAgentHost) => InProcessExecutionHostLauncher,
  ) {
    super();
    liveHosts.add(this);
    let gone = (): void => undefined;
    this.gone = new Promise((resolve) => {
      gone = resolve;
    });
    this.once('exit', () => {
      liveHosts.delete(this);
      gone();
    });
    setImmediate(() => {
      this.launched = true;
      this.reportSpawn();
      if (this.killed) {
        this.reportExit(1);
        return;
      }
      const launcher = start(this);
      launcher.onMessage((message) => this.reportMessage(message));
      launcher.onExit((code) => this.reportExit(code));
      this.launcher = launcher;
      for (const message of this.queued.splice(0))
        launcher.postMessage(message);
    });
  }

  get pid(): number | undefined {
    return undefined;
  }

  postMessage(message: unknown): void {
    if (this.exited || this.killed)
      throw new Error('The agent host can no longer receive messages.');
    if (this.launcher) this.launcher.postMessage(message);
    else this.queued.push(structuredClone(message));
  }

  kill(): boolean {
    if (this.exited || !this.launched) return false;
    if (this.killed) return true;
    this.killed = true;
    this.queued.length = 0;
    this.launcher?.disconnect();
    return true;
  }
}

export function createDaemonAgentHostPort(
  options: Omit<DaemonExecutionHostPortOptions, 'environment'> & {
    readonly os: PlatformOperatingSystem;
    readonly secureDataRoot?: string;
    readonly resolveCwd?: Parameters<
      typeof launchInProcessDaemonAgentHost
    >[0]['resolveCwd'];
    readonly agentCustody?: CanopyAgentCustodyMode;
    readonly claude?: DaemonClaudeTurnInputs;
    readonly codexHistory?: Parameters<
      typeof launchInProcessDaemonAgentHost
    >[0]['codexHistory'];
    readonly claudePlugins?: DaemonClaudePluginInputs;
    readonly continuations?: Parameters<
      typeof launchInProcessDaemonAgentHost
    >[0]['continuations'];
    readonly codex?: DaemonCodexTurnInputs;
    readonly children?: DaemonDelegatedChildInputs;
    readonly noteConfinedWrites?: Parameters<
      typeof launchInProcessDaemonAgentHost
    >[0]['noteConfinedWrites'];
    readonly codexSettings?: Parameters<
      typeof launchInProcessDaemonAgentHost
    >[0]['codexSettings'];
    readonly toolReloads?: Parameters<
      typeof launchInProcessDaemonAgentHost
    >[0]['toolReloads'];
    readonly providers?: DaemonProviderTurnInputs;
  },
): DaemonAgentHostPort {
  const hosts = new Set<InProcessAgentHost>();
  return {
    codexAccountModels: readDaemonCodexAccountModels,
    ...(options.resolveCwd && {
      resolveCwd: options.resolveCwd,
      backgroundWork: {
        held: hasDaemonChatCodexBackgroundWork,
        subscribe: subscribeDaemonChatCodexBackgroundWork,
      },
    }),
    launch({ env, processes }) {
      assertAgentHostEnvironment(env, options.os);
      const environment: Record<string, string> = { ...env };
      const composition = testComposition;
      const host = new InProcessAgentHost(() =>
        launchInProcessDaemonAgentHost({
          dataRoot: options.cwd,
          ...(options.secureDataRoot !== undefined && {
            secureDataRoot: options.secureDataRoot,
          }),
          os: options.os,
          environment,
          ...(options.resolveCwd && { resolveCwd: options.resolveCwd }),
          ...(options.agentCustody && { agentCustody: options.agentCustody }),
          ...(options.claude && { claude: options.claude }),
          ...(processes && { processes }),
          ...(options.codexHistory && { codexHistory: options.codexHistory }),
          ...(options.codex && { codex: options.codex }),
          ...(options.children && { children: options.children }),
          ...(options.noteConfinedWrites && {
            noteConfinedWrites: options.noteConfinedWrites,
          }),
          ...(options.codexSettings && {
            codexSettings: options.codexSettings,
          }),
          ...(options.providers && { providers: options.providers }),
          ...(options.claudePlugins && {
            claudePlugins: options.claudePlugins,
          }),
          ...(options.continuations && {
            continuations: options.continuations,
          }),
          ...(options.toolReloads && { toolReloads: options.toolReloads }),
          ...(composition && { composition }),
        }),
      );
      hosts.add(host);
      host.once('exit', () => hosts.delete(host));
      return host;
    },
    async shutdown() {
      const live = [...hosts];
      for (const host of live)
        if (!host.kill()) host.once('spawn', () => host.kill());
      await Promise.all(live.map((host) => host.gone));
    },
  };
}
