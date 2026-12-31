import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import type {
  PlatformExecutionOutput,
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  PROVIDER_CLI_MAX_OUTPUT_BYTES,
  parseProviderLaunchEnvironment,
  type MarketplaceProviderName,
  type ProviderLaunchPort,
  type ProviderLaunchRequest,
  type ProviderProcess,
} from '@canopy/core-runtime/node/catalog/provider-launch';
import { locateBundledExecutable, type BundledGhLocation } from './bundled-gh';
import { createExecutionProcessServices } from './supervision/execution-process';
import { createJobLauncher } from './supervision/owned-child';

/*
 * CAN-9911 S1: the daemon's ProviderLaunchPort. A short-lived run of the
 * bundled `claude` or `codex` CLI, like `gh`: no PATH lookup, no override, no
 * credential. Its tree is owned (process group, or a Windows job) and stopped
 * at the bound.
 */

const ALLOWED_KEYS = [
  ...['HOME', 'TMPDIR', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA'],
  ...['LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'ComSpec', 'PATHEXT'],
  ...['ProgramFiles', 'ProgramFiles(x86)', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'],
  ...['XDG_CACHE_HOME', 'XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME'],
  // Ruling 16:12 UK: the proxy variables, both spellings, and nothing else.
  ...['HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'ALL_PROXY'].flatMap((key) => [
    key,
    key.toLowerCase(),
  ]),
  // Ruling 17:27 UK: ssh-agent's socket path (not a secret), as main passed
  // it; no other SSH variable.
  'SSH_AUTH_SOCK',
];
const FORCED = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

/** The child's whole environment; on Windows keys match in any case, once each. */
export function providerCliChildEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  options: { readonly os: PlatformOperatingSystem; readonly binDir: string },
): Record<string, string> {
  const win = options.os === 'win32';
  const fold = (key: string): string => (win ? key.toUpperCase() : key);
  const read = (key: string): string | undefined =>
    environment[key] ||
    (win
      ? Object.entries(environment).find(
          ([name, value]) => fold(name) === fold(key) && value,
        )?.[1]
      : undefined);
  const env: Record<string, string> = {};
  const taken = new Set<string>();
  const put = (key: string, value: string | undefined): void => {
    if (!value || taken.has(fold(key))) return;
    taken.add(fold(key));
    env[key] = value;
  };
  const path = read('PATH');
  put(
    'PATH',
    path ? `${options.binDir}${win ? ';' : ':'}${path}` : options.binDir,
  );
  for (const key of ALLOWED_KEYS) put(key, read(key));
  for (const [key, value] of Object.entries(FORCED)) put(key, value);
  return env;
}

/** A provider CLI that cannot run here; the daemon declines before any effect. */
export class ProviderCliUnavailableError extends Error {
  override readonly name = 'ProviderCliUnavailableError';
}

export interface ProviderCliLauncher extends ProviderLaunchPort {
  assertAvailable(providers: readonly MarketplaceProviderName[]): void;
  sourceRevision(target: string, remote: boolean): Promise<string | null>;
  /** The selected Git with this child environment, its tree owned as the CLIs' (a Windows job, or none runs). */
  git(
    args: readonly string[],
    options: { readonly timeoutMs: number; readonly skipLfsSmudge?: boolean },
  ): Promise<{ code: number | null; stdout: string; stderr: string }>;
  shutdown(): Promise<void>;
}

export function createProviderCliLauncher(options: {
  readonly os: PlatformOperatingSystem;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly location: BundledGhLocation;
  /** Windows: the owned-child addon; absent or unloadable declines. */
  readonly nativePath?: string;
  readonly selectGitExecutable?: (signal: AbortSignal) => Promise<string>;
  readonly processes?: PlatformExecutionProcessServices;
}): ProviderCliLauncher {
  const { os, nativePath } = options;
  const jobs =
    os === 'win32' && nativePath !== undefined
      ? createJobLauncher({ os, nativePath })
      : undefined;
  let processes = options.processes;
  const executable = (provider: MarketplaceProviderName): string => {
    const found = locateBundledExecutable(provider, options.location);
    const exists = options.location.pathExists ?? existsSync;
    let usable = found !== null && exists(found);
    try {
      if (usable && os === 'win32') {
        if (jobs === undefined) usable = false;
        else jobs.ready();
      }
    } catch {
      usable = false;
    }
    if (!usable || found === null)
      throw new ProviderCliUnavailableError(`${provider} cannot run here.`);
    return found;
  };
  // Only sourceRevision passes `file`, the selected Git; the port cannot.
  const launcher: ProviderCliLauncher & {
    launch(
      r: ProviderLaunchRequest,
      file?: string,
      extra?: Record<string, string>,
    ): Promise<ProviderProcess>;
  } = {
    assertAvailable: (providers) => providers.forEach(executable),
    shutdown: async () => processes?.shutdown(),
    launch: async (
      { provider, args, timeoutMs, signal, environment }: ProviderLaunchRequest,
      file: string = executable(provider),
      extra: Record<string, string> = {},
    ) => {
      // CAN-9911 A1: only GIT_LFS_SKIP_SMUDGE=1; anything else refuses the launch.
      const requested =
        environment === undefined
          ? {}
          : parseProviderLaunchEnvironment(environment);
      processes ??= createExecutionProcessServices({
        os,
        ...(jobs && { windowsLauncher: jobs }),
      });
      const child = await processes.start({
        executable: file,
        args,
        cwd: tmpdir(),
        environment: {
          ...providerCliChildEnvironment(options.environment, {
            os,
            binDir: dirname(file),
          }),
          ...requested,
          ...extra,
        },
        stdin: 'pipe',
      });
      let stopped = false;
      const kill = (): void => {
        if (!stopped) void child.terminate().catch(() => undefined);
        stopped = true;
      };
      const timer = setTimeout(kill, timeoutMs);
      signal?.addEventListener('abort', kill, { once: true });
      if (signal?.aborted) kill();
      let total = 0;
      const pipe = (output: PlatformExecutionOutput | null): PassThrough => {
        const sink = new PassThrough();
        void (async (): Promise<void> => {
          for (
            let bytes = await output?.read();
            bytes;
            bytes = await output?.read()
          ) {
            output?.acknowledge(bytes.byteLength);
            total += bytes.byteLength;
            if (total > PROVIDER_CLI_MAX_OUTPUT_BYTES) return kill();
            sink.write(bytes);
          }
        })()
          .catch(() => undefined)
          .finally(() => sink.end());
        return sink;
      };
      const input = child.stdin;
      return {
        stdout: pipe(child.stdout),
        stderr: pipe(child.stderr),
        stdin: new Writable({
          write: (chunk: Buffer, _encoding, done): void =>
            void input?.write(chunk).then(() => done(), done),
          final: (done): void => void input?.end().then(() => done(), done),
        }),
        exited: child.outcome.then(({ code, signal: ended }) => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', kill);
          return { code, signal: ended };
        }),
        kill,
      };
    },
    async git(args, { timeoutMs, skipLfsSmudge }) {
      const signal = AbortSignal.timeout(timeoutMs);
      let owned = os !== 'win32' || jobs !== undefined;
      try {
        if (owned && os === 'win32') jobs?.ready();
      } catch {
        owned = false;
      }
      const file = owned && (await options.selectGitExecutable?.(signal));
      if (!file || !isAbsolute(file))
        throw new ProviderCliUnavailableError('git cannot run here.');
      const child = await launcher.launch(
        { provider: 'codex', args, timeoutMs, signal }, // `file` names Git
        file,
        skipLfsSmudge ? { GIT_LFS_SKIP_SMUDGE: '1' } : {},
      );
      child.stdin.end();
      const read = async (stream: AsyncIterable<unknown>): Promise<string> => {
        let out = '';
        for await (const chunk of stream) out += String(chunk);
        return out;
      };
      const [stdout, stderr] = await Promise.all([
        read(child.stdout),
        child.stderr ? read(child.stderr) : '',
      ]);
      return { code: (await child.exited).code, stdout, stderr };
    },
    async sourceRevision(target, remote) {
      // Unattended refresh must never invoke Git remote helpers or pass a
      // stored credential on argv. Shorthand is normalized by discovery.
      if (
        remote
          ? !/^(?:https?:\/\/[^/@\s]+\/|(?:ssh|git):\/\/|git@[\w.-]+:(?!:))/.test(
              target,
            )
          : !isAbsolute(target)
      )
        return null;
      const signal = AbortSignal.timeout(30_000);
      const file = await options.selectGitExecutable?.(signal);
      if (!file || !isAbsolute(file)) return null;
      const child = await launcher.launch(
        {
          provider: 'codex', // unused: `file` names the executable
          args: remote
            ? ['ls-remote', '--', target, 'HEAD']
            : ['-C', target, 'rev-parse', '--verify', 'HEAD'],
          timeoutMs: 30_000,
          signal,
        },
        file,
      );
      child.stdin.end();
      child.stderr?.resume();
      let out = '';
      for await (const chunk of child.stdout) out += String(chunk);
      return (await child.exited).code === 0
        ? (out.match(/^([a-f0-9]{40})\b/i)?.[1] ?? null)
        : null;
    },
  };
  return launcher;
}
