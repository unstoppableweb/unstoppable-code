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
 */
export function bootstrapOrganizationTabs(
  model: Pick<OrganizationSettingsNavModel, 'visibleTabs' | 'disabledTabs'>,
): BootstrapOrganizationTabs {
  const withoutTranscripts = (
    tabs: readonly OrganizationSettingsNavTab[],
  ): OrganizationSettingsNavTab[] =>
    tabs.filter((tab) => tab !== 'transcripts');
  return {
    visibleTabs: withoutTranscripts(model.visibleTabs),
    disabledTabs: withoutTranscripts(model.disabledTabs),
    transcriptsEnabled: model.visibleTabs.includes('transcripts'),
  };
}
