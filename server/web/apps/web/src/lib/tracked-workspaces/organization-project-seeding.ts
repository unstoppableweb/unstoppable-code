import {
  GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
  listInstallationRepositories,
  type GitHubInstallationRepository,
  type GitHubInstallationRepositoryPage,
} from '@/lib/github/app-client';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import { requireActiveGitHubConnection } from '@/lib/teams/github-connection-service';
import { mapGitHubError } from '@/lib/teams/github-repository-picker-service';
import type { Prisma } from '../../../generated/client';
import {
  TrackedWorkspaceServiceError,
  trackedWorkspaceNotFound,
} from './errors';
import {
  isOrganizationRepositoryHidden,
  loadHiddenRepositoryIds,
} from './organization-seeding-store';
import { runSerializableWrite } from './serializable';
import {
  createOrganizationProjectIfAbsent,
  NO_EXPLICIT_GRANTS,
  writeAudit,
  type OrganizationProjectRepositoryMetadata,
} from './tracked-workspace-mutations';

/**
 * GitHub App seeding of organization projects (CAN-3412, slice of CAN-3387).
 *
 * One reusable pass: list every repository the organization's GitHub App
 * installation can access, skip the ones an administrator hid and the ones
 * that already have an organization project, and create the rest through the
 * same creation path administrators use, marked `SEEDED` and with the
 * organization-wide ("everyone") grant. Linking the app (CAN-3412), the
 * scheduled refresh (CAN-3413), and the admin "Refresh from GitHub" button
 * (CAN-3414) all call {@link seedOrganizationProjects}.
 *
 * It is a system action: it takes the internal organization id, performs no
 * membership check, and records no acting user. It does NOT evaluate the
 * `canopy-shared-org-projects-enabled` rollout flag, because that flag is
 * evaluated for a user and a scheduled run has none; every caller gates on it
 * first. It re-checks the organization and its ACTIVE GitHub connection
 * itself.
 *
 * {@link seedOrganizationProjects} only ever adds projects.
 * {@link refreshOrganizationProjects} (the scheduled refresh, CAN-3413) runs
 * the same pass and then reconciles access: it hides (archives, never
 * deletes) a seeded project whose repository the app can no longer access,
 * and restores one it hid itself once access returns. It changes nothing
 * unless the listing is provably complete.
 */

export type OrganizationProjectSeedingTrigger =
  | 'github-connect'
  | 'scheduled-refresh'
  | 'admin-refresh'
  /** A member opened the desktop Add project dialog (CAN-3489). */
  | 'member-refresh';

export interface SeedOrganizationProjectsResult {
  /** New seeded projects. */
  added: number;
  /** Repositories an administrator hid from seeding. */
  skippedHidden: number;
  /** Repositories that already have an organization project. */
  skippedExisting: number;
  /** Repositories whose project could not be written; the next run retries them. */
  failed: number;
}

/** One page of the installation's repositories (GitHub's 1-based `page`). */
export type InstallationRepositoryPageLoader = (
  installationId: number,
  page: number,
) => Promise<GitHubInstallationRepositoryPage>;

export interface SeedOrganizationProjectsOptions {
  trigger: OrganizationProjectSeedingTrigger;
  /** Test seam; defaults to the GitHub App installation repositories API. */
  loadRepositoryPage?: InstallationRepositoryPageLoader;
}

/**
 * Safety bound on pages per run (100 repositories each). It only stops a
 * misbehaving `Link` header from looping; no real installation comes close.
 */
const MAX_REPOSITORY_PAGES = 1000;

const log = loggerFor('organization-project-seeding');

const loadInstallationRepositoryPage: InstallationRepositoryPageLoader = (
  installationId,
  page,
) =>
  listInstallationRepositories(installationId, {
    page,
    perPage: GITHUB_INSTALLATION_REPOSITORIES_MAX_PER_PAGE,
  });

interface AccessibleRepositories {
  repositories: GitHubInstallationRepository[];
  /**
   * True only when every page was read and GitHub's `total_count` matches the
   * distinct repositories listed. A dropped malformed row, a repository that
   * shifted between pages, a missing count, or the page limit all leave it
   * false, and then nothing is hidden or restored.
   */
  complete: boolean;
}

/**
 * Every repository the installation can access, following pagination and
 * dropping repeats (a repository can move between pages while listing). Any
 * GitHub failure fails the whole listing, so a partial list never seeds.
 */
async function listAccessibleRepositories(
  installationId: number,
  loadPage: InstallationRepositoryPageLoader,
): Promise<AccessibleRepositories> {
  const repositories = new Map<number, GitHubInstallationRepository>();
  let page: number | null = 1;
  let fetched = 0;
  let totalCount: number | null = null;
  while (page !== null && fetched < MAX_REPOSITORY_PAGES) {
    let result: GitHubInstallationRepositoryPage;
    try {
      result = await loadPage(installationId, page);
    } catch (error) {
      throw mapGitHubError(error);
    }
    fetched += 1;
    totalCount = result.totalCount ?? null;
    for (const repository of result.repositories) {
      if (!repositories.has(repository.id)) {
        repositories.set(repository.id, repository);
      }
    }
    // Only move forward, so a bad `Link` header cannot loop.
    page =
      result.nextPage !== null && result.nextPage > page
        ? result.nextPage
        : null;
  }
  if (page !== null) {
    log.warn('Stopped listing GitHub repositories at the page limit', {
      pages: fetched,
    });
  }
  return {
    repositories: [...repositories.values()],
    complete: page === null && totalCount === repositories.size,
  };
}

/**
 * Provider ids that already have a live organization project. A member's
 * private project (CAN-3532) holds copies of organization repositories, not
 * the organization's project for them, so it does not count.
 */
async function loadExistingRepositoryIds(
  organizationId: number,
  providerRepoIds: string[],
): Promise<Set<string>> {
  if (providerRepoIds.length === 0) {
    return new Set();
  }
  const rows = await prisma.trackedWorkspaceRepository.findMany({
    where: {
      provider: 'GITHUB',
      providerRepoId: { in: providerRepoIds },
      trackedWorkspace: {
        ownerOrganizationId: organizationId,
        visibility: 'ORGANIZATION',
        topology: 'SINGLE_REPO',
        state: { not: 'DELETED' },
      },
    },
    select: { providerRepoId: true },
  });
  return new Set(
    rows.flatMap((row) =>
      row.providerRepoId === null ? [] : [row.providerRepoId],
    ),
  );
}

/** The stored description column's width; GitHub's own limit is lower. */
const DESCRIPTION_MAX_LENGTH = 1024;

/**
 * The display metadata a project repository stores for what GitHub listed
 * (CAN-3489). Visibility falls back to GitHub's `private` flag when the
 * listing has no `visibility` field.
 */
function repositoryMetadata(
  repository: GitHubInstallationRepository,
): OrganizationProjectRepositoryMetadata {
  return {
    description:
      repository.description?.slice(0, DESCRIPTION_MAX_LENGTH) ?? null,
    visibility:
      repository.visibility ?? (repository.private ? 'PRIVATE' : 'PUBLIC'),
    providerUpdatedAt:
      typeof repository.updatedAt === 'string'
        ? new Date(repository.updatedAt)
        : null,
  };
}

/**
 * Copy GitHub's description, visibility, and last update onto every live
 * project repository of the organization that the listing covers, hand-made
 * projects included, writing only rows that changed. A field GitHub did not
 * send is left as stored. Display data only: it is not a definition change,
 * so it bumps no revision and records no audit event. Returns how many rows
 * changed.
 */
async function syncRepositoryMetadata(
  organizationId: number,
  repositories: GitHubInstallationRepository[],
): Promise<number> {
  if (repositories.length === 0) {
    return 0;
  }
  const listed = new Map(
    repositories.map((repository) => [String(repository.id), repository]),
  );
  const rows = await prisma.trackedWorkspaceRepository.findMany({
    where: {
      provider: 'GITHUB',
      providerRepoId: { in: [...listed.keys()] },
      trackedWorkspace: {
        ownerOrganizationId: organizationId,
        state: { not: 'DELETED' },
      },
    },
    select: {
      id: true,
      providerRepoId: true,
      description: true,
      visibility: true,
      providerUpdatedAt: true,
    },
  });
  let updated = 0;
  for (const row of rows) {
    const repository =
      row.providerRepoId === null ? undefined : listed.get(row.providerRepoId);
    if (repository === undefined) continue;
    const next = repositoryMetadata(repository);
    const data: Partial<OrganizationProjectRepositoryMetadata> = {};
    if (
      repository.description !== undefined &&
      row.description !== next.description
    )
      data.description = next.description;
    if (row.visibility !== next.visibility) data.visibility = next.visibility;
    if (
      repository.updatedAt !== undefined &&
      (row.providerUpdatedAt?.getTime() ?? null) !==
        (next.providerUpdatedAt?.getTime() ?? null)
    )
      data.providerUpdatedAt = next.providerUpdatedAt;
    if (Object.keys(data).length === 0) continue;
    await prisma.trackedWorkspaceRepository.update({
      where: { id: row.id },
      data,
    });
    updated += 1;
  }
  return updated;
}

/** Thrown inside a write when the run must stop: the connection changed. */
class SeedingStoppedError extends Error {
  constructor(readonly reason: unknown) {
    super('Organization project seeding stopped');
    this.name = 'SeedingStoppedError';
  }
}

type SeedOutcome = 'created' | 'hidden' | 'exists';

/** What every write re-checks: the run's organization and installation. */
interface SeedingContext {
  organizationId: number;
  installationId: number;
}

/**
 * Re-checked inside every write so a disconnect or a reconnect to another
 * installation during a long run stops it. Returns the linking
 * administrator's id.
 */
async function requireSeedingStillAllowed(
  tx: Prisma.TransactionClient,
  context: SeedingContext,
): Promise<{ connectedByUserId: number }> {
  const connection = await tx.organizationGitHubConnection.findUnique({
    where: { organizationId: context.organizationId },
    select: { installationId: true, status: true, connectedByUserId: true },
  });
  if (
    connection === null ||
    connection.status !== 'ACTIVE' ||
    connection.installationId !== context.installationId
  ) {
    throw new SeedingStoppedError(
      new TrackedWorkspaceServiceError(
        409,
        'The GitHub connection changed while seeding',
        'conflict',
      ),
    );
  }
  return { connectedByUserId: connection.connectedByUserId };
}

async function seedRepository(
  tx: Prisma.TransactionClient,
  input: SeedingContext & { repository: GitHubInstallationRepository },
): Promise<SeedOutcome> {
  const connection = await requireSeedingStillAllowed(tx, input);
  const providerRepoId = String(input.repository.id);
  // A hide committed after the pre-read still wins.
  if (
    await isOrganizationRepositoryHidden(
      { organizationId: input.organizationId, providerRepoId },
      tx,
    )
  ) {
    return 'hidden';
  }
  const written = await createOrganizationProjectIfAbsent(tx, {
    organizationId: input.organizationId,
    // `created_by_user_id` is required; the administrator who linked the app
    // is the closest person to the change. Grants and audit record no actor.
    createdByUserId: connection.connectedByUserId,
    actorUserId: null,
    repository: {
      providerRepoId,
      owner: input.repository.owner,
      name: input.repository.name,
      defaultBranch: input.repository.defaultBranch,
      metadata: repositoryMetadata(input.repository),
    },
    // The installation itself listed the repository.
    verified: true,
    grants: NO_EXPLICIT_GRANTS,
    grantEveryone: true,
    source: 'SEEDED',
  });
  return written.created ? 'created' : 'exists';
}

const OUTCOME_COUNTS: Record<
  SeedOutcome,
  Exclude<keyof SeedOrganizationProjectsResult, 'failed'>
> = {
  created: 'added',
  hidden: 'skippedHidden',
  exists: 'skippedExisting',
};

/**
 * Write each candidate in its own SERIALIZABLE transaction, adding to
 * `result`. Returns why the run stopped early, or `null` when it did not.
 */
async function writeCandidates(
  context: SeedingContext,
  candidates: GitHubInstallationRepository[],
  result: SeedOrganizationProjectsResult,
  trigger: OrganizationProjectSeedingTrigger,
): Promise<unknown> {
  for (const [index, repository] of candidates.entries()) {
    try {
      const outcome = await runSerializableWrite(
        (tx) => seedRepository(tx, { ...context, repository }),
        'Another change to this organization is in progress',
      );
      result[OUTCOME_COUNTS[outcome]] += 1;
    } catch (error) {
      if (error instanceof SeedingStoppedError) {
        result.failed += candidates.length - index;
        return error.reason;
      }
      result.failed += 1;
      log.warn('Seeding an organization project failed', {
        organizationId: context.organizationId,
        trigger,
        error,
      });
    }
  }
  return null;
}

interface SeedingPass {
  result: SeedOrganizationProjectsResult;
  context: SeedingContext;
  /** Provider ids of every repository the installation listed. */
  accessible: Set<string>;
  /** Provider ids an administrator hid from seeding. */
  hidden: Set<string>;
  listingComplete: boolean;
  /** Why the writes stopped early, or `null` when they did not. */
  stopped: unknown;
}

async function runSeedingPass(
  organizationId: number,
  options: SeedOrganizationProjectsOptions,
): Promise<SeedingPass> {
  const organization = await prisma.organization.findFirst({
    where: { id: organizationId, deletedAt: null },
    select: { externalId: true },
  });
  if (!organization) {
    throw trackedWorkspaceNotFound();
  }
  const { installationId } =
    await requireActiveGitHubConnection(organizationId);

  const listing = await listAccessibleRepositories(
    installationId,
    options.loadRepositoryPage ?? loadInstallationRepositoryPage,
  );
  const { repositories } = listing;
  const hidden = await loadHiddenRepositoryIds(organizationId);
  const existing = await loadExistingRepositoryIds(
    organizationId,
    repositories.map((repository) => String(repository.id)),
  );

  const result: SeedOrganizationProjectsResult = {
    added: 0,
    skippedHidden: 0,
    skippedExisting: 0,
    failed: 0,
  };
  const candidates: GitHubInstallationRepository[] = [];
  let skippedArchived = 0;
  for (const repository of repositories) {
    const providerRepoId = String(repository.id);
    if (repository.archived) {
      // Read-only on GitHub: nobody works in it, so it is not seeded.
      skippedArchived += 1;
    } else if (hidden.has(providerRepoId)) {
      result.skippedHidden += 1;
    } else if (existing.has(providerRepoId)) {
      result.skippedExisting += 1;
    } else {
      candidates.push(repository);
    }
  }

  const context: SeedingContext = {
    organizationId,
    installationId,
  };
  const stopped = await writeCandidates(
    context,
    candidates,
    result,
    options.trigger,
  );
  // Descriptions, visibility, and update times refresh on every run, for
  // projects that already existed too. A failure here never fails the pass.
  let metadataUpdated = 0;
  if (stopped === null) {
    try {
      metadataUpdated = await syncRepositoryMetadata(
        organizationId,
        repositories,
      );
    } catch (error) {
      log.warn('Refreshing repository metadata failed', {
        organizationId,
        trigger: options.trigger,
        error,
      });
    }
  }

  log.info('Seeded organization projects from GitHub', {
    organizationId,
    trigger: options.trigger,
    accessible: repositories.length,
    skippedArchived,
    metadataUpdated,
    ...result,
    ...(stopped === null ? {} : { stopped: true }),
  });
  if (stopped !== null) {
    log.warn('Organization project seeding stopped early', {
      organizationId,
      trigger: options.trigger,
      error: stopped,
    });
  }
  return {
    result,
    context,
    accessible: new Set(
      repositories.map((repository) => String(repository.id)),
    ),
    hidden,
    listingComplete: listing.complete,
    stopped,
  };
}

/**
 * Seed one organization's projects from its GitHub App installation. Safe to
 * run again and concurrently: a repository that already has an organization
 * project is skipped, and each project is written in its own SERIALIZABLE
 * transaction, so two racing runs never create a second project for one
 * repository.
 *
 * Throws (writing nothing) when the organization is missing, has no ACTIVE
 * GitHub connection, or GitHub cannot list the installation. A single repository that fails to write is counted in
 * `failed` and left for the next run.
 */
export async function seedOrganizationProjects(
  organizationId: number,
  options: SeedOrganizationProjectsOptions,
): Promise<SeedOrganizationProjectsResult> {
  return (await runSeedingPass(organizationId, options)).result;
}

// ---------------------------------------------------------------------------
// Scheduled refresh: access reconciliation (CAN-3413)
// ---------------------------------------------------------------------------

export interface RefreshOrganizationProjectsResult extends SeedOrganizationProjectsResult {
  /** Seeded projects archived because the app lost access to their repository. */
  hiddenLostAccess: number;
  /** Projects this refresh archived earlier, restored because access returned. */
  restoredRegainedAccess: number;
  /**
   * False when the listing was not provably complete or the run stopped
   * early. An incomplete listing hides and restores nothing; a stop leaves
   * every change it had not yet made.
   */
  accessReconciled: boolean;
}

type AccessChange = 'hide' | 'restore';

interface AccessCandidate {
  id: number;
  change: AccessChange;
  /** Its GitHub provider ids, as evaluated against the listing. */
  repoIds: string[];
}

/**
 * The seeded projects whose visibility should change. Only `SEEDED` projects
 * are considered, never hand-made ones. An ACTIVE project is hidden when any
 * of its GitHub repositories is missing from the listing. A project is
 * restored only when this refresh archived it (`REPOSITORY_ACCESS_LOST`),
 * every repository is listed again, and an administrator has not hidden any
 * of them; an administrator's own archive has no reason and is never touched.
 */
async function findAccessCandidates(
  organizationId: number,
  accessible: ReadonlySet<string>,
  adminHidden: ReadonlySet<string>,
): Promise<AccessCandidate[]> {
  const projects = await prisma.trackedWorkspace.findMany({
    where: {
      ownerType: 'ORGANIZATION',
      ownerOrganizationId: organizationId,
      source: 'SEEDED',
      OR: [
        { state: 'ACTIVE' },
        { state: 'ARCHIVED', archiveReason: 'REPOSITORY_ACCESS_LOST' },
      ],
    },
    orderBy: { id: 'asc' },
    select: {
      id: true,
      state: true,
      repositories: {
        where: { provider: 'GITHUB' },
        select: { providerRepoId: true },
      },
    },
  });
  const candidates: AccessCandidate[] = [];
  for (const project of projects) {
    const repoIds = project.repositories.flatMap((repository) =>
      repository.providerRepoId === null ? [] : [repository.providerRepoId],
    );
    // No provider id is no evidence either way.
    if (repoIds.length === 0) {
      continue;
    }
    const allAccessible = repoIds.every((id) => accessible.has(id));
    if (project.state === 'ACTIVE' && !allAccessible) {
      candidates.push({ id: project.id, change: 'hide', repoIds });
    } else if (
      project.state === 'ARCHIVED' &&
      allAccessible &&
      !repoIds.some((id) => adminHidden.has(id))
    ) {
      candidates.push({ id: project.id, change: 'restore', repoIds });
    }
  }
  return candidates;
}

/**
 * Apply one change in the caller's SERIALIZABLE transaction. The conditional
 * update re-checks the preconditions, so an administrator's concurrent
 * lifecycle change always wins. Returns whether the project changed.
 */
async function applyAccessChange(
  tx: Prisma.TransactionClient,
  context: SeedingContext,
  candidate: AccessCandidate,
): Promise<boolean> {
  await requireSeedingStillAllowed(tx, context);
  if (candidate.change === 'restore') {
    // A hide an administrator committed after the pre-read still wins.
    for (const providerRepoId of candidate.repoIds) {
      if (
        await isOrganizationRepositoryHidden(
          { organizationId: context.organizationId, providerRepoId },
          tx,
        )
      ) {
        return false;
      }
    }
  }
  const where: Prisma.TrackedWorkspaceWhereInput =
    candidate.change === 'hide'
      ? { state: 'ACTIVE' }
      : { state: 'ARCHIVED', archiveReason: 'REPOSITORY_ACCESS_LOST' };
  const { count } = await tx.trackedWorkspace.updateMany({
    where: {
      id: candidate.id,
      ownerOrganizationId: context.organizationId,
      source: 'SEEDED',
      ...where,
    },
    data:
      candidate.change === 'hide'
        ? {
            state: 'ARCHIVED',
            archivedAt: new Date(),
            archiveReason: 'REPOSITORY_ACCESS_LOST',
            revision: { increment: 1 },
          }
        : {
            state: 'ACTIVE',
            archivedAt: null,
            archiveReason: null,
            revision: { increment: 1 },
          },
  });
  if (count === 0) {
    return false;
  }
  // Recorded like an administrator's archive or restore, with no actor.
  await writeAudit(tx, {
    organizationId: context.organizationId,
    trackedWorkspaceId: candidate.id,
    actorUserId: null,
    eventType:
      candidate.change === 'hide' ? 'LIFECYCLE_ARCHIVE' : 'LIFECYCLE_RESTORE',
    changedFields: ['state'],
  });
  return true;
}

interface AccessCounts {
  hiddenLostAccess: number;
  restoredRegainedAccess: number;
  failed: number;
  /** The connection changed, so the rest was left alone. */
  stopped: boolean;
}

async function reconcileRepositoryAccess(
  pass: SeedingPass,
  trigger: OrganizationProjectSeedingTrigger,
): Promise<AccessCounts> {
  const counts: AccessCounts = {
    hiddenLostAccess: 0,
    restoredRegainedAccess: 0,
    failed: 0,
    stopped: false,
  };
  const candidates = await findAccessCandidates(
    pass.context.organizationId,
    pass.accessible,
    pass.hidden,
  );
  for (const [index, candidate] of candidates.entries()) {
    try {
      const changed = await runSerializableWrite(
        (tx) => applyAccessChange(tx, pass.context, candidate),
        'Another change to this organization is in progress',
      );
      if (changed && candidate.change === 'hide') {
        counts.hiddenLostAccess += 1;
      } else if (changed) {
        counts.restoredRegainedAccess += 1;
      }
    } catch (error) {
      if (error instanceof SeedingStoppedError) {
        counts.failed += candidates.length - index;
        counts.stopped = true;
        log.warn('Organization project access reconciliation stopped early', {
          organizationId: pass.context.organizationId,
          trigger,
          error: error.reason,
        });
        return counts;
      }
      counts.failed += 1;
      log.warn('Reconciling an organization project with GitHub failed', {
        organizationId: pass.context.organizationId,
        trigger,
        error,
      });
    }
  }
  return counts;
}

/**
 * The scheduled refresh (CAN-3413): {@link seedOrganizationProjects}, then
 * access reconciliation. A seeded project whose repository the installation
 * no longer lists is archived with `archiveReason = REPOSITORY_ACCESS_LOST`
 * (hidden from members, never deleted); a project archived that way is
 * restored once the repository is listed again. Hand-made projects, and
 * projects an administrator archived, are never touched.
 *
 * Reconciliation runs only after a complete listing and an uninterrupted
 * seeding pass: a GitHub failure throws before anything changes, and an
 * incomplete listing seeds but hides and restores nothing.
 */
export async function refreshOrganizationProjects(
  organizationId: number,
  options: SeedOrganizationProjectsOptions,
): Promise<RefreshOrganizationProjectsResult> {
  const pass = await runSeedingPass(organizationId, options);
  const reconcile = pass.listingComplete && pass.stopped === null;
  if (!reconcile) {
    log.warn('Skipped hiding and restoring organization projects', {
      organizationId,
      trigger: options.trigger,
      reason: pass.stopped === null ? 'listing-incomplete' : 'stopped',
    });
  }
  const access: AccessCounts = reconcile
    ? await reconcileRepositoryAccess(pass, options.trigger)
    : {
        hiddenLostAccess: 0,
        restoredRegainedAccess: 0,
        failed: 0,
        stopped: false,
      };
  const result: RefreshOrganizationProjectsResult = {
    ...pass.result,
    failed: pass.result.failed + access.failed,
    hiddenLostAccess: access.hiddenLostAccess,
    restoredRegainedAccess: access.restoredRegainedAccess,
    accessReconciled: reconcile && !access.stopped,
  };
  log.info('Reconciled organization projects with GitHub access', {
    organizationId,
    trigger: options.trigger,
    hiddenLostAccess: result.hiddenLostAccess,
    restoredRegainedAccess: result.restoredRegainedAccess,
    accessReconciled: result.accessReconciled,
  });
  return result;
}
