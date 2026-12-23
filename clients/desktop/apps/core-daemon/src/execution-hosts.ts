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
  type ExecutionHostShellEntries,
} from '@canopy/core-platform/execution-host';
import type { CanopyAgentCustodyMode } from '@canopy/protocol/canopy-core';
import type { InProcessExecutionHostLauncher } from '@canopy/core-platform/execution-host/in-process-channel';
import {
  launchInProcessDaemonAgentHost,
  type DaemonAgentHostTestComposition,
  type DaemonClaudeTurnInputs,
} from './agent-host-in-process';
import {
  DAEMON_BUNDLED_PIPELINES_DIRECTORY,
  DAEMON_EXECUTION_HOST_ENTRIES,
} from '@canopy/core-platform/execution-host/daemon-payload';

/** The daemon's staged host entries; a source checkout uses the host build's. */
export function daemonExecutionHostEntries(): ExecutionHostShellEntries {
  return {
    directory: isSea()
      ? join(dirname(process.execPath), 'execution-hosts')
      : resolve(
          dirname(process.argv[1] ?? ''),
          '../../..',
          'dist/core-daemon/execution-hosts',
        ),
    names: DAEMON_EXECUTION_HOST_ENTRIES,
  };
}

/**
 * The agent worker the daemon executable offers (CAN-9909 G0-2). It composes
 * only where the ownership rows hand the daemon every agent namespace, so
 * the compiled rows keep it inert. Its hosts are served in process (8a-H),
 * so it names no shell, and its launch references are the chat turn
 * hand-off's (AQ-5b2). Defaults stand for the reap and idle timeouts.
 */
export const DAEMON_AGENT_WORKER: Readonly<{
  readonly reapTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
}> = Object.freeze({});

/** The code-graph runtime `build:core-daemon` stages beside the executable. */
export function daemonCodeGraphResourcesDir(): string {
  return isSea()
    ? join(dirname(process.execPath), 'resources', 'code-graph')
    : resolve(
        dirname(process.argv[1] ?? ''),
        '../../..',
        'dist/core-daemon/resources/code-graph',
      );
}

/**
 * Relaunches this daemon executable in its execution host entry mode: the
 * single executable takes the shell arguments directly, and a source run
 * repeats its loader options and entry script.
 */
export function daemonExecutionHostShell(): ExecutionHostShellCommand {
  return isSea()
    ? { executable: process.execPath, args: [] }
    : {
        executable: process.execPath,
        args: [...process.execArgv, process.argv[1] ?? ''],
      };
}

/**
 * The pipeline host's Codex MCP launcher (CAN-5095 D18): the command that
 * relaunches this daemon, which serves the launcher mode first (CAN-4117 D4).
 */
export function daemonCodexMcpLauncher(shell?: ExecutionHostShellCommand): {
  readonly command: string;
  readonly args: readonly string[];
} {
  const { executable, args } = shell ?? daemonExecutionHostShell();
  return { command: executable, args };
}

export interface DaemonExecutionHostPortOptions {
  readonly services: PlatformExecutionProcessServices;
  /** Working directory for hosts, fully qualified. */
  readonly cwd: string;
  readonly environment: () => Readonly<Record<string, string | undefined>>;
  readonly diagnostics?: (
    stream: 'stdout' | 'stderr',
    bytes: Uint8Array,
  ) => void;
  /** Relaunches this daemon by default; a test supplies its own shell runner. */
  readonly shell?: ExecutionHostShellCommand;
}

const AMBIENT_GITHUB_TOKEN_KEYS = new Set(['GITHUB_TOKEN', 'GH_TOKEN']);
const VALID_AMBIENT_GITHUB_TOKEN = /^[\x21-\x7e]{1,4096}$/;

/** Strips GITHUB_TOKEN and GH_TOKEN (case-insensitively) from a child env. */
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

/**
 * Extracts validated GITHUB_TOKEN / GH_TOKEN from `env` and deletes every case
 * variant in place (CAN-9911 M8) so daemon scripts, hooks, Git commands, and
 * execution hosts never inherit ambient GitHub credentials.
 */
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

/**
 * The daemon's execution host port: each host is this executable relaunched
 * in its entry mode, in its own owned process tree, under the budget its
 * launch names. Launches without a budget are refused. The composition calls
 * its `shutdown` before stopping the services, so hosts close their writers.
 */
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

/**
 * The bundled pipeline definitions `build:core-daemon` stages beside the
 * executable (CAN-5092); a source run reads the host build's copy.
 */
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
// A copied symbol (or a type assertion) is not proof of filter provenance.
const filtered = new WeakSet<AgentHostEnvironment>();

/** This account's login name, or undefined when the OS can't say. */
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
  // The daemon is launched without the account's names, which a GUI app
  // inherits. On macOS, Claude Code finds its Keychain sign-in through
  // $USER: without it a signed-in person's Claude runs answer "Not logged
  // in". Named as git-read's probes are (`git-read/selection.ts`). Only a
  // missing name is filled in; one the daemon inherited is kept.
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

/** One agent host launch: its filtered env and its diagnostic name. */
export interface DaemonAgentHostLaunchRequest {
  readonly serviceName: string;
  readonly env: AgentHostEnvironment;
}

export interface DaemonAgentHostPort {
  launch(request: DaemonAgentHostLaunchRequest): ExecutionHostProcess;
  shutdown(): Promise<void>;
}

export class UnfilteredAgentEnvironmentError extends Error {
  constructor() {
    super('The agent host requires a filtered environment.');
  }
}

/**
 * Throws unless `env` is one {@link agentHostEnvironment} returned for `os`:
 * a copy, a forged brand or another platform's env is refused.
 */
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
/** Every in-process agent host not yet exited, across ports. */
const liveHosts = new Set<InProcessAgentHost>();

/**
 * Installs a test composition for the agent hosts launched after it, until
 * `restore`. `live` counts the in-process agent hosts that have not exited.
 */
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

/**
 * An agent host served inside the daemon, as an execution host process: it
 * starts on a later turn (`spawn`), and messages posted before then wait for
 * it. `kill` before `spawn` stops nothing, as for a process host; the caller
 * kills again from `spawn`, and a host killed there never receives what was
 * queued. Once started, `kill` disconnects its channel: the host stops its
 * runs, its Codex runtime and its CLIs, then `exit` follows.
 */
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
    // Still being set up on this turn: it reports its exit itself.
    this.launcher?.disconnect();
    return true;
  }
}

/**
 * The daemon's agent host port (CAN-9909 8a-H): each host is served inside
 * the daemon, never as a separate process, on an in-process channel. The
 * launch must carry an env {@link agentHostEnvironment} filtered for this
 * platform; the host builds every provider child's env from it. `cwd` is the
 * daemon's data root, which the host's Codex runtime keeps its capability
 * store under. `services` and `shell` are not used: nothing is launched.
 * `shutdown` stops every host still running and waits for its exit.
 */
export function createDaemonAgentHostPort(
  options: Omit<DaemonExecutionHostPortOptions, 'environment'> & {
    readonly os: PlatformOperatingSystem;
    /** The daemon's resolved secure data root, for the hosts' Codex denies. */
    readonly secureDataRoot?: string;
    /** How turns resolve their worker root; absent, no turn harness. */
    readonly resolveCwd?: Parameters<
      typeof launchInProcessDaemonAgentHost
    >[0]['resolveCwd'];
    /** Whose login the helpers run on; missing, they are held to `daemon`'s. */
    readonly agentCustody?: CanopyAgentCustodyMode;
    /** What Claude turns need; absent, no Claude turn harness. */
    readonly claude?: DaemonClaudeTurnInputs;
  },
): DaemonAgentHostPort {
  const hosts = new Set<InProcessAgentHost>();
  return {
    launch({ env }) {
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
