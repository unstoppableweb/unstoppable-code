import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  refreshOrganizationProjects,
  type InstallationRepositoryPageLoader,
} from './organization-project-seeding';

/**
 * The scheduled refresh of seeded organization projects (CAN-3413, slice of
 * CAN-3387), run daily by the `orgProjectSeedingRefreshCron` CronJob through
 * `POST /api/internal/org-projects/run-seeding-refresh`.
 *
 * For every live organization with an ACTIVE GitHub connection, in
 * organization-id order, it evaluates `canopy-shared-org-projects-enabled`
 * for the administrator who linked the app (the same check the link flow
 * uses) and, when on, runs {@link refreshOrganizationProjects} with the
 * `scheduled-refresh` trigger. The first run therefore also backfills
 * organizations that linked the app before seeding shipped.
 *
 * Organizations run one at a time. A failure (GitHub, flag) is
 * logged, counted, and skipped; the rest still run. Each call stops at its
 * time budget after at least one organization and returns a cursor, so the
 * CronJob re-posts until `hasMore` is false.
 */

export interface OrganizationProjectRefreshOptions {
  /** Resume after this organization id (the previous call's `nextCursor`). */
  afterOrganizationId?: number;
  /** Stop starting new organizations after this long. */
  budgetMs?: number;
  /** Test seam; defaults to the GitHub App installation repositories API. */
  loadRepositoryPage?: InstallationRepositoryPageLoader;
  /** Test seam; defaults to the rollout flag for a browser user. */
  isOrgProjectsEnabled?: (user: BrowserFeatureFlagUser) => Promise<boolean>;
  /** Test seam for the budget clock. */
  now?: () => number;
}

export interface OrganizationProjectRefreshSummary {
  /** Organizations examined by this call. */
  processed: number;
  succeeded: number;
  failed: number;
  /** Organizations whose rollout flag is off. */
  skipped: number;
  /** New seeded projects. */
  added: number;
  /** Seeded projects hidden because the app lost access to their repository. */
  hidden: number;
  /** Projects restored because the app regained access. */
  restored: number;
  /** True when this call stopped at its budget; re-post with `nextCursor`. */
  hasMore: boolean;
  /** The last organization id processed when `hasMore`, else `null`. */
  nextCursor: number | null;
}

/**
 * Per-call budget. The CronJob's `curlMaxTimeSeconds` leaves room for the one
 * organization that may still be running when the budget runs out.
 */
export const ORGANIZATION_PROJECT_REFRESH_BUDGET_MS = 120_000;

const log = loggerFor('organization-project-refresh');

export async function runOrganizationProjectRefresh(
  options: OrganizationProjectRefreshOptions = {},
): Promise<OrganizationProjectRefreshSummary> {
  const now = options.now ?? Date.now;
  const deadline =
    now() + (options.budgetMs ?? ORGANIZATION_PROJECT_REFRESH_BUDGET_MS);
  const isEnabled =
    options.isOrgProjectsEnabled ?? isCanopyOrgProjectsEnabledForBrowserUser;
  const connections = await prisma.organizationGitHubConnection.findMany({
    where: {
      status: 'ACTIVE',
      organizationId: { gt: options.afterOrganizationId ?? 0 },
      organization: { deletedAt: null, personalOwnerUserId: null },
    },
    orderBy: { organizationId: 'asc' },
    select: {
      organizationId: true,
      connectedByUser: {
        select: {
          id: true,
          externalId: true,
          email: true,
          name: true,
          role: true,
        },
      },
    },
  });

  const summary: OrganizationProjectRefreshSummary = {
    processed: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    added: 0,
    hidden: 0,
    restored: 0,
    hasMore: false,
    nextCursor: null,
  };
  let lastProcessed: number | null = null;
  for (const connection of connections) {
    // Always process one organization, so every call advances the cursor.
    if (lastProcessed !== null && now() >= deadline) {
      summary.hasMore = true;
      summary.nextCursor = lastProcessed;
      break;
    }
    lastProcessed = connection.organizationId;
    summary.processed += 1;
    try {
      const user = connection.connectedByUser;
      if (
        !(await isEnabled({
          id: user.id,
          externalId: user.externalId,
          email: user.email,
          name: user.name,
          role: user.role,
        }))
      ) {
        summary.skipped += 1;
        continue;
      }
      const result = await refreshOrganizationProjects(
        connection.organizationId,
        {
          trigger: 'scheduled-refresh',
          ...(options.loadRepositoryPage
            ? { loadRepositoryPage: options.loadRepositoryPage }
            : {}),
        },
      );
      summary.succeeded += 1;
      summary.added += result.added;
      summary.hidden += result.hiddenLostAccess;
      summary.restored += result.restoredRegainedAccess;
    } catch (error) {
      summary.failed += 1;
      log.warn('Refreshing seeded projects for an organization failed', {
        organizationId: connection.organizationId,
        error,
      });
    }
  }

  // Counts only: no organization or repository identifiers.
  log.info('Organization project refresh finished', {
    processed: summary.processed,
    succeeded: summary.succeeded,
    failed: summary.failed,
    skipped: summary.skipped,
    added: summary.added,
    hidden: summary.hidden,
    restored: summary.restored,
    hasMore: summary.hasMore,
  });
  return summary;
}
