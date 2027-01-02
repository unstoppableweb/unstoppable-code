import type { SettingsSection } from '@canopy/desktop-shared/types';
import type { SettingsSearchEntry } from '@canopy/ui-app/sidebar';
import type { OfferedProviders } from '../useProviderConnections';

export interface SettingsSearchFacts {
  readonly hostedAccount: boolean;
  readonly digests: boolean;
  readonly installUpdateEmails: boolean;
  readonly artifactShareEmails: boolean;
  readonly orgProjects: boolean;
  readonly ledger: boolean;
  readonly learnFromChats: boolean;
  readonly claudeTuiChats: boolean;
  readonly claudeTuiWorkers: boolean;
  readonly claudeMods: boolean;
  readonly macOS: boolean;
  readonly dictation: boolean;
  readonly voice: boolean;
  readonly launchAtLogin: boolean;
  readonly tips: boolean;
  readonly telemetrySharing: boolean;
  readonly hostedServicesLink: boolean;
  readonly remoteSignedIn: boolean;
  readonly oneWindow: boolean;
  readonly providers: OfferedProviders;
  readonly defaultThinking: boolean;
  readonly creditsModel: boolean;
  readonly memorySync: boolean;
  readonly bots: boolean;
  readonly orchestratorName: string;
  readonly jira: boolean;
  readonly labs: ReadonlySet<string>;
  readonly openInApps: ReadonlySet<string>;
}

export interface DesktopSettingsSearchEntry extends SettingsSearchEntry {
  readonly scrollTo?: string;
  readonly shown?: (facts: SettingsSearchFacts) => boolean;
  readonly labelFor?: (
    facts: SettingsSearchFacts,
  ) => Pick<SettingsSearchEntry, 'label' | 'labelIsPrivate'>;
}

export interface SettingsSectionAlias {
  readonly tab: SettingsSection;
  readonly scrollTo?: string;
}

export type SettingsSectionAliases = Partial<
  Record<SettingsSection, SettingsSectionAlias>
>;
