/**
 * Compatibility re-export. The admin Repositories wire shapes for the
 * organization Projects tab (CAN-3414) live in `@canopy/protocol/settings` so
 * the shared Projects UI, desktop, and web read one definition. Types only.
 */
export type {
  OrganizationRepositoryProject,
  OrganizationRepository,
  OrganizationRepositoryPage,
  OrganizationRepositoriesRefreshResult,
  SetOrganizationRepositoryHiddenRequest,
  SetOrganizationRepositoryHiddenResult,
} from '@canopy/protocol/settings/organization-repositories';
