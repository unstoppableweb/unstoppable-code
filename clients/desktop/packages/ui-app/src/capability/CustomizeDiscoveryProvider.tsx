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

interface CustomizeDiscoveryState {
  readonly mode: CustomizeMode;
  readonly setMode: (mode: CustomizeMode) => void;
  readonly picks: CustomizePicks;
  readonly setPicks: (picks: CustomizePicks) => void;
  readonly installedCount: number | undefined;
  readonly setInstalledCount: (count: number | undefined) => void;
  readonly filters: CustomizeDiscoveryFilters;
  readonly setFilters: Dispatch<SetStateAction<CustomizeDiscoveryFilters>>;
  readonly sourceOptions: readonly string[];
  readonly setSourceOptions: (options: readonly string[]) => void;
  readonly sharedWithMe: boolean;
  readonly setSharedWithMe: Dispatch<SetStateAction<boolean>>;
  readonly publishShares: (
    scope: string,
    shares: readonly CustomizeSharedWithMeShare[],
  ) => void;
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
  } catch {}
}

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
  readonly storesSharedSeen?: boolean;
}): JSX.Element {
  const [filters, setFiltersState] = useState<CustomizeDiscoveryFilters>(
    DEFAULT_CUSTOMIZE_DISCOVERY_FILTERS,
  );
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
  const shownMode = useRef(mode);
  const setMode = useCallback((next: CustomizeMode): void => {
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
  const [sharedSeen, setSharedSeen] = useState<number | null | undefined>(
    undefined,
  );
  useEffect(() => {
    setSharedSeen(readSharedSeenMarker());
  }, []);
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

export function useCustomizeDiscoveryEnabled(): boolean {
  return true;
}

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

export function useCustomizeDiscoveryFilters(): {
  readonly filters: CustomizeDiscoveryFilters;
  readonly setFilters: Dispatch<SetStateAction<CustomizeDiscoveryFilters>>;
} {
  const { filters, setFilters } = useContext(CustomizeDiscoveryContext);
  return { filters, setFilters };
}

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

export function useCustomizeDiscoverySourceOptions(): readonly string[] {
  return useContext(CustomizeDiscoveryContext).sourceOptions;
}

export function usePublishCustomizeDiscoverySourceOptions(
  options: readonly string[] | null,
): void {
  const { setSourceOptions } = useContext(CustomizeDiscoveryContext);
  useEffect(() => {
    if (options !== null) setSourceOptions(options);
  }, [options, setSourceOptions]);
}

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
