import { create } from 'zustand';

export const PROXY_USAGE_EXPANDED_STORAGE_KEY =
  'canopy.usagePopover.expandedProxyAccounts';

export const PROXY_USAGE_SECTION_COLLAPSED_STORAGE_KEY =
  'canopy.usagePopover.proxyAccountsCollapsed';

type ExpandedAccounts = Readonly<Record<string, true>>;

function readExpandedAccounts(): ExpandedAccounts {
  try {
    const raw = window.localStorage.getItem(PROXY_USAGE_EXPANDED_STORAGE_KEY);
    const parsed: unknown = raw === null ? null : JSON.parse(raw);
    if (!Array.isArray(parsed)) return {};
    const expanded: Record<string, true> = {};
    for (const key of parsed) {
      if (typeof key === 'string') expanded[key] = true;
    }
    return expanded;
  } catch {
    return {};
  }
}

function writeExpandedAccounts(expanded: ExpandedAccounts): void {
  try {
    window.localStorage.setItem(
      PROXY_USAGE_EXPANDED_STORAGE_KEY,
      JSON.stringify(Object.keys(expanded)),
    );
  } catch {}
}

function readSectionCollapsed(): boolean {
  try {
    return (
      window.localStorage.getItem(PROXY_USAGE_SECTION_COLLAPSED_STORAGE_KEY) ===
      'true'
    );
  } catch {
    return false;
  }
}

function writeSectionCollapsed(collapsed: boolean): void {
  try {
    if (collapsed) {
      window.localStorage.setItem(
        PROXY_USAGE_SECTION_COLLAPSED_STORAGE_KEY,
        'true',
      );
    } else {
      window.localStorage.removeItem(PROXY_USAGE_SECTION_COLLAPSED_STORAGE_KEY);
    }
  } catch {}
}

interface ProxyUsageExpandedState {
  readonly expanded: ExpandedAccounts;
  readonly sectionCollapsed: boolean;
  readonly toggle: (accountKey: string) => void;
  readonly toggleSection: () => void;
}

export const useProxyUsageExpandedStore = create<ProxyUsageExpandedState>(
  (set) => ({
    expanded: readExpandedAccounts(),
    sectionCollapsed: readSectionCollapsed(),
    toggle: (accountKey): void =>
      set((state) => {
        const { [accountKey]: wasExpanded, ...rest } = state.expanded;
        const expanded: ExpandedAccounts = wasExpanded
          ? rest
          : { ...state.expanded, [accountKey]: true };
        writeExpandedAccounts(expanded);
        return { expanded };
      }),
    toggleSection: (): void =>
      set((state) => {
        const sectionCollapsed = !state.sectionCollapsed;
        writeSectionCollapsed(sectionCollapsed);
        return { sectionCollapsed };
      }),
  }),
);
