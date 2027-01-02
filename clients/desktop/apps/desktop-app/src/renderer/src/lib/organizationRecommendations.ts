import type { AccountOrganizationSettingsClient } from '@canopy/app-core/settings';
import type {
  RecommendedPluginItem,
  WorkspaceOwnerBinding,
} from '@canopy/desktop-shared/types';
import {
  recommendationIsOpen,
  recommendationSetupRef,
} from '@canopy/ui-app/capability/project-setup/project-setup-model';

export type RecommendationAudience =
  | { readonly kind: 'personal' }
  | {
      readonly kind: 'organization';
      readonly setupProjectId: string;
      readonly items: RecommendedPluginItem[];
    };

export async function organizationRecommendations(
  client: AccountOrganizationSettingsClient | null,
  owner: WorkspaceOwnerBinding,
  items: readonly RecommendedPluginItem[],
): Promise<RecommendedPluginItem[]> {
  if (client === null || items.length === 0) return [];
  const setup = await client
    .read('organization.projects.setup', { projectId: owner.projectId })
    .then(
      (read) => read,
      (): null => null,
    );
  if (setup === null || !setup.canEdit) return [];
  return items.filter((item) => {
    const ref = recommendationSetupRef(item.ref);
    return ref !== null && recommendationIsOpen(setup, ref);
  });
}

export async function recommendationAudience(
  client: AccountOrganizationSettingsClient | null,
  owner: WorkspaceOwnerBinding | undefined,
  items: readonly RecommendedPluginItem[],
): Promise<RecommendationAudience> {
  if (owner?.type !== 'organization') return { kind: 'personal' };
  return {
    kind: 'organization',
    setupProjectId: owner.projectId,
    items: await organizationRecommendations(client, owner, items),
  };
}
