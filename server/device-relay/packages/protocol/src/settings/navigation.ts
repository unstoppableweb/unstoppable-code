import type { SettingsOrganizationRole } from './bootstrap';
import type { OrganizationSettingsSubtab } from './routes';

export interface AccountSettingsNavFlags {
  aiGatewayEnabled?: boolean;
  providerApiKeys?: boolean;
  billingEnabled: boolean;
  digestsEnabled: boolean;
  integrationsEnabled: boolean;
  gitEnabled?: boolean;
  externalAgentsEnabled?: boolean;
  labsEnabled?: boolean;
  appearanceEnabled?: boolean;
  delegationEnabled?: boolean;
  freeAccess?: boolean;
}

export const ORGANIZATION_SETTINGS_NAV_TABS = [
  'feed',
  'statistics',
  'digests',
  'members',
  'groups',
  'projects',
  'memory',
  'transcripts',
  'settings',
] as const;

export type OrganizationSettingsNavTab =
  (typeof ORGANIZATION_SETTINGS_NAV_TABS)[number];

export const LAPSED_LIVE_TABS: ReadonlySet<OrganizationSettingsNavTab> =
  new Set<OrganizationSettingsNavTab>([
    'members',
    'settings',
    'groups',
    'projects',
  ]);

export interface OrganizationSettingsNavModel {
  id: string;
  name: string;
  visibleTabs: OrganizationSettingsNavTab[];
  disabledTabs: OrganizationSettingsNavTab[];
  billingNeedsAttention: boolean;
  viewerRole?: SettingsOrganizationRole;
  logoUrl?: string | null;
  isPersonal?: boolean;
  settingsSubtabs?: OrganizationSettingsSubtab[];
}

export interface SettingsNavOrganizationScope {
  id: string;
  name: string;
  logoUrl: string | null;
  role: SettingsOrganizationRole;
  isPersonal: boolean;
}

export interface SettingsNavModel {
  account: AccountSettingsNavFlags;
  adminVisible: boolean;
  organization: OrganizationSettingsNavModel | null;
  organizations?: SettingsNavOrganizationScope[];
  viewer?: SettingsNavViewer;
}

export interface SettingsNavViewer {
  name: string | null;
  email: string;
  image: string | null;
}
