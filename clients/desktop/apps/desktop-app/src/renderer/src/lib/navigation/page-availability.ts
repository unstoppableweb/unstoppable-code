import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { findLabsExperimentForPage } from '@canopy/desktop-shared/lib/labs-experiments';
import { BOTS_EXPERIMENT_ID } from '@canopy/protocol/experiments';
import {
  NAVIGATION_PAGE_MAP,
  type NavigationPage,
} from '@canopy/desktop-shared/types';
import { allowsCloudAccount } from '@canopy/app-core';
import {
  CLIENT_FEATURE_FLAGS,
  type ClientFeatureFlagKey,
} from '@canopy/protocol/feature-flags';
import { ipcCanopyClient } from '@/client/ipc-canopy-client';
import { getDevPageDef } from '@/components/pages/dev-pages';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import {
  ensureLabsExperimentsSubscription,
  isLabsExperimentEnabled,
  useLabsExperimentsStore,
} from '@/stores/labsExperimentsStore';

export const NAVIGATION_FALLBACK_PAGE = 'home' satisfies NavigationPage;

export type PageUnavailableReason = 'feature-flag' | 'dev-only' | 'experiment';

export interface PageUnavailable {
  readonly available: false;
  readonly page: NavigationPage;
  readonly label: string;
  readonly reason: PageUnavailableReason;
}

export type PageAvailability =
  | { readonly available: true; readonly page: NavigationPage }
  | PageUnavailable;

interface PageGate {
  readonly label: string;
  readonly open: () => boolean;
}

function flagGateOpen(flag: ClientFeatureFlagKey): () => boolean {
  return () => useFeatureFlagsStore.getState().isEnabled(flag);
}

const PAGE_GATES: Partial<Record<NavigationPage, PageGate>> = {
  workers: {
    label: 'Claude workers',
    open: flagGateOpen(CLIENT_FEATURE_FLAGS.canopyDesktopClaudeTuiWorkers.key),
  },
  feed: {
    label: 'Feed',
    open: flagGateOpen(CLIENT_FEATURE_FLAGS.canopyLedgerEnabled.key),
  },
  decisions: {
    label: 'Decisions',
    open: flagGateOpen(CLIENT_FEATURE_FLAGS.canopyDesktopBotDecisions.key),
  },
  'shared-artifacts': {
    label: 'Artifacts',
    open: () => allowsCloudAccount(ipcCanopyClient.capabilities),
  },
};

export function isPageFeatureFlagGateOpen(page: NavigationPage): boolean {
  const gate = PAGE_GATES[page];
  return !gate || gate.open();
}

const COMPATIBILITY_ALIAS_PAGES: ReadonlySet<NavigationPage> =
  new Set<NavigationPage>([
    'mcp-account-connections',
    'environments',
    'cloud-chat',
    'hosted-page',
  ]);

export function getPageAvailability(page: NavigationPage): PageAvailability {
  const gate = PAGE_GATES[page];
  if (gate && !gate.open()) {
    return {
      available: false,
      page,
      label: gate.label,
      reason: 'feature-flag',
    };
  }
  const devPage = getDevPageDef(page);
  if (devPage && !devPage.enabled()) {
    return {
      available: false,
      page,
      label: devPage.label,
      reason: 'dev-only',
    };
  }
  const experiment = getPageExperimentGate(page);
  if (experiment) {
    return {
      available: false,
      page,
      label: experiment.name,
      reason:
        experiment.id === BOTS_EXPERIMENT_ID ? 'feature-flag' : 'experiment',
    };
  }
  return { available: true, page };
}

function getPageExperimentGate(
  page: NavigationPage,
): { readonly id: string; readonly name: string } | null {
  const { snapshot } = useLabsExperimentsStore.getState();
  const entry =
    snapshot?.experiments.find((candidate) => candidate.pages.includes(page)) ??
    findLabsExperimentForPage(page);
  if (!entry || isLabsExperimentEnabled(snapshot, entry.id)) return null;
  return entry;
}

export function isPageAvailable(page: NavigationPage): boolean {
  return getPageAvailability(page).available;
}

export function listAvailablePages(): NavigationPage[] {
  return Object.values(NAVIGATION_PAGE_MAP).filter(
    (page) => !COMPATIBILITY_ALIAS_PAGES.has(page) && isPageAvailable(page),
  );
}

export function resolveNavigationTarget(page: NavigationPage): NavigationPage {
  return isPageAvailable(page) ? page : NAVIGATION_FALLBACK_PAGE;
}

export function formatPageUnavailableMessage(
  unavailable: Pick<PageUnavailable, 'label' | 'reason'>,
): string {
  switch (unavailable.reason) {
    case 'feature-flag':
      return `The ${unavailable.label} page isn't available right now.`;
    case 'dev-only':
      return `The ${unavailable.label} page isn't enabled in this build or development configuration.`;
    case 'experiment':
      return `The ${unavailable.label} page is switched off. Turn it on in Settings → Labs.`;
  }
}

function subscribePolicyInputs(onChange: () => void): () => void {
  const unsubscribeFlags = useFeatureFlagsStore.subscribe(onChange);
  const unsubscribeLabs = useLabsExperimentsStore.subscribe(onChange);
  return (): void => {
    unsubscribeFlags();
    unsubscribeLabs();
  };
}

function useLabsExperimentsHydration(): void {
  useEffect(() => {
    ensureLabsExperimentsSubscription();
  }, []);
}

export function useIsPageAvailable(page: NavigationPage): boolean {
  useLabsExperimentsHydration();
  const read = (): boolean => isPageAvailable(page);
  return useSyncExternalStore(subscribePolicyInputs, read, read);
}

export function useAvailablePages(): readonly NavigationPage[] {
  useLabsExperimentsHydration();
  const key = useSyncExternalStore(subscribePolicyInputs, () =>
    listAvailablePages().join('|'),
  );
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` is the invalidation key
  return useMemo(() => listAvailablePages(), [key]);
}
