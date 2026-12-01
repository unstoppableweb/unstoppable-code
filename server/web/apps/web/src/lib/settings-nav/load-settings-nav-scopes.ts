import 'server-only';
import { listOrganizationsForUser } from '@/lib/teams/team-service';
import { loadSettingsNavViewer } from './load-organization-settings-nav-model';
import type {
  SettingsNavOrganizationScope,
  SettingsNavViewer,
} from '@canopy/protocol/settings/navigation';

export interface SettingsNavScopes {
  readonly organizations: SettingsNavOrganizationScope[];
  readonly viewer: SettingsNavViewer;
}

/**
 * The settings rail's scope picker data for the session viewer: who the
 * account is, and the organizations they belong to, in server order. Call
 * after the owning route's own auth guard. Display only: each page keeps
 * its own access checks. Empty without a session viewer, so the picker
 * still offers the account.
 */
export async function loadSettingsNavScopes(): Promise<
  Partial<SettingsNavScopes>
> {
  const user = await loadSettingsNavViewer();
  if (!user) return {};
  const memberships = await listOrganizationsForUser(user);
  return {
    organizations: memberships.map((membership) => ({
      id: membership.id,
      name: membership.name,
      logoUrl: membership.logoUrl,
      role: membership.role,
      isPersonal: membership.id === user.personalOrganizationExternalId,
    })),
    viewer: {
      name: user.name ?? null,
      email: user.email,
      image: user.image ?? null,
    },
  };
}
