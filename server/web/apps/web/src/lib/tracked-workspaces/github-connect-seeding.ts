import { after } from 'next/server';
import { loggerFor } from '@/lib/logger';
import { seedOrganizationProjects } from './organization-project-seeding';

const log = loggerFor('organization-project-seeding');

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
