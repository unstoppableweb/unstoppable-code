'use client';

import { useEffect } from 'react';
import type { SettingsRoute } from '@canopy/protocol/settings';
import {
  selectSettingsBootstrap,
  settingsRouteKey,
  type SettingsBootstrapEntry,
  type SettingsPageEntry,
} from './create-settings-store';
import {
  useSettingsStore,
  useSettingsStoreApi,
} from './settings-store-context';

const IDLE_PAGE: SettingsPageEntry = {
  status: 'idle',
  data: null,
  error: null,
  revision: 0,
};

export function useSettingsPage(
  route: SettingsRoute | null,
): SettingsPageEntry {
  const store = useSettingsStoreApi();
  const key = route === null ? null : settingsRouteKey(route);
  const entry = useSettingsStore((state) =>
    key === null ? IDLE_PAGE : (state.pages[key] ?? IDLE_PAGE),
  );
  useEffect(() => {
    if (route === null) return;
    void store.getState().loadPage(route);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [store, key]);
  return entry;
}

export function useSettingsBootstrap(
  organizationId: string | null,
  options: { enabled?: boolean } = {},
): SettingsBootstrapEntry {
  const { enabled = true } = options;
  const store = useSettingsStoreApi();
  const entry = useSettingsStore((state) =>
    selectSettingsBootstrap(state, organizationId),
  );
  useEffect(() => {
    if (!enabled) return;
    void store.getState().loadBootstrap(organizationId);
  }, [store, organizationId, enabled]);
  return entry;
}
