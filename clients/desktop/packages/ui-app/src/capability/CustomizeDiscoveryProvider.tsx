'use client';

import { ItemStateMarksProvider } from '@canopy/ui-shared/components';

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type JSX,
  type ReactNode,
  type SetStateAction,
} from 'react';
import {
  customizeSharedWithMeNewCount,
  customizeSharedWithMeSeenMarker,
  customizeSharedWithMeShares,
  type CustomizeSharedWithMeShare,
  DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
  type CustomizeDiscoveryFilters,
} from '@canopy/ui-shared/lib/customize-discovery';
import {
  NO_CUSTOMIZE_PICKS,
  type CustomizeMode,
  type CustomizePicks,
  type UnifiedPluginEntry,
} from '@canopy/ui-shared/lib';

/**
 * Customize's filter state (CAN-6809; graduated from the
 * `customize-discovery` Labs experiment in CAN-9812).
 *
 * Each host mounts this provider above every Customize surface. It holds the
 * filter menu's state, so the filters outlive a tab change (a route change on
 * Portal) and the toolbar and the list read one value, and the Shared with me
 * toggle and its counter.
 */
interface CustomizeDiscoveryState {
  /** Installed, Recommended or Available: the page's three tabs. */
  readonly mode: CustomizeMode;
  readonly setMode: (mode: CustomizeMode) => void;
  /** The Filter menu's Type, From, Status and Marketplace ticks. */
  readonly picks: CustomizePicks;
  readonly setPicks: (picks: CustomizePicks) => void;
  /** Everything installed, whatever the search or filters; unread at first. */
  readonly installedCount: number | undefined;
  readonly setInstalledCount: (count: number | undefined) => void;
  readonly filters: CustomizeDiscoveryFilters;
  readonly setFilters: Dispatch<SetStateAction<CustomizeDiscoveryFilters>>;
  /** Marketplace source labels the listed entries carry. */
  readonly sourceOptions: readonly string[];
  readonly setSourceOptions: (options: readonly string[]) => void;
  /** Shared with me (CAN-6810): the list shows only shares from others. */
  readonly sharedWithMe: boolean;
  readonly setSharedWithMe: Dispatch<SetStateAction<boolean>>;
  /** Shares from others the list last published, for the counter. */
  /**
   * Adds the shares from others a list carries to the counter's registry for
   * `scope` (the host's context). A list may be one search result or page,
   * so it only adds; a new scope starts over.
   */
  readonly publishShares: (
    scope: string,
    shares: readonly CustomizeSharedWithMeShare[],
  ) => void;
  /** Shares since the viewer last opened Shared with me; 0 until read. */
  readonly sharedNewCount: number;
}

const NO_SOURCES: readonly string[] = Object.freeze([]);
interface SharedRegistry {
  readonly scope: string | null;
  readonly shares: readonly CustomizeSharedWithMeShare[];
}

const EMPTY_REGISTRY: SharedRegistry = Object.freeze({
  scope: null,
  shares: Object.freeze([]),
});

/**
 * When the viewer last opened Shared with me, as epoch milliseconds. Local to
 * this browser or desktop app: a best-effort hint, so an unreadable store
 * reads as never opened and a failed write only leaves the count showing.
 */
export const CUSTOMIZE_SHARED_WITH_ME_SEEN_KEY =
  'canopy:customize-discovery:shared-with-me-seen:v1';

function readSharedSeenMarker(): number | null {
  try {
    const raw = globalThis.localStorage?.getItem(
      CUSTOMIZE_SHARED_WITH_ME_SEEN_KEY,
    );
    const value = raw === null || raw === undefined ? NaN : Number(raw);
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

function writeSharedSeenMarker(value: number): void {
  try {
    globalThis.localStorage?.setItem(
      CUSTOMIZE_SHARED_WITH_ME_SEEN_KEY,
      String(value),
    );
  } catch {
    // Best-effort: the count keeps showing until a write succeeds.
  }
}

/** Merges shares into a registry; the same object when nothing changed. */
function mergeShares(
  current: SharedRegistry,
  scope: string,
  shares: readonly CustomizeSharedWithMeShare[],
): SharedRegistry {
  if (current.scope !== scope) return { scope, shares: [...shares] };
  const byId = new Map(current.shares.map((share) => [share.id, share]));
  let changed = false;
  for (const share of shares) {
    const known = byId.get(share.id);
    if (known !== undefined && known.sharedSince === share.sharedSince)
      continue;
    byId.set(share.id, share);
    changed = true;
  }
  return changed ? { scope, shares: [...byId.values()] } : current;
}

const CustomizeDiscoveryContext = createContext<CustomizeDiscoveryState>({
  mode: 'installed',
  setMode: () => undefined,
  picks: NO_CUSTOMIZE_PICKS,
  setPicks: () => undefined,
  installedCount: undefined,
  setInstalledCount: () => undefined,
  filters: DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
  setFilters: () => undefined,
  sourceOptions: NO_SOURCES,
  setSourceOptions: () => undefined,
  sharedWithMe: false,
  setSharedWithMe: () => undefined,
  publishShares: () => undefined,
  sharedNewCount: 0,
});

function sameOptions(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export function CustomizeDiscoveryProvider({
  children,
  storesSharedSeen = true,
}: {
  readonly children: ReactNode;
  /**
   * Whether opening Shared with me saves its seen time in this browser.
   * The web turns it off for guests, who have no shares, so a guest visit
   * never moves the marker an account later reads (CAN-9812).
   */
  readonly storesSharedSeen?: boolean;
}): JSX.Element {
  const [filters, setFiltersState] = useState<CustomizeDiscoveryFilters>(
    DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
  );
  // Attention is no longer a status to pick (Sergii's QA): those items lead
  // the Installed list instead, so a saved or passed "attention" reads Any.
  const setFilters = useCallback<
    Dispatch<SetStateAction<CustomizeDiscoveryFilters>>
  >((action): void => {
    setFiltersState((current) => {
      const next = typeof action === 'function' ? action(current) : action;
      return next.status === 'attention' ? { ...next, status: 'any' } : next;
    });
  }, []);
  const [sourceOptions, setSourceOptionsState] =
    useState<readonly string[]>(NO_SOURCES);
  const setSourceOptions = useCallback((options: readonly string[]): void => {
    setSourceOptionsState((current) =>
      sameOptions(current, options) ? current : options,
    );
  }, []);
  const [sharedWithMe, setSharedWithMe] = useState(false);
  const [mode, setModeState] = useState<CustomizeMode>('installed');
  const [picks, setPicks] = useState<CustomizePicks>(NO_CUSTOMIZE_PICKS);
  const [installedCount, setInstalledCount] = useState<number>();
  // From and Status offer other choices on another tab, so they do not
  // carry over.
  const shownMode = useRef(mode);
  const setMode = useCallback((next: CustomizeMode): void => {
    // Asking for the tab already shown keeps its ticks.
    if (shownMode.current === next) return;
    shownMode.current = next;
    setModeState(next);
    setPicks((picks) => ({ ...picks, from: [], statuses: [] }));
  }, []);
  const [registry, setRegistry] = useState<SharedRegistry>(EMPTY_REGISTRY);
  const publishShares = useCallback(
    (scope: string, shares: readonly CustomizeSharedWithMeShare[]): void => {
      setRegistry((current) => mergeShares(current, scope, shares));
    },
    [],
  );
  const sharedShares = registry.shares;
  // Read after mount, so the server render and hydration agree; `undefined`
  // until then hides the count instead of flashing every share as new.
  const [sharedSeen, setSharedSeen] = useState<number | null | undefined>(
    undefined,
  );
  useEffect(() => {
    setSharedSeen(readSharedSeenMarker());
  }, []);
  // Opening Shared with me clears the count, and shares that arrive while it
  // is open count as seen too.
  useEffect(() => {
    if (!sharedWithMe) return;
    const marker = customizeSharedWithMeSeenMarker(sharedShares, Date.now());
    if (storesSharedSeen) writeSharedSeenMarker(marker);
    setSharedSeen(marker);
  }, [sharedWithMe, sharedShares, storesSharedSeen]);
  const sharedNewCount =
    sharedSeen === undefined || sharedWithMe
      ? 0
      : customizeSharedWithMeNewCount(sharedShares, sharedSeen);
  const value = useMemo(
    (): CustomizeDiscoveryState => ({
      mode,
      setMode,
      picks,
      setPicks,
      installedCount,
      setInstalledCount,
      filters,
      setFilters,
      sourceOptions,
      setSourceOptions,
      sharedWithMe,
      setSharedWithMe,
      publishShares,
      sharedNewCount,
    }),
    [
      mode,
      setMode,
      picks,
      installedCount,
      filters,
      setFilters,
      sourceOptions,
      setSourceOptions,
      sharedWithMe,
      publishShares,
      sharedNewCount,
    ],
  );
  return (
    <CustomizeDiscoveryContext.Provider value={value}>
      <ItemStateMarksProvider enabled>{children}</ItemStateMarksProvider>
    </CustomizeDiscoveryContext.Provider>
  );
}

/**
 * New Customize graduated (CAN-9812): always on, for every host and account.
 * Kept only until the remaining readers drop their old-Customize branches
 * (the CAN-9812 follow-up slice); new code must not read it.
 */
export function useCustomizeDiscoveryEnabled(): boolean {
  return true;
}

/** Which of Installed, Recommended and Available shows, and its From filter. */
export function useCustomizeMode(): {
  readonly mode: CustomizeMode;
  readonly setMode: (mode: CustomizeMode) => void;
  readonly picks: CustomizePicks;
  readonly setPicks: (picks: CustomizePicks) => void;
  readonly installedCount: number | undefined;
  readonly setInstalledCount: (count: number | undefined) => void;
} {
  const { mode, setMode, picks, setPicks, installedCount, setInstalledCount } =
    useContext(CustomizeDiscoveryContext);
  return { mode, setMode, picks, setPicks, installedCount, setInstalledCount };
}

/** The filter menu's state, shared by the toolbar and the list. */
export function useCustomizeDiscoveryFilters(): {
  readonly filters: CustomizeDiscoveryFilters;
  readonly setFilters: Dispatch<SetStateAction<CustomizeDiscoveryFilters>>;
} {
  const { filters, setFilters } = useContext(CustomizeDiscoveryContext);
  return { filters, setFilters };
}

/**
 * Turns every Customize filter and the Shared toggle off. They outlive the
 * page, so a click on Customize's dot calls this: none may hide what the dot
 * points at (CAN-9875).
 */
export function useResetCustomizeDiscovery(): () => void {
  const { setFilters, setSharedWithMe, setPicks } = useContext(
    CustomizeDiscoveryContext,
  );
  return useCallback((): void => {
    setFilters(DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS);
    setSharedWithMe(false);
    setPicks(NO_CUSTOMIZE_PICKS);
  }, [setFilters, setSharedWithMe, setPicks]);
}

/** The marketplaces Source offers, as the list last published them. */
export function useCustomizeDiscoverySourceOptions(): readonly string[] {
  return useContext(CustomizeDiscoveryContext).sourceOptions;
}

/** Publishes the marketplaces the list's entries carry, for Source. */
export function usePublishCustomizeDiscoverySourceOptions(
  options: readonly string[] | null,
): void {
  const { setSourceOptions } = useContext(CustomizeDiscoveryContext);
  useEffect(() => {
    if (options !== null) setSourceOptions(options);
  }, [options, setSourceOptions]);
}

/** Shared with me (CAN-6810): the toggle and its counter. */
export function useCustomizeSharedWithMe(): {
  readonly active: boolean;
  readonly setActive: Dispatch<SetStateAction<boolean>>;
  readonly newCount: number;
} {
  const { sharedWithMe, setSharedWithMe, sharedNewCount } = useContext(
    CustomizeDiscoveryContext,
  );
  return {
    active: sharedWithMe,
    setActive: setSharedWithMe,
    newCount: sharedNewCount,
  };
}

/**
 * Publishes the shares from others the list's entries carry, for the counter.
 * `scope` is the host's context; entries from a search or one page only add.
 */
export function usePublishCustomizeSharedWithMe(
  entries: readonly UnifiedPluginEntry[] | null,
  scope: string,
): void {
  const { publishShares } = useContext(CustomizeDiscoveryContext);
  const shares = useMemo(
    () => (entries === null ? null : customizeSharedWithMeShares(entries)),
    [entries],
  );
  useEffect(() => {
    if (shares !== null) publishShares(scope, shares);
  }, [shares, scope, publishShares]);
}
