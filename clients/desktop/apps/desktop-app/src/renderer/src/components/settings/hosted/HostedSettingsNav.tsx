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
  settingsNavModelFromBootstrap,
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
import { useDeviceAiGatewaySettingsAvailable } from '@/hooks/useDeviceAiGatewaySettingsAvailable';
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

/** Test-id prefix shared with the local rows (`settings-nav-<key>`). */
export const HOSTED_SETTINGS_NAV_TEST_ID_PREFIX = 'settings-nav-';

/** An organization's results list pages only, so no setting is opened. */
function noSettingToOpen(): void {
  // Nothing to do.
}

/**
 * Keeps the browsed organization in step with the hosted destination: an
 * organization route browses its organization; account pages and the
 * Organizations list and local app settings browse Personal.
 * The store browses the route Settings opened on from its creation,
 * so this does nothing (and fetches nothing more) on the first render.
 */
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
  /** Settings is open; the bootstrap is fetched only then. */
  readonly open: boolean;
  /**
   * Draws the rail for your own account: the settings rail's groups, which
   * place each hosted page's row beside the local tabs.
   */
  readonly renderPersonalRail: PersonalRailRenderer;
  /** What the rail's search field holds. */
  readonly query: string;
}

/**
 * The settings rail with hosted settings available: your account's rows
 * under You, the scope picker heading one organization's rows (the browsed
 * one, else the active one), then this computer's settings. Without the
 * workspace context it shows one scope at a time: the picker, then your
 * account's rail or the browsed organization's rows. Hosted rows are links
 * through the desktop host, so choosing one navigates inside the overlay.
 * The current row is selected only while a hosted destination shows, so
 * exactly one rail row is selected across hosted and local groups.
 */
export function HostedSettingsNav({
  open,
  renderPersonalRail,
  query,
}: HostedSettingsNavProps): JSX.Element {
  useBrowsedOrganizationSync();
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
  // While the browsed organization's bootstrap loads, keep the account rows
  // from the account-only bootstrap rather than collapsing to the defaults.
  const accountBootstrap = useSettingsStore(
    (state) => selectSettingsBootstrap(state, null).data,
  );
  const bootstrap = signedIn ? (entry.data ?? accountBootstrap) : null;
  // Before the bootstrap says, draw the rows it will most likely confirm:
  // this account's persisted entry, else the flag snapshot. Bootstraps from
  // an earlier open are already in the store.
  const persisted = useHostedSettingsPersistedNavModel();
  const billingFlag = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyBillingEnabled.key),
  );
  const digestsFlag = useFeatureFlagsStore((state) =>
    state.isEnabled(CLIENT_FEATURE_FLAGS.canopyDigestsEnabled.key),
  );
  const aiGatewayFlag = useDeviceAiGatewaySettingsAvailable();
  // The browsed organization's own bootstrap decides its group once known.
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
        ? signedOutSettingsNavModel(aiGatewayFlag)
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
      aiGatewayFlag,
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
  // The organization shown under You: the browsed one,
  // else the active one. Signed out there is none.
  const workspaceTarget = useSettingsRailTarget(browsedOrganizationId);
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
  const rail = settingsRailModel(model, target, railRead);
  const shared = settingsRailGroups(rail);
  const groups = [...shared.account, ...shared.organization];
  const currentKey = selectHostedSettingsRow(
    groups,
    location?.route ?? null,
    browsedOrganizationId,
  );
  const rowsByKey = new Map(
    groups.flatMap((group) => group.rows).map((row) => [row.key, row] as const),
  );
  const organizationTabs: readonly HostedSearchTab[] =
    shared.organization.flatMap((group) =>
      group.rows.map((row) => {
        const Icon = row.icon;
        return {
          id: row.key,
          label: row.label,
          icon: <Icon size={16} />,
          open: () => {
            if (!row.disabled) router.push(row.href);
          },
        };
      }),
    );
  const hostedRow: HostedRailRowRenderer = (page, label, icon) => {
    const row = rowsByKey.get(`account-${page}`);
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
  // Account and organization names are user-authored: replay masks their
  // text. The literal is `POSTHOG_REPLAY_MASK_CLASS` (static for the design
  // lint); the overlay's hosted test pins the two together. It is the
  // recorder's marker, not styling, so the restyle contract does not apply.
  const picker = (
    <SettingsScopePicker
      model={rail.nav}
      currentPath={location === null ? '' : settingsRouteToPath(location.route)}
      onNavigate={(href) => router.push(href)}
      combined={rail.kind === 'combined'}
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
      loading={rail.kind === 'combined' && rail.loading}
    />
  );
  if (rail.kind === 'combined')
    // Your account, the organization under its picker, then this computer.
    // A search lists the organization's rows with the rest.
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
      {/* Held from the first render while the account loads, so rows never
          jump down when it arrives (the rail keeps its scroll anchor). */}
      {account.status !== 'signed_out' ? picker : null}
      {browsedOrganizationId === null ? (
        renderPersonalRail(hostedRow)
      ) : searching ? (
        // An organization's pages, found by name: the same results list the
        // personal rail shows, with the rows this rail would have drawn.
        <SettingsSearchResults
          tabs={organizationTabs}
          matches={searchSettings(organizationTabs, [], query)}
          query={query}
          onOpenTab={(tab) => {
            const row = rowsByKey.get(tab.id);
            if (row !== undefined && !row.disabled) router.push(row.href);
          }}
          onOpenSetting={noSettingToOpen}
          // The ids the personal rail's results carry.
          testIdPrefix="settings-"
        />
      ) : (
        organizationGroups
      )}
    </>
  );
}
