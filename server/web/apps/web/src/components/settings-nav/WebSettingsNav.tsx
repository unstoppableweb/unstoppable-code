'use client';

import { useMemo, type JSX } from 'react';
import Link from 'next/link';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { SidebarPageNav } from '@canopy/ui-app/sidebar';
import {
  SettingsNavGroups,
  SettingsScopePicker,
} from '@canopy/ui-app/settings/navigation';
import { CHAT_PAGE } from '@canopy/protocol/settings/account';
import type { SettingsNavModel } from '@canopy/protocol/settings';
import {
  buildSettingsNavGroups,
  selectSettingsNavRow,
} from './settings-nav-model';

export interface WebSettingsNavProps {
  readonly model: SettingsNavModel;
  /** Runs before leaving through a row or Back, e.g. to close the drawer. */
  readonly onNavigate?: () => void;
}

/**
 * The web settings navigation: the shared page-nav shell with the scope
 * picker (your account or the current organization), that scope's rows, and
 * the Admin group. Rows are router links; selection comes from the live
 * path and query, so moving between settings pages updates the current row
 * without republishing the model.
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
  const groups = useMemo(() => buildSettingsNavGroups(model), [model]);
  const current = selectSettingsNavRow(
    groups,
    currentPath,
    model.organization?.id ?? null,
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
        <SettingsScopePicker
          model={model}
          currentPath={currentPath}
          onNavigate={(href) => {
            onNavigate?.();
            router.push(href);
          }}
          testIdPrefix="remote-control-settings-nav-"
        />
        <SettingsNavGroups
          groups={groups}
          currentKey={current}
          LinkComponent={Link}
          onNavigate={() => onNavigate?.()}
          testIdPrefix="remote-control-settings-nav-"
        />
      </nav>
    </SidebarPageNav>
  );
}
