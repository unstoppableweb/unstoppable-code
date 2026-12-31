import { useEffect, useId, useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import type { CodexSpeed } from '@canopy/execution-engine/lib/codex-speed';
import {
  deriveCodexSpeedOptions,
  type CodexSpeedAvailability,
  type CodexSpeedRouteFacts,
  type CodexSpeedRouteProfile,
} from '@canopy/execution-engine/lib/codex-speed-availability';
import type {
  CodexSpeedCatalog,
  CodexSpeedCatalogRoute,
} from '@canopy/execution-engine/types/codex-speed-capabilities';
import {
  isCodexSpeedCatalogStale,
  retainCodexSpeedSubscription,
  useCodexSpeedStore,
} from '../stores/codexSpeedStore';

export interface UseCodexSpeedCapabilitiesOptions {
  enabled?: boolean;
  model?: string | null;
  route?: CodexSpeedRouteFacts | null;
  routeProfile?: CodexSpeedRouteProfile | null;
}

export interface CodexSpeedCapabilities {
  catalog: CodexSpeedCatalog | null;
  status: 'loading' | 'ready' | 'unknown';
  refreshing: boolean;
  error: string | null;
  options: Record<CodexSpeed, CodexSpeedAvailability> | null;
  refresh: () => Promise<void>;
}

const CONSUMER_ID_PREFIX = 'codex-speed-';
const MAX_CONSUMER_ID_LENGTH = 128;
const CONSUMER_ID_DISALLOWED = /[^A-Za-z0-9:_-]/g;

function toConsumerId(reactId: string): string {
  const suffix = reactId.replace(CONSUMER_ID_DISALLOWED, '');
  return `${CONSUMER_ID_PREFIX}${suffix}`.slice(0, MAX_CONSUMER_ID_LENGTH);
}

function isDocumentVisible(): boolean {
  return document.visibilityState === 'visible';
}

export function codexSpeedCatalogRouteFor(
  profile: CodexSpeedRouteProfile | null | undefined,
): CodexSpeedCatalogRoute | undefined {
  return profile === 'account-proxy' ? 'account-proxy' : undefined;
}

function readIfStale(route?: CodexSpeedCatalogRoute): void {
  const store = useCodexSpeedStore.getState();
  if (isCodexSpeedCatalogStale(store.catalog, Date.now(), route)) {
    void store.read(route ? { route } : undefined);
  }
}

export function useCodexSpeedRouteCatalog(
  enabled: boolean,
  profile: CodexSpeedRouteProfile | null | undefined,
): void {
  const route = codexSpeedCatalogRouteFor(profile);
  useEffect(() => {
    if (!enabled || !route) return undefined;
    if (isDocumentVisible()) readIfStale(route);
    const handleFocus = (): void => {
      if (isDocumentVisible()) readIfStale(route);
    };
    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleFocus);
    return (): void => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleFocus);
    };
  }, [enabled, route]);
}

function routeFactsKey(route: CodexSpeedRouteFacts): string {
  return JSON.stringify([
    route.modelSelection,
    route.runtimeModel,
    route.equivalentModels ?? null,
    route.modelSource,
    route.harness,
    route.routeProfile,
  ]);
}

function refreshCodexSpeedCapabilities(): Promise<void> {
  return useCodexSpeedStore.getState().read({ force: true });
}

export function useCodexSpeedCapabilities(
  options: UseCodexSpeedCapabilitiesOptions = {},
): CodexSpeedCapabilities {
  const enabled = options.enabled ?? true;
  const model = options.model ?? null;
  const route = options.route ?? null;
  useCodexSpeedRouteCatalog(
    enabled,
    options.routeProfile ?? route?.routeProfile ?? null,
  );
  const reactId = useId();
  const consumerId = useMemo(() => toConsumerId(reactId), [reactId]);
  const { catalog, refreshing, storeError } = useCodexSpeedStore(
    useShallow((state) => ({
      catalog: state.catalog,
      refreshing: state.pendingReads > 0,
      storeError: state.error,
    })),
  );

  useEffect(() => {
    if (!enabled) return undefined;
    const release = retainCodexSpeedSubscription();
    let active = false;
    const setActive = (next: boolean): void => {
      if (active === next) return;
      active = next;
      void useCodexSpeedStore.getState().setConsumerActive(consumerId, next);
    };
    const handleVisibilityChange = (): void => {
      if (isDocumentVisible()) {
        setActive(true);
        readIfStale();
      } else {
        setActive(false);
      }
    };
    const handleFocus = (): void => {
      if (isDocumentVisible()) readIfStale();
    };
    if (isDocumentVisible()) setActive(true);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    return (): void => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      setActive(false);
      release();
    };
  }, [enabled, consumerId]);

  useEffect(() => {
    if (enabled && isDocumentVisible()) readIfStale();
  }, [enabled, model]);

  const routeKey = route === null ? null : routeFactsKey(route);
  const speedOptions = useMemo(
    () =>
      route === null
        ? null
        : deriveCodexSpeedOptions({ catalog, route, now: Date.now() }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [catalog, routeKey],
  );

  const error = storeError ?? catalog?.error ?? null;
  const status = catalog?.status ?? (error === null ? 'loading' : 'unknown');

  return useMemo<CodexSpeedCapabilities>(
    () => ({
      catalog,
      status,
      refreshing,
      error,
      options: speedOptions,
      refresh: refreshCodexSpeedCapabilities,
    }),
    [catalog, status, refreshing, error, speedOptions],
  );
}
