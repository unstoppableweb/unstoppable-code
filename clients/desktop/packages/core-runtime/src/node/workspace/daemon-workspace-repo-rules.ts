import { lstat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import {
  CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
  CORE_WORKSPACE_REPO_RULES_QUERIES,
  type CanopyCallerDescriptor,
  type CoreWorkspaceRepoRulesComposeParams,
} from '@canopy/protocol/canopy-core';
import type { RepoRulesScanRequest } from '@canopy/protocol/repo-rules';
import { SINGLE_REPO_USAGE_REPO_ID } from '@canopy/protocol/github-pr-state';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  defineRuntimeModule,
  type RuntimeModule,
} from '../../kernel/runtime-profile-graph';
import type { GitRepositoryReader } from '../git/repository-reads';
import { validateId } from '../identifiers';
import type { PlatformOperatingSystem } from '../../platform/platform-services';
import { readNodeW5File } from '../w5/file-store';
import { worktreeCheckoutNameOfRow } from '../w5/worktree-storage-keys';
import {
  presentMemberCheckoutDirName,
  readRecordedCheckouts,
  type ConfiguredMember,
} from './member-checkouts';
import { readWorkspaceManifest, readWorktreeList } from './read-formats';
import {
  RepoRulesCheckoutsUnreadableError,
  RepoRulesPolicy,
  type RepoRuleCheckout,
} from './repo-rules';
import {
  createRepoRulesCheckoutReader,
  readTrackedPaths,
} from './repo-rules-reader';
import {
  RepoRulesStateStore,
  repoRulesStoreErrorCode,
} from './repo-rules-store';
import {
  createCoreWorkspaceRepoRulesHandlers,
  DAEMON_WORKSPACE_REPO_RULES_PEER_GRANT,
  type CoreWorkspaceRepoRulesBinding,
} from './workspace-repo-rules';
import { worktreeCheckoutRootOfManifest } from './worktree-checkout-location';

export {
  DAEMON_WORKSPACE_REPO_RULES_CALLER_GRANTS,
  DAEMON_WORKSPACE_REPO_RULES_PEER_GRANT,
  DAEMON_WORKSPACE_REPO_RULES_PEER_GRANTS,
} from './workspace-repo-rules';

const MAX_SCAN_REPOS = 31;
const UNTRACKED_LISTING_TIMEOUT_MS = 5_000;

const UNAVAILABLE = 'The code workspace is unavailable.';

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function isDaemonRepoRulesLocalCaller(
  caller: Pick<CanopyCallerDescriptor, 'interfaceKind' | 'grants'>,
): boolean {
  return (
    caller.interfaceKind === 'desktop' &&
    caller.grants.includes(DAEMON_WORKSPACE_REPO_RULES_PEER_GRANT)
  );
}

export interface DaemonRepoRuleCheckoutResolverOptions {
  readonly dataRoot: string;
  readonly exists?: (path: string) => Promise<boolean>;
}

export interface DaemonRepoRuleSessionCheckouts {
  readonly repos: RepoRuleCheckout[];
  readonly cwd: string | undefined;
}

export function createDaemonRepoRuleSessionResolver(
  options: DaemonRepoRuleCheckoutResolverOptions,
): (
  request: RepoRulesScanRequest & { readonly selectedRepoId?: string },
) => Promise<DaemonRepoRuleSessionCheckouts> {
  const exists =
    options.exists ??
    ((path: string): Promise<boolean> =>
      lstat(path).then(
        () => true,
        () => false,
      ));
  const workspaces = join(options.dataRoot, 'workspaces');
  return async (request) => {
    validateId(request.workspaceId, 'workspaceId');
    if (request.worktreeId) validateId(request.worktreeId, 'worktreeId');
    const base = join(workspaces, request.workspaceId);
    const manifest = readWorkspaceManifest(
      await readNodeW5File(join(base, 'workspace.json')),
    );
    if (manifest.authority === 'unreadable')
      throw new RepoRulesCheckoutsUnreadableError();
    if (manifest.authority !== 'ok') throw new Error(UNAVAILABLE);
    const config = manifest.document;
    const type =
      config.type === undefined
        ? typeof config.repoPath === 'string'
          ? 'single-repo'
          : 'multi-repo'
        : config.type;
    if (type !== 'single-repo' && type !== 'multi-repo')
      throw new Error(UNAVAILABLE);
    const configured: ConfiguredMember[] = [];
    if (config.repos !== undefined) {
      if (!Array.isArray(config.repos)) throw new Error(UNAVAILABLE);
      for (const repo of config.repos) {
        if (!record(repo) || typeof repo.id !== 'string')
          throw new Error(UNAVAILABLE);
        configured.push({
          id: repo.id,
          repoPath: nonEmpty(repo.repoPath) ?? null,
        });
      }
    }
    let worktree: { dir: string; creation: unknown } | undefined;
    if (request.worktreeId) {
      const list = readWorktreeList(
        await readNodeW5File(join(base, 'worktrees.json')),
        request.workspaceId,
      );
      const row =
        list.authority === 'ok'
          ? list.worktrees.find(({ uuid }) => uuid === request.worktreeId)
          : undefined;
      if (!row)
        throw new Error(
          'The checkout is unavailable. Select another checkout and scan again.',
        );
      worktree = {
        dir: join(
          base,
          worktreeCheckoutRootOfManifest(config),
          worktreeCheckoutNameOfRow(row),
        ),
        creation: row.creation,
      };
    }
    if (configured.length > MAX_SCAN_REPOS)
      throw new Error('This workspace exceeds the repository scan limit.');
    const recorded = worktree && readRecordedCheckouts(worktree.creation);
    const memberDir = (dir: string, repoId: string): Promise<string> =>
      presentMemberCheckoutDirName(configured, repoId, recorded, (dirName) =>
        exists(join(dir, 'repos', dirName)),
      ).then((dirName) => join(dir, 'repos', dirName));
    const selected = request.selectedRepoId;
    if (selected !== undefined) validateId(selected, 'selectedRepoId');
    const cwd =
      worktree === undefined
        ? undefined
        : selected !== undefined && selected !== WORKSPACE_ROOT_REPO_ID
          ? await memberDir(worktree.dir, selected)
          : worktree.dir;
    if (type === 'single-repo') {
      const root = worktree?.dir ?? nonEmpty(config.repoPath);
      if (!root) throw new Error('The repository is unavailable.');
      return {
        repos: [{ repoId: SINGLE_REPO_USAGE_REPO_ID, root, prefix: '' }],
        cwd,
      };
    }
    const repos: RepoRuleCheckout[] = [];
    const source = nonEmpty(config.sourceRepoPath);
    if (source)
      repos.push({
        repoId: WORKSPACE_ROOT_REPO_ID,
        root: worktree?.dir ?? source,
        prefix: '',
      });
    if (!worktree) {
      for (const repo of configured) {
        validateId(repo.id, 'repoId');
        if (repo.repoPath === null) throw new Error(UNAVAILABLE);
        repos.push({ repoId: repo.id, root: repo.repoPath, prefix: repo.id });
      }
      return { repos, cwd };
    }
    const reposDir = resolve(join(worktree.dir, 'repos'));
    const configuredIds = new Set(configured.map(({ id }) => id));
    const folders = new Set<string>();
    for (const repo of configured) {
      validateId(repo.id, 'repoId');
      const root = await memberDir(worktree.dir, repo.id);
      const folder =
        dirname(resolve(root)) === reposDir ? basename(root) : repo.id;
      if (folders.has(folder)) continue;
      folders.add(folder);
      repos.push({
        repoId: configuredIds.has(folder) ? folder : repo.id,
        root,
        prefix: `repos/${folder}`,
      });
    }
    return { repos, cwd };
  };
}

export interface DaemonWorkspaceRepoRulesHostOptions {
  readonly dataRoot: string;
  readonly git: Pick<GitRepositoryReader, 'read'>;
  readonly flush: (directoryPath: string) => Promise<unknown>;
  readonly os: PlatformOperatingSystem;
  readonly now?: () => number;
}

export function createDaemonWorkspaceRepoRulesBinding(
  options: DaemonWorkspaceRepoRulesHostOptions,
): CoreWorkspaceRepoRulesBinding {
  const { dataRoot, git } = options;
  const store = new RepoRulesStateStore({
    pathFor: (workspaceId): string =>
      join(dataRoot, 'workspaces', workspaceId, 'repo-rules.json'),
    writer: 'daemon',
    dataRoot: (): string => dataRoot,
    flush: options.flush,
    platform: options.os,
  });
  const worker = createRepoRulesCheckoutReader(
    {
      tracked: readTrackedPaths,
      untracked: async (root): Promise<string[]> =>
        (
          await git.read({ kind: 'untracked-files' }, root, {
            signal: AbortSignal.timeout(UNTRACKED_LISTING_TIMEOUT_MS),
            environment: undefined,
          })
        )
          .split('\0')
          .filter(Boolean),
    },
    options.os,
  );
  const resolveSession = createDaemonRepoRuleSessionResolver({ dataRoot });
  const policy = new RepoRulesPolicy({
    store,
    resolve: async (request): Promise<RepoRuleCheckout[]> =>
      (await resolveSession(request)).repos,
    worker,
    ...(options.now && { now: options.now }),
  });
  return {
    policy,
    errorCode: repoRulesStoreErrorCode,
    compose: (params) => composeSession(policy, resolveSession, params),
    presence: (params) => policy.presence(params),
  };
}

async function composeSession(
  policy: RepoRulesPolicy,
  resolveSession: ReturnType<typeof createDaemonRepoRuleSessionResolver>,
  params: CoreWorkspaceRepoRulesComposeParams,
): Promise<string> {
  return policy.compose(
    params.workspaceId,
    async (): Promise<RepoRuleCheckout[]> => {
      const { repos, cwd } = await resolveSession(params);
      if (cwd === undefined) throw new Error(UNAVAILABLE);
      return repos.map((repo) => ({
        ...repo,
        prefix: relative(cwd, repo.root).split(sep).join('/'),
      }));
    },
  );
}

export function createCoreWorkspaceRepoRulesHost(
  options: DaemonWorkspaceRepoRulesHostOptions,
): {
  readonly module: RuntimeModule;
  readonly compose: CoreWorkspaceRepoRulesBinding['compose'];
} {
  let binding: CoreWorkspaceRepoRulesBinding | undefined;
  const bound = (): CoreWorkspaceRepoRulesBinding =>
    (binding ??= createDaemonWorkspaceRepoRulesBinding(options));
  const { queries, instructions } = createCoreWorkspaceRepoRulesHandlers(
    { load: () => Promise.resolve(bound()) },
    { isLocalCaller: isDaemonRepoRulesLocalCaller },
  );
  const module = defineRuntimeModule({
    name: 'core.workspace.repoRules',
    plane: 'core',
    definitions: {
      queries: CORE_WORKSPACE_REPO_RULES_QUERIES,
      instructions: CORE_WORKSPACE_REPO_RULES_INSTRUCTIONS,
      streams: {},
    },
    handlers: { queries, instructions, streams: {} },
  });
  return { module, compose: (params) => bound().compose(params) };
}

export function createCoreWorkspaceRepoRulesModule(
  options: DaemonWorkspaceRepoRulesHostOptions,
): RuntimeModule {
  return createCoreWorkspaceRepoRulesHost(options).module;
}
