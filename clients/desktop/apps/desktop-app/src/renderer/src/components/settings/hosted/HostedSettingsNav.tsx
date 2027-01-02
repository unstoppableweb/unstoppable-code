import { useEffect, useMemo, type JSX } from 'react';
import {
  selectSettingsBootstrap,
  useSettingsBootstrap,
  useSettingsStore,
  useSettingsStoreApi,
} from '@canopy/app-state/settings';
import { CLIENT_FEATURE_FLAGS } from '@canopy/protocol/feature-flags';
import { settingsRouteToPath } from '@canopy/protocol/settings';
import { useSettingsHost } from '@canopy/ui-app/settings/host';
import {
  SettingsNavGroups,
  SettingsNavRowLink,
  SettingsScopePicker,
  accountNavPageForRowKey,
  accountNavRowKey,
  parseSettingsPathname,
  settingsNavModelFromBootstrap,
  settingsRailFailure,
  settingsRailFailureLabel,
  settingsRailGroups,
  settingsRailModel,
  useSettingsRailTarget,
  type SettingsRailTarget,
} from '@canopy/ui-app/settings/navigation';
import { searchSettings, SettingsSearchResults } from '@canopy/ui-app/sidebar';
import type {
  HostedRailRowRenderer,
  HostedSearchTab,
  PersonalRailRenderer,
} from '../SettingsNav';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  useHostedSettingsAccount,
  useHostedSettingsPersistedNavModel,
} from './desktop-settings-host-context';
import {
  hostedSettingsNavFallback,
  hostedSettingsNavModel,
  hostedSettingsOrganizationId,
  selectHostedSettingsRow,
  signedOutSettingsNavModel,
} from './hosted-settings-model';
import { startHostedSettingsSignIn } from './hosted-settings-sign-in';

export const HOSTED_SETTINGS_NAV_TEST_ID_PREFIX = 'settings-nav-';

const AI_CREDITS_SEARCH_KEYWORDS = 'billing payment methods invoices';

function noSettingToOpen(): void {}

function useBrowsedOrganizationSync(): void {
  const store = useSettingsStoreApi();
  const route = useNavigationStore(
    (state) => state.settingsHostedLocation?.route ?? null,
  );
  const browsed = route === null ? null : hostedSettingsOrganizationId(route);
  useEffect(() => {
    if (store.getState().selectedOrganizationId !== browsed)
      store.getState().selectOrganization(browsed);
  }, [store, browsed]);
}

export interface HostedSettingsNavProps {
  readonly open: boolean;
  readonly renderPersonalRail: PersonalRailRenderer;
  readonly query: string;
}

export function HostedSettingsNav({
  open,
  renderPersonalRail,
  query,
}: HostedSettingsNavProps): JSX.Element {
  useBrowsedOrganizationSync();
  const store = useSettingsStoreApi();
  const host = useSettingsHost();
  const router = host.useRouter();
  const account = useHostedSettingsAccount();
  const signedIn = account.status === 'signed_in';
  const location = useNavigationStore((state) => state.settingsHostedLocation);
  const browsedOrganizationId = useSettingsStore(
    (state) => state.selectedOrganizationId,
  );
  const entry = useSettingsBootstrap(browsedOrganizationId, {
    enabled: open && signedIn,
  });
  const accountBootstrap = useSettingsStore(
    (state) => selectSettingsBootstrap(state, null).data,
  );
  const bootstrap = signedIn ? (entry.data ?? accountBootstrap) : null;
  const persisted = useHostedSettingsPersistedNavModel();
  const billingFlag = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key),
  );
  const digestsFlag = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key),
  );
  const organizationKnown = entry.data !== null;
  const organizationName =
    browsedOrganizationId === null
      ? null
      : (accountBootstrap?.organizations.find(
          (organization) => organization.id === browsedOrganizationId,
        )?.name ?? null);
  const fallback = useMemo(
    () =>
      account.status === 'signed_out'
        ? signedOutSettingsNavModel(true)
        : hostedSettingsNavFallback({
            persisted,
            flags: {
              billingEnabled: billingFlag,
              digestsEnabled: digestsFlag,
            },
            browsedOrganizationId: organizationKnown
              ? null
              : browsedOrganizationId,
            organizationName,
          }),
    [
      account.status,
      persisted,
      billingFlag,
      digestsFlag,
      organizationKnown,
      browsedOrganizationId,
      organizationName,
    ],
  );
  const model = useMemo(
    () => hostedSettingsNavModel(bootstrap, browsedOrganizationId, fallback),
    [bootstrap, browsedOrganizationId, fallback],
  );
  const workspaceTarget = useSettingsRailTarget(
    browsedOrganizationId,
    location === null ? null : settingsRouteToPath(location.route),
  );
  const target: SettingsRailTarget = signedIn
    ? workspaceTarget
    : { kind: 'single-scope' };
  const railOrganizationId =
    target.kind === 'organization' ? target.organizationId : null;
  const railEntry = useSettingsBootstrap(
    railOrganizationId ?? browsedOrganizationId,
    { enabled: open && signedIn },
  );
  const railRead =
    railOrganizationId === null
      ? undefined
      : railEntry.data !== null
        ? settingsNavModelFromBootstrap(railEntry.data, railOrganizationId)
            .organization
        : railEntry.status === 'error'
          ? null
          : undefined;
  const rail = settingsRailModel(
    model,
    target,
    railRead,
    settingsRailFailure(railEntry.error ?? {}),
  );
  const shared = settingsRailGroups(rail);
  const groups = [...shared.account, ...shared.organization];
  const currentKey = selectHostedSettingsRow(
    groups,
    location?.route ?? null,
    browsedOrganizationId,
  );
  const accountRowsByKey = new Map(
    shared.account
      .flatMap((group) => group.rows)
      .map((row) => [row.key, row] as const),
  );
  const organizationTabs: readonly HostedSearchTab[] = [
    ...shared.organization.flatMap((group) => group.rows),
    ...shared.searchOnly,
  ].map((row) => {
    const Icon = row.icon;
    const accountPage = accountNavPageForRowKey(row.key);
    return {
      id: accountPage ?? row.key,
      label: row.label,
      keywords:
        accountPage === 'billing' ? AI_CREDITS_SEARCH_KEYWORDS : undefined,
      icon: <Icon size={16} />,
      open: (scrollTo) => {
        if (row.disabled) return;
        const route = parseSettingsPathname(row.href);
        if (scrollTo === undefined || route === null) router.push(row.href);
        else
          useNavigationStore
            .getState()
            .openAccountOrganizationSettings(route, { scrollTo });
      },
    };
  });
  const hostedRow: HostedRailRowRenderer = (page, label, icon) => {
    const row = accountRowsByKey.get(accountNavRowKey(page));
    if (row === undefined) return null;
    return (
      <SettingsNavRowLink
        row={{ ...row, label, icon }}
        selected={row.key === currentKey}
        LinkComponent={host.Link}
        testIdPrefix={HOSTED_SETTINGS_NAV_TEST_ID_PREFIX}
      />
    );
  };
  const searching = query.trim() !== '';
  const picker = (
    <SettingsScopePicker
      model={rail.nav}
      currentPath={location === null ? '' : settingsRouteToPath(location.route)}
      onNavigate={(href) => router.push(href)}
      combined={rail.kind === 'combined'}
      failureLabel={settingsRailFailureLabel(rail)}
      testIdPrefix={HOSTED_SETTINGS_NAV_TEST_ID_PREFIX}
      // eslint-disable-next-line shadcn/no-restyle -- replay mask marker
      maskClassName="ph-mask"
    />
  );
  const organizationGroups = (
    <SettingsNavGroups
      groups={shared.organization}
      currentKey={currentKey}
      LinkComponent={host.Link}
      testIdPrefix={HOSTED_SETTINGS_NAV_TEST_ID_PREFIX}
      noteActions={{
        retry: () =>
          void store
            .getState()
            .loadBootstrap(railOrganizationId, { force: true }),
        signIn: startHostedSettingsSignIn,
      }}
      loading={rail.kind === 'combined' && rail.loading}
      loadingOrganization={rail.nav.organization}
    />
  );
  if (rail.kind === 'combined')
    return (
      <>
        {renderPersonalRail(
          hostedRow,
          organizationTabs,
          searching ? null : (
            <>
              {picker}
              {organizationGroups}
            </>
          ),
        )}
      </>
    );
  return (
    <>
      {account.status !== 'signed_out' ? picker : null}
      {browsedOrganizationId === null ? (
        renderPersonalRail(hostedRow)
      ) : searching ? (
        <SettingsSearchResults
          tabs={organizationTabs}
          matches={searchSettings(organizationTabs, [], query)}
          query={query}
          onOpenTab={(tab) => {
            organizationTabs
              .find((candidate) => candidate.id === tab.id)
              ?.open();
          }}
          onOpenSetting={noSettingToOpen}
          testIdPrefix="settings-"
        />
      ) : (
        organizationGroups
      )}
    </>
  );
}
