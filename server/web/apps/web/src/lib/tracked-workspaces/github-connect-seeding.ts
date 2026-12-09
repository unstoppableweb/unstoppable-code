import { after } from 'next/server';
import { loggerFor } from '@/lib/logger';
import { seedOrganizationProjects } from './organization-project-seeding';

const log = loggerFor('organization-project-seeding');

/**
 * Seed an organization's projects from the GitHub App installation it just
 * linked (CAN-3412). Call it from the setup route after
 * `completeGitHubConnect` resolves, so the connection has committed. Seeding
 * runs through `after()`, once the response is sent.
 *
 * Seeding never affects the connection or its response: every failure,
 * including failing to schedule, is logged and dropped, and the next refresh
 * (CAN-3413) catches up.
 */
export function scheduleOrganizationProjectSeedingAfterGitHubConnect(
  organizationId: number,
): void {
  try {
    after(async (): Promise<void> => {
      try {
        await seedOrganizationProjects(organizationId, {
          trigger: 'github-connect',
        });
      } catch (error) {
        log.warn(
          'Seeding organization projects after connecting GitHub failed',
          { organizationId, error },
        );
      }
    });
  } catch (error) {
    log.warn('Could not schedule organization project seeding', {
      organizationId,
      error,
    });
  }
}
