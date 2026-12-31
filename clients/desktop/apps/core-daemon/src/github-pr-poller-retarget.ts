import type { GitRepositoryRead } from '@canopy/core-runtime/node/git/repository-reads';
import {
  GIT_CONVENTIONAL_DEFAULT_BRANCHES,
  selectGitDefaultBranch,
  type GitRepositoryWritePort,
} from '@canopy/core-runtime/node/git';
import { githubRepositoryOfRemote } from '@canopy/core-runtime/node/github/daemon-pull-request-host';
import { planMergedBaseRetarget } from '@canopy/core-runtime/node/github/pr-poller-records';
import {
  createPrPollerRetarget,
  type PrPollerRetargetProject,
} from '@canopy/core-runtime/node/github/pr-poller-retarget';
import { assertStands } from '@canopy/core-runtime/node/github/pr-poller-guard';
import type { W5DaemonMetadataBinding } from '@canopy/core-runtime/node/w5/workspace-metadata/daemon-binding';
import type { WorkspaceConfigNormalizer } from '@canopy/core-runtime/node/workspace/workspace-config-normalizer';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import type { DaemonPrPollerHost } from './github-pr-poller';
import { isDirectory } from './github-worktree-status';

const GIT_READ_TIMEOUT_MS = 30_000;
const BASE_REF_FETCH_TIMEOUT_MS = 30_000;

export type DaemonPrPollerRecords = Pick<
  W5DaemonMetadataBinding,
  | 'index'
  | 'readManifest'
  | 'retry'
  | 'pullRequestRows'
  | 'bindOrganizationSourceHooks'
>;

export interface DaemonPrPollerRetargetOptions {
  readonly records: () => DaemonPrPollerRecords;
  readonly normalizer: Pick<
    WorkspaceConfigNormalizer,
    'normalizeWorkspaceConfig'
  >;
  readonly readGit: (
    read: GitRepositoryRead,
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<string>;
  readonly readOriginUrl: (
    repoPath: string,
    signal: AbortSignal,
  ) => Promise<string | null>;
  readonly writeGit: () => GitRepositoryWritePort | undefined;
  readonly warn: (message: string, error: unknown) => void;
  readonly now?: () => number;
}

export function createDaemonPrPollerRetarget(
  options: DaemonPrPollerRetargetOptions,
): DaemonPrPollerHost['retargetDependents'] {
  const { normalizer, readGit, warn } = options;

  async function listProjects(): Promise<{
    readonly projects: readonly PrPollerRetargetProject[];
    readonly failures: readonly unknown[];
  }> {
    const records = options.records();
    const index = await records.index.read();
    if (index.authority === 'absent') return { projects: [], failures: [] };
    if (index.authority === 'unreadable')
      throw new Error('The project list could not be read.');
    const projects: PrPollerRetargetProject[] = [];
    const failures: unknown[] =
      index.authority === 'ok'
        ? []
        : [new Error('A project in the list could not be read.')];
    for (const { id } of index.entries) {
      if (isBotProjectId(id)) continue;
      const manifest = await records.readManifest(id);
      if (manifest.authority === 'absent') continue;
      if (manifest.authority !== 'ok') {
        failures.push(new Error('A project settings file could not be read.'));
        continue;
      }
      const { config } = normalizer.normalizeWorkspaceConfig(manifest);
      if (config.type === 'cowork') continue;
      if (config.type !== 'multi-repo') {
        if (config.repoPath)
          projects.push({
            id,
            repositories: [{ repoId: null, repoPath: config.repoPath }],
          });
        continue;
      }
      projects.push({
        id,
        repositories: [
          ...(config.sourceRepoPath
            ? [
                {
                  repoId: WORKSPACE_ROOT_REPO_ID,
                  repoPath: config.sourceRepoPath,
                },
              ]
            : []),
          ...config.repos.map(({ id: repoId, repoPath }) => ({
            repoId,
            repoPath,
          })),
        ],
      });
    }
    return { projects, failures };
  }

  const read = (kind: GitRepositoryRead, repoPath: string): Promise<string> =>
    readGit(kind, repoPath, AbortSignal.timeout(GIT_READ_TIMEOUT_MS));

  async function defaultBranch(repoPath: string): Promise<string | null> {
    const selection = await selectGitDefaultBranch(
      {
        readHint: () => Promise.resolve(null),
        readRemoteHead: async () =>
          (await read({ kind: 'remote-head', silent: true }, repoPath)).match(
            /^ref: refs\/heads\/([^\t\r\n]+)\tHEAD\r?$/m,
          )?.[1] ?? null,
        readLocalOriginHead: async () =>
          (await read({ kind: 'origin-head' }, repoPath))
            .replace(/\r?\n$/, '')
            .replace('refs/remotes/origin/', '') || null,
        readConventional: async () => {
          for (const branch of GIT_CONVENTIONAL_DEFAULT_BRANCHES) {
            const found = await read(
              { kind: 'origin-branch', branch },
              repoPath,
            ).then(
              () => true,
              () => false,
            );
            if (found) return branch;
          }
          return null;
        },
      },
      { now: (options.now ?? Date.now)() },
    );
    return selection.defaultBranch;
  }

  async function refreshBaseRef(repoPath: string): Promise<void> {
    try {
      const output = await options
        .writeGit()
        ?.run(
          { kind: 'fetch-origin-bounded', askpass: 'off' },
          repoPath,
          undefined,
          AbortSignal.timeout(BASE_REF_FETCH_TIMEOUT_MS),
        );
      if (!output || output.exitCode !== 0)
        throw new Error('Git did not fetch the new base branch.');
    } catch (error) {
      warn(
        '[github-poller] could not refresh the base branch of a repository',
        error,
      );
    }
  }

  return createPrPollerRetarget({
    listProjects,
    repositoryFullName: async (repoPath) => {
      if (!(await isDirectory(repoPath))) return null;
      const url = await options.readOriginUrl(
        repoPath,
        AbortSignal.timeout(GIT_READ_TIMEOUT_MS),
      );
      const remote = url ? githubRepositoryOfRemote(url) : null;
      return remote ? `${remote.owner}/${remote.repo}` : null;
    },
    defaultBranch,
    retargetProject: (projectId, retarget, stands) => {
      const { retry, pullRequestRows } = options.records();
      return retry.run('w5.worktree.retargetMergedBase', () =>
        pullRequestRows.updateList(
          projectId,
          'w5.worktree.retargetMergedBase',
          (current) => {
            const { rows, updates } = planMergedBaseRetarget(current, retarget);
            return {
              rows: updates.length > 0 ? rows : null,
              result: updates,
            };
          },
          { beforeWrite: () => assertStands(stands) },
        ),
      );
    },
    refreshBaseRefs: (repoPaths) => {
      for (const repoPath of repoPaths) void refreshBaseRef(repoPath);
    },
  });
}
