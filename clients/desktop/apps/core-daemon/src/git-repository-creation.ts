import { spawn } from 'node:child_process';
import { lstat, readdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {
  classifyGitWriteFailure,
  repositoryCreationEnvironment,
} from '@canopy/core-platform/git-write/host';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
  type PlatformServices,
} from '@canopy/core-runtime';
import type { DaemonCloneJobRegistry } from '@canopy/core-runtime/node/clone-jobs/registry';
import {
  parseRemoteDefaultBranch,
  parseGitCloneProgressLine,
  type WorkerGitRepositoryCreationHost,
  type GitCloneProgressUpdate,
} from '@canopy/core-runtime/node/git';
import {
  desktopSharedCanopyJsonWriter,
  desktopSharedConfigFileName,
} from './canopy-json-source';

interface CreationHost {
  os: PlatformOperatingSystem;
  brandId: string;
  displayName: string;
  selectGitExecutable(signal: AbortSignal): Promise<string>;
  supervision: Pick<PlatformServices['supervision'], 'killProcessTree'>;
  jobs: DaemonCloneJobRegistry;
}
function unavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.git.repository.bindingUnavailable',
    message: 'The local Git request binding is unavailable.',
    retry: { kind: 'never' },
  });
}

export type RepositoryCreationFailure =
  | ReturnType<typeof classifyGitWriteFailure>
  | 'repositoryNotFound'
  | 'networkUnavailable'
  | 'tlsFailed'
  | 'destinationExists';

// Fixed user copy per class: Git's stderr can name the remote URL or its
// credentials, so none of it reaches the message or details.
export const REPOSITORY_CREATION_FAILURE_MESSAGES: Record<
  RepositoryCreationFailure,
  string
> = {
  authFailed: 'Git authentication failed.',
  repositoryNotFound:
    'The remote repository was not found, or you do not have access to it.',
  networkUnavailable:
    'Git could not reach the remote. Check the address and your network connection.',
  tlsFailed: "Git could not verify the remote's TLS certificate.",
  destinationExists: 'The destination folder already exists and is not empty.',
  gpgFailed: 'Git could not create the repository.',
  hookRejected: 'Git could not create the repository.',
  nonFastForward: 'Git could not create the repository.',
  nothingToCommit: 'Git could not create the repository.',
  other: 'Git could not create the repository.',
};

/**
 * Why a clone or init exited non-zero. The shared write classes win; then
 * Git's own English lines (not `remote:` free text) name the creation class.
 * TLS is checked before network because Git prefixes both with
 * `unable to access`.
 */
export function classifyRepositoryCreationFailure(
  stderr: string,
  stdout: string,
): RepositoryCreationFailure {
  // Progress can end in a bare CR immediately before a remote diagnostic.
  const own = stderr
    .split(/[\r\n]/)
    .filter((line) => !/^remote:/i.test(line))
    .join('\n');
  const shared = classifyGitWriteFailure(own, stdout);
  if (shared !== 'other') return shared;
  if (
    /destination path [^\n]* already exists and is not an empty directory/i.test(
      own,
    )
  )
    return 'destinationExists';
  if (
    /ssl certificate problem|server certificate verification failed|certificate verify failed|unable to get local issuer certificate|self[- ]signed certificate|gnutls_handshake\(\) failed|schannel:|ssl_connect|ssl routines|tls connect error/i.test(
      own,
    )
  )
    return 'tlsFailed';
  if (
    /could not resolve (?:host|hostname|proxy)|name or service not known|nodename nor servname|temporary failure in name resolution|failed to connect to|couldn't connect to server|connection (?:timed out|refused|reset)|network is unreachable|no route to host|operation timed out/i.test(
      own,
    )
  )
    return 'networkUnavailable';
  if (
    /repository [^\n]* not found|repository not found|does not appear to be a git repository|returned error: 404\b/i.test(
      own,
    )
  )
    return 'repositoryNotFound';
  return 'other';
}

interface Command {
  host: CreationHost;
  executable: string;
  directory: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  progress?: (update: GitCloneProgressUpdate) => void;
}

// Only fixed Git commands below. Never include argv, URLs, paths or child
// diagnostics in the operation error. Completion waits for the child's close.
function run(command: Command, args: string[], probe = false): Promise<string> {
  const { host, executable, directory, signal, progress, env } = command;
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: directory,
      env,
      windowsHide: true,
      detached: host.os !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let pending = '';
    child.stdout.setEncoding('utf8').on('data', (text: string): void => {
      stdout = (stdout + text).slice(-16384);
    });
    child.stderr.setEncoding('utf8').on('data', (text: string): void => {
      stderr = (stderr + text).slice(-16384);
      if (!progress) return;
      const lines = (pending + text).split(/[\r\n]/);
      pending = (lines.pop() ?? '').slice(-16384);
      for (const line of lines) {
        const update = parseGitCloneProgressLine(line);
        if (update) progress(update);
      }
    });
    const stop = (): void => {
      if (
        child.pid === undefined ||
        (host.os === 'win32' &&
          (child.exitCode !== null || child.signalCode !== null))
      )
        return;
      void host.supervision
        .killProcessTree({ pid: child.pid, mode: 'force' })
        .catch(() => child.kill('SIGKILL'));
    };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    child.once('error', (): void => {
      if (child.pid === undefined) reject(unavailable());
    });
    child.once('close', (code): void => {
      signal.removeEventListener('abort', stop);
      if (signal.aborted) {
        reject(
          new CanopyOperationError({
            kind: 'cancelled',
            message: 'Clone cancelled',
            retry: { kind: 'never' },
          }),
        );
        return;
      }
      if (code === 0 || (probe && code === 1)) {
        resolve(code === 0 ? stdout.replace(/\r?\n$/, '') : '');
        return;
      }
      const gitFailure = classifyRepositoryCreationFailure(stderr, stdout);
      reject(
        new CanopyOperationError({
          kind: 'internal',
          message: REPOSITORY_CREATION_FAILURE_MESSAGES[gitFailure],
          details: { gitFailure, exitCode: code },
          retry: { kind: 'never' },
        }),
      );
    });
  });
}

async function initialize(command: Command, name?: string): Promise<void> {
  const { directory, host } = command;
  await run(command, ['init']);
  if (name === undefined) return;
  await writeFile(join(directory, 'README.md'), '# ' + name + '\n', {
    flag: 'wx',
  });
  await writeFile(
    join(directory, '.gitignore'),
    '# ' + host.displayName + ' multi-repo child repositories\nrepos/\n',
    { flag: 'wx' },
  );
  await desktopSharedCanopyJsonWriter.write(directory, { version: 1 });
  await run(command, [
    'add',
    'README.md',
    '.gitignore',
    desktopSharedConfigFileName(directory),
  ]);
  await run(command, [
    '-c',
    'user.name=' + host.displayName,
    '-c',
    'user.email=' + host.brandId + '@local.invalid',
    'commit',
    '-m',
    'Initial commit',
  ]);
}

async function clone(
  command: Command,
  url: string,
  removeOnRefusal: boolean,
  identity: { dev: bigint; ino: bigint },
): Promise<void> {
  const { directory, progress } = command;
  await run(command, [
    'clone',
    ...(progress ? ['--progress'] : []),
    '--no-checkout',
    '--',
    url,
    directory,
  ]);
  const head = await run(command, ['symbolic-ref', '--quiet', 'HEAD'], true);
  if (
    head.startsWith('refs/heads/') &&
    !parseRemoteDefaultBranch(head.slice('refs/heads/'.length), 'clone-head')
  ) {
    // CAN-7169: a workspace reservation is recovery evidence. Only repo:add-remote
    // owns and may discard its original empty directory after a refusal.
    let removed = false;
    if (removeOnRefusal) {
      const now = await lstat(directory, { bigint: true }).catch(
        () => undefined,
      );
      if (
        now?.isDirectory() &&
        now.dev === identity.dev &&
        now.ino === identity.ino
      ) {
        removed = await rm(directory, {
          recursive: true,
          force: true,
          maxRetries: 0,
        }).then(
          () => true,
          () => false,
        );
      }
    }
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: 'The default branch is invalid.',
      details: { invalidRemoteHead: true, removed },
      retry: { kind: 'never' },
    });
  }
  if (await run(command, ['rev-parse', '--verify', '--quiet', 'HEAD'], true)) {
    await run(command, ['checkout', progress ? '--progress' : '-q', '-f']);
  }
}

export function createDaemonRepositoryCreationHost(
  host: CreationHost,
): WorkerGitRepositoryCreationHost {
  return {
    consume(bindingId, operation, context) {
      const { execution } = context;
      const binding = execution?.gitCreation;
      if (
        !execution ||
        !binding ||
        binding.bindingId !== bindingId ||
        (operation === 'worker.git.repository.clone') !==
          (binding.kind === 'clone') ||
        !isAbsolute(binding.directory)
      )
        throw unavailable();
      const { directory } = binding;
      return async (): Promise<void> => {
        const jobId = binding.kind === 'clone' ? binding.jobId : undefined;
        const job = jobId === undefined ? undefined : host.jobs.checkout(jobId);
        if (jobId !== undefined && !job) throw unavailable();
        const signal = job
          ? AbortSignal.any([context.signal, job.signal])
          : context.signal;
        const executable = await host.selectGitExecutable(signal);
        const identity = await lstat(directory, { bigint: true });
        if (!identity.isDirectory() || (await readdir(directory)).length !== 0)
          throw unavailable();
        const command: Command = {
          host,
          directory,
          executable,
          signal,
          env: repositoryCreationEnvironment(
            host.os,
            execution.childEnvironment,
          ),
          ...(job && { progress: job.progress }),
        };
        if (binding.kind === 'clone')
          await clone(
            command,
            binding.url,
            binding.destinationCreatedByRequest,
            identity,
          );
        else
          await initialize(
            command,
            binding.kind === 'seeded' ? binding.name : undefined,
          );
      };
    },
  };
}
