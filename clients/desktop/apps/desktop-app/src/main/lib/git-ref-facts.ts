import { execFile } from 'node:child_process';
import { assertWorkingDirectoryAvailable } from '@canopy/desktop-shared/node/lib/working-directory';
import { withGitRequestContextEnv } from '@canopy/desktop-shared/node/git-request-context';
import { getEnhancedEnv } from '@canopy/execution-engine/pipelines/config-paths';
import {
  GitRepositoryReadError,
  isWorkerGitFactRef,
  type GitRepositoryRead,
} from '@canopy/core-runtime/node/git';
import { getResolvedGitExecutableForSpawn } from './git-executable';

/** The desktop host's Git port for the facts; the daemon uses its own fixed command host. */
async function runFact(
  args: string[],
  cwd: string,
  signal: AbortSignal,
): Promise<string> {
  await assertWorkingDirectoryAvailable(cwd);
  signal.throwIfAborted();
  const executable = await getResolvedGitExecutableForSpawn();
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    execFile(
      executable,
      args,
      {
        cwd,
        signal,
        encoding: 'utf8',
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: withGitRequestContextEnv(
          getEnhancedEnv({ includeCanopySecrets: false, environment: false }),
        ),
      },
      (error, stdout) => {
        if (!error) {
          resolve(stdout.trim());
          return;
        }
        if (signal.aborted) {
          reject(
            signal.reason instanceof Error
              ? signal.reason
              : new Error('Git read cancelled.'),
          );
          return;
        }
        reject(
          new GitRepositoryReadError('exit_status', {
            exitCode: typeof error.code === 'number' ? error.code : null,
          }),
        );
      },
    );
  });
}

function ref(value: string): string {
  if (!isWorkerGitFactRef(value))
    throw new GitRepositoryReadError('invalid_request');
  return value;
}

/** Exactly the reads the CAN-6803 facts need; no arbitrary revision or argv port. */
export async function readDesktopGitFact(
  cwd: string,
  read: GitRepositoryRead,
  signal: AbortSignal,
): Promise<string> {
  switch (read.kind) {
    case 'head-commit':
      return runFact(
        ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'],
        cwd,
        signal,
      );
    case 'symbolic-head':
      return runFact(['symbolic-ref', '--quiet', 'HEAD'], cwd, signal);
    case 'ref-object':
      return runFact(
        [
          'rev-parse',
          '--verify',
          '--quiet',
          '--end-of-options',
          `${ref(read.ref)}^{object}`,
        ],
        cwd,
        signal,
      );
    case 'merge-base':
      return runFact(['merge-base', '--', ref(read.ref), 'HEAD'], cwd, signal);
    default:
      throw new GitRepositoryReadError('invalid_request');
  }
}
