import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { CoreOrgProjectFolderInspectResult } from '@canopy/protocol/canopy-core';
import type { OrgProjectSummary } from '@canopy/protocol/org-projects';
import { normalizeRemoteUrl } from '@canopy/protocol/repository-remote-url';
import { computeRelationships } from './relationships';

/* -------------------------------------------------------------------------- *
 * Pure move from apps/desktop-app/src/main/lib/{org-project-relationships,   *
 * org-member-multi-repo-repositories,org-member-folder-inspection}.ts        *
 * (no behaviour change; imports/exports and portable workspace type only).   *
 * -------------------------------------------------------------------------- */

type OrgMemberFolderInspection = CoreOrgProjectFolderInspectResult;

/** Portable subset of SidebarItem used by the pure folder inspector. */
export type FolderInspectionWorkspace =
  | {
      readonly id: string;
      readonly type: 'single-repo';
      readonly repoPath: string;
      readonly owner?: { readonly type: string } | undefined;
    }
  | {
      readonly id: string;
      readonly name: string;
      readonly type: 'multi-repo';
      readonly sourceRepoPath?: string | undefined;
      readonly temporary?: boolean | undefined;
      readonly repos: readonly {
        readonly name: string;
        readonly repoPath: string;
      }[];
      readonly owner?: { readonly type: string } | undefined;
    }
  | {
      readonly id: string;
      readonly type: 'cowork';
      readonly externalPath?: string | undefined;
      readonly owner?: { readonly type: string } | undefined;
    };

/**
 * A project whose repository a member's multi-repo project may gather
 * (CAN-3532), which is what the server accepts: an ACTIVE, usable,
 * organization-visible, single-repository local code project.
 */
export function holdsOrganizationRepository(
  project: OrgProjectSummary,
): boolean {
  return (
    project.state === 'ACTIVE' &&
    project.capabilities.use &&
    project.kind === 'CODE' &&
    project.location === 'LOCAL' &&
    project.purpose !== 'default-chats' &&
    project.visibility !== 'private' &&
    project.topology !== 'multi-repo' &&
    project.repository !== null
  );
}

/** One checkout of a multi-repo project, as Add project sees it (CAN-3546). */
export interface MultiRepoCheckout {
  /** Names the checkout when the organization does not hold its repository. */
  readonly name: string;
  readonly remoteUrl: string | null;
  /** The project's own root folder. Like any checkout without a remote, it is neutral (CAN-3544). */
  readonly root: boolean;
}

export type MultiRepoRepositoryResolution =
  | { readonly ok: true; readonly repositoryProjectIds: readonly string[] }
  /** No checkout has a remote: nothing could belong to the organization. */
  | { readonly ok: false; readonly reason: 'no-repositories' }
  | {
      readonly ok: false;
      readonly reason: 'outside-organization';
      /** The names of the checkouts no project of the organization holds. */
      readonly outside: readonly string[];
    };

/**
 * Strict eligibility for Add project and newly gained settings repositories:
 * each checkout's repository must be held by an ACTIVE, usable,
 * single-repository project of
 * the organization (provider identity when verified, otherwise one
 * unambiguous remote URL match). Pure: callers read the remotes and refresh
 * the catalog.
 */
export function resolveMultiRepoRepositories(
  catalog: readonly OrgProjectSummary[],
  checkouts: readonly MultiRepoCheckout[],
): MultiRepoRepositoryResolution {
  const repositoryProjectIds: string[] = [];
  const outside: string[] = [];
  for (const checkout of checkouts) {
    // A checkout without a remote holds no repository the organization could
    // hold, root or not, so it is neutral (CAN-3544).
    if (checkout.remoteUrl === null) continue;
    const [holder] = computeRelationships(catalog, [
      {
        id: 'multi-repo-checkout',
        type: 'single-repo',
        remoteUrl: checkout.remoteUrl,
      },
    ])
      .flatMap((relationship): OrgProjectSummary[] =>
        catalog.filter(
          (row): boolean =>
            row.id === relationship.projectId &&
            holdsOrganizationRepository(row),
        ),
      )
      .map((row): string => row.id)
      .sort((left, right): number => left.localeCompare(right));
    if (holder === undefined) {
      if (!outside.includes(checkout.name)) outside.push(checkout.name);
      continue;
    }
    if (!repositoryProjectIds.includes(holder))
      repositoryProjectIds.push(holder);
  }
  if (outside.length > 0)
    return { ok: false, reason: 'outside-organization', outside };
  if (repositoryProjectIds.length === 0)
    return { ok: false, reason: 'no-repositories' };
  return { ok: true, repositoryProjectIds };
}

/** A folder's git top level, or why it has none. */
export type GitTopLevelProbe =
  | { readonly kind: 'repository'; readonly topLevel: string }
  /** Git answered that the folder is not in a repository. */
  | { readonly kind: 'none' }
  /** Git could not be started or failed for another reason. */
  | { readonly kind: 'unknown' };

/** Whether a folder is its own git top level, as far as git could tell. */
export type FolderGitTopLevel = 'top-level' | 'not-top-level' | 'unknown';

export interface OrgMemberFolderInspectorDeps<
  TItem extends FolderInspectionWorkspace = FolderInspectionWorkspace,
> {
  realpath(path: string): Promise<string>;
  git: {
    topLevel(path: string): Promise<GitTopLevelProbe>;
    commonDir(path: string): Promise<string>;
    remoteUrl(path: string): Promise<string | null>;
  };
  manifest: {
    rejectUnsafe(path: string): Promise<void>;
    hasMultipleRepos(path: string): Promise<boolean>;
    /** The repositories a multi-repo project file lists. */
    repositories(
      path: string,
    ): Promise<readonly { readonly name: string; readonly url: string }[]>;
  };
  sidebar: {
    list(): Promise<TItem[]>;
    assertImportable(
      path: string,
      items: TItem[],
      options: { readonly allowInsideDataDir: boolean },
    ): Promise<void>;
  };
  catalog: {
    refresh(organizationId: string): Promise<{
      readonly projects: readonly OrgProjectSummary[];
      /** The refresh failed or fell back to a cached list. */
      readonly stale: boolean;
    }>;
  };
  dataDir: {
    /** The app data directory. */
    root(): string;
    /** The folder the app clones repositories into by default. */
    defaultCloneRoot(): string;
  };
}

export interface OrgMemberFolderInspectionOptions {
  readonly allowInsideDataDir?: boolean;
}

export interface OrgMemberFolderPlacementOptions extends OrgMemberFolderInspectionOptions {
  /** What the caller already read about the folder's git top level. */
  readonly gitTopLevel: FolderGitTopLevel;
}

export interface OrgMemberFolderInspector {
  inspect(
    organizationId: string,
    path: string,
    options?: OrgMemberFolderInspectionOptions,
  ): Promise<OrgMemberFolderInspection>;
  /**
   * Whether an organization's Existing folder could take this folder at all:
   * it is not an organization project already and overlaps no other project.
   * The same placement step `inspect` runs first, with no catalog read, so
   * the create-time nudge never offers an add `inspect` would refuse.
   */
  canPlace(
    path: string,
    options: OrgMemberFolderPlacementOptions,
  ): Promise<boolean>;
}

/** Where a folder sits among the device's projects. */
type FolderPlacement<TItem extends FolderInspectionWorkspace> =
  | {
      ok: false;
      reason: 'already-org-project' | 'overlaps-project' | 'app-data-folder';
    }
  | {
      ok: true;
      /** The Personal single-repo project this folder is, if any. */
      personalWorkspaceId?: string;
      /** The Personal multi-repo project whose root this folder is, if any. */
      personalMultiRepo?: Extract<TItem, { type: 'multi-repo' }>;
    };

/**
 * Setup stages a project in `<destination>/.canopy-setup-<journal id>` and
 * renames it into place once done, so a checkout under it is not yet a clone.
 */
const SETUP_STAGING_PREFIX = '.canopy-setup-';

/**
 * Whether `child` is `parent` or inside it, by whole path components. The
 * shared `isPathInside` treats a child named `..name` as outside, which the
 * app-clone exemption must not inherit.
 */
function isInsideOrEqual(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return (
    path === '' ||
    (!isAbsolute(path) && path !== '..' && !path.startsWith(`..${sep}`))
  );
}

function isStrictlyInside(parent: string, child: string): boolean {
  return relative(parent, child) !== '' && isInsideOrEqual(parent, child);
}

function isMultiRepoWorkspace<TItem extends FolderInspectionWorkspace>(
  item: TItem,
): item is Extract<TItem, { type: 'multi-repo' }> {
  return item.type === 'multi-repo';
}

export function createOrgMemberFolderInspector<
  TItem extends FolderInspectionWorkspace = FolderInspectionWorkspace,
>(deps: OrgMemberFolderInspectorDeps<TItem>): OrgMemberFolderInspector {
  function matchingProjects(
    catalog: readonly OrgProjectSummary[],
    remoteUrl: string,
  ): OrgProjectSummary[] {
    const matches: OrgProjectSummary[] = [];
    for (const project of catalog) {
      if (
        project.kind !== 'CODE' ||
        project.visibility !== 'organization' ||
        project.repository === null
      ) {
        continue;
      }
      const projectWithUse: OrgProjectSummary = {
        ...project,
        capabilities: { ...project.capabilities, use: true },
      };
      if (
        computeRelationships(
          [projectWithUse],
          [{ id: 'folder-inspection', type: 'single-repo', remoteUrl }],
        ).length > 0
      ) {
        matches.push(project);
      }
    }
    return matches;
  }

  /**
   * A multi-repo project is the organization's to take only when every
   * repository in it is one of the organization's projects (CAN-3546).
   */
  async function multiRepoInspection(
    organizationId: string,
    checkouts: readonly MultiRepoCheckout[],
    personalWorkspaceId: string | undefined,
  ): Promise<OrgMemberFolderInspection> {
    const snapshot = await deps.catalog.refresh(organizationId);
    // A catalog that could not be refreshed proves nothing either way.
    if (snapshot.stale) return { kind: 'refused', reason: 'unreadable' };
    const catalog = snapshot.projects.filter(
      (project): boolean =>
        project.organizationId?.toLowerCase() === organizationId.toLowerCase(),
    );
    const resolution = resolveMultiRepoRepositories(catalog, checkouts);
    if (!resolution.ok)
      return resolution.reason === 'outside-organization'
        ? {
            kind: 'refused',
            reason: 'outside-organization',
            repositories: [...resolution.outside],
          }
        : { kind: 'refused', reason: 'unreadable' };
    return {
      kind: 'multi-repo',
      repositoryCount: resolution.repositoryProjectIds.length,
      ...(personalWorkspaceId ? { personalWorkspaceId } : {}),
    };
  }

  function canonical(path: string): Promise<string> {
    return deps.realpath(path).catch(() => resolve(path));
  }

  /**
   * A repository the app cloned into its data folder (CAN-8418): the git top
   * folder of a checkout strictly inside the default clone folder, outside
   * any setup staging tree. Real paths throughout, so a link cannot stretch
   * the exemption over the rest of the data folder. Throws when git cannot
   * tell, which `inspect` reports as unreadable.
   */
  async function isAppCloneCheckout(
    path: string,
    gitTopLevel: () => Promise<FolderGitTopLevel>,
  ): Promise<boolean> {
    const dataDir = await canonical(deps.dataDir.root());
    const defaultRoot = deps.dataDir.defaultCloneRoot();
    const expectedDefaultRoot = join(
      dataDir,
      relative(deps.dataDir.root(), defaultRoot),
    );
    if (
      !isStrictlyInside(dataDir, expectedDefaultRoot) ||
      !isStrictlyInside(expectedDefaultRoot, path) ||
      relative(expectedDefaultRoot, path)
        .split(sep)
        .some((segment) => segment.startsWith(SETUP_STAGING_PREFIX)) ||
      // A default clone folder linked elsewhere into the data folder is not it.
      (await canonical(defaultRoot)) !== expectedDefaultRoot
    )
      return false;
    const verdict = await gitTopLevel();
    if (verdict === 'unknown') throw new Error('Git could not read the folder');
    return verdict === 'top-level';
  }

  /**
   * The placement step of the folder check: the Personal project the folder
   * already is, or why no organization could take it. `gitTopLevel` is read
   * only for a folder the app-clone exemption considers.
   */
  async function placeFolder(
    path: string,
    options: OrgMemberFolderInspectionOptions,
    gitTopLevel: () => Promise<FolderGitTopLevel>,
  ): Promise<FolderPlacement<TItem>> {
    const items = await deps.sidebar.list();
    let personalWorkspaceId: string | undefined;
    let personalMultiRepo: Extract<TItem, { type: 'multi-repo' }> | undefined;
    const remaining: TItem[] = [];
    const remainingRoots: string[] = [];
    for (const item of items) {
      const roots =
        item.type === 'single-repo'
          ? [item.repoPath]
          : item.type === 'multi-repo'
            ? [item.sourceRepoPath, ...item.repos.map((repo) => repo.repoPath)]
            : item.externalPath
              ? [item.externalPath]
              : [];
      const resolvedRoots = await Promise.all(
        roots
          .filter((root): root is string => typeof root === 'string')
          .map(async (root) => ({
            root,
            real: await deps.realpath(root).catch(() => null),
          })),
      );
      if (!resolvedRoots.some(({ real }) => real === path)) {
        remaining.push(item);
        for (const { root, real } of resolvedRoots)
          remainingRoots.push(real ?? resolve(root));
        continue;
      }
      if (item.owner?.type === 'organization') {
        return { ok: false, reason: 'already-org-project' };
      }
      // A Personal multi-repo project's own root folder (CAN-3546).
      if (
        isMultiRepoWorkspace(item) &&
        item.temporary !== true &&
        item.sourceRepoPath !== undefined &&
        (await deps.realpath(item.sourceRepoPath).catch(() => null)) === path
      ) {
        personalMultiRepo = item;
        continue;
      }
      if (item.type !== 'single-repo') {
        return { ok: false, reason: 'overlaps-project' };
      }
      personalWorkspaceId = item.id;
    }
    let allowInsideDataDir =
      options.allowInsideDataDir === true ||
      personalWorkspaceId !== undefined ||
      personalMultiRepo !== undefined;
    if (!allowInsideDataDir) {
      // With no projects the guard runs only its data-folder checks, so the
      // exemption below never refuses a folder the guard admits.
      const refused = await deps.sidebar
        .assertImportable(path, [], { allowInsideDataDir: false })
        .then(
          () => false,
          () => true,
        );
      if (refused) {
        if (!(await isAppCloneCheckout(path, gitTopLevel)))
          return { ok: false, reason: 'app-data-folder' };
        // The guard's own overlap check would miss a `..name` child here.
        if (
          remainingRoots.some(
            (root) =>
              isInsideOrEqual(root, path) || isInsideOrEqual(path, root),
          )
        )
          return { ok: false, reason: 'overlaps-project' };
        allowInsideDataDir = true;
      }
    }
    // The data-folder rule is settled above, so a refusal here is an overlap
    // with another project.
    try {
      await deps.sidebar.assertImportable(path, remaining, {
        allowInsideDataDir,
      });
    } catch {
      return { ok: false, reason: 'overlaps-project' };
    }
    return {
      ok: true,
      ...(personalWorkspaceId === undefined ? {} : { personalWorkspaceId }),
      ...(personalMultiRepo === undefined ? {} : { personalMultiRepo }),
    };
  }

  return {
    async inspect(
      organizationId,
      candidatePath,
      options = {},
    ): Promise<OrgMemberFolderInspection> {
      try {
        const path = await deps.realpath(candidatePath);
        const probe = await deps.git.topLevel(path);
        // Outside the exemption a failed probe reads as no repository, as
        // before CAN-8418, so a Mac without git keeps Cowork.
        const topLevel = probe.kind === 'repository' ? probe.topLevel : null;
        const placement = await placeFolder(
          path,
          options,
          async (): Promise<FolderGitTopLevel> =>
            probe.kind === 'unknown'
              ? 'unknown'
              : probe.kind === 'repository' &&
                  (await deps.realpath(probe.topLevel)) === path
                ? 'top-level'
                : 'not-top-level',
        );
        if (!placement.ok) return { kind: 'refused', reason: placement.reason };
        const { personalWorkspaceId, personalMultiRepo } = placement;
        if (personalMultiRepo !== undefined) {
          const checkouts: MultiRepoCheckout[] = [];
          for (const repo of personalMultiRepo.repos)
            checkouts.push({
              name: repo.name,
              remoteUrl: await deps.git.remoteUrl(repo.repoPath),
              root: false,
            });
          return await multiRepoInspection(
            organizationId,
            [
              {
                name: personalMultiRepo.name,
                remoteUrl: await deps.git.remoteUrl(path),
                root: true,
              },
              ...checkouts,
            ],
            personalMultiRepo.id,
          );
        }
        if (topLevel === null) return { kind: 'cowork' };
        const canonicalTopLevel = await deps.realpath(topLevel);
        if (canonicalTopLevel !== path) {
          return { kind: 'refused', reason: 'inside-repo' };
        }
        const commonDir = await deps.git.commonDir(path);
        const ownGitDir = await deps
          .realpath(join(path, '.git'))
          .catch(() => resolve(path, '.git'));
        if (resolve(commonDir) !== resolve(ownGitDir)) {
          return { kind: 'refused', reason: 'linked-worktree' };
        }
        await deps.manifest.rejectUnsafe(path);
        if (await deps.manifest.hasMultipleRepos(path)) {
          const repositories = await deps.manifest.repositories(path);
          return await multiRepoInspection(
            organizationId,
            [
              {
                name: basename(path),
                remoteUrl: await deps.git.remoteUrl(path),
                root: true,
              },
              ...repositories.map(
                (repository): MultiRepoCheckout => ({
                  name: repository.name,
                  remoteUrl: repository.url,
                  root: false,
                }),
              ),
            ],
            undefined,
          );
        }
        const remoteUrl = await deps.git.remoteUrl(path);
        const normalized =
          remoteUrl === null ? null : normalizeRemoteUrl(remoteUrl, true);
        const segments = normalized?.split('/') ?? [];
        const repository =
          segments.length === 3 && segments[0] === 'github.com'
            ? {
                host: 'github.com' as const,
                owner: segments[1] ?? '',
                name: segments[2] ?? '',
              }
            : null;
        let target: 'new' | { projectId: string; projectName: string } = 'new';
        if (repository && remoteUrl) {
          const catalog = (await deps.catalog.refresh(organizationId)).projects;
          const matches = matchingProjects(catalog, remoteUrl);
          if (matches.length > 1) {
            return { kind: 'refused', reason: 'ambiguous' };
          }
          const match = matches[0];
          if (match && !match.capabilities.use) {
            return { kind: 'refused', reason: 'no-access' };
          }
          if (match) {
            target = { projectId: match.id, projectName: match.name };
          }
        }
        return {
          kind: 'code',
          target,
          repository,
          ...(personalWorkspaceId ? { personalWorkspaceId } : {}),
        };
      } catch {
        return { kind: 'refused', reason: 'unreadable' };
      }
    },
    async canPlace(candidatePath, options): Promise<boolean> {
      try {
        return (
          await placeFolder(await deps.realpath(candidatePath), options, () =>
            Promise.resolve(options.gitTopLevel),
          )
        ).ok;
      } catch {
        return false;
      }
    },
  };
}
