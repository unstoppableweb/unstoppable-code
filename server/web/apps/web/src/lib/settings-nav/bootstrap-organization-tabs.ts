import type {
  OrganizationSettingsNavModel,
  OrganizationSettingsNavTab,
} from './types';

export interface BootstrapOrganizationTabs {
  visibleTabs: OrganizationSettingsNavTab[];
  disabledTabs: OrganizationSettingsNavTab[];
  transcriptsEnabled: boolean;
}

export function bootstrapOrganizationTabs(
  model: Pick<
    OrganizationSettingsNavModel,
    'visibleTabs' | 'disabledTabs' | 'isPersonal'
  >,
): BootstrapOrganizationTabs {
  const shippedTabs = (
    tabs: readonly OrganizationSettingsNavTab[],
  ): OrganizationSettingsNavTab[] =>
    tabs.filter(
      (tab) =>
        tab !== 'transcripts' &&
        !(model.isPersonal === true && tab === 'settings'),
    );
  return {
    visibleTabs: shippedTabs(model.visibleTabs),
    disabledTabs: shippedTabs(model.disabledTabs),
    transcriptsEnabled: model.visibleTabs.includes('transcripts'),
  };
}
