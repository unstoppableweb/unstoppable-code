'use client';

import { useMemo } from 'react';
import type { SidebarChromeScope } from '@/components/remote-control/sidebar/sidebar-store';
import { useSidebarStore } from '@/components/remote-control/sidebar/sidebar-context';
import { useSidebarChrome } from '@/components/remote-control/sidebar/use-sidebar-live-source';
import type { SettingsNavModel } from '@/lib/settings-nav/types';
import { WebSettingsNav } from './WebSettingsNav';

export interface SettingsRailProps {
  readonly model: SettingsNavModel;
  readonly scopePath: string;
  readonly includeDescendants?: boolean;
}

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
