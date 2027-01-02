'use client';

import { useEffect, useState } from 'react';
import {
  settingsRouteKey,
  useSettingsStore,
  useSettingsStoreApi,
  type SettingsPageEntry,
  type SettingsStore,
} from '@canopy/app-state/settings';
import type {
  SettingsErrorPayload,
  SettingsPageData,
  SettingsPageDataKind,
  SettingsRoute,
} from '@canopy/protocol/settings';
import {
  LOADING_PLACEHOLDER_DELAY_MS,
  useDelayedFlag,
} from '@canopy/ui-shared/lib';
import { HOSTED_SETTINGS_PAGES } from './registry';

export type StalePageView =
  | {
      readonly status: 'page';
      readonly route: SettingsRoute;
      readonly data: SettingsPageData;
      readonly revision: number;
      readonly held: boolean;
    }
  | {
      readonly status: 'loading';
      readonly waited: boolean;
    }
  | { readonly status: 'error'; readonly error: SettingsErrorPayload };

interface ShownPage {
  readonly key: string;
  readonly route: SettingsRoute;
  readonly data: SettingsPageData;
  readonly revision: number;
  readonly store: SettingsStore;
  readonly generation: number;
}

function holdScope(route: SettingsRoute): string {
  switch (route.scope) {
    case 'account':
      return 'account';
    case 'organizations':
      return 'organizations';
    case 'organization':
      return `organization:${route.organizationId}`;
  }
}

function usePageChunkReady(kind: SettingsPageDataKind | null): boolean {
  const [settled, setSettled] = useState<SettingsPageDataKind | null>(null);
  const loaded = kind === null || HOSTED_SETTINGS_PAGES[kind].isLoaded();
  useEffect(() => {
    if (kind === null || HOSTED_SETTINGS_PAGES[kind].isLoaded())
      return undefined;
    let cancelled = false;
    const settle = (): void => {
      if (!cancelled) setSettled(kind);
    };
    HOSTED_SETTINGS_PAGES[kind].preload().then(settle, settle);
    return (): void => {
      cancelled = true;
    };
  }, [kind]);
  return loaded || settled === kind;
}

export function useStalePage(
  route: SettingsRoute,
  entry: SettingsPageEntry,
): StalePageView {
  const store = useSettingsStoreApi();
  const generation = useSettingsStore((state) => state.refreshGeneration);
  const key = settingsRouteKey(route);
  const data = entry.data;
  const chunkReady = usePageChunkReady(data?.kind ?? null);
  const ready = data !== null && chunkReady;
  const error = data === null && entry.status === 'error' ? entry.error : null;

  const [shown, setShown] = useState<ShownPage | null>(null);
  if (
    ready &&
    (shown === null ||
      shown.key !== key ||
      shown.data !== data ||
      shown.revision !== entry.revision ||
      shown.store !== store)
  )
    setShown({ key, route, data, revision: entry.revision, store, generation });
  if (error !== null && shown !== null) setShown(null);

  const held =
    !ready &&
    error === null &&
    shown !== null &&
    shown.key !== key &&
    shown.store === store &&
    shown.generation === generation &&
    holdScope(shown.route) === holdScope(route)
      ? shown
      : null;
  const holdExpired = useDelayedFlag(
    held !== null,
    LOADING_PLACEHOLDER_DELAY_MS,
  );

  if (ready)
    return {
      status: 'page',
      route,
      data,
      revision: entry.revision,
      held: false,
    };
  if (error !== null) return { status: 'error', error };
  if (held !== null && !holdExpired)
    return {
      status: 'page',
      route: held.route,
      data: held.data,
      revision: held.revision,
      held: true,
    };
  return { status: 'loading', waited: held !== null };
}
