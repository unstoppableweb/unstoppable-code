'use client';

import { useEffect, useState, type JSX } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { SidebarPageNav } from '@canopy/ui-app/sidebar';
import { useSettingsClient } from '@canopy/ui-app/settings/host/settings-host';
import {
  parseSettingsPathname,
  SettingsNavGroups,
  SettingsScopePicker,
  settingsNavModelFromBootstrap,
  settingsRailGroups,
  settingsRailModel,
  useSettingsRailTarget,
  type SettingsNavGroup,
} from '@canopy/ui-app/settings/navigation';
import { CHAT_PAGE } from '@canopy/protocol/settings/account';
import type {
  OrganizationSettingsNavModel,
  SettingsNavModel,
} from '@canopy/protocol/settings';
import { reportWebAppError } from '@/lib/web-app-error';
import { adminNavGroups, selectSettingsNavRow } from './settings-nav-model';

export interface WebSettingsNavProps {
  readonly model: SettingsNavModel;
  /** Runs before leaving through a row or Back, e.g. to close the drawer. */
  readonly onNavigate?: () => void;
}

const TEST_ID_PREFIX = 'remote-control-settings-nav-';

/**
 * The rail organization's rows when the server did not render them (an
 * account route): read from the settings bootstrap. `undefined` while the
 * read is under way, `null` when it failed or names no membership.
 */
function useRailOrganizationRead(
  organizationId: string | null,
): OrganizationSettingsNavModel | null | undefined {
  const client = useSettingsClient();
  const [read, setRead] = useState<{
    readonly id: string;
    readonly organization: OrganizationSettingsNavModel | null;
  } | null>(null);
  useEffect(() => {
    if (organizationId === null) return undefined;
    let cancelled = false;
    client
      .read('settings.bootstrap', { organizationId })
      .then((bootstrap) => {
        if (cancelled) return;
        setRead({
          id: organizationId,
          organization: settingsNavModelFromBootstrap(bootstrap, organizationId)
            .organization,
        });
      })
      .catch((error: unknown) => {
        // The account's rows stay; the organization section says it couldn't
        // load.
        reportWebAppError(error, { surface: 'window' });
        if (!cancelled) setRead({ id: organizationId, organization: null });
      });
    return (): void => {
      cancelled = true;
    };
  }, [client, organizationId]);
  return read !== null && read.id === organizationId
    ? read.organization
    : undefined;
}

/**
 * The web settings navigation: the shared page-nav shell with your account's
 * rows under You, then the scope picker heading one organization's rows (the
 * route's, else the active one), then the Admin group. Without the workspace
 * context it shows one scope at a time, under the picker. Rows are router
 * links; selection comes from the live path and query, so moving between
 * settings pages updates the current row without republishing the model.
 */
export function WebSettingsNav({
  model,
  onNavigate,
}: WebSettingsNavProps): JSX.Element {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const query = searchParams.toString();
  const currentPath = query ? `${pathname}?${query}` : pathname;
  const route = parseSettingsPathname(currentPath);
  const target = useSettingsRailTarget(
    route?.scope === 'organization' ? route.organizationId : null,
    currentPath,
  );
  const readId =
    target.kind === 'organization' &&
    target.organizationId !== model.organization?.id
      ? target.organizationId
      : null;
  const read = useRailOrganizationRead(readId);
  const rail = settingsRailModel(model, target, read);
  const shared = settingsRailGroups(rail);
  const admin = adminNavGroups(model);
  const current = selectSettingsNavRow(
    [...shared.account, ...shared.organization, ...admin],
    currentPath,
    rail.nav.organization?.id ?? null,
  );
  const navigate = (): void => onNavigate?.();
  const groupsOf = (
    groups: readonly SettingsNavGroup<string>[],
    loading = false,
  ): JSX.Element => (
    <SettingsNavGroups
      groups={groups}
      currentKey={current}
      LinkComponent={Link}
      onNavigate={navigate}
      testIdPrefix={TEST_ID_PREFIX}
      loading={loading}
    />
  );
  const picker = (
    <SettingsScopePicker
      model={rail.nav}
      currentPath={currentPath}
      onNavigate={(href) => {
        onNavigate?.();
        router.push(href);
      }}
      combined={rail.kind === 'combined'}
      testIdPrefix={TEST_ID_PREFIX}
    />
  );

  return (
    <SidebarPageNav
      ariaLabel="Settings"
      sidebarTestId="remote-control-settings-sidebar"
      backTestId="remote-control-settings-nav-back"
      scrollViewportTestId="remote-control-settings-nav-scroll"
      surface="sidebar"
      onBack={() => {
        onNavigate?.();
        router.push(CHAT_PAGE);
      }}
    >
      <nav className="flex flex-col">
        {rail.kind === 'combined' ? (
          <>
            {groupsOf(shared.account)}
            {picker}
            {groupsOf(shared.organization, rail.loading)}
          </>
        ) : (
          <>
            {picker}
            {groupsOf([...shared.account, ...shared.organization])}
          </>
        )}
        {groupsOf(admin)}
      </nav>
    </SidebarPageNav>
  );
}
