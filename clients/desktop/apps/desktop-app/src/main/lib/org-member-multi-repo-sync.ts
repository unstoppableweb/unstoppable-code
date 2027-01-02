import { basename } from 'node:path';
import { normalizeRemoteUrl } from './repo-url-matcher';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import type {
  DesktopOrgProjectCatalogSnapshot,
  OrgMultiRepoRepositoryCheckRequest,
  OrgMultiRepoRepositoryCheckResult,
  OrgMultiRepoRepositoryEligibility,
  WorkspaceApplySourceChangesRequest,
  WorkspaceConfigFile,
  WorkspaceRepoData,
} from '@canopy/desktop-shared/types';
import {
  orgOutsideRepositoriesText,
  orgRepositoriesSyncFailedText,
  orgRepositoryCheckFailedText,
  orgRepositoryRemoteUnreadableText,
} from '@canopy/desktop-shared/lib/org-multi-repo-copy';
import {
  resolveMultiRepoRepositories,
  type MultiRepoCheckout,
} from '@canopy/core-runtime/node/org-projects/folder-inspection-policy';

export type OrgMultiRepoRepositoriesUpdate =
  | 'updated'
  | 'repository-mismatch'
  | 'failed';

export type OrgMultiRepoSyncRefusal =
  | 'organization-catalog-unavailable'
  | 'organization-remote-unreadable'
  | 'organization-repository-outside'
  | 'organization-repository-mismatch'
  | 'organization-sync-failed';

export class OrgMultiRepoSyncRefusedError extends Error {
  constructor(
    readonly reason: OrgMultiRepoSyncRefusal,
    message: string,
  ) {
    super(message);
  }
}

export interface OrgMemberMultiRepoSyncDeps {
  readConfig(workspaceId: string): Promise<WorkspaceConfigFile>;
  readRemoteUrl(path: string): Promise<string | null>;
  catalog: {
    refresh(organizationId: string): Promise<DesktopOrgProjectCatalogSnapshot>;
  };
  organizationName(organizationId: string): string | null;
  updateRepositories(
    projectId: string,
    repositoryProjectIds: string[],
  ): Promise<OrgMultiRepoRepositoriesUpdate>;
  revert: {
    removeRepo(workspaceId: string, repoId: string): Promise<void>;
    restoreRepo(
      workspaceId: string,
      repo: WorkspaceRepoData,
      index: number,
    ): Promise<void>;
  };
}

export type OrgMultiRepoAddDecision = OrgMultiRepoRemoveDecision;

export interface OrgMultiRepoRemoveDecision {
  readonly organizationSynced: boolean;
}

export interface OrgMemberMultiRepoSync {
  checkRepositories(
    request: OrgMultiRepoRepositoryCheckRequest,
  ): Promise<OrgMultiRepoRepositoryCheckResult>;
  addRepo(
    workspaceId: string,
    repoPath: string,
    add: (decision: OrgMultiRepoAddDecision) => Promise<WorkspaceRepoData>,
  ): Promise<WorkspaceRepoData>;
  removeRepo(
    workspaceId: string,
    repoId: string,
    remove: (decision: OrgMultiRepoRemoveDecision) => Promise<void>,
  ): Promise<void>;
  applySourceChanges<T>(
    workspaceId: string,
    request: WorkspaceApplySourceChangesRequest,
    apply: () => Promise<T>,
  ): Promise<T>;
  checkSourceChanges(
    workspaceId: string,
    request: WorkspaceApplySourceChangesRequest,
  ): Promise<void>;
}

interface SourceChangesSync {
  readonly binding: OrganizationBinding;
  readonly before: string[];
  readonly after: string[];
}

interface OrganizationBinding {
  readonly organizationId: string;
  readonly projectId: string;
  readonly organizationName: string;
}

function heldRepositoryProjectIds(
  catalog: readonly OrgProjectSummary[],
  checkouts: readonly MultiRepoCheckout[],
): string[] {
  const ids = new Set<string>();
  for (const checkout of checkouts) {
    const resolution = resolveMultiRepoRepositories(catalog, [checkout]);
    if (resolution.ok)
      for (const id of resolution.repositoryProjectIds) ids.add(id);
  }
  return Array.from(ids);
}

export function createOrgMemberMultiRepoSync(
  deps: OrgMemberMultiRepoSyncDeps,
): OrgMemberMultiRepoSync {
  function bindingOf(config: WorkspaceConfigFile): OrganizationBinding | null {
    if (config.type !== 'multi-repo' || config.owner?.type !== 'organization')
      return null;
    const { organizationId, projectId } = config.owner;
    return {
      organizationId,
      projectId,
      organizationName:
        deps.organizationName(organizationId) ?? 'your organization',
    };
  }

  async function organizationCatalog(
    binding: Pick<OrganizationBinding, 'organizationId' | 'organizationName'>,
  ): Promise<OrgProjectSummary[]> {
    const snapshot = await deps.catalog
      .refresh(binding.organizationId)
      .catch((): null => null);
    if (snapshot === null || snapshot.stale || snapshot.error)
      throw new OrgMultiRepoSyncRefusedError(
        'organization-catalog-unavailable',
        orgRepositoryCheckFailedText(binding.organizationName),
      );
    const organizationId = binding.organizationId.toLowerCase();
    return snapshot.projects.filter(
      (row): boolean => row.organizationId?.toLowerCase() === organizationId,
    );
  }

  async function checkoutOf(
    name: string,
    path: string,
  ): Promise<MultiRepoCheckout | null> {
    let remoteUrl: string | null;
    try {
      remoteUrl = await deps.readRemoteUrl(path);
    } catch {
      throw new OrgMultiRepoSyncRefusedError(
        'organization-remote-unreadable',
        orgRepositoryRemoteUnreadableText(name),
      );
    }
    return remoteUrl === null ? null : { name, remoteUrl, root: false };
  }

  async function projectCheckouts(
    config: WorkspaceConfigFile,
    repos: readonly WorkspaceRepoData[],
  ): Promise<MultiRepoCheckout[]> {
    const checkouts: MultiRepoCheckout[] = [];
    const paths = [
      ...(config.sourceRepoPath
        ? [
            {
              name: basename(config.sourceRepoPath),
              path: config.sourceRepoPath,
            },
          ]
        : []),
      ...repos.map((repo) => ({ name: repo.name, path: repo.repoPath })),
    ];
    for (const { name, path } of paths) {
      const checkout = await checkoutOf(name, path);
      if (checkout !== null) checkouts.push(checkout);
    }
    return checkouts;
  }

  function repositoryProjectIds(
    catalog: readonly OrgProjectSummary[],
    checkouts: readonly MultiRepoCheckout[],
    binding: OrganizationBinding,
  ): string[] {
    const resolution = resolveMultiRepoRepositories(catalog, checkouts);
    if (resolution.ok) return [...resolution.repositoryProjectIds];
    if (resolution.reason === 'no-repositories') return [];
    throw new OrgMultiRepoSyncRefusedError(
      'organization-repository-outside',
      orgOutsideRepositoriesText(resolution.outside, binding.organizationName),
    );
  }

  async function push(
    binding: OrganizationBinding,
    ids: string[],
  ): Promise<OrgMultiRepoSyncRefusedError | null> {
    const outcome = await deps
      .updateRepositories(binding.projectId, ids)
      .catch((): OrgMultiRepoRepositoriesUpdate => 'failed');
    if (outcome === 'updated') return null;
    return outcome === 'repository-mismatch'
      ? new OrgMultiRepoSyncRefusedError(
          'organization-repository-mismatch',
          orgOutsideRepositoriesText([], binding.organizationName),
        )
      : new OrgMultiRepoSyncRefusedError(
          'organization-sync-failed',
          orgRepositoriesSyncFailedText(binding.organizationName),
        );
  }

  async function sourceChangesSync(
    workspaceId: string,
    request: WorkspaceApplySourceChangesRequest,
  ): Promise<SourceChangesSync | null> {
    const additions = request.repoAdds ?? [];
    if (additions.length === 0) return null;
    const config = await deps.readConfig(workspaceId);
    const binding = bindingOf(config);
    if (binding === null) return null;
    const candidates = additions.flatMap((addition): MultiRepoCheckout[] => {
      const remoteUrl = addition.remoteUrl.trim();
      return remoteUrl
        ? [{ name: addition.repoName, remoteUrl, root: false }]
        : [];
    });
    if (candidates.length === 0) return null;
    const catalog = await organizationCatalog(binding);
    const current = await projectCheckouts(config, config.repos);
    const knownRemotes = new Set(
      current.flatMap((checkout): string[] =>
        checkout.remoteUrl === null ? [] : [checkout.remoteUrl.trim()],
      ),
    );
    const knownIdentities = new Set(
      current.flatMap((checkout): string[] => {
        const identity =
          checkout.remoteUrl === null
            ? null
            : normalizeRemoteUrl(checkout.remoteUrl, true);
        return identity === null ? [] : [identity];
      }),
    );
    const gained = candidates.filter((candidate): boolean => {
      const identity =
        candidate.remoteUrl === null
          ? null
          : normalizeRemoteUrl(candidate.remoteUrl, true);
      return identity === null
        ? !knownRemotes.has(candidate.remoteUrl ?? '')
        : !knownIdentities.has(identity);
    });
    repositoryProjectIds(catalog, gained, binding);
    const gainedCheckouts = gained.filter((candidate): boolean =>
      additions.some(
        (addition) =>
          addition.repoPath !== undefined &&
          addition.repoName === candidate.name &&
          addition.remoteUrl.trim() === candidate.remoteUrl,
      ),
    );
    if (gainedCheckouts.length === 0) return null;
    return {
      binding,
      before: heldRepositoryProjectIds(catalog, current),
      after: heldRepositoryProjectIds(catalog, [
        ...current,
        ...gainedCheckouts,
      ]),
    };
  }

  function eligibilityOf(
    catalog: readonly OrgProjectSummary[],
    checkout: MultiRepoCheckout,
  ): OrgMultiRepoRepositoryEligibility {
    return resolveMultiRepoRepositories(catalog, [checkout]).ok
      ? 'eligible'
      : 'outside';
  }

  return {
    async checkRepositories(
      request,
    ): Promise<OrgMultiRepoRepositoryCheckResult> {
      const binding =
        request.organizationId !== undefined
          ? {
              organizationId: request.organizationId,
              organizationName:
                deps.organizationName(request.organizationId) ??
                'your organization',
            }
          : bindingOf(await deps.readConfig(request.workspaceId));
      if (binding === null) return { kind: 'not-organization' };
      const repositories: Record<string, OrgMultiRepoRepositoryEligibility> =
        {};
      const candidates: { key: string; checkout: MultiRepoCheckout }[] = [];
      for (const repoPath of request.repoPaths ?? []) {
        let checkout: MultiRepoCheckout | null;
        try {
          checkout = await checkoutOf(basename(repoPath), repoPath);
        } catch {
          continue;
        }
        if (checkout === null) repositories[repoPath] = 'neutral';
        else candidates.push({ key: repoPath, checkout });
      }
      for (const url of request.remoteUrls ?? []) {
        const remoteUrl = url.trim();
        if (remoteUrl) {
          candidates.push({
            key: url,
            checkout: { name: remoteUrl, remoteUrl, root: false },
          });
        } else repositories[url] = 'neutral';
      }
      if (candidates.length > 0) {
        let catalog: OrgProjectSummary[];
        try {
          catalog = await organizationCatalog(binding);
        } catch (error) {
          return {
            kind: 'failed',
            message:
              error instanceof Error
                ? error.message
                : orgRepositoryCheckFailedText(binding.organizationName),
          };
        }
        for (const { key, checkout } of candidates)
          repositories[key] = eligibilityOf(catalog, checkout);
      }
      return {
        kind: 'checked',
        organizationName: binding.organizationName,
        repositories,
      };
    },

    async addRepo(workspaceId, repoPath, add): Promise<WorkspaceRepoData> {
      const config = await deps.readConfig(workspaceId);
      const binding = bindingOf(config);
      const decision: OrgMultiRepoAddDecision = {
        organizationSynced: binding !== null,
      };
      if (binding === null) return add(decision);
      const candidate = await checkoutOf(basename(repoPath), repoPath);
      if (candidate === null) return add(decision);
      const catalog = await organizationCatalog(binding);
      repositoryProjectIds(catalog, [candidate], binding);
      const ids = heldRepositoryProjectIds(catalog, [
        ...(await projectCheckouts(config, config.repos)),
        candidate,
      ]);
      const repo = await add(decision);
      const failure = await push(binding, ids);
      if (failure !== null) {
        await deps.revert
          .removeRepo(workspaceId, repo.id)
          .catch((): void => {});
        throw failure;
      }
      return repo;
    },

    async removeRepo(workspaceId, repoId, remove): Promise<void> {
      const config = await deps.readConfig(workspaceId);
      const binding = bindingOf(config);
      const decision: OrgMultiRepoRemoveDecision = {
        organizationSynced: binding !== null,
      };
      const index = config.repos.findIndex((repo) => repo.id === repoId);
      const removed = config.repos[index];
      if (binding === null || removed === undefined) return remove(decision);
      const removedCheckout = await checkoutOf(
        removed.name,
        removed.repoPath,
      ).catch((): undefined => undefined);
      if (removedCheckout === null) return remove(decision);
      const remaining = await projectCheckouts(
        config,
        config.repos.filter((repo) => repo.id !== repoId),
      ).catch((): null => null);
      if (remaining === null) return remove(decision);
      const catalog = await organizationCatalog(binding);
      const ids = heldRepositoryProjectIds(catalog, remaining);
      await remove(decision);
      const failure = await push(binding, ids);
      if (failure !== null) {
        await deps.revert
          .restoreRepo(workspaceId, removed, index)
          .catch((): void => {});
        throw failure;
      }
    },

    async applySourceChanges<T>(
      workspaceId: string,
      request: WorkspaceApplySourceChangesRequest,
      apply: () => Promise<T>,
    ): Promise<T> {
      const sync = await sourceChangesSync(workspaceId, request);
      if (sync === null) return apply();
      const failure = await push(sync.binding, sync.after);
      if (failure !== null) throw failure;
      try {
        return await apply();
      } catch (error) {
        await push(sync.binding, sync.before);
        throw error;
      }
    },

    async checkSourceChanges(workspaceId, request): Promise<void> {
      if ((request.repoAdds ?? []).some((add) => add.repoPath !== undefined))
        throw new Error(
          'A change adding a repository by its folder updates the organization; use applySourceChanges',
        );
      await sourceChangesSync(workspaceId, request);
    },
  };
}
