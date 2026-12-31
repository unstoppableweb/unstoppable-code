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

/** Test-id prefix shared with the local rows (`settings-nav-<key>`). */
export const HOSTED_SETTINGS_NAV_TEST_ID_PREFIX = 'settings-nav-';

/**
 * Your AI Credits page went by Billing, so search still finds it by that
 * name and by what it holds.
 */
const AI_CREDITS_SEARCH_KEYWORDS = 'billing payment methods invoices';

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
  // The organization shown under You: the browsed one, Personal on its
  // account pages, else the active one. Signed out there is none.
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
  // You draws only the account group's rows: Personal's AI Credits row keeps
  // the account's Billing key but belongs to the organization below.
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
      // Personal's account rows (AI Credits) answer to their account
      // page's id, so that page's search entries still find them.
      id: accountPage ?? row.key,
      label: row.label,
      keywords:
        accountPage === 'billing' ? AI_CREDITS_SEARCH_KEYWORDS : undefined,
      icon: <Icon size={16} />,
      open: (scrollTo) => {
        if (row.disabled) return;
        // A setting found by search opens its page scrolled to it, as You's
        // own hosted rows do.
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
    // The organization under its picker, your account, then this computer.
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
            organizationTabs
              .find((candidate) => candidate.id === tab.id)
              ?.open();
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
