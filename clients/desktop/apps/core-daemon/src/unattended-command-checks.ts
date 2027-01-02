import { lstat } from 'node:fs/promises';
import { delimiter, dirname, join } from 'node:path';
import { isSea } from 'node:sea';
import { locateBundledGh } from '@canopy/core-platform/bundled-gh';
import type { UserEnvironmentPort } from '@canopy/core-platform/user-environment';
import type {
  PlatformExecutionOutput,
  PlatformExecutionProcessServices,
  PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  readFilesystemScope,
  type FilesystemScopeResolver,
} from '@canopy/core-runtime/node';
import { isPersonalContext } from '@canopy/core-runtime/node/automation/supported-kind';
import type {
  CommandWatcherCheck,
  CommandWatcherHost,
  CommandWatcherResult,
} from '@canopy/core-runtime/node/initiated-work/unattended-command-watchers';
import type { UserEnvironmentInjectorPort } from '@canopy/core-runtime/node/vault';
import {
  LOCAL_WATCHER_LIMITS,
  type WatcherCommandOutput,
} from '@canopy/protocol/app-advisor-watchers/local-watchers';
import {
  canRunWithoutApp,
  type UnattendedLaunchPorts,
} from './automation-unattended-launch';
import { verifiedPipelineRoot } from './pipeline-launch-roots';

const LOGIN_ENVIRONMENT_DEADLINE_MS = 15_000;

export interface UnattendedCommandCheckOptions {
  readonly os: PlatformOperatingSystem;
  readonly launch: Pick<
    UnattendedLaunchPorts,
    'task' | 'processEnvironment' | 'schedulePeers'
  > & {
    readonly holds: Pick<UnattendedLaunchPorts['holds'], 'splitLocked'>;
  };
  readonly resolveScope: FilesystemScopeResolver;
  readonly userEnvironment: Pick<
    UserEnvironmentInjectorPort,
    'prime' | 'resolve'
  >;
  readonly loginEnvironment: Pick<UserEnvironmentPort, 'ready'>;
  readonly hasGitHubToken: () => Promise<boolean>;
  readonly processes: PlatformExecutionProcessServices;
  readonly timeoutMs?: number;
}

function bundledToolDirectory(): string[] {
  const gh = locateBundledGh({
    isSea: isSea(),
    execPath: process.execPath,
    argv1: process.argv[1],
    platform: process.platform,
    arch: process.arch,
  });
  return gh === null ? [] : [dirname(gh)];
}

async function commandEnvironment(
  options: UnattendedCommandCheckOptions,
  workspaceId: string,
  signal: AbortSignal,
): Promise<Record<string, string> | null> {
  if (await options.hasGitHubToken()) return null;
  await options.userEnvironment.prime(signal);
  const saved = options.userEnvironment.resolve({
    runtime: 'agent',
    workspaceId,
  });
  if (Object.keys(saved.secretApplied).length > 0) return null;
  const login = await options.loginEnvironment.ready(
    LOGIN_ENVIRONMENT_DEADLINE_MS,
  );
  if (login.status.state !== 'resolved') return null;
  return {
    ...(await options.launch.processEnvironment(signal)),
    ...saved.publicApplied,
    PATH: [...bundledToolDirectory(), ...login.path].join(delimiter),
  };
}

const isMissing = (error: unknown): boolean =>
  typeof error === 'object' &&
  error !== null &&
  Reflect.get(error, 'code') === 'ENOENT';

async function hasSavedResult(
  attachments: string,
  watcherId: string,
  attempt: number,
): Promise<boolean> {
  if (!/^[a-z0-9-]{1,80}$/i.test(watcherId)) return true;
  try {
    await lstat(
      join(
        attachments,
        'watcher-output',
        watcherId,
        `attempt-${attempt}.log.result.json`,
      ),
    );
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function checkFolder(
  options: UnattendedCommandCheckOptions,
  check: CommandWatcherCheck,
): Promise<string | null> {
  const { projectId: workspaceId, worktreeId } = check;
  if (options.launch.holds.splitLocked(workspaceId)) return null;
  const task = await options.launch.task(workspaceId, worktreeId);
  if (
    task === null ||
    typeof task === 'string' ||
    task.workEntry !== undefined ||
    task.worktreeId !== worktreeId ||
    !isPersonalContext(task.owner)
  )
    return null;
  const scope = { workspaceId, worktreeId };
  const catalog = await readFilesystemScope(
    scope,
    await options.resolveScope(scope, 'roots'),
    'roots',
  );
  const createdAt = catalog.containerCreatedAt;
  if (
    createdAt === null ||
    !(Date.parse(createdAt) <= Date.parse(check.armedAt)) ||
    (check.worktreeCreatedAt !== undefined &&
      check.worktreeCreatedAt !== createdAt) ||
    !catalog.roots.some(
      (root) =>
        (root.kind === 'git-repo' || root.kind === 'workspace-root') &&
        root.absolutePath === check.cwd,
    )
  )
    return null;
  if (
    check.interruptedAttempt !== undefined &&
    (await hasSavedResult(
      catalog.attachmentSource.absolutePath,
      check.watcherId,
      check.interruptedAttempt,
    ))
  )
    return null;
  return verifiedPipelineRoot(check.cwd);
}

class CapturedOutput {
  private readonly kept: Buffer[] = [];
  private keptBytes = 0;
  private bytes = 0;

  constructor(private readonly full: () => void) {}

  async read(output: PlatformExecutionOutput): Promise<void> {
    for (;;) {
      const chunk = await output.read();
      if (chunk === null) return;
      const room = LOCAL_WATCHER_LIMITS.inlineBytes - this.keptBytes;
      if (room > 0) {
        const part = Buffer.from(chunk.subarray(0, room));
        this.kept.push(part);
        this.keptBytes += part.length;
      }
      this.bytes += chunk.byteLength;
      output.acknowledge(chunk.byteLength);
      if (this.bytes > LOCAL_WATCHER_LIMITS.maxBytes) this.full();
    }
  }

  result(finished: boolean): WatcherCommandOutput {
    const raw = Buffer.concat(this.kept);
    const text = raw.toString('utf8');
    const shown = Buffer.from(text);
    const newlines = text.split('\n').length - 1;
    return {
      kind: 'inline',
      text,
      byteSize: shown.length,
      lineCount: newlines + (text === '' || text.endsWith('\n') ? 0 : 1),
      complete: finished && this.bytes === raw.length && shown.equals(raw),
    };
  }
}

async function runCheck(
  options: UnattendedCommandCheckOptions,
  command: string,
  cwd: string,
  environment: Readonly<Record<string, string>>,
  stop: AbortSignal,
): Promise<CommandWatcherResult | 'not_started' | null> {
  if (stop.aborted) return 'not_started';
  const peers = await options.launch.schedulePeers({ requireDirectory: true });
  if (stop.aborted || !canRunWithoutApp(peers)) return 'not_started';
  let reason: string | undefined;
  let end = (): void => undefined;
  const captured = new CapturedOutput(() => {
    reason ??= 'output_limit';
    end();
  });
  let child: Awaited<ReturnType<PlatformExecutionProcessServices['start']>>;
  try {
    child = await options.processes.start({
      executable: '/bin/sh',
      args: ['-c', command],
      cwd,
      environment,
      stdin: 'ignore',
    });
  } catch (error) {
    if (stop.aborted) return null;
    return {
      exitCode: null,
      signal: null,
      reason: `spawn_error: ${error instanceof Error ? error.message : String(error)}`,
      output: captured.result(false),
    };
  }
  let ending: Promise<void> | undefined;
  end = (): void => {
    ending ??= child
      .terminate({ mode: 'force', keepOutput: !stop.aborted })
      .catch(() => {
        child.stdout.discard();
        child.stderr?.discard();
      });
  };
  stop.addEventListener('abort', end, { once: true });
  if (stop.aborted) end();
  const timer = setTimeout(() => {
    reason ??= 'timeout';
    end();
  }, options.timeoutMs ?? LOCAL_WATCHER_LIMITS.timeoutMs);
  try {
    const [exit] = await Promise.all([
      child.outcome,
      captured.read(child.stdout),
      ...(child.stderr ? [captured.read(child.stderr)] : []),
    ]);
    await ending;
    if (stop.aborted) return null;
    const why = reason ?? (exit.signal === null ? undefined : 'signal');
    return {
      exitCode: exit.code,
      signal: exit.signal,
      ...(why !== undefined && { reason: why }),
      output: captured.result(why === undefined),
    };
  } finally {
    clearTimeout(timer);
    stop.removeEventListener('abort', end);
  }
}

export function createUnattendedCommandChecks(
  options: UnattendedCommandCheckOptions,
): CommandWatcherHost {
  return {
    prepare: async (check, signal) => {
      if (options.os === 'win32') return null;
      try {
        const peers = await options.launch.schedulePeers({
          requireDirectory: true,
        });
        if (!canRunWithoutApp(peers)) return null;
        const cwd = await checkFolder(options, check);
        if (cwd === null) return null;
        const environment = await commandEnvironment(
          options,
          check.projectId,
          signal,
        );
        if (environment === null) return null;
        return (stop) =>
          runCheck(options, check.command, cwd, environment, stop);
      } catch {
        signal.throwIfAborted();
        return null;
      }
    },
    close: () => options.processes.shutdown(),
  };
}
