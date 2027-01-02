import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyDispatcher,
  type CanopyHandlerContext,
} from '@canopy/core-runtime';
import {
  captureWorkingTreeSha,
  diffTreeObjects,
  isolatedResetGitEnv,
  type ChatResetCheckout,
  type ResetGitRunner,
  type ResetTreeSnapshotOptions,
} from '@canopy/core-runtime/node/chat/reset-to-point';
import { readGitHeadState } from '@canopy/core-runtime/node/git';
import type { GitCheckoutDirectories } from '@canopy/core-runtime/node/git/git-common-dir-key';
import {
  recordedSnapshotDirectories,
  type RecordedGitCheckoutTarget,
  type RecordedWorkerGitHosts,
} from '@canopy/core-runtime/node/git/recorded-worker-git-hosts';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { WORKER_GIT_GRANTS } from '@canopy/protocol/canopy-core';
import type { DaemonChatTurnDiffCheckouts } from './chat-turn-diffs';
import { createDaemonWorktreeRepoEntriesLister } from './worktree-repo-entries';

const MAX_GIT_OUTPUT_BYTES = 64 * 1024 * 1024;
const NO_HOOKS = [
  '-c',
  `core.hooksPath=${devNull}`,
  '-c',
  'core.fsmonitor=false',
];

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

const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null
    ? Reflect.get(error, 'code')
    : undefined;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

export function createDaemonChatResetCheckouts(
  options: DaemonChatResetCheckoutsOptions,
): (context: CanopyHandlerContext) => DaemonChatTurnDiffCheckouts {
  const manifests = createW5RecordImageReaders({
    root: () => join(options.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const listRepoEntries = createDaemonWorktreeRepoEntriesLister(options);

  const targets = new WeakMap<
    ChatResetCheckout,
    (context: CanopyHandlerContext) => Promise<RecordedGitCheckoutTarget>
  >();

  return (context) => {
    const spawnGit = async (
      cwd: string,
      args: readonly string[],
      env: Readonly<Record<string, string | undefined>>,
      input?: string,
    ): Promise<string> => {
      const select = options.gitExecutable();
      if (!select) throw unavailable('Git is not ready on this daemon.');
      const git = await select(context.signal);
      return new Promise((resolveRun, reject) => {
        const child = execFile(
          git,
          [...NO_HOOKS, ...args],
          {
            cwd,
            env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
            signal: context.signal,
            killSignal: 'SIGKILL',
            maxBuffer: MAX_GIT_OUTPUT_BYTES,
            windowsHide: true,
          },
          (error, stdout) => {
            if (error)
              reject(Object.assign(new Error(error.message), { cause: error }));
            else resolveRun(String(stdout).trim());
          },
        );
        child.stdin?.on('error', () => undefined);
        child.stdin?.end(input);
      });
    };
    const checked = new Map<
      ChatResetCheckout,
      Promise<GitCheckoutDirectories>
    >();
    const check = async (
      checkout: ChatResetCheckout,
    ): Promise<GitCheckoutDirectories> => {
      const target = await targets.get(checkout)?.(context);
      if (!target) throw unavailable('The checkout is not recorded.');
      const directories = await recordedSnapshotDirectories(target);
      await spawnGit(
        directories.workTree,
        ['rev-parse', '--git-dir'],
        isolatedResetGitEnv(options.environment),
      );
      return directories;
    };
    const directoriesOf = (
      checkout: ChatResetCheckout,
    ): Promise<GitCheckoutDirectories> => {
      const earlier = checked.get(checkout);
      if (earlier) return earlier;
      const checking = check(checkout);
      checked.set(checkout, checking);
      return checking;
    };
    const runIn =
      (checkout: ChatResetCheckout): ResetGitRunner =>
      async ({ args, env, input }) => {
        const { workTree, gitDir, commonDir } = await directoriesOf(checkout);
        return spawnGit(
          workTree,
          args,
          {
            ...env,
            GIT_DIR: gitDir,
            GIT_COMMON_DIR: commonDir,
            GIT_WORK_TREE: workTree,
          },
          input,
        );
      };
    const treesOf = (
      checkout: ChatResetCheckout,
    ): ResetTreeSnapshotOptions => ({
      run: runIn(checkout),
      env: options.environment,
      platform: options.platform,
    });
    const commitOf = async (
      checkout: ChatResetCheckout,
      ref: 'HEAD' | 'MERGE_AUTOSTASH',
    ): Promise<string | undefined> => {
      try {
        return await runIn(checkout)({
          cwd: checkout.path,
          args: ['rev-parse', '--verify', '--quiet', '--end-of-options', ref],
          env: isolatedResetGitEnv(options.environment),
        });
      } catch (error) {
        const cause: unknown =
          error instanceof Error ? Reflect.get(error, 'cause') : undefined;
        if (errorCode(cause) === 1) return undefined;
        throw error;
      }
    };
    return {
      list: async ({ projectId, worktreeId }) => {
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
          const listed = { path: checkout.path };
          targets.set(listed, () => Promise.resolve(checkout));
          return { kind: 'single-repo', checkouts: [listed] };
        }
        const entries = await listRepoEntries(projectId, worktreeId);
        return {
          kind: 'multi-repo',
          checkouts: entries.map(({ repoId, repoName, repoPath }) => {
            const listed = { path: repoPath, repoId, repoName };
            targets.set(listed, async (readContext) => {
              const hosts = options.gitHosts();
              if (!hosts) throw unavailable('Git is not ready on this daemon.');
              const target = await hosts.checkoutWrite.resolveCheckout(
                { workspaceId: projectId, worktreeId, repoId },
                readContext,
              );
              if (target.path !== repoPath)
                throw unavailable('The checkout changed.');
              return target;
            });
            return listed;
          }),
        };
      },
      captureTree: (checkout) =>
        captureWorkingTreeSha(checkout.path, treesOf(checkout)),
      headCommit: async (checkout) => {
        const { workTree, gitDir, commonDir } = await directoriesOf(checkout);
        const [refTable, ...setAside] = await Promise.all([
          exists(join(commonDir, 'reftable')),
          exists(join(gitDir, 'MERGE_AUTOSTASH')),
          exists(join(gitDir, 'rebase-merge', 'autostash')),
          exists(join(gitDir, 'rebase-apply', 'autostash')),
        ]);
        if (
          setAside.includes(true) ||
          (refTable && (await commitOf(checkout, 'MERGE_AUTOSTASH')))
        )
          throw unavailable('Git has set aside uncommitted changes.');
        const head = await commitOf(checkout, 'HEAD');
        if (
          head === undefined &&
          !(await readGitHeadState(workTree)).headUnborn
        )
          throw unavailable('The current commit could not be read.');
        return head;
      },
      identity: async (checkout) => {
        const { workTree, gitDir, commonDir } = await directoriesOf(checkout);
        const places = await Promise.all(
          [workTree, gitDir, commonDir].map(async (path) => {
            const { dev, ino } = await stat(path, { bigint: true });
            return [path, String(dev), String(ino)];
          }),
        );
        return JSON.stringify(places);
      },
      diff: (checkout, fromTree, toTree) =>
        diffTreeObjects(checkout.path, fromTree, toTree, treesOf(checkout)),
      restore: async ({ projectId, worktreeId }, checkout, ref) => {
        await Promise.all(checked.values());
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
