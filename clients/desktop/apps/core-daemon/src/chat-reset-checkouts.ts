import { execFile } from 'node:child_process';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  captureWorkingTreeSha,
  diffTreeObjects,
  type ChatResetCheckouts,
  type ResetGitRunner,
  type ResetTreeSnapshotOptions,
} from '@canopy/core-runtime/node/chat/reset-to-point';
import type { RecordedWorkerGitHosts } from '@canopy/core-runtime/node/git/recorded-worker-git-hosts';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { WORKER_GIT_GRANTS } from '@canopy/protocol/canopy-core';
import { createDaemonWorktreeRepoEntriesLister } from './worktree-repo-entries';

/**
 * CAN-9909 8-C D5c-R: the worktree checkouts and Git steps a daemon
 * `core.chat.resetToPoint` runs through (Ruling 17:38 OQ3/OQ4).
 *
 * - `list`: the workspace kind from its W5 manifest; a single-repo worktree's
 *   checkout through the recorded Git hosts (the checkout the restore
 *   resolves), a multi-repo worktree's through the repo-entries lister.
 * - `captureTree` / `diff`: the K tree reads, run with the daemon-selected
 *   Git in an isolated environment.
 * - `restore`: only the fenced `worker.git.checkout.snapshot.restore`
 *   instruction on the daemon's own dispatcher, so the mutation fence, the
 *   per-repository Git chain and the grant check apply as for any caller.
 *   It runs as the reset's caller with no grant beyond Git write, and once
 *   started it is not aborted.
 *
 * Paths stay on the host: the K reset never puts one in a refusal.
 */

const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface DaemonChatResetCheckoutsOptions {
  readonly dataRoot: string;
  readonly normalizer: WorkspaceConfigNormalizer;
  readonly gitHosts: () =>
    | Pick<RecordedWorkerGitHosts, 'checkoutWrite'>
    | undefined;
  readonly isGitRepo: () =>
    | ((directory: string) => Promise<boolean>)
    | undefined;
  readonly gitExecutable: () =>
    | ((signal: AbortSignal) => Promise<string>)
    | undefined;
  readonly dispatcher: () => Pick<CanopyDispatcher, 'instruction'> | undefined;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
}

function unavailable(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    retry: { kind: 'never' },
  });
}

/** The checkouts, bound to one reset's handler context. */
export function createDaemonChatResetCheckouts(
  options: DaemonChatResetCheckoutsOptions,
): (context: CanopyHandlerContext) => ChatResetCheckouts {
  const manifests = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const listRepoEntries = createDaemonWorktreeRepoEntriesLister(options);

  return (context) => {
    const run: ResetGitRunner = async ({ cwd, args, env, input }) => {
      const select = options.gitExecutable();
      if (!select) throw unavailable('Git is not ready on this daemon.');
      const git = await select(context.signal);
      return new Promise((resolveRun, reject) => {
        const child = execFile(
          git,
          [...args],
          {
            cwd,
            env,
            signal: context.signal,
            maxBuffer: MAX_GIT_OUTPUT_BYTES,
            windowsHide: true,
          },
          (error, stdout) => {
            if (error) reject(new Error(error.message));
            else resolveRun(String(stdout).trim());
          },
        );
        child.stdin?.end(input);
      });
    };
    const trees: ResetTreeSnapshotOptions = {
      run,
      env: options.environment,
      platform: options.platform,
    };
    return {
      list: async ({ projectId, worktreeId }) => {
        // As the repo-entries lister: an unreadable manifest is an empty
        // multi-repo one, which refuses as having no repos.
        const type = await manifests
          .read(projectId)
          .then(
            (manifest) =>
              options.normalizer.normalizeWorkspaceConfig(manifest).config.type,
          )
          .catch(() => 'multi-repo' as const);
        if (type === 'cowork') return { kind: 'cowork', checkouts: [] };
        if (type === 'single-repo') {
          const hosts = options.gitHosts();
          if (!hosts) throw unavailable('Git is not ready on this daemon.');
          const checkout = await hosts.checkoutWrite.resolveCheckout(
            { workspaceId: projectId, worktreeId },
            context,
          );
          return { kind: 'single-repo', checkouts: [{ path: checkout.path }] };
        }
        const entries = await listRepoEntries(projectId, worktreeId);
        return {
          kind: 'multi-repo',
          checkouts: entries.map(({ repoId, repoName, repoPath }) => ({
            path: repoPath,
            repoId,
            repoName,
          })),
        };
      },
      captureTree: (checkout) => captureWorkingTreeSha(checkout.path, trees),
      diff: (checkout, fromTree, toTree) =>
        diffTreeObjects(checkout.path, fromTree, toTree, trees),
      restore: async ({ projectId, worktreeId }, checkout, ref) => {
        const dispatcher = options.dispatcher();
        if (!dispatcher)
          throw unavailable('The daemon runtime is not initialized.');
        const { traceparent, tracestate } = context.metadata;
        await dispatcher.instruction(
          'worker.git.checkout.snapshot.restore',
          {
            scope: {
              workspaceId: projectId,
              worktreeId,
              ...(checkout.repoId !== undefined && { repoId: checkout.repoId }),
            },
            treeSha: ref.startTree,
            ...(ref.startHeadCommitSha && {
              headCommitSha: ref.startHeadCommitSha,
            }),
          },
          {
            caller: {
              ...context.caller,
              grants: context.caller.grants.filter(
                (grant) => grant === WORKER_GIT_GRANTS.write,
              ),
            },
            metadata: {
              ...(traceparent !== undefined && { traceparent }),
              ...(tracestate !== undefined && { tracestate }),
            },
          },
        );
      },
    };
  };
}
