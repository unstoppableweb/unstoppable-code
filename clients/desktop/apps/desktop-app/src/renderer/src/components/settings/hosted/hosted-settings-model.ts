import {
  ORGANIZATION_SETTINGS_NAV_TABS,
  ORGANIZATION_SETTINGS_SUBTABS,
  isReadingSettingsRoute,
  settingsBootstrapHasOrganization,
  settingsRouteToPath,
  type OrganizationSettingsNavModel,
  type OrganizationSettingsNavTab,
  type OrganizationSettingsSubtab,
  type SettingsBootstrap,
  type SettingsNavModel,
  type SettingsRoute,
} from '@canopy/protocol/settings';
import {
  organizationVisibleTabsFromBootstrap,
  selectSettingsNavRow,
  settingsNavModelFromBootstrap,
  type SettingsNavGroup,
} from '@canopy/ui-app/settings/navigation';
import {
  hostedSettingsLocation,
  type HostedSettingsLocation,
} from './hosted-settings-location';

export const SIGNED_OUT_SETTINGS_NAV_MODEL: SettingsNavModel = {
  account: {
    billingEnabled: false,
    digestsEnabled: false,
    integrationsEnabled: false,
    gitEnabled: true,
  },
  adminVisible: false,
  organization: null,
};

export function signedOutSettingsNavModel(
  aiGatewayEnabled: boolean,
): SettingsNavModel {
  return aiGatewayEnabled
    ? {
        ...SIGNED_OUT_SETTINGS_NAV_MODEL,
        account: { ...SIGNED_OUT_SETTINGS_NAV_MODEL.account, aiGatewayEnabled },
      }
    : SIGNED_OUT_SETTINGS_NAV_MODEL;
}

export function hostedSettingsNavModel(
  bootstrap: SettingsBootstrap | null,
  browsedOrganizationId: string | null,
  fallback: SettingsNavModel = SIGNED_OUT_SETTINGS_NAV_MODEL,
): SettingsNavModel {
  if (bootstrap === null) return fallback;
  const model = settingsNavModelFromBootstrap(bootstrap, browsedOrganizationId);
  const organization =
    model.organization === null &&
    browsedOrganizationId !== null &&
    fallback.organization?.id === browsedOrganizationId
      ? fallback.organization
      : model.organization;
  return {
    ...model,
    account: { ...model.account, gitEnabled: true },
    organization,
  };
}

export const SETTINGS_NAV_MODEL_STORAGE_PREFIX = 'canopy:settings:nav-model:';

export const SETTINGS_NAV_MODEL_ACCOUNT_STORAGE_KEY =
  'canopy:settings:nav-model-account';

export interface PersistedSettingsNavModel {
  readonly accountId: string;
  readonly account: {
    readonly billingEnabled: boolean;
    readonly digestsEnabled: boolean;
    readonly integrationsEnabled?: boolean;
  };
  readonly organizations: Readonly<
    Record<string, PersistedOrganizationSettingsNav>
  >;
}

export interface PersistedOrganizationSettingsNav {
  readonly visibleTabs: readonly OrganizationSettingsNavTab[];
  readonly disabledTabs: readonly OrganizationSettingsNavTab[];
  readonly billingNeedsAttention: boolean;
  readonly settingsSubtabs?: readonly OrganizationSettingsSubtab[];
}

export interface SettingsNavFlagSnapshot {
  readonly billingEnabled: boolean;
  readonly digestsEnabled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isOrganizationNavTab(
  value: unknown,
): value is OrganizationSettingsNavTab {
  return ORGANIZATION_SETTINGS_NAV_TABS.some((tab) => tab === value);
}

function parseTabs(value: unknown): OrganizationSettingsNavTab[] | null {
  if (!Array.isArray(value)) return null;
  return value.filter(isOrganizationNavTab);
}

function isOrganizationSettingsSubtab(
  value: unknown,
): value is OrganizationSettingsSubtab {
  return ORGANIZATION_SETTINGS_SUBTABS.some((subtab) => subtab === value);
}

function parsePersistedOrganization(
  value: unknown,
): PersistedOrganizationSettingsNav | null {
  if (!isRecord(value)) return null;
  const visibleTabs = parseTabs(value.visibleTabs);
  const disabledTabs = parseTabs(value.disabledTabs);
  if (visibleTabs === null || disabledTabs === null) return null;
  const settingsSubtabs = Array.isArray(value.settingsSubtabs)
    ? value.settingsSubtabs.filter(isOrganizationSettingsSubtab)
    : undefined;
  return {
    visibleTabs,
    disabledTabs,
    billingNeedsAttention: value.billingNeedsAttention === true,
    ...(settingsSubtabs === undefined ? {} : { settingsSubtabs }),
  };
}

export function parsePersistedSettingsNavModel(
  raw: string | null,
  accountId: string,
): PersistedSettingsNavModel | null {
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.accountId !== accountId) return null;
  const account = value.account;
  if (
    !isRecord(account) ||
    typeof account.billingEnabled !== 'boolean' ||
    typeof account.digestsEnabled !== 'boolean'
  )
    return null;
  const organizations: Record<string, PersistedOrganizationSettingsNav> = {};
  if (isRecord(value.organizations)) {
    for (const [id, entry] of Object.entries(value.organizations)) {
      const organization = parsePersistedOrganization(entry);
      if (id !== '' && organization !== null) organizations[id] = organization;
    }
  }
  return {
    accountId,
    account: {
      billingEnabled: account.billingEnabled,
      digestsEnabled: account.digestsEnabled,
      ...(typeof account.integrationsEnabled === 'boolean'
        ? { integrationsEnabled: account.integrationsEnabled }
        : {}),
    },
    organizations,
  };
}

export function persistedSettingsNavModelFrom(
  accountId: string,
  bootstrap: SettingsBootstrap,
  previous: PersistedSettingsNavModel | null,
): PersistedSettingsNavModel {
  const organizations: Record<string, PersistedOrganizationSettingsNav> = {};
  for (const [id, organization] of Object.entries(
    previous?.organizations ?? {},
  )) {
    if (settingsBootstrapHasOrganization(bootstrap, id))
      organizations[id] = organization;
  }
  const requested = bootstrap.organization;
  if (requested !== null)
    organizations[requested.id] = {
      visibleTabs:
        organizationVisibleTabsFromBootstrap(requested).filter(
          isOrganizationNavTab,
        ),
      disabledTabs: requested.disabledTabs.filter(isOrganizationNavTab),
      billingNeedsAttention: requested.billingNeedsAttention,
      settingsSubtabs:
        settingsNavModelFromBootstrap(bootstrap, requested.id).organization
          ?.settingsSubtabs ?? [],
    };
  return {
    accountId,
    account: {
      billingEnabled: bootstrap.account.billingEnabled,
      digestsEnabled: bootstrap.account.digestsEnabled,
      integrationsEnabled: bootstrap.account.integrationsEnabled,
    },
    organizations,
  };
}

const UNNAMED_ORGANIZATION_LABEL = '\u00a0';

export interface HostedSettingsNavFallbackSource {
  readonly persisted: PersistedSettingsNavModel | null;
  readonly flags: SettingsNavFlagSnapshot;
  readonly browsedOrganizationId: string | null;
  readonly organizationName: string | null;
}

export function hostedSettingsNavFallback({
  persisted,
  flags,
  browsedOrganizationId,
  organizationName,
}: HostedSettingsNavFallbackSource): SettingsNavModel {
  const account = persisted?.account ?? flags;
  const remembered =
    browsedOrganizationId === null
      ? undefined
      : persisted?.organizations[browsedOrganizationId];
  const organization: OrganizationSettingsNavModel | null =
    browsedOrganizationId === null || remembered === undefined
      ? null
      : {
          id: browsedOrganizationId,
          name: organizationName ?? UNNAMED_ORGANIZATION_LABEL,
          visibleTabs: [...remembered.visibleTabs],
          disabledTabs: [...remembered.disabledTabs],
          billingNeedsAttention: remembered.billingNeedsAttention,
          ...(remembered.settingsSubtabs === undefined
            ? {}
            : { settingsSubtabs: [...remembered.settingsSubtabs] }),
        };
  return {
    account: {
      billingEnabled: account.billingEnabled,
      digestsEnabled: account.digestsEnabled,
      integrationsEnabled: persisted?.account.integrationsEnabled ?? true,
      gitEnabled: true,
    },
    adminVisible: false,
    organization,
  };
}

export function hostedSettingsOrganizationId(
  route: SettingsRoute,
): string | null {
  return route.scope === 'organization' ? route.organizationId : null;
}

export function selectHostedSettingsRow(
  groups: readonly SettingsNavGroup<string>[],
  route: SettingsRoute | null,
  browsedOrganizationId: string | null,
): string | null {
  if (route === null) return null;
  if (
    route.scope === 'organization' &&
    route.organizationId !== browsedOrganizationId
  )
    return null;
  return selectSettingsNavRow(
    groups,
    settingsRouteToPath(route),
    hostedSettingsOrganizationId(route),
  );
}

export function hostedSettingsRedirect(
  location: HostedSettingsLocation,
  bootstrap: SettingsBootstrap,
): HostedSettingsLocation | null {
  const route = location.route;
  if (route.scope !== 'organization') return null;
  const organization = bootstrap.organization;
  if (
    organization === null ||
    organization.id !== route.organizationId ||
    (!organization.isPersonal &&
      !settingsBootstrapHasOrganization(bootstrap, route.organizationId))
  )
    return hostedSettingsLocation(
      { scope: 'organizations' },
      { notice: 'access-lost' },
    );
  const visibleTabs = organizationVisibleTabsFromBootstrap(organization);
  if (visibleTabs.includes(route.page)) return null;
  const inSettings = visibleTabs.find(
    (tab) =>
      !isReadingSettingsRoute({
        scope: 'organization',
        organizationId: route.organizationId,
        page: tab,
      }),
  );
  const fallback =
    !isReadingSettingsRoute(route) && inSettings !== undefined
      ? inSettings
      : visibleTabs.includes('feed')
        ? 'feed'
        : visibleTabs[0];
  if (fallback === undefined) return null;
  return hostedSettingsLocation({
    scope: 'organization',
    organizationId: route.organizationId,
    page: fallback,
  });
}
