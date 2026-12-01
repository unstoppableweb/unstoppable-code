'use client';

import { useMemo } from 'react';
import type { SidebarChromeScope } from '@/components/remote-control/sidebar/sidebar-store';
import { useSidebarStore } from '@/components/remote-control/sidebar/sidebar-context';
import { useSidebarChrome } from '@/components/remote-control/sidebar/use-sidebar-live-source';
import type { SettingsNavModel } from '@/lib/settings-nav/types';
import { WebSettingsNav } from './WebSettingsNav';

export interface SettingsRailProps {
  readonly model: SettingsNavModel;
  /** The server layout's route identity; independent of pending client URLs. */
  readonly scopePath: string;
  readonly includeDescendants?: boolean;
}

/**
 * Publishes the settings navigation into the app frame's rail and drawer.
 * Mount exactly once per settings route owner (the account, admin, and
 * organization layouts, and the organization list page). The frame shows it
 * only on settings routes; cleanup is owner-scoped, so an outgoing publisher
 * cannot clear a newer one.
 */
export function SettingsRail({
  model,
  scopePath,
  includeDescendants = true,
}: SettingsRailProps): null {
  const store = useSidebarStore();
  const scope = useMemo<SidebarChromeScope>(
    () => ({ path: scopePath, descendants: includeDescendants }),
    [scopePath, includeDescendants],
  );
  const chrome = useMemo(
    () => ({
      settingsNav: (
        <WebSettingsNav model={model} onNavigate={store.closeDrawer} />
      ),
    }),
    [model, store],
  );
  useSidebarChrome(chrome, scope);
  return null;
}
