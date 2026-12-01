import { after } from 'next/server';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import { isCanopyOrgProjectsEnabledForBrowserUser } from '@/lib/feature-flags/org-projects';
import { loggerFor } from '@/lib/logger';
import { seedOrganizationProjects } from './organization-project-seeding';

const log = loggerFor('organization-project-seeding');

/**
 * Seed an organization's projects from the GitHub App installation it just
 * linked (CAN-3412). Call it from the setup route after
 * `completeGitHubConnect` resolves, so the connection has committed. Seeding
 * runs through `after()`, once the response is sent, and only while
 * organization projects are enabled for the admin who connected.
 *
 * Seeding never affects the connection or its response: every failure,
 * including failing to schedule, is logged and dropped, and the next refresh
 * (CAN-3413) catches up.
 */
export function scheduleOrganizationProjectSeedingAfterGitHubConnect(
  user: BrowserFeatureFlagUser,
  organizationId: number,
): void {
  try {
    after(async (): Promise<void> => {
      try {
        if (!(await isCanopyOrgProjectsEnabledForBrowserUser(user))) {
          return;
        }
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
