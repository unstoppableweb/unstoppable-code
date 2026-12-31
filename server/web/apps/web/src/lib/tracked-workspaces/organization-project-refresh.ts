import { loggerFor } from '@/lib/logger';
import { prisma } from '@/lib/prisma';
import {
  refreshOrganizationProjects,
  type InstallationRepositoryPageLoader,
} from './organization-project-seeding';

export interface OrganizationProjectRefreshOptions {
  afterOrganizationId?: number;
  budgetMs?: number;
  loadRepositoryPage?: InstallationRepositoryPageLoader;
  now?: () => number;
}

export interface OrganizationProjectRefreshSummary {
  processed: number;
  succeeded: number;
  failed: number;
  added: number;
  hidden: number;
  restored: number;
  hasMore: boolean;
  nextCursor: number | null;
}

export const ORGANIZATION_PROJECT_REFRESH_BUDGET_MS = 120_000;

const log = loggerFor('organization-project-refresh');

export async function runOrganizationProjectRefresh(
  options: OrganizationProjectRefreshOptions = {},
): Promise<OrganizationProjectRefreshSummary> {
  const now = options.now ?? Date.now;
  const deadline =
    now() + (options.budgetMs ?? ORGANIZATION_PROJECT_REFRESH_BUDGET_MS);
  const connections = await prisma.organizationGitHubConnection.findMany({
    where: {
      status: 'ACTIVE',
      organizationId: { gt: options.afterOrganizationId ?? 0 },
      organization: { deletedAt: null, personalOwnerUserId: null },
    },
    orderBy: { organizationId: 'asc' },
    select: { organizationId: true },
  });

  const summary: OrganizationProjectRefreshSummary = {
    processed: 0,
    succeeded: 0,
    failed: 0,
    added: 0,
    hidden: 0,
    restored: 0,
    hasMore: false,
    nextCursor: null,
  };
  let lastProcessed: number | null = null;
  for (const connection of connections) {
    if (lastProcessed !== null && now() >= deadline) {
      summary.hasMore = true;
      summary.nextCursor = lastProcessed;
      break;
    }
    lastProcessed = connection.organizationId;
    summary.processed += 1;
    try {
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

  log.info('Organization project refresh finished', {
    processed: summary.processed,
    succeeded: summary.succeeded,
    failed: summary.failed,
    added: summary.added,
    hidden: summary.hidden,
    restored: summary.restored,
    hasMore: summary.hasMore,
  });
  return summary;
}
