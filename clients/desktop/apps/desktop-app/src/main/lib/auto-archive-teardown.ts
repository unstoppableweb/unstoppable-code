import {
  W5TeardownFailedError,
  type W5TeardownPort,
} from '@canopy/core-runtime/node/w5/lifecycle-effect-ports';
import type { ScriptRunRequest } from '@canopy/desktop-shared/types';
import {
  cancelWorktreeSetup,
  runScript,
  stopWorktreeScripts,
} from '../services/scripts-service';
import { stopHooksForWorktree } from './hook-runner';
import { withWorkspaceTargetAutoArchiveTeardown } from './workspace-target-exclusion';
import { readWorkspaceConfig } from './workspace-persistence';

export { W5TeardownFailedError as AutoArchiveTeardownFailedError };

export async function runAutoArchiveTeardown(
  workspaceId: string,
  worktreeId: string,
  multiRepo: boolean,
  operation = 'Auto Delete',
): Promise<void> {
  await cancelWorktreeSetup({ projectId: workspaceId, worktreeId });
  const run = async (request: ScriptRunRequest): Promise<void> => {
    const result = await runScript(request);
    if (!result.success) {
      throw new W5TeardownFailedError(
        `${operation} ${request.scriptName} failed${result.timedOut ? ' (timed out)' : ''}: ${result.output}`,
        result.timedOut ? 'TEARDOWN_TIMEOUT' : 'TEARDOWN_FAILED',
      );
    }
  };
  if (!multiRepo) {
    await run({
      target: 'project',
      projectId: workspaceId,
      worktreeId,
      scriptName: 'teardown',
    });
    return;
  }
  const config = await readWorkspaceConfig(workspaceId);
  await run({
    target: 'workspace-root',
    workspaceId,
    worktreeId,
    scriptName: 'before-teardown',
  });
  const results = await Promise.allSettled(
    (config.repos ?? []).map((repo) =>
      run({
        target: 'workspace-repo',
        workspaceId,
        worktreeId,
        repoId: repo.id,
        scriptName: 'teardown',
      }),
    ),
  );
  const errors: unknown[] = [];
  for (const result of results) {
    if (result.status === 'rejected') errors.push(result.reason);
  }
  const unexpected = errors.filter(
    (error) => !(error instanceof W5TeardownFailedError),
  );
  if (unexpected.length) throw unexpected[0];
  if (errors.length)
    throw new W5TeardownFailedError(
      errors.map(String).join('; '),
      errors.some(
        (error) =>
          error instanceof W5TeardownFailedError &&
          error.code === 'TEARDOWN_TIMEOUT',
      )
        ? 'TEARDOWN_TIMEOUT'
        : 'TEARDOWN_FAILED',
    );
  await run({
    target: 'workspace-root',
    workspaceId,
    worktreeId,
    scriptName: 'after-teardown',
  });
}

export const electronTeardownPort: W5TeardownPort = {
  async stopLiveWork({
    workspaceId,
    worktreeId,
    cancelSetup,
    stopScriptsAndHooks,
  }) {
    const target = { projectId: workspaceId, worktreeId };
    if (cancelSetup) await cancelWorktreeSetup(target);
    if (!stopScriptsAndHooks) return;
    await stopWorktreeScripts(target);
    await stopHooksForWorktree(target);
  },
  async runTeardown({
    workspaceId,
    worktreeId,
    multiRepo,
    operation,
    tolerateFailure,
  }) {
    const warnings: string[] = [];
    await withWorkspaceTargetAutoArchiveTeardown(
      workspaceId,
      worktreeId,
      async () => {
        try {
          await runAutoArchiveTeardown(
            workspaceId,
            worktreeId,
            multiRepo,
            operation,
          );
        } catch (error) {
          if (!tolerateFailure || !(error instanceof W5TeardownFailedError))
            throw error;
          warnings.push(error.message.slice(-4000));
        }
      },
    );
    return { warnings };
  },
};
