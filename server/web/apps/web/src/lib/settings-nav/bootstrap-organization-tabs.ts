import type {
  OrganizationSettingsNavModel,
  OrganizationSettingsNavTab,
} from './types';

/** The organization bootstrap's tab fields, safe for shipped desktops. */
export interface BootstrapOrganizationTabs {
  visibleTabs: OrganizationSettingsNavTab[];
  disabledTabs: OrganizationSettingsNavTab[];
  transcriptsEnabled: boolean;
}

/**
 * The rail model as the settings bootstrap sends it. Transcripts travels as
 * the additive `transcriptsEnabled` field (the nav model already combined the
 * flag and the owner check), never as a `visibleTabs` or `disabledTabs` entry:
 * shipped desktops reject a bootstrap naming a tab they don't know. Don't fold
 * it back into the tab lists.
 *
 * Personal's Settings tab is left out too: shipped desktops would open team
 * pages that refuse Personal. Current hosts add it from the bootstrap's
 * `aiGatewayEnabled` (`organizationVisibleTabsFromBootstrap`).
 */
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
